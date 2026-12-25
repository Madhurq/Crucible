package engine

import (
	"encoding/json"
	"math"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestK6BuildSpecStagesForAllTypes(t *testing.T) {
	tests := []struct {
		name       string
		testType   string
		config     string
		wantStages []k6Stage
	}{
		{
			name:       "load constant vus",
			testType:   TestTypeLoad,
			config:     `{"vus":10,"durationSeconds":30}`,
			wantStages: []k6Stage{{DurationSeconds: 30, Target: 10}},
		},
		{
			name:     "stress ramp 25 60 100 down",
			testType: TestTypeStress,
			config:   `{"maxVus":100,"durationSeconds":40}`,
			wantStages: []k6Stage{
				{DurationSeconds: 10, Target: 25},
				{DurationSeconds: 10, Target: 60},
				{DurationSeconds: 10, Target: 100},
				{DurationSeconds: 10, Target: 0},
			},
		},
		{
			name:     "stress uneven duration split",
			testType: TestTypeStress,
			config:   `{"maxVus":10,"durationSeconds":42}`,
			wantStages: []k6Stage{
				{DurationSeconds: 11, Target: 2},
				{DurationSeconds: 11, Target: 6},
				{DurationSeconds: 10, Target: 10},
				{DurationSeconds: 10, Target: 0},
			},
		},
		{
			name:     "spike default timing from baseline",
			testType: TestTypeSpike,
			config:   `{"peakVus":200,"baselineVus":5,"durationSeconds":20}`,
			wantStages: []k6Stage{
				{DurationSeconds: 8, Target: 5},
				{DurationSeconds: 4, Target: 200},
				{DurationSeconds: 8, Target: 5},
			},
		},
		{
			name:     "spike baseline falls back to vus",
			testType: TestTypeSpike,
			config:   `{"vus":3,"peakVus":50,"durationSeconds":15}`,
			wantStages: []k6Stage{
				{DurationSeconds: 6, Target: 3},
				{DurationSeconds: 3, Target: 50},
				{DurationSeconds: 6, Target: 3},
			},
		},
		{
			name:     "spike custom spike seconds",
			testType: TestTypeSpike,
			config:   `{"peakVus":50,"baselineVus":2,"durationSeconds":20,"spikeSeconds":3}`,
			wantStages: []k6Stage{
				{DurationSeconds: 8, Target: 2},
				{DurationSeconds: 3, Target: 50},
				{DurationSeconds: 9, Target: 2},
			},
		},
		{
			name:     "soak explicit ramps",
			testType: TestTypeSoak,
			config:   `{"vus":20,"durationSeconds":120,"rampUpSeconds":10,"rampDownSeconds":15}`,
			wantStages: []k6Stage{
				{DurationSeconds: 10, Target: 20},
				{DurationSeconds: 120, Target: 20},
				{DurationSeconds: 15, Target: 0},
			},
		},
		{
			name:     "soak default ramps",
			testType: TestTypeSoak,
			config:   `{"vus":20,"durationSeconds":120}`,
			wantStages: []k6Stage{
				{DurationSeconds: 12, Target: 20},
				{DurationSeconds: 120, Target: 20},
				{DurationSeconds: 12, Target: 0},
			},
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			var cfg k6Config
			if err := decodeConfig(tc.config, &cfg); err != nil {
				t.Fatalf("decodeConfig: %v", err)
			}
			got, err := buildK6Stages(tc.testType, cfg)
			if err != nil {
				t.Fatalf("buildK6Stages: %v", err)
			}
			if !reflect.DeepEqual(got, tc.wantStages) {
				t.Fatalf("stages = %+v, want %+v", got, tc.wantStages)
			}

			spec, err := NewK6Engine().BuildSpec(Request{
				RunID:      "run-k6",
				TestType:   tc.testType,
				Engine:     K6EngineName,
				TargetURL:  "http://demo-api:8080/fast?ms=150",
				ConfigJSON: tc.config,
			})
			if err != nil {
				t.Fatalf("BuildSpec: %v", err)
			}
			verifyK6Spec(t, spec, tc.testType, tc.wantStages)
		})
	}
}

