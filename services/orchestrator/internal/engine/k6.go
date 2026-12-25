package engine

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"
)

const (
	k6Image                      = "grafana/k6:2.4.0"
	k6Script                     = "/tmp/script.js"
	k6SummaryStartMarker         = "__CRUCIBLE_SUMMARY_START__"
	k6SummaryEndMarker           = "__CRUCIBLE_SUMMARY_END__"
	k6DefaultRampFraction        = 10
	k6DefaultSpikeFraction       = 5
	k6MaxVUs                     = 500
	k6MaxDurationSeconds         = 3600
	k6PostRunGraceSeconds        = 30
	k6StageDurationLayoutSeconds = 4
)

// K6Engine generates deterministic k6 scripts for LOAD, STRESS, SPIKE and SOAK.
type K6Engine struct{}

func NewK6Engine() *K6Engine { return &K6Engine{} }

func (e *K6Engine) Name() string         { return K6EngineName }
func (e *K6Engine) DefaultImage() string { return k6Image }
func (e *K6Engine) SupportedTypes() []string {
	return []string{TestTypeLoad, TestTypeStress, TestTypeSpike, TestTypeSoak}
}

type k6Config struct {
	VUs             int `json:"vus,omitempty"`
	DurationSeconds int `json:"durationSeconds,omitempty"`
	MaxVUs          int `json:"maxVus,omitempty"`
	PeakVUs         int `json:"peakVus,omitempty"`
	BaselineVUs     int `json:"baselineVus,omitempty"`
	RampUpSeconds   int `json:"rampUpSeconds,omitempty"`
	RampDownSeconds int `json:"rampDownSeconds,omitempty"`
	SpikeSeconds    int `json:"spikeSeconds,omitempty"`
}

type k6Stage struct {
	DurationSeconds int
	Target          int
}

func (e *K6Engine) BuildSpec(req Request) (ContainerSpec, error) {
	if !supportsType(e, req.TestType) {
		return ContainerSpec{}, fmt.Errorf("engine %q does not support test type %q", e.Name(), req.TestType)
	}
	if _, err := validateTargetURL(req.TargetURL); err != nil {
		return ContainerSpec{}, fmt.Errorf("target_url: %w", err)
	}
	var cfg k6Config
	if err := decodeConfig(req.ConfigJSON, &cfg); err != nil {
		return ContainerSpec{}, err
	}
	stages, err := buildK6Stages(req.TestType, cfg)
	if err != nil {
		return ContainerSpec{}, err
	}
	totalSeconds := 0
	for _, stage := range stages {
		totalSeconds += stage.DurationSeconds
	}
	script := renderK6Script(req.TargetURL, stages)
	return ContainerSpec{
		Image:     e.DefaultImage(),
		Command:   []string{"run", "--no-color", k6Script},
		Env:       map[string]string{"K6_NO_USAGE_REPORT": "true"},
		Files:     []File{{Path: k6Script, Content: []byte(script), Mode: 0o644}},
		Memory:    512 << 20,
		NanoCPUs:  1_000_000_000,
		PidsLimit: 256,
		Timeout:   time.Duration(totalSeconds+k6PostRunGraceSeconds) * time.Second,
	}, nil
}

