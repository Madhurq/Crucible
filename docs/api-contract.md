# API Contract

Three surfaces: the control-plane REST/SSE API, the orchestrator gRPC service,
and the demo target's HTTP endpoints.

## Control plane (Spring Boot, port 8080)

### `GET /api/health`

Always returns HTTP 200 while the API process is alive. Dependency failures are
reported in the body, never as a 5xx from this endpoint. The PostgreSQL and
orchestrator probes run concurrently on virtual threads; each is bounded at
about 3 seconds, so the endpoint's worst-case latency is ~3s rather than ~6s.

```json
{
  "status": "UP | DEGRADED",
  "api": "UP",
  "postgres": { "status": "UP | DOWN", "error": "string | null" },
  "orchestrator": {
    "status": "UP | DOWN",
    "dockerStatus": "UP | DOWN | UNKNOWN",
    "dockerVersion": "string | null",
    "runningContainers": 0,
    "orchestratorVersion": "string | null",
    "error": "string | null"
  }
}
```

| Field | Meaning |
| --- | --- |
| `status` | `UP` only if Postgres, the gRPC call, and Docker are all UP; else `DEGRADED` |
| `api` | Always `UP` when the response is served |
| `postgres.status` | Result of a live `SELECT 1` (Hikari connection timeout 3s, JDBC query timeout 3s) |
| `postgres.error` | Raw JDBC failure message, or `null` |
| `orchestrator.status` | `UP` if `CheckEngineHealth` returned; `DOWN` on any RPC error (3s gRPC deadline) |
| `orchestrator.dockerStatus` | `UP`/`DOWN` from the RPC's `healthy` flag; `UNKNOWN` if the RPC failed |
| `orchestrator.dockerVersion` | Docker server version, or `null` |
| `orchestrator.runningContainers` | Running containers seen by the orchestrator |
| `orchestrator.orchestratorVersion` | Orchestrator build version, or `null` |
| `orchestrator.error` | Raw gRPC status message or Docker error message, or `null` |

Error strings are deliberately preserved to help local diagnosis. A stopped
orchestrator container typically yields a fast `UNAVAILABLE: io exception`;
an unresponsive channel yields `DEADLINE_EXCEEDED` after the 3s deadline.

Example, everything healthy:

```json
{"status":"UP","api":"UP","postgres":{"status":"UP","error":null},"orchestrator":{"status":"UP","dockerStatus":"UP","dockerVersion":"29.8.2","runningContainers":5,"orchestratorVersion":"0.1.0","error":null}}
```

Example, orchestrator unreachable:

```json
{"status":"DEGRADED","api":"UP","postgres":{"status":"UP","error":null},"orchestrator":{"status":"DOWN","dockerStatus":"UNKNOWN","dockerVersion":null,"runningContainers":0,"orchestratorVersion":null,"error":"UNAVAILABLE: io exception"}}
```

Example, orchestrator unresponsive (3s deadline):

```json
{"status":"DEGRADED","api":"UP","postgres":{"status":"UP","error":null},"orchestrator":{"status":"DOWN","dockerStatus":"UNKNOWN","dockerVersion":null,"runningContainers":0,"orchestratorVersion":null,"error":"DEADLINE_EXCEEDED: CallOptions deadline exceeded after 2.999...s. ..."}}
```

Example, PostgreSQL unreachable:

```json
{"status":"DEGRADED","api":"UP","postgres":{"status":"DOWN","error":"Failed to obtain JDBC Connection"},"orchestrator":{"status":"UP","dockerStatus":"UP","dockerVersion":"29.8.2","runningContainers":4,"orchestratorVersion":"0.1.0","error":null}}
```

Example, Docker unreachable while orchestrator RPC still succeeds:

```json
{"status":"DEGRADED","api":"UP","postgres":{"status":"UP","error":null},"orchestrator":{"status":"UP","dockerStatus":"DOWN","dockerVersion":null,"runningContainers":0,"orchestratorVersion":"0.1.0","error":"Cannot connect to the Docker daemon ..."}}
```

### `GET /api/engines`

Returns the live orchestrator engine catalog (`ListEngines`, 3s deadline). The
catalog comes from the Go registry; the API does not hard-code engine support.

