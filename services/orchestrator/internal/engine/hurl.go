package engine

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/url"
	"sort"
	"strings"
	"time"
)

const (
	hurlImage     = "ghcr.io/orange-opensource/hurl:latest"
	hurlMaxChecks = 50
	hurlScript    = "/tmp/test.hurl"
)

// HurlEngine generates deterministic Hurl smoke-test files and runs the
// official Hurl container.
type HurlEngine struct{}

func NewHurlEngine() *HurlEngine { return &HurlEngine{} }

func (e *HurlEngine) Name() string             { return HurlEngineName }
func (e *HurlEngine) DefaultImage() string     { return hurlImage }
func (e *HurlEngine) SupportedTypes() []string { return []string{TestTypeSmoke} }

type hurlConfig struct {
	Checks []hurlCheckConfig `json:"checks"`
}

type hurlCheckConfig struct {
	Name           string            `json:"name,omitempty"`
	Method         string            `json:"method,omitempty"`
	Path           string            `json:"path,omitempty"`
	TargetURL      string            `json:"target_url,omitempty"`
	ExpectedStatus int               `json:"expectedStatus,omitempty"`
	MaxDurationMs  int               `json:"maxDurationMs,omitempty"`
	BodyContains   string            `json:"bodyContains,omitempty"`
	Headers        map[string]string `json:"headers,omitempty"`
	Body           json.RawMessage   `json:"body,omitempty"`
}

type resolvedHurlCheck struct {
	name           string
	method         string
	url            string
	expectedStatus int
	maxDurationMs  int
	bodyContains   string
	headers        []hurlHeader
	body           []byte
}

type hurlHeader struct {
	name  string
	value string
}

func (e *HurlEngine) BuildSpec(req Request) (ContainerSpec, error) {
	if req.TestType != TestTypeSmoke {
		return ContainerSpec{}, fmt.Errorf("engine %q does not support test type %q", e.Name(), req.TestType)
	}
	baseURL, err := validateTargetURL(req.TargetURL)
	if err != nil {
		return ContainerSpec{}, fmt.Errorf("target_url: %w", err)
	}
	var cfg hurlConfig
	if err := decodeConfig(req.ConfigJSON, &cfg); err != nil {
		return ContainerSpec{}, err
	}
	if len(cfg.Checks) == 0 {
		return ContainerSpec{}, fmt.Errorf("config checks must contain at least one check")
	}
	if len(cfg.Checks) > hurlMaxChecks {
		return ContainerSpec{}, fmt.Errorf("config checks must contain at most %d checks", hurlMaxChecks)
	}
	checks := make([]resolvedHurlCheck, 0, len(cfg.Checks))
	for i, raw := range cfg.Checks {
		check, err := resolveHurlCheck(baseURL, raw)
		if err != nil {
			return ContainerSpec{}, fmt.Errorf("checks[%d]: %w", i, err)
		}
		checks = append(checks, check)
	}
	script := renderHurlScript(checks)
	return ContainerSpec{
		Image:              e.DefaultImage(),
		Command:            []string{"--test", "--no-color", "--json", hurlScript},
		Env:                map[string]string{},
		Files:              []File{{Path: hurlScript, Content: []byte(script), Mode: 0o644}},
		Memory:             128 << 20,
		NanoCPUs:           500_000_000,
		PidsLimit:          128,
		Timeout:            60 * time.Second,
		SuppressStdoutLogs: true,
	}, nil
}

