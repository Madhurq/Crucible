package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"os"
	"os/signal"
	"runtime/debug"
	"strconv"
	"syscall"
	"time"

	"github.com/moby/moby/client"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/health"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"
	"google.golang.org/grpc/reflection"
	"google.golang.org/grpc/status"

	"github.com/crucible/crucible/services/orchestrator/gen/orchestratorpb"
	"github.com/crucible/crucible/services/orchestrator/internal/engine"
	"github.com/crucible/crucible/services/orchestrator/internal/orchestrator"
)

const (
	maxConcurrentStreams = 64
	gracefulStopTimeout  = 5 * time.Second
	healthcheckTimeout   = 3 * time.Second
	orphanSweepTimeout   = 10 * time.Second
)

var version = "0.1.0"

func main() {
	healthcheck := flag.Bool("healthcheck", false, "check gRPC health on 127.0.0.1 and exit")
	flag.Parse()

	var err error
	if *healthcheck {
		err = checkHealth()
	} else {
		err = run()
	}
	if err != nil {
		slog.Error("orchestrator failed", "error", err)
		os.Exit(1)
	}
}

func run() error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	dockerClient, err := client.New(client.FromEnv)
	if err != nil {
		return fmt.Errorf("create docker client: %w", err)
	}
	defer dockerClient.Close()

	registry := engine.NewRegistry()
	executor := engine.NewExecutor(dockerClient, registry, os.Getenv("CRUCIBLE_DOCKER_NETWORK"), ctx)
	sweepCtx, cancelSweep := context.WithTimeout(ctx, orphanSweepTimeout)
	if err := executor.SweepOrphans(sweepCtx); err != nil {
		slog.Warn("orphan container sweep failed", "error", err)
	}
	cancelSweep()

	port := grpcPort()
	lis, err := net.Listen("tcp", ":"+port)
	if err != nil {
		return fmt.Errorf("listen on :%s: %w", port, err)
	}
	defer lis.Close()

	srv := grpc.NewServer(
		grpc.MaxConcurrentStreams(maxConcurrentStreams),
		grpc.UnaryInterceptor(recoverUnary),
		grpc.StreamInterceptor(recoverStream),
	)
	server := orchestrator.New(ctx, dockerClient, version).WithRuns(registry, executor)
	orchestratorpb.RegisterOrchestratorServiceServer(srv, server)

	healthSrv := health.NewServer()
	healthSrv.SetServingStatus("", healthpb.HealthCheckResponse_SERVING)
	healthSrv.SetServingStatus(orchestratorpb.OrchestratorService_ServiceDesc.ServiceName, healthpb.HealthCheckResponse_SERVING)
	healthpb.RegisterHealthServer(srv, healthSrv)
	reflectionOn := reflectionEnabled()
	if reflectionOn {
		reflection.Register(srv)
	}

	go func() {
		<-ctx.Done()
		healthSrv.Shutdown()
		done := make(chan struct{})
		go func() {
			srv.GracefulStop()
			close(done)
		}()
		select {
		case <-done:
		case <-time.After(gracefulStopTimeout):
			slog.Warn("graceful stop timed out, forcing stop")
			srv.Stop()
		}
	}()

	slog.Info("orchestrator listening", "addr", lis.Addr().String(), "version", version, "reflection", reflectionOn)
	if err := srv.Serve(lis); err != nil && !errors.Is(err, grpc.ErrServerStopped) {
		return fmt.Errorf("serve gRPC: %w", err)
	}
	return nil
}

func checkHealth() error {
	ctx, cancel := context.WithTimeout(context.Background(), healthcheckTimeout)
	defer cancel()

	conn, err := grpc.NewClient("127.0.0.1:"+grpcPort(), grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		return fmt.Errorf("create health client: %w", err)
	}
	defer conn.Close()

	resp, err := healthpb.NewHealthClient(conn).Check(ctx, &healthpb.HealthCheckRequest{})
	if err != nil {
		return fmt.Errorf("health check: %w", err)
	}
	if resp.GetStatus() != healthpb.HealthCheckResponse_SERVING {
		return fmt.Errorf("health status: %s", resp.GetStatus())
	}
	return nil
}

func grpcPort() string {
	if port := os.Getenv("GRPC_PORT"); port != "" {
		return port
	}
	return "50051"
}

func reflectionEnabled() bool {
	raw := os.Getenv("ENABLE_REFLECTION")
	if raw == "" {
		return true
	}
	enabled, err := strconv.ParseBool(raw)
	if err != nil {
		slog.Warn("invalid ENABLE_REFLECTION, defaulting to enabled", "value", raw, "error", err)
		return true
	}
	return enabled
}

func recoverUnary(ctx context.Context, req any, info *grpc.UnaryServerInfo, handler grpc.UnaryHandler) (resp any, err error) {
	defer func() {
		if recovered := recover(); recovered != nil {
			slog.Error("panic in gRPC unary handler", "method", info.FullMethod, "panic", recovered, "stack", string(debug.Stack()))
			err = status.Error(codes.Internal, "internal server error")
		}
	}()
	return handler(ctx, req)
}

func recoverStream(srv any, stream grpc.ServerStream, info *grpc.StreamServerInfo, handler grpc.StreamHandler) (err error) {
	defer func() {
		if recovered := recover(); recovered != nil {
			slog.Error("panic in gRPC stream handler", "method", info.FullMethod, "panic", recovered, "stack", string(debug.Stack()))
			err = status.Error(codes.Internal, "internal server error")
		}
	}()
	return handler(srv, stream)
}
