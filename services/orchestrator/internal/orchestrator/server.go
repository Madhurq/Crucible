package orchestrator

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/moby/moby/client"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"github.com/crucible/crucible/services/orchestrator/gen/orchestratorpb"
	"github.com/crucible/crucible/services/orchestrator/internal/engine"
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
	registry    *engine.Registry
	executor    *engine.Executor
}

func New(shutdownCtx context.Context, docker dockerClient, version string) *Server {
	if shutdownCtx == nil {
		shutdownCtx = context.Background()
	}
	return &Server{
		shutdownCtx: shutdownCtx,
		docker:      docker,
		version:     version,
		registry:    engine.NewRegistry(),
	}
}

// WithRuns attaches the engine registry and shared executor used by the
// test-run RPCs. Existing health and pulse behavior is unchanged.
func (s *Server) WithRuns(registry *engine.Registry, executor *engine.Executor) *Server {
	if registry != nil {
		s.registry = registry
	}
	s.executor = executor
	return s
}

func (s *Server) ListEngines(_ context.Context, _ *orchestratorpb.ListEnginesRequest) (*orchestratorpb.ListEnginesResponse, error) {
	resp := &orchestratorpb.ListEnginesResponse{}
	if s.registry == nil {
		return resp, nil
	}
	for _, eng := range s.registry.List() {
		resp.Engines = append(resp.Engines, &orchestratorpb.EngineInfo{
			Name:               eng.Name(),
			DefaultImage:       eng.DefaultImage(),
			SupportedTestTypes: append([]string(nil), eng.SupportedTypes()...),
		})
	}
	return resp, nil
}

func (s *Server) StartTestRun(req *orchestratorpb.TestRunRequest, stream orchestratorpb.OrchestratorService_StartTestRunServer) error {
	if s.executor == nil {
		return status.Error(codes.Unimplemented, "test run execution is not configured")
	}
	runReq := engine.Request{
		RunID:      req.GetRunId(),
		TestType:   req.GetTestType(),
		Engine:     req.GetEngine(),
		TargetURL:  req.GetTargetUrl(),
		ConfigJSON: req.GetConfigJson(),
	}
	err := s.executor.Run(stream.Context(), runReq, func(event engine.Event) error {
		timestamp := event.Timestamp
		if timestamp.IsZero() {
			timestamp = time.Now().UTC()
		}
		return stream.Send(&orchestratorpb.RunEvent{
			RunId:        req.GetRunId(),
			Stage:        event.Stage,
			LogLine:      event.LogLine,
			SummaryJson:  event.SummaryJSON,
			ErrorMessage: event.ErrorMessage,
			Timestamp:    timestamp.UTC().Format(time.RFC3339Nano),
		})
	})
	if err == nil {
		return nil
	}
	var requestErr *engine.RequestError
	if errors.As(err, &requestErr) {
		if requestErr.Conflict {
			return status.Error(codes.AlreadyExists, requestErr.Error())
		}
		return status.Error(codes.InvalidArgument, requestErr.Error())
	}
	if ctxErr := stream.Context().Err(); ctxErr != nil {
		return status.FromContextError(ctxErr).Err()
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return status.FromContextError(err).Err()
	}
	return status.Error(codes.Internal, err.Error())
}

func (s *Server) CancelRun(_ context.Context, req *orchestratorpb.CancelRunRequest) (*orchestratorpb.CancelRunResponse, error) {
	if s.executor == nil {
		return nil, status.Error(codes.Unimplemented, "test run execution is not configured")
	}
	runID := strings.TrimSpace(req.GetRunId())
	if runID == "" {
		return nil, status.Error(codes.InvalidArgument, "run_id is required")
	}
	if s.executor.Cancel(runID) {
		return &orchestratorpb.CancelRunResponse{
			Cancelled: true,
			Message:   "cancellation requested",
		}, nil
	}
	return &orchestratorpb.CancelRunResponse{
		Cancelled: false,
		Message:   "run is not active",
	}, nil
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