func resolveHurlCheck(baseURL *url.URL, raw hurlCheckConfig) (resolvedHurlCheck, error) {
	check := resolvedHurlCheck{
		name:           strings.TrimSpace(raw.Name),
		method:         strings.ToUpper(strings.TrimSpace(raw.Method)),
		expectedStatus: raw.ExpectedStatus,
		maxDurationMs:  raw.MaxDurationMs,
		bodyContains:   raw.BodyContains,
	}
	if check.name != "" && strings.ContainsAny(check.name, "\r\n\x00") {
		return resolvedHurlCheck{}, fmt.Errorf("name contains control characters")
	}
	if check.method == "" {
		check.method = "GET"
	}
	if !isHTTPMethod(check.method) {
		return resolvedHurlCheck{}, fmt.Errorf("invalid method %q", raw.Method)
	}
	if check.expectedStatus == 0 {
		check.expectedStatus = 200
	}
	if check.expectedStatus < 100 || check.expectedStatus > 599 {
		return resolvedHurlCheck{}, fmt.Errorf("expectedStatus must be between 100 and 599")
	}
	if check.maxDurationMs < 0 {
		return resolvedHurlCheck{}, fmt.Errorf("maxDurationMs must not be negative")
	}

	pathValue := strings.TrimSpace(raw.Path)
	targetValue := strings.TrimSpace(raw.TargetURL)
	if pathValue == "" && targetValue == "" {
		return resolvedHurlCheck{}, fmt.Errorf("either path or target_url is required")
	}
	if pathValue != "" && targetValue != "" {
		return resolvedHurlCheck{}, fmt.Errorf("path and target_url are mutually exclusive")
	}
	if targetValue != "" {
		parsed, err := validateTargetURL(targetValue)
		if err != nil {
			return resolvedHurlCheck{}, fmt.Errorf("target_url: %w", err)
		}
		check.url = parsed.String()
	} else {
		if strings.ContainsAny(pathValue, "\r\n\t\x00") {
			return resolvedHurlCheck{}, fmt.Errorf("path contains control characters")
		}
		if !strings.HasPrefix(pathValue, "/") {
			return resolvedHurlCheck{}, fmt.Errorf("path must start with /")
		}
		ref, err := url.Parse(pathValue)
		if err != nil {
			return resolvedHurlCheck{}, fmt.Errorf("path is invalid: %w", err)
		}
		if ref.IsAbs() || ref.Host != "" {
			return resolvedHurlCheck{}, fmt.Errorf("path must be a relative URL path")
		}
		resolved := baseURL.ResolveReference(ref)
		if resolved.Scheme != "http" && resolved.Scheme != "https" {
			return resolvedHurlCheck{}, fmt.Errorf("resolved URL must use http or https")
		}
		check.url = resolved.String()
	}
	if strings.ContainsAny(check.url, "\r\n\x00") {
		return resolvedHurlCheck{}, fmt.Errorf("resolved URL contains control characters")
	}

	names := make([]string, 0, len(raw.Headers))
	for name := range raw.Headers {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		value := raw.Headers[name]
		if !isHeaderName(name) {
			return resolvedHurlCheck{}, fmt.Errorf("invalid header name %q", name)
		}
		if strings.ContainsAny(value, "\r\n\x00") {
			return resolvedHurlCheck{}, fmt.Errorf("header %q value contains control characters", name)
		}
		check.headers = append(check.headers, hurlHeader{name: name, value: value})
	}

	body, err := decodeHurlBody(raw.Body)
	if err != nil {
		return resolvedHurlCheck{}, err
	}
	check.body = body
	return check, nil
}

func decodeHurlBody(raw json.RawMessage) ([]byte, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil, nil
	}
	if trimmed[0] == '"' {
		var value string
		if err := json.Unmarshal(trimmed, &value); err != nil {
			return nil, fmt.Errorf("body: %w", err)
		}
		return []byte(value), nil
	}
	var compact bytes.Buffer
	if err := json.Compact(&compact, trimmed); err != nil {
		return nil, fmt.Errorf("body: %w", err)
	}
	return compact.Bytes(), nil
}

func renderHurlScript(checks []resolvedHurlCheck) string {
	var b strings.Builder
	b.WriteString("# Crucible smoke test generated deterministically by the hurl engine.\n")
	for i, check := range checks {
		if i > 0 {
			b.WriteString("\n")
		}
		name := check.name
		if name == "" {
			name = fmt.Sprintf("check-%d", i+1)
		}
		fmt.Fprintf(&b, "# check %d: %s\n", i+1, name)
		fmt.Fprintf(&b, "%s %s\n", check.method, check.url)
		for _, header := range check.headers {
			fmt.Fprintf(&b, "%s: %s\n", header.name, header.value)
		}
		if len(check.body) > 0 {
			fmt.Fprintf(&b, "base64,%s;\n", base64.StdEncoding.EncodeToString(check.body))
		}
		fmt.Fprintf(&b, "HTTP %d\n", check.expectedStatus)
		if check.maxDurationMs > 0 || check.bodyContains != "" {
			b.WriteString("[Asserts]\n")
			if check.maxDurationMs > 0 {
				fmt.Fprintf(&b, "duration < %d\n", check.maxDurationMs)
			}
			if check.bodyContains != "" {
				fmt.Fprintf(&b, "body contains \"%s\"\n", escapeHurlString(check.bodyContains))
			}
		}
	}
	return b.String()
}

func escapeHurlString(value string) string {
	var b strings.Builder
	for _, r := range value {
		switch r {
		case '\\':
			b.WriteString(`\\`)
		case '"':
			b.WriteString(`\"`)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		case '\t':
			b.WriteString(`\t`)
		default:
			if r < 0x20 {
				fmt.Fprintf(&b, `\u{%x}`, r)
			} else {
				b.WriteRune(r)
			}
		}
	}
	return b.String()
}

func isHTTPMethod(method string) bool {
	if method == "" {
		return false
	}
	for i := 0; i < len(method); i++ {
		c := method[i]
		if c >= 'A' && c <= 'Z' {
			continue
		}
		if i > 0 && (c == '-' || (c >= '0' && c <= '9')) {
			continue
		}
		return false
	}
	return true
}

func isHeaderName(name string) bool {
	if name == "" {
		return false
	}
	for i := 0; i < len(name); i++ {
		c := name[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') {
			continue
		}
		switch c {
		case '!', '#', '$', '%', '&', '\'', '*', '+', '-', '.', '^', '_', '`', '|', '~':
			continue
		default:
			return false
		}
	}
	return true
}

type hurlResultJSON struct {
	Filename string          `json:"filename"`
	Entries  []hurlEntryJSON `json:"entries"`
	Success  bool            `json:"success"`
	Time     int64           `json:"time"`
}