func buildK6Stages(testType string, cfg k6Config) ([]k6Stage, error) {
	if cfg.VUs < 0 || cfg.MaxVUs < 0 || cfg.PeakVUs < 0 || cfg.BaselineVUs < 0 ||
		cfg.RampUpSeconds < 0 || cfg.RampDownSeconds < 0 || cfg.SpikeSeconds < 0 {
		return nil, fmt.Errorf("k6 config values must not be negative")
	}
	if cfg.VUs > k6MaxVUs || cfg.MaxVUs > k6MaxVUs || cfg.PeakVUs > k6MaxVUs || cfg.BaselineVUs > k6MaxVUs {
		return nil, fmt.Errorf("k6 VU values must be at most %d", k6MaxVUs)
	}
	if cfg.DurationSeconds <= 0 || cfg.DurationSeconds > k6MaxDurationSeconds {
		return nil, fmt.Errorf("durationSeconds must be between 1 and %d", k6MaxDurationSeconds)
	}
	if cfg.RampUpSeconds > k6MaxDurationSeconds || cfg.RampDownSeconds > k6MaxDurationSeconds || cfg.SpikeSeconds > k6MaxDurationSeconds {
		return nil, fmt.Errorf("k6 ramp/spike seconds must be at most %d", k6MaxDurationSeconds)
	}

	switch testType {
	case TestTypeLoad:
		if cfg.VUs <= 0 {
			return nil, fmt.Errorf("vus must be between 1 and %d for LOAD", k6MaxVUs)
		}
		return []k6Stage{{DurationSeconds: cfg.DurationSeconds, Target: cfg.VUs}}, nil

	case TestTypeStress:
		if cfg.MaxVUs <= 0 {
			return nil, fmt.Errorf("maxVus must be between 1 and %d for STRESS", k6MaxVUs)
		}
		if cfg.DurationSeconds < k6StageDurationLayoutSeconds {
			return nil, fmt.Errorf("durationSeconds must be at least %d for STRESS", k6StageDurationLayoutSeconds)
		}
		durations := splitSeconds(cfg.DurationSeconds, k6StageDurationLayoutSeconds)
		low := maxInt(1, cfg.MaxVUs*25/100)
		mid := maxInt(1, cfg.MaxVUs*60/100)
		return []k6Stage{
			{DurationSeconds: durations[0], Target: low},
			{DurationSeconds: durations[1], Target: mid},
			{DurationSeconds: durations[2], Target: cfg.MaxVUs},
			{DurationSeconds: durations[3], Target: 0},
		}, nil

	case TestTypeSpike:
		if cfg.PeakVUs <= 0 {
			return nil, fmt.Errorf("peakVus must be between 1 and %d for SPIKE", k6MaxVUs)
		}
		if cfg.DurationSeconds < 3 {
			return nil, fmt.Errorf("durationSeconds must be at least 3 for SPIKE")
		}
		baseline := cfg.BaselineVUs
		if baseline == 0 {
			baseline = cfg.VUs
		}
		if baseline == 0 {
			baseline = 1
		}
		if baseline >= cfg.PeakVUs {
			return nil, fmt.Errorf("baseline VUs (%d) must be less than peakVus (%d)", baseline, cfg.PeakVUs)
		}
		spikeSeconds := cfg.SpikeSeconds
		if spikeSeconds == 0 {
			spikeSeconds = maxInt(1, cfg.DurationSeconds/k6DefaultSpikeFraction)
		}
		if spikeSeconds < 1 || spikeSeconds > cfg.DurationSeconds-2 {
			return nil, fmt.Errorf("spikeSeconds must be between 1 and durationSeconds-2 for SPIKE")
		}
		remaining := cfg.DurationSeconds - spikeSeconds
		baselineSeconds := remaining / 2
		recoverySeconds := remaining - baselineSeconds
		return []k6Stage{
			{DurationSeconds: baselineSeconds, Target: baseline},
			{DurationSeconds: spikeSeconds, Target: cfg.PeakVUs},
			{DurationSeconds: recoverySeconds, Target: baseline},
		}, nil

	case TestTypeSoak:
		if cfg.VUs <= 0 {
			return nil, fmt.Errorf("vus must be between 1 and %d for SOAK", k6MaxVUs)
		}
		rampUp := cfg.RampUpSeconds
		if rampUp == 0 {
			rampUp = maxInt(1, cfg.DurationSeconds/k6DefaultRampFraction)
		}
		rampDown := cfg.RampDownSeconds
		if rampDown == 0 {
			rampDown = maxInt(1, cfg.DurationSeconds/k6DefaultRampFraction)
		}
		return []k6Stage{
			{DurationSeconds: rampUp, Target: cfg.VUs},
			{DurationSeconds: cfg.DurationSeconds, Target: cfg.VUs},
			{DurationSeconds: rampDown, Target: 0},
		}, nil

	default:
		return nil, fmt.Errorf("engine %q does not support test type %q", K6EngineName, testType)
	}
}

