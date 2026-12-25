// Package engine contains the pluggable test-engine registry and the shared
// container executor used by the orchestrator.
package engine

import (
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"sort"
	"strings"
	"time"
)

const (
	TestTypeSmoke  = "SMOKE"
	TestTypeLoad   = "LOAD"
	TestTypeStress = "STRESS"
	TestTypeSpike  = "SPIKE"
	TestTypeSoak   = "SOAK"

	StageProvisioning = "PROVISIONING"
	StageRunning      = "RUNNING"
	StageTeardown     = "TEARDOWN"
	StageCompleted    = "COMPLETED"
	StageFailed       = "FAILED"
	StageCancelled    = "CANCELLED"

	HurlEngineName = "hurl"
	K6EngineName   = "k6"
)

// Request is the normalized test-run request passed to an Engine and the
// shared Executor.
type Request struct {
	RunID      string
	TestType   string
	Engine     string
	TargetURL  string
	ConfigJSON string
}

// File is a deterministic file injected into a runner container before start.
type File struct {
	Path    string
	Content []byte
	Mode    int64
}

// ContainerSpec is everything an Engine needs the Executor to run.
type ContainerSpec struct {
	Image              string
	Command            []string
	Env                map[string]string
	Files              []File
	Memory             int64
	NanoCPUs           int64
	PidsLimit          int64
	Timeout            time.Duration
	SuppressStdoutLogs bool
}

// Event is a normalized run event emitted by the Executor. Timestamp is filled
// in by the Executor when zero.
type Event struct {
	Stage        string
	LogLine      string
	SummaryJSON  string
	ErrorMessage string
	Timestamp    time.Time
}

// Engine is implemented by each test tool (hurl, k6, ...).
type Engine interface {
	Name() string
	DefaultImage() string
	SupportedTypes() []string
	BuildSpec(req Request) (ContainerSpec, error)
	ParseSummary(exitCode int64, stdout, stderr string) (string, error)
}

// RequestError marks a caller/request validation problem. The gRPC layer maps
// it to INVALID_ARGUMENT (or ALREADY_EXISTS when Conflict is true).
type RequestError struct {
	Message  string
	Conflict bool
	Err      error
}

func (e *RequestError) Error() string {
	if e.Err != nil {
		return fmt.Sprintf("%s: %v", e.Message, e.Err)
	}
	return e.Message
}

func (e *RequestError) Unwrap() error { return e.Err }

// Registry is a thread-safe-by-construction catalog of available engines.
type Registry struct {
	engines map[string]Engine
}

// NewRegistry creates a registry containing the built-in hurl and k6 engines.
func NewRegistry() *Registry {
	r := &Registry{engines: make(map[string]Engine)}
	_ = r.Register(NewHurlEngine())
	_ = r.Register(NewK6Engine())
	return r
}

// Register adds an engine under its lower-cased name. It rejects empty names,
// duplicates and engines without supported test types.
func (r *Registry) Register(engine Engine) error {
	if engine == nil {
		return fmt.Errorf("engine is nil")
	}
	name := strings.ToLower(strings.TrimSpace(engine.Name()))
	if name == "" {
		return fmt.Errorf("engine name is empty")
	}
	if len(engine.SupportedTypes()) == 0 {
		return fmt.Errorf("engine %q does not support any test types", name)
	}
	if _, exists := r.engines[name]; exists {
		return fmt.Errorf("engine %q is already registered", name)
	}
	r.engines[name] = engine
	return nil
}

// Get looks up an engine by case-insensitive name.
func (r *Registry) Get(name string) (Engine, bool) {
	engine, ok := r.engines[strings.ToLower(strings.TrimSpace(name))]
	return engine, ok
}

// List returns engines sorted by name.
func (r *Registry) List() []Engine {
	names := make([]string, 0, len(r.engines))
	for name := range r.engines {
		names = append(names, name)
	}
	sort.Strings(names)
	engines := make([]Engine, 0, len(names))
	for _, name := range names {
		engines = append(engines, r.engines[name])
	}
	return engines
}

func supportsType(engine Engine, testType string) bool {
	for _, supported := range engine.SupportedTypes() {
		if supported == testType {
			return true
		}
	}
	return false
}

func validateTargetURL(raw string) (*url.URL, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, fmt.Errorf("target_url is required")
	}
	if strings.ContainsAny(raw, "\r\n\t\x00") {
		return nil, fmt.Errorf("target_url contains control characters")
	}
	parsed, err := url.Parse(raw)
	if err != nil {
		return nil, fmt.Errorf("target_url is invalid: %w", err)
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return nil, fmt.Errorf("target_url scheme must be http or https")
	}
	if parsed.Host == "" {
		return nil, fmt.Errorf("target_url host is required")
	}
	return parsed, nil
}

func decodeConfig(configJSON string, target any) error {
	if strings.TrimSpace(configJSON) == "" {
		return fmt.Errorf("config_json is required")
	}
	decoder := json.NewDecoder(strings.NewReader(configJSON))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return fmt.Errorf("decode config_json: %w", err)
	}
	var trailing any
	if err := decoder.Decode(&trailing); err != io.EOF {
		if err == nil {
			return fmt.Errorf("decode config_json: unexpected trailing data")
		}
		return fmt.Errorf("decode config_json: %w", err)
	}
	return nil
}