```json
[
  {
    "name": "hurl",
    "defaultImage": "ghcr.io/orange-opensource/hurl:latest",
    "supportedTestTypes": ["SMOKE"]
  },
  {
    "name": "k6",
    "defaultImage": "grafana/k6:2.4.0",
    "supportedTestTypes": ["LOAD", "STRESS", "SPIKE", "SOAK"]
  }
]
```

| Field | Meaning |
| --- | --- |
| `name` | Engine identifier, lower-case (`hurl`, `k6`) |
| `defaultImage` | Container image used by `BuildSpec` |
| `supportedTestTypes` | Test types this engine accepts |

Errors: HTTP 503 with `{"error":"orchestrator unavailable: ..."}` when the RPC
fails or times out.

### `POST /api/runs`

Accepts a test-run request, validates it, checks engine support through
`ListEngines`, persists a `QUEUED` row, starts asynchronous execution, and
returns **HTTP 202** with `Location: /api/runs/{id}`.

```bash
curl -sS -i -X POST http://127.0.0.1:8080/api/runs \
  -H 'Content-Type: application/json' \
  --data '{
    "testType": "SMOKE",
    "engine": "hurl",
    "targetUrl": "http://demo-api:8080",
    "config": {"checks":[{"method":"GET","path":"/health","expectedStatus":200}]}
  }'
```

Request body:

| Field | Type | Rules |
| --- | --- | --- |
| `testType` | string | Required; trimmed and upper-cased; one of `SMOKE`, `LOAD`, `STRESS`, `SPIKE`, `SOAK` |
| `engine` | string | Required; trimmed and lower-cased; at most 32 characters; must exist in the engine catalog |
| `targetUrl` | string | Required; max 2048 characters; no whitespace or control characters; valid absolute `http` or `https` URL with an authority/host |
| `config` | JSON object | Required; must be an object; serialized UTF-8 size at most 256 KiB |

Validation order and behavior:

1. Malformed JSON bodies return HTTP 400. Missing or invalid scalar/object
   fields return HTTP 400 with a specific message.
2. The requested engine must be present in `ListEngines`, and
   `supportedTestTypes` must contain the test type; otherwise HTTP 400.
   Orchestrator failure during this lookup returns HTTP 503.
3. Engine-specific config validation happens in the orchestrator after the row
   is accepted. An invalid engine config therefore produces an HTTP 202 run
   that transitions to `FAILED` with `errorMessage` (visible through GET/SSE);
   it does not change the POST response.

Response `RunResponse` (also returned by `GET /api/runs` and
`GET /api/runs/{id}`):

```json
{
  "id": "dd0e6f9c-5bd1-4228-a931-164dc787521d",
  "testType": "STRESS",
  "engine": "k6",
  "targetUrl": "http://demo-api:8080/fast",
  "config": {"maxVus":4,"durationSeconds":8},
  "status": "QUEUED",
  "summary": null,
  "errorMessage": null,
  "createdAt": "2026-12-25T17:41:07.169853Z",
  "startedAt": null,
  "finishedAt": null
}
```

| Field | Meaning |
| --- | --- |
| `id` | UUID of the run |
| `testType` | Normalized upper-case test type |
| `engine` | Normalized lower-case engine name from the catalog |
| `targetUrl` | Validated target URL |
| `config` | Parsed JSON object |
| `status` | `QUEUED`, `RUNNING`, `COMPLETED`, `FAILED`, or `CANCELLED` |
| `summary` | Engine summary object on completion/failure when available, else `null` |
| `errorMessage` | Failure/cancellation message, or `null` |
| `createdAt` | Insert timestamp, RFC 3339 UTC |
| `startedAt` | First non-terminal engine event timestamp (`markRunning`), or `null` |
| `finishedAt` | Terminal timestamp, or `null` |

Status/event semantics:

- The row starts `QUEUED`. The first non-terminal orchestrator event
  (normally `PROVISIONING`) updates it to `RUNNING` and sets `startedAt`.
- `COMPLETED` is stored with the engine summary when the orchestrator emits a
  successful terminal event.
- `FAILED` stores `errorMessage`; `summary` may still be present for a run
  whose k6 thresholds failed (non-zero engine exit with parseable summary).