func verifyK6Spec(t *testing.T, spec ContainerSpec, testType string, stages []k6Stage) {
	t.Helper()
	if spec.Image != "grafana/k6:2.4.0" {
		t.Fatalf("image = %q", spec.Image)
	}
	if want := []string{"run", "--no-color", "/tmp/script.js"}; !reflect.DeepEqual(spec.Command, want) {
		t.Fatalf("command = %v, want %v", spec.Command, want)
	}
	if len(spec.Files) != 1 || spec.Files[0].Path != "/tmp/script.js" || spec.Files[0].Mode != 0o644 {
		t.Fatalf("files = %#v", spec.Files)
	}
	if spec.Memory <= 0 || spec.NanoCPUs <= 0 || spec.PidsLimit <= 0 {
		t.Fatalf("limits not set: %#v", spec)
	}
	total := 0
	for _, stage := range stages {
		total += stage.DurationSeconds
	}
	if want := time.Duration(total+k6PostRunGraceSeconds) * time.Second; spec.Timeout != want {
		t.Fatalf("timeout = %s, want %s", spec.Timeout, want)
	}
	script := string(spec.Files[0].Content)
	if strings.Contains(script, "console.log") {
		t.Fatalf("%s script should not write summary through console.log:\n%s", testType, script)
	}
	for _, want := range []string{
		"import http from 'k6/http';",
		"export const options = {",
		"thresholds: {",
		"const TARGET_URL = \"http://demo-api:8080/fast?ms=150\";",
		"export function handleSummary(data) {",
		"stdout: ['', '__CRUCIBLE_SUMMARY_START__', JSON.stringify(summary), '__CRUCIBLE_SUMMARY_END__', ''].join('\\n'),",
		k6SummaryStartMarker,
		k6SummaryEndMarker,
		"totalRequests",
		"requestsPerSecond",
		"errorRate",
		"avgLatencyMs",
		"minLatencyMs",
		"p95LatencyMs",
		"p99LatencyMs",
		"maxLatencyMs",
	} {
		if !strings.Contains(script, want) {
			t.Fatalf("%s script missing %q:\n%s", testType, want, script)
		}
	}
	for _, stage := range stages {
		line := "{ duration: '" + strconv.Itoa(stage.DurationSeconds) + "s', target: " + strconv.Itoa(stage.Target) + " },"
		if !strings.Contains(script, line) {
			t.Fatalf("%s script missing stage %q:\n%s", testType, line, script)
		}
	}
}

func TestK6BuildSpecDeterministic(t *testing.T) {
	req := Request{
		RunID:      "run-det",
		TestType:   TestTypeStress,
		Engine:     K6EngineName,
		TargetURL:  `http://demo-api:8080/slow?ms=150&quote="x"`,
		ConfigJSON: `{"maxVus":50,"durationSeconds":20}`,
	}
	first, err := NewK6Engine().BuildSpec(req)
	if err != nil {
		t.Fatalf("BuildSpec: %v", err)
	}
	second, err := NewK6Engine().BuildSpec(req)
	if err != nil {
		t.Fatalf("BuildSpec: %v", err)
	}
	if string(first.Files[0].Content) != string(second.Files[0].Content) {
		t.Fatal("k6 script generation is not deterministic")
	}
	if !strings.Contains(string(first.Files[0].Content), `const TARGET_URL = "http://demo-api:8080/slow?ms=150&quote=\"x\"";`) {
		t.Fatalf("target URL not safely encoded:\n%s", first.Files[0].Content)
	}
}

func TestK6BuildSpecValidation(t *testing.T) {
	engine := NewK6Engine()
	tests := []struct {
		name     string
		testType string
		target   string
		config   string
	}{
		{"unsupported test type", TestTypeSmoke, "http://demo-api:8080", `{"vus":1,"durationSeconds":1}`},
		{"invalid target", TestTypeLoad, "ftp://demo-api", `{"vus":1,"durationSeconds":1}`},
		{"empty config", TestTypeLoad, "http://demo-api:8080", ""},
		{"unknown field", TestTypeLoad, "http://demo-api:8080", `{"vus":1,"durationSeconds":1,"extra":1}`},
		{"missing vus load", TestTypeLoad, "http://demo-api:8080", `{"durationSeconds":10}`},
		{"missing duration", TestTypeLoad, "http://demo-api:8080", `{"vus":1}`},
		{"negative duration", TestTypeLoad, "http://demo-api:8080", `{"vus":1,"durationSeconds":-1}`},
		{"duration too long", TestTypeLoad, "http://demo-api:8080", `{"vus":1,"durationSeconds":3601}`},
		{"vus too high", TestTypeLoad, "http://demo-api:8080", `{"vus":501,"durationSeconds":1}`},
		{"stress requires max vus", TestTypeStress, "http://demo-api:8080", `{"durationSeconds":10}`},
		{"stress requires four seconds", TestTypeStress, "http://demo-api:8080", `{"maxVus":10,"durationSeconds":3}`},
		{"spike requires peak vus", TestTypeSpike, "http://demo-api:8080", `{"baselineVus":1,"durationSeconds":10}`},
		{"spike requires three seconds", TestTypeSpike, "http://demo-api:8080", `{"peakVus":10,"baselineVus":1,"durationSeconds":2}`},
		{"spike baseline must be lower", TestTypeSpike, "http://demo-api:8080", `{"peakVus":10,"baselineVus":10,"durationSeconds":10}`},
		{"spike seconds too large", TestTypeSpike, "http://demo-api:8080", `{"peakVus":10,"baselineVus":1,"durationSeconds":10,"spikeSeconds":9}`},
		{"negative spike seconds", TestTypeSpike, "http://demo-api:8080", `{"peakVus":10,"baselineVus":1,"durationSeconds":10,"spikeSeconds":-1}`},
		{"soak requires vus", TestTypeSoak, "http://demo-api:8080", `{"durationSeconds":10}`},
		{"negative ramp", TestTypeSoak, "http://demo-api:8080", `{"vus":1,"durationSeconds":10,"rampUpSeconds":-1}`},
		{"peak too high", TestTypeSpike, "http://demo-api:8080", `{"peakVus":501,"baselineVus":1,"durationSeconds":10}`},
		{"baseline too high", TestTypeSpike, "http://demo-api:8080", `{"peakVus":100,"baselineVus":501,"durationSeconds":10}`},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			_, err := engine.BuildSpec(Request{
				RunID:      "run-k6",
				TestType:   tc.testType,
				Engine:     K6EngineName,
				TargetURL:  tc.target,
				ConfigJSON: tc.config,
			})
			if err == nil {
				t.Fatal("BuildSpec succeeded")
			}
		})
	}
}

