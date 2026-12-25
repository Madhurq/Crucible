package engine

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"iter"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/containerd/errdefs"
	"github.com/moby/moby/api/types/container"
	"github.com/moby/moby/api/types/jsonstream"
	"github.com/moby/moby/client"
)

type copiedArchive struct {
	containerID string
	destination string
	data        []byte
}

type fakeDocker struct {
	mu sync.Mutex

	imageMissing    bool
	imageInspectErr error
	imageInspects   int

	pullErr   error
	pullCalls int
	lastPull  *fakePullResponse

	createID   string
	createErr  error
	createOpts []client.ContainerCreateOptions

	copyErr error
	copied  []copiedArchive

	startErr error
	starts   int

	logsFn func(context.Context, string) (client.ContainerLogsResult, error)

	waitFn func(context.Context, string) client.ContainerWaitResult

	killErr error
	kills   int

	removeErr       error
	removeCtxErrs   []error
	removeDeadlines []bool
	removes         []string
	removeOpts      []client.ContainerRemoveOptions

	listErr  error
	listOpts []client.ContainerListOptions
	list     client.ContainerListResult
}

func (f *fakeDocker) ImageInspect(ctx context.Context, _ string, _ ...client.ImageInspectOption) (client.ImageInspectResult, error) {
	if err := ctx.Err(); err != nil {
		return client.ImageInspectResult{}, err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.imageInspects++
	if f.imageMissing {
		return client.ImageInspectResult{}, errdefs.ErrNotFound
	}
	if f.imageInspectErr != nil {
		return client.ImageInspectResult{}, f.imageInspectErr
	}
	return client.ImageInspectResult{}, nil
}

func (f *fakeDocker) ImagePull(ctx context.Context, _ string, _ client.ImagePullOptions) (client.ImagePullResponse, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.pullCalls++
	if f.pullErr != nil {
		return nil, f.pullErr
	}
	f.lastPull = &fakePullResponse{}
	return f.lastPull, nil
}

func (f *fakeDocker) ContainerCreate(ctx context.Context, options client.ContainerCreateOptions) (client.ContainerCreateResult, error) {
	if err := ctx.Err(); err != nil {
		return client.ContainerCreateResult{}, err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.createOpts = append(f.createOpts, options)
	if f.createErr != nil {
		return client.ContainerCreateResult{}, f.createErr
	}
	id := f.createID
	if id == "" {
		id = "container-123"
	}
	return client.ContainerCreateResult{ID: id}, nil
}

func (f *fakeDocker) CopyToContainer(ctx context.Context, containerID string, options client.CopyToContainerOptions) (client.CopyToContainerResult, error) {
	if err := ctx.Err(); err != nil {
		return client.CopyToContainerResult{}, err
	}
	data, err := io.ReadAll(options.Content)
	if err != nil {
		return client.CopyToContainerResult{}, err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.copied = append(f.copied, copiedArchive{containerID: containerID, destination: options.DestinationPath, data: data})
	if f.copyErr != nil {
		return client.CopyToContainerResult{}, f.copyErr
	}
	return client.CopyToContainerResult{}, nil
}

func (f *fakeDocker) ContainerStart(ctx context.Context, _ string, _ client.ContainerStartOptions) (client.ContainerStartResult, error) {
	if err := ctx.Err(); err != nil {
		return client.ContainerStartResult{}, err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.starts++
	return client.ContainerStartResult{}, f.startErr
}

func (f *fakeDocker) ContainerLogs(ctx context.Context, containerID string, _ client.ContainerLogsOptions) (client.ContainerLogsResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if f.logsFn != nil {
		return f.logsFn(ctx, containerID)
	}
	return io.NopCloser(strings.NewReader("")), nil
}

func (f *fakeDocker) ContainerWait(ctx context.Context, containerID string, _ client.ContainerWaitOptions) client.ContainerWaitResult {
	if f.waitFn != nil {
		return f.waitFn(ctx, containerID)
	}
	return immediateWait(0)
}

func (f *fakeDocker) ContainerKill(ctx context.Context, _ string, _ client.ContainerKillOptions) (client.ContainerKillResult, error) {
	if err := ctx.Err(); err != nil {
		return client.ContainerKillResult{}, err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.kills++
	return client.ContainerKillResult{}, f.killErr
}

func (f *fakeDocker) ContainerRemove(ctx context.Context, containerID string, options client.ContainerRemoveOptions) (client.ContainerRemoveResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.removes = append(f.removes, containerID)
	f.removeOpts = append(f.removeOpts, options)
	f.removeCtxErrs = append(f.removeCtxErrs, ctx.Err())
	_, hasDeadline := ctx.Deadline()
	f.removeDeadlines = append(f.removeDeadlines, hasDeadline)
	if ctx.Err() != nil {
		return client.ContainerRemoveResult{}, ctx.Err()
	}
	if f.removeErr != nil {
		return client.ContainerRemoveResult{}, f.removeErr
	}
	return client.ContainerRemoveResult{}, nil
}

func (f *fakeDocker) ContainerList(ctx context.Context, options client.ContainerListOptions) (client.ContainerListResult, error) {
	if err := ctx.Err(); err != nil {
		return client.ContainerListResult{}, err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.listOpts = append(f.listOpts, options)
	if f.listErr != nil {
		return client.ContainerListResult{}, f.listErr
	}
	return f.list, nil
}

type fakePullResponse struct {
	mu      sync.Mutex
	waited  bool
	waitErr error
}

func (p *fakePullResponse) Read([]byte) (int, error) { return 0, io.EOF }
func (p *fakePullResponse) Close() error             { return nil }
func (p *fakePullResponse) Wait(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.waited = true
	return p.waitErr
}
func (p *fakePullResponse) JSONMessages(context.Context) iter.Seq2[jsonstream.Message, error] {
	return nil
}

func immediateWait(code int64) client.ContainerWaitResult {
	result := make(chan container.WaitResponse, 1)
	result <- container.WaitResponse{StatusCode: code}
	return client.ContainerWaitResult{Result: result, Error: make(chan error, 1)}
}

func waitUntilCanceled(ctx context.Context, started chan<- struct{}) client.ContainerWaitResult {
	result := make(chan container.WaitResponse)
	errCh := make(chan error, 1)
	go func() {
		if started != nil {
			close(started)
		}
		<-ctx.Done()
		errCh <- ctx.Err()
	}()
	return client.ContainerWaitResult{Result: result, Error: errCh}
}

func muxFrame(stream byte, payload string) []byte {
	if payload == "" {
		return nil
	}
	frame := make([]byte, 8+len(payload))
	frame[0] = stream
	binary.BigEndian.PutUint32(frame[4:8], uint32(len(payload)))
	copy(frame[8:], payload)
	return frame
}

func multiplexedLogs(stdout, stderr string) io.ReadCloser {
	var buf bytes.Buffer
	buf.Write(muxFrame(1, stdout))
	buf.Write(muxFrame(2, stderr))
	return io.NopCloser(&buf)
}

func fixedLogs(stdout, stderr string) func(context.Context, string) (client.ContainerLogsResult, error) {
	return func(context.Context, string) (client.ContainerLogsResult, error) {
		return multiplexedLogs(stdout, stderr), nil
	}
}

func logLines(events []Event) []string {
	var lines []string
	for _, event := range events {
		if event.LogLine != "" {
			lines = append(lines, event.LogLine)
		}
	}
	return lines
}

func terminalEvent(t *testing.T, events []Event) Event {
	t.Helper()
	if len(events) == 0 {
		t.Fatal("no events emitted")
	}
	last := events[len(events)-1]
	if last.Stage != StageCompleted && last.Stage != StageFailed && last.Stage != StageCancelled {
		t.Fatalf("last event is not terminal: %+v", last)
	}
	return last
}

func assertEventsWellFormed(t *testing.T, events []Event) {
	t.Helper()
	if len(events) == 0 {
		t.Fatal("no events emitted")
	}
	if events[0].Stage != StageProvisioning {
		t.Fatalf("first event = %+v, want PROVISIONING", events[0])
	}
	for i, event := range events {
		if event.Timestamp.IsZero() || event.Timestamp.Location() != time.UTC {
			t.Fatalf("event %d has invalid timestamp: %+v", i, event)
		}
		stages := map[string]bool{StageProvisioning: true, StageRunning: true, StageTeardown: true, StageCompleted: true, StageFailed: true, StageCancelled: true}
		if !stages[event.Stage] {
			t.Fatalf("event %d has unknown stage: %+v", i, event)
		}
	}
}

func TestExecutorSuccessWithHurl(t *testing.T) {
	f := &fakeDocker{
		logsFn: fixedLogs(hurlSuccessOutput+"\n", "Executed files: 1\n"),
	}
	exec := NewExecutor(f, NewRegistry(), "", context.Background())
	var events []Event
	err := exec.Run(context.Background(), Request{
		RunID:      "run-smoke",
		TestType:   TestTypeSmoke,
		Engine:     "HURL",
		TargetURL:  "http://demo-api:8080",
		ConfigJSON: `{"checks":[{"path":"/health"}]}`,
	}, func(event Event) error {
		events = append(events, event)
		return nil
	})
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	assertEventsWellFormed(t, events)
	terminal := terminalEvent(t, events)
	if terminal.Stage != StageCompleted || terminal.ErrorMessage != "" || terminal.SummaryJSON == "" {
		t.Fatalf("terminal event = %+v", terminal)
	}
	var summary map[string]any
	if err := json.Unmarshal([]byte(terminal.SummaryJSON), &summary); err != nil {
		t.Fatalf("summary JSON: %v", err)
	}
	if summary["passed"] != true || summary["totalChecks"] != float64(2) {
		t.Fatalf("summary = %#v", summary)
	}
	seenTeardown := false
	for _, event := range events {
		if event.Stage == StageTeardown {
			seenTeardown = true
		}
	}
	if !seenTeardown {
		t.Fatalf("missing TEARDOWN event: %+v", events)
	}
	lines := strings.Join(logLines(events), "\n")
	if !strings.Contains(lines, "Executed files: 1") {
		t.Fatalf("stderr log line missing: %q", lines)
	}
	if strings.Contains(lines, `"filename"`) || strings.Contains(lines, `"entries"`) {
		t.Fatalf("suppressed hurl stdout JSON leaked into logs: %q", lines)
	}

	if f.imageInspects != 1 || f.pullCalls != 0 {
		t.Fatalf("image inspect/pull = %d/%d", f.imageInspects, f.pullCalls)
	}
	if len(f.createOpts) != 1 {
		t.Fatalf("create calls = %d", len(f.createOpts))
	}
	create := f.createOpts[0]
	if create.Name != "crucible-run-run-smoke" {
		t.Fatalf("container name = %q", create.Name)
	}
	if create.Config == nil || create.Config.Image != hurlImage {
		t.Fatalf("config = %+v", create.Config)
	}
	if create.Config.Labels[managedLabel] != "true" || create.Config.Labels[runIDLabel] != "run-smoke" || create.Config.Labels[engineLabel] != "hurl" {
		t.Fatalf("labels = %v", create.Config.Labels)
	}
	if len(create.Config.Labels) != 3 {
		t.Fatalf("unexpected labels = %v", create.Config.Labels)
	}
	if create.Config.User != "" {
		t.Fatalf("runner user override = %q", create.Config.User)
	}
	if !equalStrings(create.Config.Cmd, []string{"--test", "--no-color", "--json", "/tmp/test.hurl"}) {
		t.Fatalf("cmd = %v", create.Config.Cmd)
	}
	host := create.HostConfig
	if host == nil {
		t.Fatal("host config missing")
	}
	if host.NetworkMode != container.NetworkMode(DefaultNetwork) {
		t.Fatalf("network mode = %q", host.NetworkMode)
	}
	if host.Memory != 128<<20 || host.NanoCPUs != 500_000_000 || host.PidsLimit == nil || *host.PidsLimit != 128 {
		t.Fatalf("resources = %+v", host.Resources)
	}
	if len(host.Binds) != 0 || len(host.Mounts) != 0 {
		t.Fatalf("unexpected host mounts: binds=%v mounts=%v", host.Binds, host.Mounts)
	}
	if !equalStrings(host.CapDrop, []string{"ALL"}) || !equalStrings(host.SecurityOpt, []string{"no-new-privileges:true"}) {
		t.Fatalf("security config: capdrop=%v securityopt=%v", host.CapDrop, host.SecurityOpt)
	}
	if create.NetworkingConfig == nil || create.NetworkingConfig.EndpointsConfig[DefaultNetwork] == nil {
		t.Fatalf("networking config = %+v", create.NetworkingConfig)
	}
	if f.starts != 1 {
		t.Fatalf("starts = %d", f.starts)
	}
	if len(f.copied) != 1 || f.copied[0].containerID != "container-123" || f.copied[0].destination != "/" {
		t.Fatalf("copied = %+v", f.copied)
	}
	tr := tar.NewReader(bytes.NewReader(f.copied[0].data))
	foundScript := false
	for {
		header, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatalf("read injected tar: %v", err)
		}
		if header.Name != "tmp/test.hurl" {
			continue
		}
		foundScript = true
		if header.Mode != 0o644 {
			t.Fatalf("script mode = %o, want 0644", header.Mode)
		}
		content, err := io.ReadAll(tr)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(content), "GET http://demo-api:8080/health") {
			t.Fatalf("injected script = %q", content)
		}
	}
	if !foundScript {
		t.Fatal("injected tar did not contain tmp/test.hurl")
	}
	if len(f.removes) != 1 || f.removes[0] != "container-123" {
		t.Fatalf("removes = %v", f.removes)
	}
	if !f.removeOpts[0].Force || !f.removeOpts[0].RemoveVolumes {
		t.Fatalf("remove options = %+v", f.removeOpts[0])
	}
	if f.removeCtxErrs[0] != nil || !f.removeDeadlines[0] {
		t.Fatalf("remove context not fresh with deadline: err=%v deadline=%v", f.removeCtxErrs[0], f.removeDeadlines[0])
	}
}

func TestExecutorPullsMissingImageAndRunsK6(t *testing.T) {
	k6Output := strings.Join([]string{
		"INFO[0001] noise line source=console",
		"INFO[0001] __CRUCIBLE_SUMMARY_START__ source=console",
		`INFO[0001] {"passed":true,"totalRequests":1520,"requestsPerSecond":25.33,"errorRate":0.0012,"avgLatencyMs":12.34,"minLatencyMs":1.12,"p95LatencyMs":55.55,"p99LatencyMs":80.13,"maxLatencyMs":123.46} source=console`,
		"INFO[0001] __CRUCIBLE_SUMMARY_END__ source=console",
	}, "\n") + "\n"
	f := &fakeDocker{
		imageMissing: true,
		logsFn:       fixedLogs(k6Output, "WARN[0001] stderr noise\n"),
	}
	exec := NewExecutor(f, NewRegistry(), DefaultNetwork, context.Background())
	var events []Event
	err := exec.Run(context.Background(), Request{
		RunID:      "run-stress",
		TestType:   TestTypeStress,
		Engine:     K6EngineName,
		TargetURL:  "http://demo-api:8080/fast?ms=150",
		ConfigJSON: `{"maxVus":10,"durationSeconds":20}`,
	}, func(event Event) error {
		events = append(events, event)
		return nil
	})
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	assertEventsWellFormed(t, events)
	terminal := terminalEvent(t, events)
	if terminal.Stage != StageCompleted || terminal.SummaryJSON == "" {
		t.Fatalf("terminal = %+v", terminal)
	}
	var summary k6Summary
	if err := json.Unmarshal([]byte(terminal.SummaryJSON), &summary); err != nil {
		t.Fatalf("summary JSON: %v", err)
	}
	if !summary.Passed || summary.TotalRequests != 1520 || summary.P95LatencyMs != 55.55 {
		t.Fatalf("summary = %+v", summary)
	}
	if f.pullCalls != 1 {
		t.Fatalf("pull calls = %d", f.pullCalls)
	}
	if f.lastPull == nil || !f.lastPull.waited {
		t.Fatal("ImagePull response Wait was not called")
	}
	if len(f.createOpts) != 1 || f.createOpts[0].Config.Image != k6Image {
		t.Fatalf("create opts = %+v", f.createOpts)
	}
	lines := logLines(events)
	joined := strings.Join(lines, "\n")
	if !strings.Contains(joined, "pulling image: grafana/k6:2.4.0") || !strings.Contains(joined, "image pulled: grafana/k6:2.4.0") {
		t.Fatalf("pull logs missing: %q", joined)
	}
	if !strings.Contains(joined, "noise line") || !strings.Contains(joined, "stderr noise") {
		t.Fatalf("normal logs missing: %q", joined)
	}
	if strings.Contains(joined, k6SummaryStartMarker) || strings.Contains(joined, k6SummaryEndMarker) || strings.Contains(joined, "totalRequests") {
		t.Fatalf("summary block leaked into logs: %q", joined)
	}
	if len(f.removes) != 1 {
		t.Fatalf("removes = %v", f.removes)
	}
}

func TestExecutorFailureExitCodeRetainsSummaryAndCleansUp(t *testing.T) {
	failedOutput := `{"filename":"/tmp/test.hurl","entries":[{"index":1,"line":2,"calls":[{"request":{"method":"GET","url":"http://demo-api:8080/slow"},"response":{"status":500},"timings":{"total":2000}}],"asserts":[{"success":false,"message":"HTTP status code is not 200","line":5}],"time":3}],"success":false,"time":9,"cookies":[]}`
	f := &fakeDocker{
		logsFn: fixedLogs(failedOutput+"\n", "error: assert failed\n"),
		waitFn: func(context.Context, string) client.ContainerWaitResult { return immediateWait(4) },
	}
	exec := NewExecutor(f, NewRegistry(), "", context.Background())
	var events []Event
	err := exec.Run(context.Background(), Request{
		RunID:      "run-fail",
		TestType:   TestTypeSmoke,
		Engine:     HurlEngineName,
		TargetURL:  "http://demo-api:8080",
		ConfigJSON: `{"checks":[{"path":"/slow","expectedStatus":200}]}`,
	}, func(event Event) error {
		events = append(events, event)
		return nil
	})
	if err != nil {
		t.Fatalf("Run returned error for engine failure: %v", err)
	}
	terminal := terminalEvent(t, events)
	if terminal.Stage != StageFailed || !strings.Contains(terminal.ErrorMessage, "exited with code 4") {
		t.Fatalf("terminal = %+v", terminal)
	}
	if terminal.SummaryJSON == "" {
		t.Fatal("failed run summary was not retained")
	}
	var summary hurlSummary
	if err := json.Unmarshal([]byte(terminal.SummaryJSON), &summary); err != nil {
		t.Fatal(err)
	}
	if summary.Passed || summary.FailedChecks != 1 {
		t.Fatalf("summary = %+v", summary)
	}
	if len(f.removes) != 1 || f.removes[0] != "container-123" {
		t.Fatalf("removes = %v", f.removes)
	}
}

func TestExecutorCreateAndPullFailures(t *testing.T) {
	t.Run("create fails", func(t *testing.T) {
		f := &fakeDocker{createErr: errors.New("network not found")}
		exec := NewExecutor(f, NewRegistry(), "", context.Background())
		var events []Event
		err := exec.Run(context.Background(), Request{
			RunID: "run-create", TestType: TestTypeSmoke, Engine: HurlEngineName,
			TargetURL: "http://demo-api:8080", ConfigJSON: `{"checks":[{"path":"/health"}]}`,
		}, func(event Event) error { events = append(events, event); return nil })
		if err != nil {
			t.Fatalf("Run: %v", err)
		}
		terminal := terminalEvent(t, events)
		if terminal.Stage != StageFailed || !strings.Contains(terminal.ErrorMessage, "create container") {
			t.Fatalf("terminal = %+v", terminal)
		}
		if len(f.removes) != 0 {
			t.Fatalf("remove called without a created container: %v", f.removes)
		}
	})

	t.Run("pull fails", func(t *testing.T) {
		f := &fakeDocker{imageMissing: true, pullErr: errors.New("registry unavailable")}
		exec := NewExecutor(f, NewRegistry(), "", context.Background())
		var events []Event
		err := exec.Run(context.Background(), Request{
			RunID: "run-pull", TestType: TestTypeLoad, Engine: K6EngineName,
			TargetURL: "http://demo-api:8080", ConfigJSON: `{"vus":1,"durationSeconds":1}`,
		}, func(event Event) error { events = append(events, event); return nil })
		if err != nil {
			t.Fatalf("Run: %v", err)
		}
		terminal := terminalEvent(t, events)
		if terminal.Stage != StageFailed || !strings.Contains(terminal.ErrorMessage, "pull image: registry unavailable") {
			t.Fatalf("terminal = %+v", terminal)
		}
		if len(f.createOpts) != 0 {
			t.Fatal("container created after pull failure")
		}
	})

	t.Run("truncated wait error", func(t *testing.T) {
		f := &fakeDocker{
			logsFn: fixedLogs("", ""),
			waitFn: func(context.Context, string) client.ContainerWaitResult {
				errCh := make(chan error, 1)
				errCh <- errors.New("stream broken")
				return client.ContainerWaitResult{Result: make(chan container.WaitResponse), Error: errCh}
			},
		}
		exec := NewExecutor(f, NewRegistry(), "", context.Background())
		var events []Event
		err := exec.Run(context.Background(), Request{
			RunID: "run-wait", TestType: TestTypeSmoke, Engine: HurlEngineName,
			TargetURL: "http://demo-api:8080", ConfigJSON: `{"checks":[{"path":"/health"}]}`,
		}, func(event Event) error { events = append(events, event); return nil })
		if err != nil {
			t.Fatalf("Run: %v", err)
		}
		terminal := terminalEvent(t, events)
		if terminal.Stage != StageFailed || !strings.Contains(terminal.ErrorMessage, "wait for container") {
			t.Fatalf("terminal = %+v", terminal)
		}
		if len(f.removes) != 1 {
			t.Fatalf("removes = %v", f.removes)
		}
	})
}

func TestExecutorCancel(t *testing.T) {
	started := make(chan struct{})
	pr, pw := io.Pipe()
	defer pw.Close()
	f := &fakeDocker{
		logsFn: func(context.Context, string) (client.ContainerLogsResult, error) {
			return pr, nil
		},
		waitFn: func(ctx context.Context, _ string) client.ContainerWaitResult {
			return waitUntilCanceled(ctx, started)
		},
	}
	exec := NewExecutor(f, NewRegistry(), "", context.Background())
	var events []Event
	done := make(chan error, 1)
	go func() {
		done <- exec.Run(context.Background(), Request{
			RunID: "run-cancel", TestType: TestTypeSmoke, Engine: HurlEngineName,
			TargetURL: "http://demo-api:8080", ConfigJSON: `{"checks":[{"path":"/health"}]}`,
		}, func(event Event) error {
			events = append(events, event)
			return nil
		})
	}()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("wait did not start")
	}
	if !exec.Cancel("run-cancel") {
		t.Fatal("Cancel did not find active run")
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Run: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Run did not stop after cancel")
	}
	assertEventsWellFormed(t, events)
	terminal := terminalEvent(t, events)
	if terminal.Stage != StageCancelled || terminal.ErrorMessage != "run cancelled" {
		t.Fatalf("terminal = %+v", terminal)
	}
	if f.kills != 1 {
		t.Fatalf("kills = %d", f.kills)
	}
	if len(f.removes) != 1 || f.removeCtxErrs[0] != nil || !f.removeDeadlines[0] {
		t.Fatalf("remove context = err:%v deadline:%v removes:%v", f.removeCtxErrs, f.removeDeadlines, f.removes)
	}
	if strings.Contains(strings.Join(logLines(events), "\n"), "kill container:") {
		t.Fatalf("kill failed: %v", logLines(events))
	}
	if exec.Cancel("run-cancel") {
		t.Fatal("Cancel found run after completion")
	}
}

func TestExecutorTimeout(t *testing.T) {
	slow := &slowEngine{timeout: 40 * time.Millisecond}
	registry := NewRegistry()
	if err := registry.Register(slow); err != nil {
		t.Fatal(err)
	}
	started := make(chan struct{})
	f := &fakeDocker{
		logsFn: fixedLogs("", ""),
		waitFn: func(ctx context.Context, _ string) client.ContainerWaitResult {
			return waitUntilCanceled(ctx, started)
		},
	}
	exec := NewExecutor(f, registry, "", context.Background())
	var events []Event
	err := exec.Run(context.Background(), Request{
		RunID: "run-timeout", TestType: TestTypeSmoke, Engine: "slow",
		TargetURL: "http://demo-api:8080", ConfigJSON: `{}`,
	}, func(event Event) error {
		events = append(events, event)
		return nil
	})
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	select {
	case <-started:
	default:
		t.Fatal("wait was never started")
	}
	terminal := terminalEvent(t, events)
	if terminal.Stage != StageFailed || !strings.Contains(terminal.ErrorMessage, "timed out after 40ms") {
		t.Fatalf("terminal = %+v", terminal)
	}
	if f.kills != 1 || len(f.removes) != 1 {
		t.Fatalf("kills=%d removes=%v", f.kills, f.removes)
	}
	if f.removeCtxErrs[0] != nil {
		t.Fatalf("remove context canceled: %v", f.removeCtxErrs[0])
	}
}

func TestExecutorShutdownCancelsRun(t *testing.T) {
	started := make(chan struct{})
	f := &fakeDocker{
		logsFn: fixedLogs("", ""),
		waitFn: func(ctx context.Context, _ string) client.ContainerWaitResult {
			return waitUntilCanceled(ctx, started)
		},
	}
	shutdownCtx, shutdown := context.WithCancel(context.Background())
	defer shutdown()
	exec := NewExecutor(f, NewRegistry(), "", shutdownCtx)
	var events []Event
	done := make(chan error, 1)
	go func() {
		done <- exec.Run(context.Background(), Request{
			RunID: "run-shutdown", TestType: TestTypeSmoke, Engine: HurlEngineName,
			TargetURL: "http://demo-api:8080", ConfigJSON: `{"checks":[{"path":"/health"}]}`,
		}, func(event Event) error { events = append(events, event); return nil })
	}()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("wait did not start")
	}
	shutdown()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Run: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Run did not stop after shutdown")
	}
	terminal := terminalEvent(t, events)
	if terminal.Stage != StageCancelled || !strings.Contains(terminal.ErrorMessage, "shutting down") {
		t.Fatalf("terminal = %+v", terminal)
	}
	if len(f.removes) != 1 {
		t.Fatalf("removes = %v", f.removes)
	}
}

type slowEngine struct {
	timeout time.Duration
}

func (s *slowEngine) Name() string             { return "slow" }
func (s *slowEngine) DefaultImage() string     { return "example/slow:1" }
func (s *slowEngine) SupportedTypes() []string { return []string{TestTypeSmoke} }
func (s *slowEngine) BuildSpec(req Request) (ContainerSpec, error) {
	if !supportsType(s, req.TestType) {
		return ContainerSpec{}, fmt.Errorf("unsupported test type %q", req.TestType)
	}
	return ContainerSpec{
		Image:   s.DefaultImage(),
		Command: []string{"slow"},
		Timeout: s.timeout,
	}, nil
}
func (s *slowEngine) ParseSummary(int64, string, string) (string, error) {
	return `{"passed":true}`, nil
}

func TestExecutorPreRunValidation(t *testing.T) {
	tests := []struct {
		name string
		req  Request
	}{
		{"missing run id", Request{TestType: TestTypeSmoke, Engine: HurlEngineName, TargetURL: "http://demo-api:8080", ConfigJSON: `{"checks":[{"path":"/health"}]}`}},
		{"missing test type", Request{RunID: "r", Engine: HurlEngineName, TargetURL: "http://demo-api:8080", ConfigJSON: `{"checks":[{"path":"/health"}]}`}},
		{"unknown engine", Request{RunID: "r", TestType: TestTypeSmoke, Engine: "missing", TargetURL: "http://demo-api:8080", ConfigJSON: `{}`}},
		{"k6 smoke unsupported", Request{RunID: "r", TestType: TestTypeSmoke, Engine: K6EngineName, TargetURL: "http://demo-api:8080", ConfigJSON: `{"vus":1,"durationSeconds":1}`}},
		{"invalid hurl config", Request{RunID: "r", TestType: TestTypeSmoke, Engine: HurlEngineName, TargetURL: "http://demo-api:8080", ConfigJSON: `{"checks":[]}`}},
		{"missing config", Request{RunID: "r", TestType: TestTypeLoad, Engine: K6EngineName, TargetURL: "http://demo-api:8080"}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			f := &fakeDocker{}
			exec := NewExecutor(f, NewRegistry(), "", context.Background())
			var events []Event
			err := exec.Run(context.Background(), tc.req, func(event Event) error {
				events = append(events, event)
				return nil
			})
			var requestErr *RequestError
			if !errors.As(err, &requestErr) {
				t.Fatalf("error = %v, want *RequestError", err)
			}
			if tc.name == "k6 smoke unsupported" && strings.Count(err.Error(), "does not support test type") != 1 {
				t.Fatalf("error = %q, want validation message once", err)
			}
			if len(events) != 0 {
				t.Fatalf("events emitted for invalid request: %+v", events)
			}
			if f.imageInspects != 0 || f.pullCalls != 0 || len(f.createOpts) != 0 {
				t.Fatalf("docker called for invalid request: %+v", f)
			}
		})
	}
}