- `CANCELLED` stores `errorMessage: "run cancelled"` (or an orchestrator
  failure-to-execute message when execution never started).
- `RunEventHub` publishes the terminal SSE event only after the database
  update completes.

### `GET /api/runs`

Returns an array of `RunResponse`, newest first (`created_at DESC, id DESC`).
Returns `[]` when no runs exist.

### `GET /api/runs/{id}`

Returns one `RunResponse` by UUID. Malformed UUID -> HTTP 400
`{"error":"invalid id"}`; unknown UUID -> HTTP 404
`{"error":"run not found"}`.

### `POST /api/runs/{id}/cancel`

Requests cancellation of a non-terminal run.

```json
{"id":"13a2d873-2442-4945-863a-85dd222b649a","cancelled":true,"message":"cancellation requested"}
```

Behavior:

- Unknown UUID -> HTTP 404 `{"error":"run not found"}`.
- Run already `COMPLETED`, `FAILED`, or `CANCELLED` -> HTTP 409
  `{"error":"run is not active"}`.
- Calls orchestrator `CancelRun` with a 3s deadline and also requests local
  cancellation of the API's async gRPC call context. If the orchestrator
  reports that the run is no longer active and the database row is terminal,
  the API returns HTTP 409; otherwise it returns HTTP 200 with
  `cancelled: true`.
- Orchestrator RPC failure -> HTTP 503
  `{"error":"orchestrator unavailable: ..."}`.
- Cancellation is asynchronous from the client's perspective: the run later
  reaches `CANCELLED`, emits a terminal SSE event, and its runner container is
  force-removed. A second cancel after that returns HTTP 409.

### `GET /api/runs/{id}/stream` (SSE)

`Content-Type: text/event-stream`, using SSE event name `run`:

```text
event:run
data: {"runId":"dd0e6f9c-5bd1-4228-a931-164dc787521d","stage":"RUNNING","logLine":"...","summary":null,"errorMessage":null,"timestamp":"2026-12-25T17:41:16.008745755Z"}

event:run
data: {"runId":"dd0e6f9c-5bd1-4228-a931-164dc787521d","stage":"COMPLETED","logLine":"","summary":{"passed":true,"totalRequests":27342,"requestsPerSecond":3400.43,"errorRate":0,"avgLatencyMs":0.42,"minLatencyMs":0.07,"p95LatencyMs":0.53,"p99LatencyMs":1.16,"maxLatencyMs":56.92},"errorMessage":null,"timestamp":"2026-12-25T17:41:16.372126Z"}
```

Data fields:

| Field | Meaning |
| --- | --- |
| `runId` | Run UUID |
| `stage` | `PROVISIONING`, `RUNNING`, `TEARDOWN`, `COMPLETED`, `FAILED`, or `CANCELLED` |
| `logLine` | Log line for non-terminal events; empty for terminal snapshots/events |
| `summary` | Summary object on success (and some failures), else `null` |
| `errorMessage` | Failure/cancellation reason on terminal events, else `null` |
| `timestamp` | RFC 3339 UTC event timestamp |

Stream behavior:

- Unknown run -> HTTP 404 JSON before the stream starts. Malformed UUID ->
  HTTP 400 JSON.
- For an active run, subscribes to the in-memory `RunEventHub` and replays
  buffered events in order, then forwards live events. Each active run buffers
  up to 2000 events; when full it evicts the oldest log event first, otherwise
  the oldest event. The buffer contains stage/log/summary events only; it is
  not persisted across API restarts.
- On a terminal event (`COMPLETED`, `FAILED`, `CANCELLED`), the server sends
  the event (with summary/error) and completes the SSE response.
- If the run is already terminal when the subscriber connects, the server
  reads the latest database row and sends exactly one snapshot event using the
  terminal status as `stage` and a timestamp from `finishedAt` (falling back to
  `startedAt`/`createdAt`), then closes the stream.
- Nginx proxies matching streaming paths with `proxy_buffering off` and
  `proxy_cache off`, so events arrive incrementally through the web port.
- Logs are not persisted in PostgreSQL; only final `summary` and
  `errorMessage` are stored.

### Error responses

API exceptions return JSON with an `error` string:

