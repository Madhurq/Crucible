# Architecture

Phase 1 wires five services into one local Docker network. Nothing leaves the machine.

## Topology

```mermaid
flowchart LR
  Browser -->|"HTTP 127.0.0.1:3000"| Web["web<br/>Nginx (prod) / Vite (dev)"]
  Web -->|"proxy /api"| API["api<br/>Spring Boot"]
  API -->|"JDBC SELECT 1"| PG[("postgres<br/>PostgreSQL 16")]
  API -->|"gRPC CheckEngineHealth<br/>3s deadline"| ORCH["orchestrator<br/>Go"]
  ORCH -->|"Docker Engine API<br/>2s timeout, socket"| Docker["Docker daemon"]
  Docker --- Demo["demo-api<br/>container"]
```

The browser only talks to the web entry point. Host-published ports are bound
to `127.0.0.1` for local development; the UI still goes through the API.

## Services

| Service | Build | Runtime | Host port | Healthcheck | Responsibility |
| --- | --- | --- | --- | --- | --- |
| `postgres` | image `postgres:16-alpine` | DB | `127.0.0.1:5432` | `pg_isready` | Durable state (volume `postgres-data`) |
| `orchestrator` | `services/orchestrator/Dockerfile` | Go 1.26 / Alpine | `127.0.0.1:50051` | `orchestrator --healthcheck` | gRPC engine health + pulse stream; Docker access |
| `api` | `services/api/Dockerfile` | Java 21 / Alpine JRE | `127.0.0.1:8080` | `/actuator/health` via `wget` | REST control plane; concurrent dependency health aggregation |
| `web` | `apps/web/Dockerfile` | Nginx | `127.0.0.1:3000` | `GET /` via `wget` | Static UI + `/api` reverse proxy + streaming/WebSocket location |
| `demo-api` | `targets/demo-api/Dockerfile` | Go / Alpine | `127.0.0.1:8081` | none (Phase 1) | Load-test target (latency, CPU, memory); 512 MiB / 1 CPU / 64 pids |

All attach to the user-defined bridge network `crucible-net` and resolve each
other by service name.

Compose ordering and healthchecks:

- `postgres`, `orchestrator`, `api`, and `web` define real `healthcheck` blocks.
- `api` `depends_on`: `postgres` (`service_healthy`), `orchestrator` (`service_healthy`).
- `web` `depends_on`: `api` (`service_healthy`).
- `demo-api` stays independent (no healthcheck, no dependents). Compose resource
  limits: `mem_limit: 512m`, `cpus: 1.0`, `pids_limit: 64`.

## gRPC contract

File: `proto/orchestrator.proto`
Package: `crucible.orchestrator.v1`
Go package: `github.com/crucible/crucible/services/orchestrator/gen/orchestratorpb`
Java package: `dev.crucible.api.grpc`

| RPC | Type | Messages |
| --- | --- | --- |
| `CheckEngineHealth` | unary | `HealthRequest {}` → `HealthResponse` |
| `StreamEnginePulse` | server streaming | `PulseRequest {}` → `PulseEvent` every 2s |

- `HealthResponse`: `healthy` (bool), `docker_version` (string), `running_containers` (int32), `orchestrator_version` (string), `error_message` (string).
- `PulseEvent`: `timestamp` (RFC 3339 string), `active_containers` (int32).

Server hardening in `cmd/orchestrator/main.go`:

- Unary and stream panic-recovery interceptors log the panic and return gRPC `INTERNAL` instead of crashing.
- `grpc.MaxConcurrentStreams(64)`.
- `grpc.health.v1.Health` serves `SERVING` for `""` and for `OrchestratorService`.
- gRPC reflection is enabled by default; `ENABLE_REFLECTION=false` disables it
  (invalid values log a warning and fall back to enabled). Health service stays on.
- `--healthcheck` dials `127.0.0.1:${GRPC_PORT:-50051}` and calls
  `grpc.health.v1.Health/Check` with a 3s timeout; exits 0 only on `SERVING`.
- SIGINT/SIGTERM cancels the shared `shutdownCtx`; `GracefulStop()` is capped at
  5s before falling back to `Stop()`.
- Internal Docker calls (`Info`, `ContainerList`) share a 2s timeout. There is no
  separate `Ping` call.

## REST surface

| Endpoint | Semantics |
| --- | --- |
| `GET /api/health` | Always HTTP 200 while the API is up. Body `status` is `UP` only when Postgres, the orchestrator RPC, and Docker are all UP; otherwise `DEGRADED`. |
| `GET /actuator/health` | Spring Actuator (liveness/readiness groups); no custom indicators. |