func splitSeconds(total, parts int) []int {
	base := total / parts
	remainder := total % parts
	result := make([]int, parts)
	for i := range result {
		result[i] = base
		if i < remainder {
			result[i]++
		}
	}
	return result
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func renderK6Script(targetURL string, stages []k6Stage) string {
	var encodedTarget bytes.Buffer
	encoder := json.NewEncoder(&encodedTarget)
	encoder.SetEscapeHTML(false)
	_ = encoder.Encode(targetURL)
	targetLiteral := strings.TrimSuffix(encodedTarget.String(), "\n")
	var b strings.Builder
	b.WriteString("// Crucible k6 script generated deterministically by the k6 engine.\n")
	b.WriteString("import http from 'k6/http';\n")
	b.WriteString("import { check } from 'k6';\n\n")
	b.WriteString("export const options = {\n")
	b.WriteString("  stages: [\n")
	for _, stage := range stages {
		fmt.Fprintf(&b, "    { duration: '%ds', target: %d },\n", stage.DurationSeconds, stage.Target)
	}
	b.WriteString("  ],\n")
	b.WriteString("  thresholds: {\n")
	b.WriteString("    http_req_failed: ['rate<0.01'],\n")
	b.WriteString("    checks: ['rate>0.99'],\n")
	b.WriteString("  },\n")
	b.WriteString("  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)'],\n")
	b.WriteString("};\n\n")
	fmt.Fprintf(&b, "const TARGET_URL = %s;\n\n", targetLiteral)
	b.WriteString("export default function () {\n")
	b.WriteString("  const response = http.get(TARGET_URL);\n")
	b.WriteString("  check(response, {\n")
	b.WriteString("    'status is 200-399': (r) => r.status >= 200 && r.status < 400,\n")
	b.WriteString("  });\n")
	b.WriteString("}\n\n")
	b.WriteString("export function handleSummary(data) {\n")
	b.WriteString("  const metrics = data.metrics || {};\n")
	b.WriteString("  const metric = (name) => metrics[name] || { values: {} };\n")
	b.WriteString("  const failed = metric('http_req_failed');\n")
	b.WriteString("  const checks = metric('checks');\n")
	b.WriteString("  const requests = metric('http_reqs');\n")
	b.WriteString("  const duration = metric('http_req_duration');\n")
	b.WriteString("  const thresholdsPassed = (value) => {\n")
	b.WriteString("    if (!value.thresholds) return true;\n")
	b.WriteString("    return Object.values(value.thresholds).every((threshold) => threshold.ok !== false);\n")
	b.WriteString("  };\n")
	b.WriteString("  const round = (value, digits) => {\n")
	b.WriteString("    const number = Number(value);\n")
	b.WriteString("    if (!Number.isFinite(number)) return 0;\n")
	b.WriteString("    const factor = Math.pow(10, digits);\n")
	b.WriteString("    return Math.round(number * factor) / factor;\n")
	b.WriteString("  };\n")
	b.WriteString("  const errorRate = Number(failed.values.rate || 0);\n")
	b.WriteString("  const checkRate = Number(checks.values.rate ?? 1);\n")
	b.WriteString("  const summary = {\n")
	b.WriteString("    passed: thresholdsPassed(failed) && thresholdsPassed(checks) && errorRate <= 0.01 && checkRate >= 0.99,\n")
	b.WriteString("    totalRequests: Math.round(Number(requests.values.count || 0)),\n")
	b.WriteString("    requestsPerSecond: round(requests.values.rate || 0, 2),\n")
	b.WriteString("    errorRate: round(errorRate, 4),\n")
	b.WriteString("    avgLatencyMs: round(duration.values.avg || 0, 2),\n")
	b.WriteString("    minLatencyMs: round(duration.values.min || 0, 2),\n")
	b.WriteString("    p95LatencyMs: round(duration.values['p(95)'] || 0, 2),\n")
	b.WriteString("    p99LatencyMs: round(duration.values['p(99)'] || 0, 2),\n")
	b.WriteString("    maxLatencyMs: round(duration.values.max || 0, 2),\n")
	b.WriteString("  };\n")
	b.WriteString("  return {\n")
	fmt.Fprintf(&b, "    stdout: ['', '%s', JSON.stringify(summary), '%s', ''].join('\\n'),\n", k6SummaryStartMarker, k6SummaryEndMarker)
	b.WriteString("  };\n")
	b.WriteString("}\n")
	return b.String()
}

type k6SummaryWire struct {
	Passed            *bool   `json:"passed"`
	TotalRequests     float64 `json:"totalRequests"`
	RequestsPerSecond float64 `json:"requestsPerSecond"`
	ErrorRate         float64 `json:"errorRate"`
	AvgLatencyMs      float64 `json:"avgLatencyMs"`
	MinLatencyMs      float64 `json:"minLatencyMs"`
	P95LatencyMs      float64 `json:"p95LatencyMs"`
	P99LatencyMs      float64 `json:"p99LatencyMs"`
	MaxLatencyMs      float64 `json:"maxLatencyMs"`
}

type k6Summary struct {
	Passed            bool    `json:"passed"`
	TotalRequests     int64   `json:"totalRequests"`
	RequestsPerSecond float64 `json:"requestsPerSecond"`
	ErrorRate         float64 `json:"errorRate"`
	AvgLatencyMs      float64 `json:"avgLatencyMs"`
	MinLatencyMs      float64 `json:"minLatencyMs"`
	P95LatencyMs      float64 `json:"p95LatencyMs"`
	P99LatencyMs      float64 `json:"p99LatencyMs"`
	MaxLatencyMs      float64 `json:"maxLatencyMs"`
}

func (e *K6Engine) ParseSummary(exitCode int64, stdout, stderr string) (string, error) {
	summaryJSON, err := extractK6Summary(stdout, stderr)
	if err != nil {
		return "", fmt.Errorf("parse k6 summary (exit %d): %w", exitCode, err)
	}
	var wire k6SummaryWire
	if err := json.Unmarshal([]byte(summaryJSON), &wire); err != nil {
		return "", fmt.Errorf("parse k6 summary JSON (exit %d): %w", exitCode, err)
	}
	if wire.Passed == nil {
		return "", fmt.Errorf("parse k6 summary (exit %d): missing passed field", exitCode)
	}
	values := []float64{
		wire.TotalRequests,
		wire.RequestsPerSecond,
		wire.ErrorRate,
		wire.AvgLatencyMs,
		wire.MinLatencyMs,
		wire.P95LatencyMs,
		wire.P99LatencyMs,
		wire.MaxLatencyMs,
	}
	for _, value := range values {
		if math.IsNaN(value) || math.IsInf(value, 0) {
			return "", fmt.Errorf("parse k6 summary (exit %d): non-finite metric", exitCode)
		}
	}
	summary := k6Summary{
		Passed:            exitCode == 0 && *wire.Passed,
		TotalRequests:     int64(math.Round(wire.TotalRequests)),
		RequestsPerSecond: roundMetric(wire.RequestsPerSecond, 2),
		ErrorRate:         roundMetric(wire.ErrorRate, 4),
		AvgLatencyMs:      roundMetric(wire.AvgLatencyMs, 2),
		MinLatencyMs:      roundMetric(wire.MinLatencyMs, 2),
		P95LatencyMs:      roundMetric(wire.P95LatencyMs, 2),
		P99LatencyMs:      roundMetric(wire.P99LatencyMs, 2),
		MaxLatencyMs:      roundMetric(wire.MaxLatencyMs, 2),
	}
	encoded, err := json.Marshal(summary)
	if err != nil {
		return "", fmt.Errorf("encode k6 summary: %w", err)
	}
	return string(encoded), nil
}

func extractK6Summary(stdout, stderr string) (string, error) {
	for _, raw := range []string{stdout, stdout + "\n" + stderr, stderr} {
		for _, text := range []string{decodeK6LogMessages(raw), raw} {
			if start := strings.Index(text, k6SummaryStartMarker); start >= 0 {
				afterStart := text[start+len(k6SummaryStartMarker):]
				jsonStart := strings.Index(afterStart, "{")
				if jsonStart < 0 {
					continue
				}
				afterStart = afterStart[jsonStart:]
				endMarker := strings.Index(afterStart, k6SummaryEndMarker)
				if endMarker < 0 {
					continue
				}
				block := afterStart[:endMarker]
				jsonEnd := strings.LastIndex(block, "}")
				if jsonEnd < 0 {
					continue
				}
				return strings.TrimSpace(block[:jsonEnd+1]), nil
			}
		}
	}
	return "", fmt.Errorf("summary markers not found")
}

// decodeK6LogMessages unquotes logfmt msg="..." fields that contain summary
// markers. k6's console.log output is formatted by logrus when not attached to
// a TTY, which escapes quotes and newlines inside the msg field.
func decodeK6LogMessages(raw string) string {
	if !strings.Contains(raw, `msg="`) {
		return raw
	}
	lines := strings.Split(raw, "\n")
	changed := false
	for i, line := range lines {
		if !strings.Contains(line, k6SummaryStartMarker) && !strings.Contains(line, k6SummaryEndMarker) {
			continue
		}
		decoded, ok := decodeK6LogMsgField(line)
		if !ok {
			continue
		}
		lines[i] = decoded
		changed = true
	}
	if !changed {
		return raw
	}
	return strings.Join(lines, "\n")
}

func decodeK6LogMsgField(line string) (string, bool) {
	const key = `msg="`
	index := strings.Index(line, key)
	if index < 0 {
		return "", false
	}
	quoteStart := index + len(`msg=`)
	for end := quoteStart + 1; end < len(line); end++ {
		switch line[end] {
		case '\\':
			end++
		case '"':
			decoded, err := strconv.Unquote(line[quoteStart : end+1])
			if err != nil {
				return "", false
			}
			return decoded, true
		}
	}
	return "", false
}

func roundMetric(value float64, digits int) float64 {
	factor := math.Pow10(digits)
	return math.Round(value*factor) / factor
}