```json
{"error":"engine \"k6\" does not support test type \"SMOKE\""}
```

| Status | When |
| --- | --- |
| 400 | Malformed JSON request body, invalid/missing fields, invalid URL/config shape, invalid UUID, unknown/unsupported engine on create |
| 404 | Unknown run UUID on read, stream, or cancel |
| 409 | Cancel requested for a terminal run, or the run finished before cancellation could be accepted |
| 503 | Orchestrator unavailable during engine catalog lookup or cancellation RPC |

Engine failures, timeouts, invalid engine-specific configs, and parsing errors
are run outcomes (`FAILED`), not synchronous HTTP 5xx responses from `POST
/api/runs`.

### Engine request and summary contracts

Engines are registered in Go and discoverable through `GET /api/engines`.
`engine` and `testType` on the REST request must match the registry.

#### `hurl` — `SMOKE`

- Image: `ghcr.io/orange-opensource/hurl:latest`
- Command: `hurl --test --no-color --json /tmp/test.hurl`
- Deterministic script generated from `config`; injected at `/tmp/test.hurl`.
- Container limits: 128 MiB memory, 0.5 CPU, 128 pids, 60s timeout.
- Unknown config fields are rejected.

`config` shape:

```json
{
  "checks": [
    {
      "name": "smoke /health",
      "method": "GET",
      "path": "/health",
      "expectedStatus": 200,
      "maxDurationMs": 1000,
      "bodyContains": "\"status\":\"ok\"",
      "headers": {"Accept": "application/json"},
      "body": {"ping": true}
    }
  ]
}
```

| Field | Rules |
| --- | --- |
| `checks` | Required array of 1–50 checks |
| `name` | Optional label (control characters rejected); used in generated script comments |
| `method` | Optional HTTP method, default `GET`; upper-case letters/digits/hyphens |
| `path` | Relative URL path starting with `/`, resolved against request `targetUrl`; mutually exclusive with `target_url` |
| `target_url` | Absolute `http`/`https` URL for this check; one of `path` or `target_url` is required |
| `expectedStatus` | Optional HTTP status assertion; default `200`; must be 100–599 |
| `maxDurationMs` | Optional non-negative assertion; generates `duration < N` when > 0 |
| `bodyContains` | Optional response body substring assertion |
| `headers` | Optional string map; header names must be valid tokens and values must not contain CR/LF/NUL |
| `body` | Optional JSON string or JSON value; objects/arrays are compacted and sent as base64 request body |

Summary keys:

| Key | Meaning |
| --- | --- |
| `passed` | True only when exit code is 0, every Hurl result succeeded, at least one check ran, and no check failed |
| `totalChecks` | Number of executed checks |
| `passedChecks` / `failedChecks` | Counts derived from check assertions/calls |
| `durationMs` | Sum of Hurl file result durations |
| `checks` | Array of `{name, method, url, passed, status, durationMs, errors?}`; `errors` appears on failures |

`checks[].name` in the summary is derived from method + resolved URL (or
`check-N` fallback); Hurl does not echo the script-comment config name.

#### `k6` — `LOAD`, `STRESS`, `SPIKE`, `SOAK`

- Image: `grafana/k6:2.4.0`
- Command: `k6 run --no-color /tmp/script.js`; environment
  `K6_NO_USAGE_REPORT=true`.
- Deterministic script generated from `config`; injected at `/tmp/script.js`.
- Script sends `GET` requests to `targetUrl` (for web submissions, base URL +
  selected path). Thresholds: `http_req_failed: ['rate<0.01']`,
  `checks: ['rate>0.99']`.
- Summary is emitted by `handleSummary` via k6's `stdout` mapping wrapped in
  `__CRUCIBLE_SUMMARY_START__` / `__CRUCIBLE_SUMMARY_END__` markers. The parser
  also decodes logrus-escaped `console.log` output if present.
- Container limits: 512 MiB memory, 1 CPU, 256 pids; timeout is sum of stage
  durations + 30s post-run grace.
- Unknown config fields, negative values, and non-finite summary metrics are
  rejected.

Config fields (integers):

