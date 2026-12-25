package engine

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestHurlBuildSpec(t *testing.T) {
	engine := NewHurlEngine()
	req := Request{
		RunID:     "run-smoke",
		TestType:  TestTypeSmoke,
		Engine:    HurlEngineName,
		TargetURL: "http://demo-api:8080",
		ConfigJSON: `{
			"checks": [
				{
					"name": "health",
					"method": "get",
					"path": "/health",
					"headers": {"X-Trace": "abc", "Accept": "application/json"},
					"expectedStatus": 200,
					"maxDurationMs": 1500,
					"bodyContains": "\"status\":\"UP\""
				},
				{
					"name": "post-check",
					"method": "POST",
					"target_url": "http://demo-api:8080/fast?x=1",
					"headers": {"Content-Type": "application/json"},
					"expectedStatus": 201,
					"body": {"hello": "world"}
				}
			]
		}`,
	}
	spec, err := engine.BuildSpec(req)
	if err != nil {
		t.Fatalf("BuildSpec: %v", err)
	}
	if spec.Image != "ghcr.io/orange-opensource/hurl:latest" {
		t.Fatalf("image = %q", spec.Image)
	}
	if want := []string{"--test", "--no-color", "--json", "/tmp/test.hurl"}; !equalStrings(spec.Command, want) {
		t.Fatalf("command = %v, want %v", spec.Command, want)
	}
	if len(spec.Files) != 1 || spec.Files[0].Path != "/tmp/test.hurl" || spec.Files[0].Mode != 0o644 {
		t.Fatalf("files = %#v", spec.Files)
	}
	wantScript := `# Crucible smoke test generated deterministically by the hurl engine.
# check 1: health
GET http://demo-api:8080/health
Accept: application/json
X-Trace: abc
HTTP 200
[Asserts]
duration < 1500
body contains "\"status\":\"UP\""

# check 2: post-check
POST http://demo-api:8080/fast?x=1
Content-Type: application/json
base64,eyJoZWxsbyI6IndvcmxkIn0=;
HTTP 201
`
	if got := string(spec.Files[0].Content); got != wantScript {
		t.Fatalf("script =\n%s\nwant:\n%s", got, wantScript)
	}
	if spec.Memory <= 0 || spec.NanoCPUs <= 0 || spec.PidsLimit <= 0 || spec.Timeout <= 0 {
		t.Fatalf("limits not set: %#v", spec)
	}
	if !spec.SuppressStdoutLogs {
		t.Fatal("hurl JSON on stdout must not be emitted as log lines")
	}

	again, err := engine.BuildSpec(req)
	if err != nil {
		t.Fatalf("BuildSpec again: %v", err)
	}
	if string(again.Files[0].Content) != string(spec.Files[0].Content) {
		t.Fatal("hurl script generation is not deterministic")
	}
}

func TestHurlBuildSpecDefaultsAndEscaping(t *testing.T) {
	engine := NewHurlEngine()
	spec, err := engine.BuildSpec(Request{
		RunID:      "run-defaults",
		TestType:   TestTypeSmoke,
		Engine:     HurlEngineName,
		TargetURL:  "http://demo-api:8080",
		ConfigJSON: `{"checks":[{"path":"/health"},{"path":"/fast?ms=150","body":"hi","bodyContains":"line1\n\"q\"\\end"}]}`,
	})
	if err != nil {
		t.Fatalf("BuildSpec: %v", err)
	}
	script := string(spec.Files[0].Content)
	wantParts := []string{
		"# check 1: check-1\nGET http://demo-api:8080/health\nHTTP 200\n",
		"# check 2: check-2\nGET http://demo-api:8080/fast?ms=150\nbase64,aGk=;\nHTTP 200\n[Asserts]\nbody contains \"line1\\n\\\"q\\\"\\\\end\"\n",
	}
	for _, part := range wantParts {
		if !strings.Contains(script, part) {
			t.Fatalf("script missing %q:\n%s", part, script)
		}
	}
}

