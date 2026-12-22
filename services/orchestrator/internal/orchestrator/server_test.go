package orchestrator

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/moby/moby/api/types/container"
	"github.com/moby/moby/client"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"github.com/crucible/crucible/services/orchestrator/gen/orchestratorpb"
)

type fakeDocker struct {
	info             client.SystemInfoResult
	list             client.ContainerListResult
	infoErr, listErr error
}

func (d *fakeDocker) Info(ctx context.Context, _ client.InfoOptions) (client.SystemInfoResult, error) {
	if err := ctx.Err(); err != nil {
		return client.SystemInfoResult{}, err
	}
	return d.info, d.infoErr
}

func (d *fakeDocker) ContainerList(ctx context.Context, _ client.ContainerListOptions) (client.ContainerListResult, error) {
	if err := ctx.Err(); err != nil {
		return client.ContainerListResult{}, err
	}
	return d.list, d.listErr
}

func TestCheckEngineHealth(t *testing.T) {
	healthy := &fakeDocker{}
	healthy.info.Info.ServerVersion = "26.1"
	healthy.list.Items = make([]container.Summary, 2)
	for _, tc := range []struct {
		name    string
		docker  *fakeDocker
		ctx     context.Context
		ok      bool
		message string
	}{
		{"healthy", healthy, context.Background(), true, ""},
		{"info unavailable", &fakeDocker{infoErr: errors.New("daemon unavailable")}, context.Background(), false, "daemon unavailable"},
		{"list unavailable", &fakeDocker{listErr: errors.New("list failed")}, context.Background(), false, "list failed"},
		{"canceled", healthy, canceledContext(), false, "context canceled"},
		{"expired", healthy, expiredContext(), false, "context deadline exceeded"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			resp, err := New(context.Background(), tc.docker, "test").CheckEngineHealth(tc.ctx, &orchestratorpb.HealthRequest{})
			if err != nil || resp.GetHealthy() != tc.ok || resp.GetErrorMessage() != tc.message || resp.GetOrchestratorVersion() != "test" {
				t.Fatalf("response = %v, error = %v", resp, err)
			}
			if tc.ok && (resp.GetDockerVersion() != "26.1" || resp.GetRunningContainers() != 2) {
				t.Fatalf("unexpected engine data: %v", resp)
			}
		})
	}
}

func canceledContext() context.Context {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	return ctx
}

func expiredContext() context.Context {
	ctx, cancel := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	cancel()
	return ctx
}

type pulseStream struct {
	grpc.ServerStream
	ctx    context.Context
	events chan *orchestratorpb.PulseEvent
}

func (s *pulseStream) Context() context.Context { return s.ctx }
func (s *pulseStream) Send(event *orchestratorpb.PulseEvent) error {
	s.events <- event
	return nil
}

func TestStreamEnginePulse(t *testing.T) {
	for _, mode := range []string{"periodic", "client canceled", "shutdown"} {
		t.Run(mode, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			shutdown, stop := context.WithCancel(context.Background())
			defer stop()
			docker := &fakeDocker{}
			docker.list.Items = make([]container.Summary, 3)
			stream := &pulseStream{ctx: ctx, events: make(chan *orchestratorpb.PulseEvent, 2)}
			done := make(chan error, 1)
			go func() {
				done <- New(shutdown, docker, "test").StreamEnginePulse(&orchestratorpb.PulseRequest{}, stream)
			}()
			readEvent := func() {
				t.Helper()
				select {
				case event := <-stream.events:
					if event.GetActiveContainers() != 3 {
						t.Fatalf("event = %v", event)
					}
					if _, err := time.Parse(time.RFC3339, event.GetTimestamp()); err != nil {
						t.Fatal(err)
					}
				case <-time.After(5 * time.Second):
					t.Fatal("pulse timed out")
				}
			}
			readEvent()
			want := codes.Canceled
			switch mode {
			case "periodic":
				readEvent()
				cancel()
			case "client canceled":
				cancel()
			case "shutdown":
				want = codes.Unavailable
				stop()
			}
			select {
			case err := <-done:
				if status.Code(err) != want {
					t.Fatalf("code = %v, want %v: %v", status.Code(err), want, err)
				}
			case <-time.After(time.Second):
				t.Fatal("stream did not terminate")
			}
		})
	}
}

func TestStreamDockerErrors(t *testing.T) {
	for _, tc := range []struct {
		err  error
		code codes.Code
	}{
		{errors.New("daemon unavailable"), codes.Unavailable},
		{context.Canceled, codes.Canceled},
		{context.DeadlineExceeded, codes.DeadlineExceeded},
	} {
		stream := &pulseStream{ctx: context.Background(), events: make(chan *orchestratorpb.PulseEvent, 1)}
		err := New(context.Background(), &fakeDocker{listErr: tc.err}, "test").StreamEnginePulse(&orchestratorpb.PulseRequest{}, stream)
		if status.Code(err) != tc.code {
			t.Fatalf("error = %v, want %v", err, tc.code)
		}
	}
}

type blockingDocker struct {
	fakeDocker
	started chan struct{}
}

func (d *blockingDocker) ContainerList(ctx context.Context, _ client.ContainerListOptions) (client.ContainerListResult, error) {
	close(d.started)
	<-ctx.Done()
	return client.ContainerListResult{}, ctx.Err()
}

func TestShutdownCancelsDockerCall(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	docker := &blockingDocker{started: make(chan struct{})}
	stream := &pulseStream{ctx: context.Background(), events: make(chan *orchestratorpb.PulseEvent, 1)}
	done := make(chan error, 1)
	go func() {
		done <- New(ctx, docker, "test").StreamEnginePulse(&orchestratorpb.PulseRequest{}, stream)
	}()
	select {
	case <-docker.started:
	case <-time.After(time.Second):
		t.Fatal("Docker call did not start")
	}
	cancel()
	select {
	case err := <-done:
		if status.Code(err) != codes.Unavailable {
			t.Fatalf("error = %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("Docker call did not stop")
	}
}