Health payload:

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

## Request flow: `GET /api/health`

1. Browser → Nginx (or Vite dev proxy) → `api:8080`.
2. API runs two probes concurrently on virtual threads
   (`Executors.newVirtualThreadPerTaskExecutor()`), each bounded at ~3s:
   - `checkPostgres`: `SELECT 1` through `JdbcTemplate` (Hikari
     `connection-timeout: 3000`, JDBC `query-timeout: 3s`).
   - `checkOrchestrator`: blocking gRPC stub with
     `withDeadlineAfter(3, SECONDS)`.
3. API calls `CheckEngineHealth` on the `orchestrator` channel
   (`dns:///orchestrator:50051`, plaintext `ssl.enabled=false`, keepalive
   `time: 30s`, `timeout: 10s`, `without-calls: true`).
4. Orchestrator runs Docker `Info` and `ContainerList(status=running)` under one
   2s Docker timeout (no separate `Ping`).
5. API maps the `HealthResponse` (blank proto defaults → `null`) and returns the
   aggregate JSON. Worst-case latency is ~3s, not ~6s, because the probes run
   concurrently.

The Spring API uses graceful shutdown (`server.shutdown: graceful`,
`spring.lifecycle.timeout-per-shutdown-phase: 10s`).

## Pulse flow

`StreamEnginePulse` sends one event immediately, then one every 2s from a ticker.
Each tick lists running containers with a 2s Docker timeout. Docker errors end
the stream with `UNAVAILABLE`; `context.Canceled` / `context.DeadlineExceeded`
are propagated via `status.FromContextError` rather than masked as `UNAVAILABLE`.
Client cancellation ends the stream via the stream context. When the orchestrator
receives SIGINT/SIGTERM (or is stopped by Compose), `shutdownCtx.Done()` ends the
stream with `UNAVAILABLE: orchestrator shutting down` so graceful stop completes
quickly.

## Failure semantics

| Dependency | Behavior |
| --- | --- |
| PostgreSQL down | `postgres.status=DOWN`, raw JDBC error retained, overall `DEGRADED`, HTTP 200; probe bounded ~3s |
| Orchestrator down | `orchestrator.status=DOWN`, `dockerStatus=UNKNOWN`, raw gRPC error retained; overall `DEGRADED`, HTTP 200. Stopped container returns `UNAVAILABLE` quickly; unresponsive channel hits `DEADLINE_EXCEEDED` at 3s |
| Docker down | RPC returns `healthy=false` + `error_message`, API reports `orchestrator.status=UP`, `dockerStatus=DOWN`, overall `DEGRADED`; UI shows Docker `DOWN` and count `—` |
| API down | Browser sees a network error; UI shows "Control plane unreachable", cards `UNKNOWN`; orchestrator card says "Probe unavailable" and Docker count is `—` |
| Orchestrator RPC down | UI Go Orchestrator card says "Health RPC unreachable" (never "reachable" when DOWN); Docker count is `—` |

## UI and web proxy

- `useHealth` polls every 5s with a chained `setTimeout` scheduled in `finally`
  (no overlapping interval polls); manual refresh aborts any in-flight request;
  unmount clears the timer and aborts the active request.
- `SystemHealth` renders truthful labels: "Health RPC reachable" only when
  `orchestrator.status === 'UP'`, "Health RPC unreachable" when DOWN, "Probe
  unavailable" for UNKNOWN/checking; running-container count `—` unless
  `dockerStatus === 'UP'`.
- Nginx serves static files and proxies `/api/` to `api:8080`.
- Nginx `map $http_upgrade $connection_upgrade` plus
  `location ~ ^/api/.*/(stream|events|ws)` sets HTTP/1.1, `Upgrade`/`Connection`,
  `proxy_buffering off`, `proxy_cache off`, and `proxy_read_timeout 3600s`.
  (No streaming REST endpoint exists yet in Phase 1; this prepares the proxy.)

## Security posture (Phase 1)

- Local only: all host ports bind `127.0.0.1`; plaintext gRPC runs on the
  private bridge network; no authentication.
- Orchestrator mounts `/var/run/docker.sock` (effectively root on the host), so
  never expose it publicly. Compose drops all capabilities
  (`cap_drop: [ALL]`) and sets `no-new-privileges:true`; it keeps the container's
  default user because Docker socket access dictates the setup. Do not add a
  Docker socket proxy.
- API runs as non-root `crucible`; demo-api runs as non-root uid `10001` with
  Compose memory/CPU/pid limits.
- `/api/health` intentionally returns helpful local error messages; do not strip
  them from the diagnostic payload.