func TestHurlBuildSpecValidation(t *testing.T) {
	engine := NewHurlEngine()
	longChecks := make([]string, 51)
	for i := range longChecks {
		longChecks[i] = `{"path":"/health"}`
	}
	tests := []struct {
		name string
		req  Request
	}{
		{
			name: "unsupported type",
			req:  Request{TestType: TestTypeLoad, TargetURL: "http://demo-api:8080", ConfigJSON: `{"checks":[{"path":"/health"}]}`},
		},
		{
			name: "invalid target",
			req:  Request{TestType: TestTypeSmoke, TargetURL: "demo-api:8080", ConfigJSON: `{"checks":[{"path":"/health"}]}`},
		},
		{
			name: "empty config",
			req:  Request{TestType: TestTypeSmoke, TargetURL: "http://demo-api:8080"},
		},
		{
			name: "unknown field",
			req:  Request{TestType: TestTypeSmoke, TargetURL: "http://demo-api:8080", ConfigJSON: `{"checks":[{"path":"/health"}],"extra":true}`},
		},
		{
			name: "no checks",
			req:  Request{TestType: TestTypeSmoke, TargetURL: "http://demo-api:8080", ConfigJSON: `{"checks":[]}`},
		},
		{
			name: "too many checks",
			req:  Request{TestType: TestTypeSmoke, TargetURL: "http://demo-api:8080", ConfigJSON: `{"checks":[` + strings.Join(longChecks, ",") + `]}`},
		},
		{
			name: "path and target url",
			req:  Request{TestType: TestTypeSmoke, TargetURL: "http://demo-api:8080", ConfigJSON: `{"checks":[{"path":"/health","target_url":"http://demo-api:8080/health"}]}`},
		},
		{
			name: "missing path and target url",
			req:  Request{TestType: TestTypeSmoke, TargetURL: "http://demo-api:8080", ConfigJSON: `{"checks":[{"method":"GET"}]}`},
		},
		{
			name: "relative path",
			req:  Request{TestType: TestTypeSmoke, TargetURL: "http://demo-api:8080", ConfigJSON: `{"checks":[{"path":"health"}]}`},
		},
		{
			name: "absolute path URL",
			req:  Request{TestType: TestTypeSmoke, TargetURL: "http://demo-api:8080", ConfigJSON: `{"checks":[{"path":"http://evil.example/x"}]}`},
		},
		{
			name: "invalid method",
			req:  Request{TestType: TestTypeSmoke, TargetURL: "http://demo-api:8080", ConfigJSON: `{"checks":[{"path":"/health","method":"GET /"}]}`},
		},
		{
			name: "status too low",
			req:  Request{TestType: TestTypeSmoke, TargetURL: "http://demo-api:8080", ConfigJSON: `{"checks":[{"path":"/health","expectedStatus":99}]}`},
		},
		{
			name: "status too high",
			req:  Request{TestType: TestTypeSmoke, TargetURL: "http://demo-api:8080", ConfigJSON: `{"checks":[{"path":"/health","expectedStatus":600}]}`},
		},
		{
			name: "negative duration",
			req:  Request{TestType: TestTypeSmoke, TargetURL: "http://demo-api:8080", ConfigJSON: `{"checks":[{"path":"/health","maxDurationMs":-1}]}`},
		},
		{
			name: "invalid header name",
			req:  Request{TestType: TestTypeSmoke, TargetURL: "http://demo-api:8080", ConfigJSON: `{"checks":[{"path":"/health","headers":{"Bad Header":"x"}}]}`},
		},
		{
			name: "invalid header value",
			req:  Request{TestType: TestTypeSmoke, TargetURL: "http://demo-api:8080", ConfigJSON: `{"checks":[{"path":"/health","headers":{"X-Test":"a\nb"}}]}`},
		},
		{
			name: "invalid name",
			req:  Request{TestType: TestTypeSmoke, TargetURL: "http://demo-api:8080", ConfigJSON: `{"checks":[{"name":"a\nb","path":"/health"}]}`},
		},
		{
			name: "invalid body override URL",
			req:  Request{TestType: TestTypeSmoke, TargetURL: "http://demo-api:8080", ConfigJSON: `{"checks":[{"target_url":"ftp://demo-api/health"}]}`},
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := engine.BuildSpec(tc.req); err == nil {
				t.Fatalf("BuildSpec(%+v) succeeded", tc.req)
			}
		})
	}
}

const hurlSuccessOutput = `{
  "filename": "/tmp/test.hurl",
  "entries": [
    {
      "index": 1,
      "line": 2,
      "calls": [
        {
          "request": {"method": "GET", "url": "http://demo-api:8080/health", "headers": [], "cookies": [], "query_string": []},
          "response": {"http_version": "HTTP/1.1", "status": 200, "headers": [], "cookies": []},
          "timings": {"total": 12345}
        }
      ],
      "captures": [],
      "asserts": [{"success": true, "line": 5}],
      "time": 12,
      "curl_cmd": "curl http://demo-api:8080/health"
    },
    {
      "index": 2,
      "line": 9,
      "calls": [
        {
          "request": {"method": "GET", "url": "http://demo-api:8080/fast", "headers": [], "cookies": [], "query_string": []},
          "response": {"http_version": "HTTP/1.1", "status": 200, "headers": [], "cookies": []},
          "timings": {"total": 1500}
        }
      ],
      "captures": [],
      "asserts": [{"success": true, "line": 12}],
      "time": 0,
      "curl_cmd": "curl http://demo-api:8080/fast"
    }
  ],
  "success": true,
  "time": 44,
  "cookies": []
}`

