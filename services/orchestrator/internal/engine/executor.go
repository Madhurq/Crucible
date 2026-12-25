package engine

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"path"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/containerd/errdefs"
	"github.com/moby/moby/api/pkg/stdcopy"
	"github.com/moby/moby/api/types/container"
	"github.com/moby/moby/api/types/network"
	"github.com/moby/moby/client"
)

const (
	DefaultNetwork = "crucible-net"

	containerRemoveTimeout = 10 * time.Second
	containerKillTimeout   = 5 * time.Second
	logsDrainTimeout       = 5 * time.Second
	defaultRunTimeout      = 60 * time.Second

	defaultMemory   = 256 << 20
	defaultNanoCPUs = 500_000_000
	defaultPids     = 128

	managedLabel       = "crucible.managed"
	runIDLabel         = "crucible.run_id"
	engineLabel        = "crucible.engine"
	summaryLogMaxBytes = 16 * 1024
)

var (
	errUserCancelled = errors.New("run cancelled by user")
	errShutdown      = errors.New("orchestrator shutting down")
	errRunTimeout    = errors.New("run timed out")
)

// DockerAPI is the subset of the Moby client used by the shared Executor.
type DockerAPI interface {
	ImageInspect(ctx context.Context, imageID string, inspectOpts ...client.ImageInspectOption) (client.ImageInspectResult, error)
	ImagePull(ctx context.Context, refStr string, options client.ImagePullOptions) (client.ImagePullResponse, error)
	ContainerCreate(ctx context.Context, options client.ContainerCreateOptions) (client.ContainerCreateResult, error)
	CopyToContainer(ctx context.Context, containerID string, options client.CopyToContainerOptions) (client.CopyToContainerResult, error)
	ContainerStart(ctx context.Context, containerID string, options client.ContainerStartOptions) (client.ContainerStartResult, error)
	ContainerLogs(ctx context.Context, containerID string, options client.ContainerLogsOptions) (client.ContainerLogsResult, error)
	ContainerWait(ctx context.Context, containerID string, options client.ContainerWaitOptions) client.ContainerWaitResult
	ContainerKill(ctx context.Context, containerID string, options client.ContainerKillOptions) (client.ContainerKillResult, error)
	ContainerRemove(ctx context.Context, containerID string, options client.ContainerRemoveOptions) (client.ContainerRemoveResult, error)
	ContainerList(ctx context.Context, options client.ContainerListOptions) (client.ContainerListResult, error)
}

type activeRun struct {
	cancel context.CancelFunc
}

// Executor pulls images, creates isolated runner containers, injects generated
// files, streams logs, enforces cancellation/timeouts/shutdown, parses
// summaries and always removes created containers.
type Executor struct {
	docker      DockerAPI
	registry    *Registry
	network     string
	shutdownCtx context.Context

	activeMu sync.Mutex
	active   map[string]*activeRun
}

func NewExecutor(docker DockerAPI, registry *Registry, network string, shutdownCtx context.Context) *Executor {
	if registry == nil {
		registry = NewRegistry()
	}
	network = strings.TrimSpace(network)
	if network == "" {
		network = DefaultNetwork
	}
	if shutdownCtx == nil {
		shutdownCtx = context.Background()
	}
	return &Executor{
		docker:      docker,
		registry:    registry,
		network:     network,
		shutdownCtx: shutdownCtx,
		active:      make(map[string]*activeRun),
	}
}

// Cancel requests cancellation of an active run by run ID. It reports whether
// a matching active run existed.
func (e *Executor) Cancel(runID string) bool {
	e.activeMu.Lock()
	run, ok := e.active[runID]
	e.activeMu.Unlock()
	if !ok {
		return false
	}
	run.cancel()
	return true
}

func (e *Executor) registerActive(runID string, run *activeRun) error {
	e.activeMu.Lock()
	defer e.activeMu.Unlock()
	if _, exists := e.active[runID]; exists {
		return &RequestError{Message: fmt.Sprintf("run %q is already active", runID), Conflict: true}
	}
	e.active[runID] = run
	return nil
}