func TestExecutorRejectsDuplicateActiveRun(t *testing.T) {
	started := make(chan struct{})
	f := &fakeDocker{
		logsFn: fixedLogs("", ""),
		waitFn: func(ctx context.Context, _ string) client.ContainerWaitResult {
			return waitUntilCanceled(ctx, started)
		},
	}
	exec := NewExecutor(f, NewRegistry(), "", context.Background())
	req := Request{
		RunID: "run-dup", TestType: TestTypeSmoke, Engine: HurlEngineName,
		TargetURL: "http://demo-api:8080", ConfigJSON: `{"checks":[{"path":"/health"}]}`,
	}
	done := make(chan error, 1)
	go func() {
		done <- exec.Run(context.Background(), req, func(Event) error { return nil })
	}()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("first run did not start")
	}
	err := exec.Run(context.Background(), req, func(Event) error { return nil })
	var requestErr *RequestError
	if !errors.As(err, &requestErr) || !requestErr.Conflict {
		t.Fatalf("duplicate error = %v, want conflict RequestError", err)
	}
	exec.Cancel("run-dup")
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("first Run: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("first run did not stop")
	}
}

func TestExecutorEmitErrorStopsRun(t *testing.T) {
	f := &fakeDocker{
		logsFn: fixedLogs("", ""),
		waitFn: func(ctx context.Context, _ string) client.ContainerWaitResult {
			return waitUntilCanceled(ctx, nil)
		},
	}
	exec := NewExecutor(f, NewRegistry(), "", context.Background())
	emitErr := errors.New("stream closed")
	err := exec.Run(context.Background(), Request{
		RunID: "run-emit", TestType: TestTypeSmoke, Engine: HurlEngineName,
		TargetURL: "http://demo-api:8080", ConfigJSON: `{"checks":[{"path":"/health"}]}`,
	}, func(event Event) error {
		if event.Stage == StageRunning && event.LogLine != "" {
			return emitErr
		}
		return nil
	})
	if !errors.Is(err, emitErr) {
		t.Fatalf("Run error = %v, want %v", err, emitErr)
	}
	if len(f.removes) != 1 {
		t.Fatalf("removes = %v", f.removes)
	}
}