func TestHurlParseSummarySuccess(t *testing.T) {
	summaryJSON, err := NewHurlEngine().ParseSummary(0, hurlSuccessOutput+"\n", "Executed files: 1\n")
	if err != nil {
		t.Fatalf("ParseSummary: %v", err)
	}
	var summary hurlSummary
	if err := json.Unmarshal([]byte(summaryJSON), &summary); err != nil {
		t.Fatalf("unmarshal summary: %v", err)
	}
	if !summary.Passed || summary.TotalChecks != 2 || summary.PassedChecks != 2 || summary.FailedChecks != 0 || summary.DurationMs != 44 {
		t.Fatalf("summary = %+v", summary)
	}
	if len(summary.Checks) != 2 {
		t.Fatalf("checks = %+v", summary.Checks)
	}
	first := summary.Checks[0]
	if first.Name != "GET http://demo-api:8080/health" || first.Method != "GET" || first.URL != "http://demo-api:8080/health" || first.Status != 200 || !first.Passed || first.DurationMs != 12 {
		t.Fatalf("first check = %+v", first)
	}
	second := summary.Checks[1]
	if !second.Passed || second.DurationMs != 2 || len(second.Errors) != 0 {
		t.Fatalf("second check = %+v", second)
	}
	// Verify normalized JSON keys are present.
	var raw map[string]any
	if err := json.Unmarshal([]byte(summaryJSON), &raw); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"passed", "totalChecks", "passedChecks", "failedChecks", "durationMs", "checks"} {
		if _, ok := raw[key]; !ok {
			t.Fatalf("summary missing key %q: %s", key, summaryJSON)
		}
	}
}

func TestHurlParseSummaryFailures(t *testing.T) {
	t.Run("failed assert", func(t *testing.T) {
		stdout := `{"filename":"/tmp/test.hurl","entries":[{"index":1,"line":2,"calls":[{"request":{"method":"GET","url":"http://demo-api:8080/slow"},"response":{"status":500},"timings":{"total":2000}}],"asserts":[{"success":false,"message":"HTTP status code is not 200","line":5}],"time":3}],"success":false,"time":9,"cookies":[]}`
		summaryJSON, err := NewHurlEngine().ParseSummary(4, stdout, "error: assert failed\n")
		if err != nil {
			t.Fatalf("ParseSummary: %v", err)
		}
		var summary hurlSummary
		if err := json.Unmarshal([]byte(summaryJSON), &summary); err != nil {
			t.Fatal(err)
		}
		if summary.Passed || summary.TotalChecks != 1 || summary.PassedChecks != 0 || summary.FailedChecks != 1 || summary.DurationMs != 9 {
			t.Fatalf("summary = %+v", summary)
		}
		check := summary.Checks[0]
		if check.Passed || check.Name != "GET http://demo-api:8080/slow" || check.Status != 500 || check.DurationMs != 3 {
			t.Fatalf("check = %+v", check)
		}
		if len(check.Errors) != 1 || check.Errors[0] != "HTTP status code is not 200" {
			t.Fatalf("errors = %v", check.Errors)
		}
	})

	t.Run("runtime error entry without calls", func(t *testing.T) {
		stdout := `{"filename":"/tmp/test.hurl","entries":[{"index":1,"line":2,"calls":[],"asserts":[],"time":0}],"success":false,"time":1,"cookies":[]}`
		summaryJSON, err := NewHurlEngine().ParseSummary(3, stdout, "")
		if err != nil {
			t.Fatalf("ParseSummary: %v", err)
		}
		var summary hurlSummary
		if err := json.Unmarshal([]byte(summaryJSON), &summary); err != nil {
			t.Fatal(err)
		}
		if summary.Passed || summary.FailedChecks != 1 {
			t.Fatalf("summary = %+v", summary)
		}
		if got := summary.Checks[0].Errors; len(got) != 1 || got[0] != "request did not complete" {
			t.Fatalf("errors = %v", got)
		}
	})

	t.Run("nonzero exit overrides success flag", func(t *testing.T) {
		summaryJSON, err := NewHurlEngine().ParseSummary(4, hurlSuccessOutput, "")
		if err != nil {
			t.Fatalf("ParseSummary: %v", err)
		}
		var summary hurlSummary
		if err := json.Unmarshal([]byte(summaryJSON), &summary); err != nil {
			t.Fatal(err)
		}
		if summary.Passed {
			t.Fatalf("summary passed despite nonzero exit: %+v", summary)
		}
	})

	t.Run("malformed output includes stderr", func(t *testing.T) {
		_, err := NewHurlEngine().ParseSummary(2, "not json", "error: parsing failed")
		if err == nil {
			t.Fatal("ParseSummary succeeded on malformed output")
		}
		if !strings.Contains(err.Error(), "exit 2") || !strings.Contains(err.Error(), "error: parsing failed") {
			t.Fatalf("error = %v", err)
		}
	})

	t.Run("empty output", func(t *testing.T) {
		if _, err := NewHurlEngine().ParseSummary(3, "", ""); err == nil {
			t.Fatal("ParseSummary succeeded on empty output")
		}
	})

	t.Run("prefix before JSON document", func(t *testing.T) {
		stdout := "warning: something\n" + hurlSuccessOutput
		if _, err := NewHurlEngine().ParseSummary(0, stdout, ""); err != nil {
			t.Fatalf("ParseSummary with prefix: %v", err)
		}
	})
}

func equalStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}
