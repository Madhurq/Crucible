package orchestrator

import (
	"context"
	"time"

	"github.com/moby/moby/client"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"github.com/crucible/crucible/services/orchestrator/gen/orchestratorpb"
)

const (
	dockerTimeout = 3 * time.Second
	pulseInterval = 2 * time.Second
)

type Server struct {
	orchestratorpb.UnimplementedOrchestratorServiceServer
	docker  *client.Client
	version string
}

func New(docker *client.Client, version string) *Server {
	return &Server{docker: docker, version: version}
}

func runningCount(ctx context.Context, docker *client.Client) (int32, error) {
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

	if _, err := s.docker.Ping(ctx, client.PingOptions{}); err != nil {
		resp.ErrorMessage = err.Error()
		return resp, nil
	}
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
	ticker := time.NewTicker(pulseInterval)
	defer ticker.Stop()

	send := func() error {
		active, err := runningCount(stream.Context(), s.docker)
		if err != nil {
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
		case <-stream.Context().Done():
			return stream.Context().Err()
		case <-ticker.C:
			if err := send(); err != nil {
				return err
			}
		}
	}
}