func TestExecutorSweepOrphans(t *testing.T) {
	t.Run("removes managed containers", func(t *testing.T) {
		f := &fakeDocker{
			list: client.ContainerListResult{Items: []container.Summary{{ID: "orphan-1"}, {ID: "orphan-2"}}},
		}
		exec := NewExecutor(f, NewRegistry(), "", context.Background())
		if err := exec.SweepOrphans(context.Background()); err != nil {
			t.Fatalf("SweepOrphans: %v", err)
		}
		if len(f.listOpts) != 1 || !f.listOpts[0].All {
			t.Fatalf("list opts = %+v", f.listOpts)
		}
		if !f.listOpts[0].Filters["label"][managedLabel+"=true"] {
			t.Fatalf("list filters = %+v", f.listOpts[0].Filters)
		}
		if !equalStrings(f.removes, []string{"orphan-1", "orphan-2"}) {
			t.Fatalf("removes = %v", f.removes)
		}
		for i, opts := range f.removeOpts {
			if !opts.Force || !opts.RemoveVolumes {
				t.Fatalf("remove opts %d = %+v", i, opts)
			}
			if f.removeCtxErrs[i] != nil || !f.removeDeadlines[i] {
				t.Fatalf("sweep remove context %d: err=%v deadline=%v", i, f.removeCtxErrs[i], f.removeDeadlines[i])
			}
		}
	})

	t.Run("list error", func(t *testing.T) {
		f := &fakeDocker{listErr: errors.New("daemon unavailable")}
		exec := NewExecutor(f, NewRegistry(), "", context.Background())
		err := exec.SweepOrphans(context.Background())
		if err == nil || !strings.Contains(err.Error(), "list orphaned containers") {
			t.Fatalf("error = %v", err)
		}
	})

	t.Run("remove error joins", func(t *testing.T) {
		f := &fakeDocker{
			list:      client.ContainerListResult{Items: []container.Summary{{ID: "orphan-1"}, {ID: "orphan-2"}}},
			removeErr: errors.New("permission denied"),
		}
		exec := NewExecutor(f, NewRegistry(), "", context.Background())
		err := exec.SweepOrphans(context.Background())
		if err == nil || !strings.Contains(err.Error(), "orphan-1") || !strings.Contains(err.Error(), "orphan-2") {
			t.Fatalf("error = %v", err)
		}
	})

	t.Run("not found is ignored", func(t *testing.T) {
		f := &fakeDocker{
			list:      client.ContainerListResult{Items: []container.Summary{{ID: "orphan-1"}}},
			removeErr: errdefs.ErrNotFound,
		}
		exec := NewExecutor(f, NewRegistry(), "", context.Background())
		if err := exec.SweepOrphans(context.Background()); err != nil {
			t.Fatalf("SweepOrphans: %v", err)
		}
	})
}

func TestContainerName(t *testing.T) {
	got := containerName("run id/with*chars")
	if !strings.HasPrefix(got, "crucible-run-") || strings.ContainsAny(got, " /*") {
		t.Fatalf("containerName = %q", got)
	}
	long := containerName(strings.Repeat("a", 100))
	if len(long) > 63 {
		t.Fatalf("containerName length = %d", len(long))
	}
}
