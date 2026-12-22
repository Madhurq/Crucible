package orchestrator

import (
	"context"
	"errors"
	"time"

	"github.com/moby/moby/client"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"github.com/crucible/crucible/services/orchestrator/gen/orchestratorpb"
)

const (
	dockerTimeout = 2 * time.Second
	pulseInterval = 2 * time.Second
)

type dockerClient interface {
	Info(context.Context, client.InfoOptions) (client.SystemInfoResult, error)
	ContainerList(context.Context, client.ContainerListOptions) (client.ContainerListResult, error)
}

type Server struct {
	orchestratorpb.UnimplementedOrchestratorServiceServer
	shutdownCtx context.Context
	docker      dockerClient
	version     string
}

func New(shutdownCtx context.Context, docker dockerClient, version string) *Server {
	if shutdownCtx == nil {
		shutdownCtx = context.Background()
	}
	return &Server{shutdownCtx: shutdownCtx, docker: docker, version: version}
}

func runningCount(ctx context.Context, docker dockerClient) (int32, error) {
	ctx, cancel := context.WithTimeout(ctx, dockerTimeout)
	defer cancel()

	containers, err := docker.ContainerList(ctx, client.ContainerListOptions{
		Filters: make(client.Filters).Add("status", "running"),
	})
	if err != nil {
		return 0, err
	}
	return int32(len(containers.Items)), nil
}

func (s *Server) CheckEngineHealth(ctx context.Context, _ *orchestratorpb.HealthRequest) (*orchestratorpb.HealthResponse, error) {
	resp := &orchestratorpb.HealthResponse{OrchestratorVersion: s.version}

	ctx, cancel := context.WithTimeout(ctx, dockerTimeout)
	defer cancel()

	info, err := s.docker.Info(ctx, client.InfoOptions{})
	if err != nil {
		resp.ErrorMessage = err.Error()
		return resp, nil
	}
	containers, err := s.docker.ContainerList(ctx, client.ContainerListOptions{
		Filters: make(client.Filters).Add("status", "running"),
	})
	if err != nil {
		resp.ErrorMessage = err.Error()
		return resp, nil
	}

	resp.Healthy = true
	resp.DockerVersion = info.Info.ServerVersion
	resp.RunningContainers = int32(len(containers.Items))
	return resp, nil
}

func (s *Server) StreamEnginePulse(_ *orchestratorpb.PulseRequest, stream orchestratorpb.OrchestratorService_StreamEnginePulseServer) error {
	ctx, cancel := context.WithCancel(stream.Context())
	defer cancel()
	stop := context.AfterFunc(s.shutdownCtx, cancel)
	defer stop()
	ticker := time.NewTicker(pulseInterval)
	defer ticker.Stop()

	send := func() error {
		if s.shutdownCtx.Err() != nil {
			return status.Error(codes.Unavailable, "orchestrator shutting down")
		}
		active, err := runningCount(ctx, s.docker)
		if s.shutdownCtx.Err() != nil {
			return status.Error(codes.Unavailable, "orchestrator shutting down")
		}
		if err != nil {
			if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
				return status.FromContextError(err).Err()
			}
			return status.Errorf(codes.Unavailable, "list containers: %v", err)
		}
		return stream.Send(&orchestratorpb.PulseEvent{
			Timestamp:        time.Now().UTC().Format(time.RFC3339),
			ActiveContainers: active,
		})
	}

	if err := send(); err != nil {
		return err
	}
	for {
		select {
		case <-s.shutdownCtx.Done():
			return status.Error(codes.Unavailable, "orchestrator shutting down")
		case <-stream.Context().Done():
			return status.FromContextError(stream.Context().Err()).Err()
		case <-ticker.C:
			if err := send(); err != nil {
				return err
			}
		}
	}
}