func TestK6ParseSummaryExtraction(t *testing.T) {
	t.Run("success with k6 log prefixes", func(t *testing.T) {
		stdout := strings.Join([]string{
			"INFO[0001] starting scenario source=console",
			`INFO[0012] __CRUCIBLE_SUMMARY_START__ source=console`,
			`INFO[0012] {"passed":true,"totalRequests":1520,"requestsPerSecond":25.333,"errorRate":0.00123,"avgLatencyMs":12.344,"minLatencyMs":1.116,"p95LatencyMs":55.554,"p99LatencyMs":80.126,"maxLatencyMs":123.456} source=console`,
			`INFO[0012] __CRUCIBLE_SUMMARY_END__ source=console`,
			"INFO[0012] done source=console",
		}, "\n")
		summaryJSON, err := NewK6Engine().ParseSummary(0, stdout, "")
		if err != nil {
			t.Fatalf("ParseSummary: %v", err)
		}
		var summary k6Summary
		if err := json.Unmarshal([]byte(summaryJSON), &summary); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		want := k6Summary{
			Passed:            true,
			TotalRequests:     1520,
			RequestsPerSecond: 25.33,
			ErrorRate:         0.0012,
			AvgLatencyMs:      12.34,
			MinLatencyMs:      1.12,
			P95LatencyMs:      55.55,
			P99LatencyMs:      80.13,
			MaxLatencyMs:      123.46,
		}
		if summary != want {
			t.Fatalf("summary = %+v, want %+v", summary, want)
		}
		if math.IsNaN(summary.ErrorRate) || math.IsInf(summary.ErrorRate, 0) {
			t.Fatal("non-finite metric")
		}
	})

	t.Run("success with logrus escaped console output", func(t *testing.T) {
		stdout := `time="2026-12-25T17:36:31Z" level=info msg="__CRUCIBLE_SUMMARY_START__\n{\"passed\":true,\"totalRequests\":1,\"requestsPerSecond\":0.5,\"errorRate\":0,\"avgLatencyMs\":1.25,\"minLatencyMs\":1.25,\"p95LatencyMs\":1.25,\"p99LatencyMs\":1.25,\"maxLatencyMs\":1.25}\n__CRUCIBLE_SUMMARY_END__" source=console` + "\n"
		summaryJSON, err := NewK6Engine().ParseSummary(0, stdout, "")
		if err != nil {
			t.Fatalf("ParseSummary: %v", err)
		}
		var summary k6Summary
		if err := json.Unmarshal([]byte(summaryJSON), &summary); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		if !summary.Passed || summary.TotalRequests != 1 || summary.P95LatencyMs != 1.25 {
			t.Fatalf("summary = %+v", summary)
		}
	})

	t.Run("summary returned through stdout handler", func(t *testing.T) {
		stdout := "INFO[0001] starting source=console\n\n__CRUCIBLE_SUMMARY_START__\n" +
			`{"passed":true,"totalRequests":3,"requestsPerSecond":0.5,"errorRate":0,"avgLatencyMs":2,"minLatencyMs":1,"p95LatencyMs":3,"p99LatencyMs":4,"maxLatencyMs":5}` +
			"\n__CRUCIBLE_SUMMARY_END__\n\nrunning (00m00.0s), 0/1 VUs\n"
		if _, err := NewK6Engine().ParseSummary(0, stdout, ""); err != nil {
			t.Fatalf("ParseSummary: %v", err)
		}
	})

	t.Run("nonzero exit forces failed", func(t *testing.T) {
		stdout := "__CRUCIBLE_SUMMARY_START__\n{\"passed\":true,\"totalRequests\":10,\"requestsPerSecond\":1,\"errorRate\":0,\"avgLatencyMs\":1,\"minLatencyMs\":1,\"p95LatencyMs\":1,\"p99LatencyMs\":1,\"maxLatencyMs\":1}\n__CRUCIBLE_SUMMARY_END__"
		summaryJSON, err := NewK6Engine().ParseSummary(99, stdout, "")
		if err != nil {
			t.Fatalf("ParseSummary: %v", err)
		}
		var summary k6Summary
		if err := json.Unmarshal([]byte(summaryJSON), &summary); err != nil {
			t.Fatal(err)
		}
		if summary.Passed {
			t.Fatalf("summary passed despite exit 99: %+v", summary)
		}
	})

	t.Run("markers split across stdout and stderr", func(t *testing.T) {
		stdout := "__CRUCIBLE_SUMMARY_START__\n{\"passed\":false,\"totalRequests\":0,\"requestsPerSecond\":0,\"errorRate\":1,\"avgLatencyMs\":0,\"minLatencyMs\":0,\"p95LatencyMs\":0,\"p99LatencyMs\":0,\"maxLatencyMs\":0}"
		stderr := "__CRUCIBLE_SUMMARY_END__"
		summaryJSON, err := NewK6Engine().ParseSummary(99, stdout, stderr)
		if err != nil {
			t.Fatalf("ParseSummary: %v", err)
		}
		var summary k6Summary
		if err := json.Unmarshal([]byte(summaryJSON), &summary); err != nil {
			t.Fatal(err)
		}
		if summary.Passed || summary.ErrorRate != 1 {
			t.Fatalf("summary = %+v", summary)
		}
	})

	t.Run("markers only on stderr", func(t *testing.T) {
		stderr := "INFO[0001] __CRUCIBLE_SUMMARY_START__ source=console\n" +
			`INFO[0001] {"passed":true,"totalRequests":3,"requestsPerSecond":0.5,"errorRate":0,"avgLatencyMs":2,"minLatencyMs":1,"p95LatencyMs":3,"p99LatencyMs":4,"maxLatencyMs":5} source=console` + "\n" +
			"INFO[0001] __CRUCIBLE_SUMMARY_END__ source=console\n"
		if _, err := NewK6Engine().ParseSummary(0, "regular stdout\n", stderr); err != nil {
			t.Fatalf("ParseSummary: %v", err)
		}
	})

	for _, tc := range []struct {
		name   string
		stdout string
		stderr string
	}{
		{"missing markers", "no summary here", ""},
		{"missing end marker", "__CRUCIBLE_SUMMARY_START__\n{\"passed\":true}", ""},
		{"missing json", "__CRUCIBLE_SUMMARY_START__\n__CRUCIBLE_SUMMARY_END__", ""},
		{"invalid json", "__CRUCIBLE_SUMMARY_START__\n{bad}\n__CRUCIBLE_SUMMARY_END__", ""},
		{"missing passed field", "__CRUCIBLE_SUMMARY_START__\n{\"totalRequests\":1}\n__CRUCIBLE_SUMMARY_END__", ""},
		{"non-object json", "__CRUCIBLE_SUMMARY_START__\n[1,2,3]\n__CRUCIBLE_SUMMARY_END__", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := NewK6Engine().ParseSummary(0, tc.stdout, tc.stderr); err == nil {
				t.Fatal("ParseSummary succeeded")
			}
		})
	}
}

func TestSummaryBlockFilter(t *testing.T) {
	filter := &summaryBlockFilter{}
	lines := []string{
		"INFO[0001] starting source=console",
		"INFO[0001] __CRUCIBLE_SUMMARY_START__ source=console",
		`INFO[0001] {"passed":true,"secret":"hide"} source=console`,
		"INFO[0001] __CRUCIBLE_SUMMARY_END__ source=console",
		"INFO[0002] after source=console",
		"__CRUCIBLE_SUMMARY_START__ and __CRUCIBLE_SUMMARY_END__ on one line",
		"still visible",
	}
	want := []bool{true, false, false, false, true, false, true}
	for i, line := range lines {
		if got := filter.Allow(line); got != want[i] {
			t.Fatalf("Allow(%q) = %v, want %v", line, got, want[i])
		}
	}
}