| Field | Applies to | Rules |
| --- | --- | --- |
| `durationSeconds` | All | Required; 1–3600 |
| `vus` | LOAD, SOAK | Required; 1–500 |
| `maxVus` | STRESS | Required; 1–500; `durationSeconds >= 4` |
| `peakVus` | SPIKE | Required; 1–500; `durationSeconds >= 3` |
| `baselineVus` | SPIKE | Optional; defaults to `vus` if present else 1; must be less than `peakVus` |
| `spikeSeconds` | SPIKE | Optional; default `max(1, durationSeconds/5)`; must be 1..`durationSeconds-2` |
| `rampUpSeconds` | SOAK | Optional; default `max(1, durationSeconds/10)`; max 3600 |
| `rampDownSeconds` | SOAK | Optional; default `max(1, durationSeconds/10)`; max 3600 |

Generated stage layouts:

- `LOAD`: one constant stage at `vus` for `durationSeconds`.
- `STRESS`: `durationSeconds` split evenly across four stages targeting
  `max(1, 25% maxVus)`, `max(1, 60% maxVus)`, `maxVus`, then `0`; remainder
  seconds go to earlier stages.
- `SPIKE`: baseline for the first part, `peakVus` for `spikeSeconds`, baseline
  for recovery; remaining time is split between baseline (floor) and recovery.
- `SOAK`: ramp to `vus` over `rampUpSeconds`, hold for `durationSeconds`, ramp
  down over `rampDownSeconds`.

Summary keys:

```json
{
  "passed": true,
  "totalRequests": 27342,
  "requestsPerSecond": 3400.43,
  "errorRate": 0,
  "avgLatencyMs": 0.42,
  "minLatencyMs": 0.07,
  "p95LatencyMs": 0.53,
  "p99LatencyMs": 1.16,
  "maxLatencyMs": 56.92
}
```

| Key | Meaning |
| --- | --- |
| `passed` | True only when k6 exit code is 0, thresholds passed, `errorRate <= 0.01`, and check rate `>= 0.99` |
| `totalRequests` | Total `http_reqs` count |
| `requestsPerSecond` | `http_reqs` rate, rounded to 2 decimals |
| `errorRate` | `http_req_failed` rate, rounded to 4 decimals |
| Latency keys | `http_req_duration` aggregate values in ms, rounded to 2 decimals |

A non-zero k6 exit can still persist a parseable summary (with `passed:
false`) plus `errorMessage`; if markers/JSON cannot be parsed, the run is
`FAILED` without a summary.

### CORS

`/api/**` allows the origins in `crucible.cors.allowed-origins` (default
`http://localhost:5173,http://127.0.0.1:5173`) with
GET/POST/PUT/PATCH/DELETE/OPTIONS. Configured origins are trimmed and blank
entries are dropped.

### `GET /actuator/health`

Standard Spring Actuator payload with liveness/readiness groups:

```json
{"groups":["liveness","readiness"],"status":"UP"}
```

## Orchestrator gRPC (port 50051 on `127.0.0.1`)

Source: `proto/orchestrator.proto` · package `crucible.orchestrator.v1` ·
service `OrchestratorService`.

```proto
service OrchestratorService {
  rpc CheckEngineHealth(HealthRequest) returns (HealthResponse);
  rpc StreamEnginePulse(PulseRequest) returns (stream PulseEvent);
  rpc StartTestRun(TestRunRequest) returns (stream RunEvent);
  rpc CancelRun(CancelRunRequest) returns (CancelRunResponse);
  rpc ListEngines(ListEnginesRequest) returns (ListEnginesResponse);
}
```

Transport in Compose is plaintext HTTP/2 (`ssl.enabled=false`) on the private
network. The API channel defaults to `target: dns:///orchestrator:50051` and
keepalive `time: 30s`, `timeout: 10s`, `without-calls: true`.

Server-side limits/hardening: max concurrent streams 64; unary and stream panic
recovery interceptors return gRPC `INTERNAL` instead of crashing; graceful
shutdown is capped at 5s.

### `CheckEngineHealth`

| Field | Type | Meaning |
| --- | --- | --- |
| `healthy` | bool | Docker `Info` and running `ContainerList` both succeeded within the shared 2s Docker timeout |
| `docker_version` | string | Engine server version |
| `running_containers` | int32 | Containers with status `running` |
| `orchestrator_version` | string | Build version (`0.1.0`) |
| `error_message` | string | Raw error when `healthy` is false |