type hurlEntryJSON struct {
	Index   int              `json:"index"`
	Line    int              `json:"line"`
	Calls   []hurlCallJSON   `json:"calls"`
	Asserts []hurlAssertJSON `json:"asserts"`
	Time    int64            `json:"time"`
}

type hurlCallJSON struct {
	Request struct {
		Method string `json:"method"`
		URL    string `json:"url"`
	} `json:"request"`
	Response struct {
		Status int `json:"status"`
	} `json:"response"`
	Timings struct {
		Total int64 `json:"total"`
	} `json:"timings"`
}

type hurlAssertJSON struct {
	Success bool   `json:"success"`
	Message string `json:"message"`
	Line    int    `json:"line"`
}

type hurlSummaryCheck struct {
	Name       string   `json:"name"`
	Method     string   `json:"method,omitempty"`
	URL        string   `json:"url,omitempty"`
	Passed     bool     `json:"passed"`
	Status     int      `json:"status,omitempty"`
	DurationMs int64    `json:"durationMs"`
	Errors     []string `json:"errors,omitempty"`
}

type hurlSummary struct {
	Passed       bool               `json:"passed"`
	TotalChecks  int                `json:"totalChecks"`
	PassedChecks int                `json:"passedChecks"`
	FailedChecks int                `json:"failedChecks"`
	DurationMs   int64              `json:"durationMs"`
	Checks       []hurlSummaryCheck `json:"checks"`
}

func (e *HurlEngine) ParseSummary(exitCode int64, stdout, stderr string) (string, error) {
	results, err := parseHurlResults(stdout)
	if err != nil {
		message := strings.TrimSpace(stderr)
		if message == "" {
			message = strings.TrimSpace(stdout)
		}
		if len(message) > 500 {
			message = message[:500]
		}
		if message != "" {
			return "", fmt.Errorf("parse hurl summary (exit %d): %w: %s", exitCode, err, message)
		}
		return "", fmt.Errorf("parse hurl summary (exit %d): %w", exitCode, err)
	}
	summary := hurlSummary{Checks: []hurlSummaryCheck{}}
	allSuccess := len(results) > 0
	for _, result := range results {
		summary.DurationMs += result.Time
		allSuccess = allSuccess && result.Success
		for _, entry := range result.Entries {
			check := hurlSummaryCheck{DurationMs: entry.Time}
			if len(entry.Calls) > 0 {
				call := entry.Calls[0]
				check.Method = call.Request.Method
				check.URL = call.Request.URL
				check.Status = call.Response.Status
				if check.DurationMs == 0 && call.Timings.Total > 0 {
					check.DurationMs = (call.Timings.Total + 500) / 1000
				}
			}
			if check.Method != "" {
				if check.URL != "" {
					check.Name = check.Method + " " + check.URL
				} else {
					check.Name = check.Method
				}
			}
			if check.Name == "" {
				check.Name = fmt.Sprintf("check-%d", len(summary.Checks)+1)
			}
			check.Passed = len(entry.Calls) > 0
			if len(entry.Calls) == 0 {
				check.Errors = append(check.Errors, "request did not complete")
			}
			for _, assert := range entry.Asserts {
				if assert.Success {
					continue
				}
				check.Passed = false
				message := strings.TrimSpace(assert.Message)
				if message == "" {
					message = "assertion failed"
				}
				check.Errors = append(check.Errors, message)
			}
			summary.Checks = append(summary.Checks, check)
		}
	}
	summary.TotalChecks = len(summary.Checks)
	for _, check := range summary.Checks {
		if check.Passed {
			summary.PassedChecks++
		}
	}
	summary.FailedChecks = summary.TotalChecks - summary.PassedChecks
	summary.Passed = exitCode == 0 && allSuccess && summary.TotalChecks > 0 && summary.FailedChecks == 0
	encoded, err := json.Marshal(summary)
	if err != nil {
		return "", fmt.Errorf("encode hurl summary: %w", err)
	}
	return string(encoded), nil
}

func parseHurlResults(stdout string) ([]hurlResultJSON, error) {
	trimmed := strings.TrimSpace(stdout)
	if trimmed == "" {
		return nil, fmt.Errorf("empty stdout")
	}
	parse := func(raw string) ([]hurlResultJSON, error) {
		switch raw[0] {
		case '{':
			var result hurlResultJSON
			if err := json.Unmarshal([]byte(raw), &result); err != nil {
				return nil, err
			}
			return []hurlResultJSON{result}, nil
		case '[':
			var results []hurlResultJSON
			if err := json.Unmarshal([]byte(raw), &results); err != nil {
				return nil, err
			}
			return results, nil
		default:
			return nil, fmt.Errorf("unexpected JSON output")
		}
	}
	results, err := parse(trimmed)
	if err == nil {
		return results, nil
	}
	// Be tolerant of any non-JSON prefix before the JSON document.
	start := strings.IndexAny(trimmed, "{[")
	if start > 0 {
		if parsed, retryErr := parse(trimmed[start:]); retryErr == nil {
			return parsed, nil
		}
	}
	return nil, err
}
