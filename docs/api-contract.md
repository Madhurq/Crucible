# API Contract

Three surfaces: the control-plane REST API, the orchestrator gRPC service, and
the demo target's HTTP endpoints.

## Control plane (Spring Boot, port 8080)

### `GET /api/health`

Always returns HTTP 200 while the API process is alive. Dependency failures are
reported in the body, never as a 5xx from this endpoint.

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
| `postgres.status` | Result of a live `SELECT 1` |
| `postgres.error` | JDBC failure message, or `null` |
| `orchestrator.status` | `UP` if `CheckEngineHealth` returned; `DOWN` on any RPC error |
| `orchestrator.dockerStatus` | `UP`/`DOWN` from the RPC's `healthy` flag; `UNKNOWN` if the RPC failed |
| `orchestrator.dockerVersion` | Docker server version, or `null` |
| `orchestrator.runningContainers` | Running containers seen by the orchestrator |
| `orchestrator.orchestratorVersion` | Orchestrator build version, or `null` |
| `orchestrator.error` | gRPC status or Docker error message, or `null` |

Example, everything healthy:

```json
{"status":"UP","api":"UP","postgres":{"status":"UP","error":null},"orchestrator":{"status":"UP","dockerStatus":"UP","dockerVersion":"29.8.2","runningContainers":5,"orchestratorVersion":"0.1.0","error":null}}
```

Example, orchestrator unreachable:

```json
{"status":"DEGRADED","api":"UP","postgres":{"status":"UP","error":null},"orchestrator":{"status":"DOWN","dockerStatus":"UNKNOWN","dockerVersion":null,"runningContainers":0,"orchestratorVersion":null,"error":"DEADLINE_EXCEEDED: CallOptions deadline exceeded after 1.999723889s. ..."}}
```

Example, PostgreSQL unreachable:

```json
{"status":"DEGRADED","api":"UP","postgres":{"status":"DOWN","error":"Failed to obtain JDBC Connection"},"orchestrator":{"status":"UP","dockerStatus":"UP","dockerVersion":"29.8.2","runningContainers":4,"orchestratorVersion":"0.1.0","error":null}}
```

CORS: `/api/**` allows the origins in `crucible.cors.allowed-origins`
(default `http://localhost:5173,http://127.0.0.1:5173`) with GET/POST/PUT/PATCH/
DELETE/OPTIONS.

### `GET /actuator/health`

Standard Spring Actuator payload with liveness/readiness groups:

```json
{"groups":["liveness","readiness"],"status":"UP"}
```

## Orchestrator gRPC (port 50051)

Source: `proto/orchestrator.proto` · package `crucible.orchestrator.v1` ·
service `OrchestratorService`.

```proto
rpc CheckEngineHealth(HealthRequest) returns (HealthResponse);
rpc StreamEnginePulse(PulseRequest) returns (stream PulseEvent);
```

### `HealthResponse`

| Field | Type | Meaning |
| --- | --- | --- |
| `healthy` | bool | Docker ping/info/list all succeeded |
| `docker_version` | string | Engine server version |
| `running_containers` | int32 | Containers with status `running` |
| `orchestrator_version` | string | Build version (`0.1.0`) |
| `error_message` | string | Populated when `healthy` is false |

The RPC itself succeeds even if Docker is down: `healthy=false` plus
`error_message` describe the problem.

### `PulseEvent`

| Field | Type | Meaning |
| --- | --- | --- |
| `timestamp` | string | RFC 3339 UTC timestamp |
| `active_containers` | int32 | Running containers at that moment |

One event is emitted immediately, then every 2 seconds. Docker errors end the
stream with gRPC `UNAVAILABLE`.

### Standard services

- `grpc.health.v1.Health` → `SERVING` for `""` and for the orchestrator service.
- gRPC server reflection (`grpc.reflection.v1` and `v1alpha`).

### grpcurl examples

```bash
docker run --rm --network crucible-net fullstorydev/grpcurl -plaintext orchestrator:50051 list
docker run --rm --network crucible-net fullstorydev/grpcurl -plaintext -d '{}' \
  orchestrator:50051 crucible.orchestrator.v1.OrchestratorService/CheckEngineHealth
docker run --rm --network crucible-net fullstorydev/grpcurl -plaintext -max-time 5 -d '{}' \
  orchestrator:50051 crucible.orchestrator.v1.OrchestratorService/StreamEnginePulse
```

## Demo target (port 8081 on the host, 8080 in the container)

Single-file Go `net/http` server. Numeric query parameters are clamped:
invalid or negative values fall back to the default; values above the maximum
are capped.

| Method & path | Params | Default / max | Behavior |
| --- | --- | --- | --- |
| `GET /health` | — | — | `{"status":"ok"}` |
| `GET /fast` | — | — | Immediate `{"ok":true,"mode":"fast"}` |
| `GET /slow` | `ms` | 500 / 10000 | Sleeps, then `{"slept_ms":n}` |
| `GET /cpu-burn` | `ms` | 200 / 10000 | Busy-loops, then `{"burned_ms":n,"iterations":n}` |
| `POST /mem-leak` | `mb` | 10 / 1024 | Allocates and retains n MiB (intentional leak); returns `{"leaked_mb":n,"retained_mb":total}` |
| `POST /mem-reset` | — | — | Drops retained memory, runs GC; returns `{"reset":true,"retained_mb":0}` |

Examples:

```bash
curl -s http://localhost:8081/health
curl -s 'http://localhost:8081/slow?ms=300'
curl -s 'http://localhost:8081/cpu-burn?ms=150'
curl -s -X POST 'http://localhost:8081/mem-leak?mb=4'
curl -s -X POST http://localhost:8081/mem-reset
```