The RPC itself succeeds (gRPC OK) even if Docker is down: `healthy=false` plus
`error_message` describe the problem. If the caller's deadline expires first,
the client sees gRPC `DEADLINE_EXCEEDED`. There is no separate Docker `Ping`
call.

### `StreamEnginePulse`

| Field | Type | Meaning |
| --- | --- | --- |
| `timestamp` | string | RFC 3339 UTC timestamp |
| `active_containers` | int32 | Running containers at that moment |

One event is emitted immediately, then every 2 seconds; each Docker container
list has a 2s timeout. Docker errors end the stream with gRPC `UNAVAILABLE`.
Client cancellation ends it via the stream context (`Canceled` /
`DeadlineExceeded` are propagated, not masked). Orchestrator shutdown ends the
stream with `UNAVAILABLE` and message `orchestrator shutting down`.

### `ListEngines`

Request is empty. `ListEnginesResponse.engines[]` contains:

| Field | Type | Meaning |
| --- | --- | --- |
| `name` | string | Engine name, sorted by name (`hurl`, `k6`) |
| `default_image` | string | Default runner image |
| `supported_test_types` | repeated string | Supported test types in engine order |

Currently returns `hurl` (`SMOKE`) and `k6` (`LOAD`, `STRESS`, `SPIKE`,
`SOAK`).

### `StartTestRun`

Server-streaming RPC. Request:

| Field | Type | Meaning |
| --- | --- | --- |
| `run_id` | string | Required caller-supplied run identifier; duplicate active IDs return `ALREADY_EXISTS` |
| `test_type` | string | Required; upper-cased; must be supported by the engine |
| `engine` | string | Required; must exist in the registry |
| `target_url` | string | Required absolute `http`/`https` target |
| `config_json` | string | Required JSON object consumed by the engine |

Streamed `RunEvent`:

| Field | Type | Meaning |
| --- | --- | --- |
| `run_id` | string | Run identifier |
| `stage` | string | `PROVISIONING`, `RUNNING`, `TEARDOWN`, `COMPLETED`, `FAILED`, or `CANCELLED` |
| `log_line` | string | Log line for stage events; empty on terminal events |
| `summary_json` | string | JSON summary object string on terminal events when available |
| `error_message` | string | Terminal failure/cancellation message when applicable |
| `timestamp` | string | RFC 3339 UTC timestamp (nanosecond precision from Go) |

Lifecycle and error behavior:

1. Request validation (missing run ID/test type, unknown engine, unsupported
   test type, invalid target URL or engine config) fails before any event with
   gRPC `INVALID_ARGUMENT`.
2. Typical events: `PROVISIONING` logs (image inspect/pull, container create,
   file injection, start), `RUNNING` logs (demuxed stdout/stderr with summary
   marker block filtered out), `TEARDOWN` removal log, then one terminal event
   (`COMPLETED`/`FAILED`/`CANCELLED`).
3. Runner failures, timeouts, summary parse errors, and user cancellation are
   reported as a terminal `FAILED`/`CANCELLED` event in the stream; the stream
   still ends successfully (gRPC OK) after emitting it.
4. The executor always attempts force-removal of the created container before
   emitting the terminal event. A run timeout is derived from the engine spec
   (Hurl 60s; k6 stage total + 30s).
5. If the RPC stream closes/cancels, the run context cancels, the container is
   killed (if running) and force-removed, and the RPC returns the context
   status. Without a configured executor, `StartTestRun` returns
   `UNIMPLEMENTED`.

### `CancelRun`

Request `CancelRunRequest{run_id}`; response:

| Field | Type | Meaning |
| --- | --- | --- |
| `cancelled` | bool | True if an active run with that ID existed and cancellation was signaled |
| `message` | string | `cancellation requested` or `run is not active` |

Blank `run_id` -> `INVALID_ARGUMENT`; no executor -> `UNIMPLEMENTED`.
Cancellation is cooperative: the executor kills the runner container, drains
logs, force-removes it, and emits a terminal `CANCELLED` event. Inactive/unknown
run IDs return `cancelled=false` rather than an RPC error.