func (e *Executor) unregisterActive(runID string, run *activeRun) {
	e.activeMu.Lock()
	defer e.activeMu.Unlock()
	if e.active[runID] == run {
		delete(e.active, runID)
	}
}

// Run executes one test run and emits normalized events through emit. Request
// validation errors are returned before any event is emitted. Engine failures,
// timeouts and cancellations are reported in a terminal event and return nil.
func (e *Executor) Run(ctx context.Context, req Request, emit func(Event) error) error {
	if ctx == nil {
		ctx = context.Background()
	}
	req.RunID = strings.TrimSpace(req.RunID)
	if req.RunID == "" {
		return &RequestError{Message: "run_id is required"}
	}
	req.TestType = strings.ToUpper(strings.TrimSpace(req.TestType))
	if req.TestType == "" {
		return &RequestError{Message: "test_type is required"}
	}
	engine, ok := e.registry.Get(req.Engine)
	if !ok {
		return &RequestError{Message: fmt.Sprintf("unknown engine %q", req.Engine)}
	}
	req.Engine = engine.Name()
	spec, err := engine.BuildSpec(req)
	if err != nil {
		return &RequestError{Message: err.Error()}
	}
	if err := normalizeSpec(&spec, engine); err != nil {
		return &RequestError{Message: err.Error()}
	}
	archive, err := buildInjectionTar(spec.Files)
	if err != nil {
		return &RequestError{Message: err.Error()}
	}

	runCtx, cancelCause := context.WithCancelCause(ctx)
	defer cancelCause(nil)
	stopShutdown := context.AfterFunc(e.shutdownCtx, func() { cancelCause(errShutdown) })
	defer stopShutdown()
	if e.shutdownCtx.Err() != nil {
		cancelCause(errShutdown)
	}
	timeoutCtx, cancelTimeout := context.WithTimeoutCause(runCtx, spec.Timeout, errRunTimeout)
	defer cancelTimeout()

	active := &activeRun{cancel: func() { cancelCause(errUserCancelled) }}
	if err := e.registerActive(req.RunID, active); err != nil {
		return err
	}
	defer e.unregisterActive(req.RunID, active)

	var emitMu sync.Mutex
	var emitErr error
	send := func(event Event) error {
		emitMu.Lock()
		defer emitMu.Unlock()
		if emitErr != nil {
			return emitErr
		}
		if event.Timestamp.IsZero() {
			event.Timestamp = time.Now().UTC()
		}
		if emit == nil {
			return nil
		}
		if err := emit(event); err != nil {
			emitErr = err
			cancelCause(err)
			return err
		}
		return nil
	}
	emitLog := func(stage, line string) {
		if line == "" {
			return
		}
		line = truncateLogLine(line)
		_ = send(Event{Stage: stage, LogLine: line})
	}

	var (
		containerID string
		removeOnce  sync.Once
	)
	cleanup := func() {
		removeOnce.Do(func() {
			if containerID == "" {
				return
			}
			emitLog(StageTeardown, fmt.Sprintf("removing container %s", containerID))
			removeCtx, cancel := context.WithTimeout(context.Background(), containerRemoveTimeout)
			defer cancel()
			_, removeErr := e.docker.ContainerRemove(removeCtx, containerID, client.ContainerRemoveOptions{
				Force:         true,
				RemoveVolumes: true,
			})
			if removeErr != nil && !errdefs.IsNotFound(removeErr) {
				emitLog(StageTeardown, fmt.Sprintf("remove container: %v", removeErr))
			}
		})
	}
	defer cleanup()

	finish := func(stage, summaryJSON, errorMessage string) error {
		cleanup()
		if emitErr != nil {
			return emitErr
		}
		if err := send(Event{Stage: stage, SummaryJSON: summaryJSON, ErrorMessage: errorMessage}); err != nil {
			return err
		}
		return nil
	}
	fail := func(err error) error {
		return finish(StageFailed, "", err.Error())
	}
	interrupt := func() error {
		cause := context.Cause(timeoutCtx)
		if cause == nil {
			cause = timeoutCtx.Err()
		}
		if cause == nil {
			cause = context.Canceled
		}
		stage := StageCancelled
		message := cause.Error()
		switch {
		case errors.Is(cause, errUserCancelled):
			stage, message = StageCancelled, "run cancelled"
		case errors.Is(cause, errShutdown):
			stage, message = StageCancelled, "orchestrator shutting down"
		case errors.Is(cause, errRunTimeout):
			stage, message = StageFailed, fmt.Sprintf("run timed out after %s", spec.Timeout)
		}
		return finish(stage, "", message)
	}
	interruptedError := func(operation string, err error) error {
		if timeoutCtx.Err() != nil {
			return interrupt()
		}
		return fail(fmt.Errorf("%s: %w", operation, err))
	}

	emitLog(StageProvisioning, fmt.Sprintf("provisioning %s run %s", engine.Name(), req.RunID))
	if err := e.ensureImage(timeoutCtx, spec.Image, func(line string) { emitLog(StageProvisioning, line) }); err != nil {
		return interruptedError(fmt.Sprintf("ensure image %q", spec.Image), err)
	}
	if timeoutCtx.Err() != nil {
		return interrupt()
	}

	pidsLimit := spec.PidsLimit
	env := make([]string, 0, len(spec.Env))
	keys := make([]string, 0, len(spec.Env))
	for key := range spec.Env {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, key := range keys {
		env = append(env, key+"="+spec.Env[key])
	}
	labels := map[string]string{
		managedLabel: "true",
		runIDLabel:   req.RunID,
		engineLabel:  engine.Name(),
	}
	created, err := e.docker.ContainerCreate(timeoutCtx, client.ContainerCreateOptions{
		Name: containerName(req.RunID),
		Config: &container.Config{
			Image:  spec.Image,
			Cmd:    spec.Command,
			Env:    env,
			Labels: labels,
		},
		HostConfig: &container.HostConfig{
			NetworkMode: container.NetworkMode(e.network),
			CapDrop:     []string{"ALL"},
			SecurityOpt: []string{"no-new-privileges:true"},
			Resources: container.Resources{
				Memory:     spec.Memory,
				MemorySwap: spec.Memory,
				NanoCPUs:   spec.NanoCPUs,
				PidsLimit:  &pidsLimit,
			},
		},
		NetworkingConfig: &network.NetworkingConfig{
			EndpointsConfig: map[string]*network.EndpointSettings{
				e.network: {},
			},
		},
	})
	if err != nil {
		return interruptedError("create container", err)
	}
	if strings.TrimSpace(created.ID) == "" {
		return fail(fmt.Errorf("create container: Docker returned an empty container ID"))
	}
	containerID = created.ID
	emitLog(StageProvisioning, fmt.Sprintf("created container %s on network %s", containerID, e.network))

	if len(archive) > 0 {
		if _, err := e.docker.CopyToContainer(timeoutCtx, containerID, client.CopyToContainerOptions{
			DestinationPath: "/",
			Content:         bytes.NewReader(archive),
		}); err != nil {
			return interruptedError("inject files", err)
		}
	}
	if timeoutCtx.Err() != nil {
		return interrupt()
	}
	if _, err := e.docker.ContainerStart(timeoutCtx, containerID, client.ContainerStartOptions{}); err != nil {
		return interruptedError("start container", err)
	}
	emitLog(StageRunning, fmt.Sprintf("container %s started", containerID))

	logsStream, err := e.docker.ContainerLogs(timeoutCtx, containerID, client.ContainerLogsOptions{
		ShowStdout: true,
		ShowStderr: true,
		Follow:     true,
	})
	if err != nil {
		return interruptedError("open container logs", err)
	}
	var logsCloseOnce sync.Once
	closeLogs := func() {
		logsCloseOnce.Do(func() { _ = logsStream.Close() })
	}

	waitResult := e.docker.ContainerWait(timeoutCtx, containerID, client.ContainerWaitOptions{
		Condition: container.WaitConditionNotRunning,
	})

	stdoutRaw := &bytes.Buffer{}
	stderrRaw := &bytes.Buffer{}
	filter := &summaryBlockFilter{}
	stdoutSink := newLineSink(func(line string) {
		if spec.SuppressStdoutLogs || !filter.Allow(line) {
			return
		}
		emitLog(StageRunning, line)
	})
	stderrSink := newLineSink(func(line string) {
		if !filter.Allow(line) {
			return
		}
		emitLog(StageRunning, line)
	})
	logsDone := make(chan error, 1)
	go func() {
		_, copyErr := stdcopy.StdCopy(io.MultiWriter(stdoutRaw, stdoutSink), io.MultiWriter(stderrRaw, stderrSink), logsStream)
		stdoutSink.Flush()
		stderrSink.Flush()
		closeLogs()
		logsDone <- copyErr
	}()
	drainLogs := func() error {
		timer := time.NewTimer(logsDrainTimeout)
		defer timer.Stop()
		select {
		case copyErr := <-logsDone:
			return copyErr
		case <-timer.C:
			closeLogs()
		}
		select {
		case copyErr := <-logsDone:
			return copyErr
		case <-time.After(time.Second):
			return fmt.Errorf("timed out draining container logs")
		}
	}

	var (
		exitCode       int64
		waitErr        error
		interrupted    bool
		interruptCause error
	)
waitLoop:
	for {
		resultCh := waitResult.Result
		errorCh := waitResult.Error
		if resultCh == nil && errorCh == nil {
			waitErr = fmt.Errorf("wait stream closed without an exit status")
			break waitLoop
		}
		select {
		case result, ok := <-resultCh:
			if !ok {
				waitResult.Result = nil
				continue
			}
			if result.Error != nil && result.Error.Message != "" {
				waitErr = fmt.Errorf("container wait error: %s", result.Error.Message)
				break waitLoop
			}
			exitCode = result.StatusCode
			break waitLoop
		case err, ok := <-errorCh:
			if !ok {
				waitResult.Error = nil
				continue
			}
			if err == nil {
				continue
			}
			if timeoutCtx.Err() != nil {
				interrupted = true
				interruptCause = context.Cause(timeoutCtx)
				if interruptCause == nil {
					interruptCause = timeoutCtx.Err()
				}
				break waitLoop
			}
			waitErr = err
			break waitLoop
		case <-timeoutCtx.Done():
			interrupted = true
			interruptCause = context.Cause(timeoutCtx)
			if interruptCause == nil {
				interruptCause = timeoutCtx.Err()
			}
			break waitLoop
		}
	}

	if interrupted {
		_ = interruptCause // classification is derived from timeoutCtx's cause below.
		emitLog(StageRunning, "stopping container")
		killCtx, cancelKill := context.WithTimeout(context.Background(), containerKillTimeout)
		_, killErr := e.docker.ContainerKill(killCtx, containerID, client.ContainerKillOptions{})
		cancelKill()
		if killErr != nil && !errdefs.IsNotFound(killErr) {
			emitLog(StageTeardown, fmt.Sprintf("kill container: %v", killErr))
		}
		closeLogs()
		_ = drainLogs()
		return interrupt()
	}
	if waitErr != nil {
		closeLogs()
		_ = drainLogs()
		return fail(fmt.Errorf("wait for container: %w", waitErr))
	}

	logsErr := drainLogs()
	stdout := stdoutRaw.String()
	stderr := stderrRaw.String()
	summaryJSON, parseErr := engine.ParseSummary(exitCode, stdout, stderr)
	if parseErr == nil && exitCode == 0 && summaryPassed(summaryJSON) {
		return finish(StageCompleted, summaryJSON, "")
	}
	if parseErr != nil {
		message := fmt.Sprintf("%s exited with code %d: %v", engine.Name(), exitCode, parseErr)
		if logsErr != nil {
			message += fmt.Sprintf(" (log stream: %v)", logsErr)
		}
		return finish(StageFailed, "", message)
	}
	if exitCode != 0 {
		return finish(StageFailed, summaryJSON, fmt.Sprintf("%s exited with code %d", engine.Name(), exitCode))
	}
	return finish(StageFailed, summaryJSON, fmt.Sprintf("%s reported a failed test result", engine.Name()))
}

func (e *Executor) ensureImage(ctx context.Context, image string, logf func(string)) error {
	_, err := e.docker.ImageInspect(ctx, image)
	if err == nil {
		logf(fmt.Sprintf("image ready: %s", image))
		return nil
	}
	if !errdefs.IsNotFound(err) {
		return fmt.Errorf("inspect image: %w", err)
	}
	logf(fmt.Sprintf("pulling image: %s", image))
	pull, err := e.docker.ImagePull(ctx, image, client.ImagePullOptions{})
	if err != nil {
		return fmt.Errorf("pull image: %w", err)
	}
	defer pull.Close()
	if err := pull.Wait(ctx); err != nil {
		return fmt.Errorf("pull image: %w", err)
	}
	logf(fmt.Sprintf("image pulled: %s", image))
	return nil
}

// SweepOrphans force-removes all containers carrying crucible.managed=true,
// regardless of their state. It is intended to run once at orchestrator startup.
func (e *Executor) SweepOrphans(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	listCtx, cancel := context.WithTimeout(ctx, containerRemoveTimeout)
	defer cancel()
	filters := make(client.Filters).Add("label", managedLabel+"=true")
	result, err := e.docker.ContainerList(listCtx, client.ContainerListOptions{
		All:     true,
		Filters: filters,
	})
	if err != nil {
		return fmt.Errorf("list orphaned containers: %w", err)
	}
	var errs []error
	for _, item := range result.Items {
		removeCtx, cancelRemove := context.WithTimeout(context.Background(), containerRemoveTimeout)
		_, removeErr := e.docker.ContainerRemove(removeCtx, item.ID, client.ContainerRemoveOptions{
			Force:         true,
			RemoveVolumes: true,
		})
		cancelRemove()
		if removeErr != nil && !errdefs.IsNotFound(removeErr) {
			errs = append(errs, fmt.Errorf("remove orphaned container %s: %w", item.ID, removeErr))
			continue
		}
		slog.Info("removed orphaned runner container", "container", item.ID)
	}
	return errors.Join(errs...)
}

func normalizeSpec(spec *ContainerSpec, engine Engine) error {
	if strings.TrimSpace(spec.Image) == "" {
		spec.Image = engine.DefaultImage()
	}
	if strings.TrimSpace(spec.Image) == "" {
		return fmt.Errorf("engine %q returned an empty image", engine.Name())
	}
	if spec.Timeout <= 0 {
		spec.Timeout = defaultRunTimeout
	}
	if spec.Memory <= 0 {
		spec.Memory = defaultMemory
	}
	if spec.NanoCPUs <= 0 {
		spec.NanoCPUs = defaultNanoCPUs
	}
	if spec.PidsLimit <= 0 {
		spec.PidsLimit = defaultPids
	}
	if len(spec.Command) == 0 {
		return fmt.Errorf("engine %q returned an empty command", engine.Name())
	}
	return nil
}

func buildInjectionTar(files []File) ([]byte, error) {
	if len(files) == 0 {
		return nil, nil
	}
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	seenDirs := make(map[string]bool)
	seenFiles := make(map[string]bool)
	for _, file := range files {
		if file.Path == "" || !strings.HasPrefix(file.Path, "/") || strings.Contains(file.Path, "\\") {
			return nil, fmt.Errorf("injected file path %q must be an absolute slash path", file.Path)
		}
		if !utf8.ValidString(file.Path) {
			return nil, fmt.Errorf("injected file path %q is not valid UTF-8", file.Path)
		}
		rawSegments := strings.Split(strings.TrimPrefix(file.Path, "/"), "/")
		for _, segment := range rawSegments {
			if segment == "" || segment == "." || segment == ".." {
				return nil, fmt.Errorf("injected file path %q is invalid", file.Path)
			}
		}
		clean := path.Clean(file.Path)
		if clean == "/" || seenFiles[clean] {
			return nil, fmt.Errorf("injected file path %q is invalid or duplicated", file.Path)
		}
		seenFiles[clean] = true
		segments := strings.Split(strings.TrimPrefix(clean, "/"), "/")
		for i := 1; i < len(segments); i++ {
			dir := strings.Join(segments[:i], "/")
			if seenDirs[dir] {
				continue
			}
			if err := tw.WriteHeader(&tar.Header{
				Name:     dir + "/",
				Mode:     0o755,
				Typeflag: tar.TypeDir,
				ModTime:  time.Unix(0, 0).UTC(),
			}); err != nil {
				return nil, fmt.Errorf("build file archive: %w", err)
			}
			seenDirs[dir] = true
		}
		mode := file.Mode
		if mode == 0 {
			mode = 0o644
		}
		if err := tw.WriteHeader(&tar.Header{
			Name:     strings.TrimPrefix(clean, "/"),
			Mode:     mode,
			Size:     int64(len(file.Content)),
			Typeflag: tar.TypeReg,
			ModTime:  time.Unix(0, 0).UTC(),
		}); err != nil {
			return nil, fmt.Errorf("build file archive: %w", err)
		}
		if _, err := tw.Write(file.Content); err != nil {
			return nil, fmt.Errorf("build file archive: %w", err)
		}
	}
	if err := tw.Close(); err != nil {
		return nil, fmt.Errorf("build file archive: %w", err)
	}
	return buf.Bytes(), nil
}

func summaryPassed(summaryJSON string) bool {
	var summary struct {
		Passed *bool `json:"passed"`
	}
	if err := json.Unmarshal([]byte(summaryJSON), &summary); err != nil || summary.Passed == nil {
		return false
	}
	return *summary.Passed
}

func containerName(runID string) string {
	var b strings.Builder
	b.WriteString("crucible-run-")
	for _, r := range runID {
		isAllowed := (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '.' || r == '-'
		if isAllowed {
			b.WriteRune(r)
		} else {
			b.WriteByte('-')
		}
	}
	name := b.String()
	if len(name) > 63 {
		name = name[:63]
	}
	return name
}

func truncateLogLine(line string) string {
	if len(line) <= summaryLogMaxBytes {
		return line
	}
	return line[:summaryLogMaxBytes] + "...[truncated]"
}

type lineSink struct {
	mu     sync.Mutex
	buffer []byte
	onLine func(string)
}

func newLineSink(onLine func(string)) *lineSink {
	return &lineSink{onLine: onLine}
}

func (s *lineSink) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.buffer = append(s.buffer, p...)
	for {
		index := bytes.IndexByte(s.buffer, '\n')
		if index < 0 {
			break
		}
		line := strings.TrimSuffix(string(s.buffer[:index]), "\r")
		s.buffer = s.buffer[index+1:]
		if s.onLine != nil {
			s.onLine(line)
		}
	}
	return len(p), nil
}

func (s *lineSink) Flush() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.buffer) == 0 {
		return
	}
	line := strings.TrimSuffix(string(s.buffer), "\r")
	s.buffer = nil
	if s.onLine != nil {
		s.onLine(line)
	}
}

type summaryBlockFilter struct {
	mu      sync.Mutex
	inBlock bool
}

func (f *summaryBlockFilter) Allow(line string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	hasStart := strings.Contains(line, k6SummaryStartMarker)
	hasEnd := strings.Contains(line, k6SummaryEndMarker)
	if f.inBlock {
		if hasEnd {
			f.inBlock = false
		}
		return false
	}
	if hasStart {
		f.inBlock = !hasEnd
		return false
	}
	if hasEnd {
		return false
	}
	return true
}
