# API Contract

Three surfaces: the control-plane REST API, the orchestrator gRPC service, and
the demo target's HTTP endpoints.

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

CORS: `/api/**` allows the origins in `crucible.cors.allowed-origins`
(default `http://localhost:5173,http://127.0.0.1:5173`) with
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
rpc CheckEngineHealth(HealthRequest) returns (HealthResponse);
rpc StreamEnginePulse(PulseRequest) returns (stream PulseEvent);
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
docker run --rm --network crucible-net fullstorydev/grpcurl -plaintext -max-time 5 -d '{}' \
  orchestrator:50051 crucible.orchestrator.v1.OrchestratorService/StreamEnginePulse
'{"service":""}' | docker run --rm -i --network crucible-net fullstorydev/grpcurl \
  -plaintext -d '@' orchestrator:50051 grpc.health.v1.Health/Check
```

PowerShell note: pipe the JSON health request (`-d '@'`) instead of using
inline JSON inside single quotes, which PowerShell strips.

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