### Standard services and CLI modes

- `grpc.health.v1.Health` → `SERVING` for `""` and for the orchestrator service.
  Always enabled.
- gRPC server reflection (`grpc.reflection.v1` and `v1alpha`) is enabled by
  default. Set `ENABLE_REFLECTION=false` to disable it; invalid values log a
  warning and fall back to enabled.
- `orchestrator --healthcheck` dials `127.0.0.1:${GRPC_PORT:-50051}` and calls
  `grpc.health.v1.Health/Check` with a 3s timeout. Exit code 0 means `SERVING`;
  Compose uses this for the orchestrator healthcheck.

### grpcurl examples

```bash
docker run --rm --network crucible-net fullstorydev/grpcurl -plaintext orchestrator:50051 list
docker run --rm --network crucible-net fullstorydev/grpcurl -plaintext -d '{}' \
  orchestrator:50051 crucible.orchestrator.v1.OrchestratorService/CheckEngineHealth
docker run --rm --network crucible-net fullstorydev/grpcurl -plaintext -d '{}' \
  orchestrator:50051 crucible.orchestrator.v1.OrchestratorService/ListEngines
docker run --rm --network crucible-net fullstorydev/grpcurl -plaintext -max-time 5 -d '{}' \
  orchestrator:50051 crucible.orchestrator.v1.OrchestratorService/StreamEnginePulse
'{"service":""}' | docker run --rm -i --network crucible-net fullstorydev/grpcurl \
  -plaintext -d '@' orchestrator:50051 grpc.health.v1.Health/Check
```

PowerShell note: pipe the JSON health request (`-d '@'`) instead of using
inline JSON inside single quotes, which PowerShell strips. PowerShell 5 also
strips embedded JSON quotes from native command arguments; prefer a temp file
with `curl.exe --data-binary "@file"` or `Invoke-RestMethod` when testing the
HTTP API from PowerShell.

## Demo target (port 8081 on `127.0.0.1`, 8080 in the container)

Single-file Go `net/http` server, dependency-free. Numeric query parameters are
clamped: invalid or negative values fall back to the default; values above the
maximum are capped. Server timeouts: ReadHeader 5s, Read 15s, Write 15s, Idle
60s. SIGINT/SIGTERM performs graceful shutdown with a 5s cap. Client disconnect
cancels `/slow` and `/cpu-burn` via the request context. Under Compose it runs
as uid `10001` with limits of 512 MiB memory, 1 CPU, and 64 pids.

| Method & path | Params | Default / max | Behavior |
| --- | --- | --- | --- |
| `GET /health` | — | — | `{"status":"ok"}` |
| `GET /fast` | — | — | Immediate `{"ok":true,"mode":"fast"}` |
| `GET /slow` | `ms` | 500 / 10000 | Sleeps using a timer; exits early if the client disconnects; returns `{"slept_ms":n}` |
| `GET /cpu-burn` | `ms` | 200 / 10000 | Busy-loops until `ms` elapses or the client disconnects; returns `{"burned_ms":n,"iterations":n}` where `iterations` is the actual loop increment count |
| `POST /mem-leak` | `mb` | 10 / 1024 | Allocates and retains `mb` MiB (intentional leak); returns `{"leaked_mb":n,"retained_mb":total}`. `mb=0` returns HTTP 400 `{"error":"mb must be at least 1"}` |
| `POST /mem-reset` | — | — | Drops retained memory, runs GC; returns `{"reset":true,"retained_mb":0}` |

Examples:

```bash
curl -s http://127.0.0.1:8081/health
curl -s 'http://127.0.0.1:8081/slow?ms=300'
curl -s 'http://127.0.0.1:8081/cpu-burn?ms=150'
curl -s -X POST 'http://127.0.0.1:8081/mem-leak?mb=4'
curl -s -w '\nHTTP %{http_code}\n' -X POST 'http://127.0.0.1:8081/mem-leak?mb=0'   # HTTP 400
curl -s -X POST http://127.0.0.1:8081/mem-reset
```

When runner containers execute in `crucible-net`, they reach the demo target by
Compose service name, e.g. `http://demo-api:8080/health` or
`http://demo-api:8080/fast`.
