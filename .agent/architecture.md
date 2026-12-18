# Architecture

Phase 1 wires five services into one local Docker network. Nothing leaves the machine.

## Topology

```mermaid
flowchart LR
  Browser -->|"HTTP :3000"| Web["web<br/>Nginx (prod) / Vite (dev)"]
  Web -->|"proxy /api"| API["api<br/>Spring Boot"]
  API -->|"JDBC SELECT 1"| PG[("postgres<br/>PostgreSQL 16")]
  API -->|"gRPC CheckEngineHealth"| ORCH["orchestrator<br/>Go"]
  ORCH -->|"Docker Engine API<br/>/var/run/docker.sock"| Docker["Docker daemon"]
  Docker --- Demo["demo-api<br/>container"]
```

The browser never talks to the orchestrator or PostgreSQL directly.

## Services

| Service | Build | Runtime | Host port | Responsibility |
| --- | --- | --- | --- | --- |
| `postgres` | image `postgres:16-alpine` | DB | 5432 | Durable state (volume `postgres-data`); health probe only in Phase 1 |
| `orchestrator` | `services/orchestrator/Dockerfile` | Go / Alpine | 50051 | gRPC engine health + pulse stream; Docker access |
| `api` | `services/api/Dockerfile` | Java 21 / Alpine JRE | 8080 | REST control plane; dependency health aggregation |
| `web` | `apps/web/Dockerfile` | Nginx | 3000 | Static UI + `/api` reverse proxy |
| `demo-api` | `targets/demo-api/Dockerfile` | Go / Alpine | 8081 | Load-test target (latency, CPU, memory) |

All attach to the user-defined bridge network `crucible-net`.
Compose ordering: `api` waits for `postgres` (healthy) and `orchestrator` (started); `web` waits for `api` (started).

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

The orchestrator also serves `grpc.health.v1.Health` (SERVING) and gRPC reflection.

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
2. API runs `SELECT 1` through `JdbcTemplate` (Hikari pool).
3. API calls `CheckEngineHealth` on the blocking stub with a 2s deadline.
4. Orchestrator runs Docker `Ping`, `Info`, and `ContainerList(status=running)` with a 3s timeout.
5. API maps the `HealthResponse` (proto defaults → `null`) and returns the aggregate JSON.

## Pulse flow

`StreamEnginePulse` sends one event immediately, then one every 2s from a ticker.
Each tick lists running containers with a 3s timeout. Docker errors terminate the
stream with `UNAVAILABLE`; client cancellation ends it via the stream context.

## Failure semantics

| Dependency | Behavior |
| --- | --- |
| PostgreSQL down | `postgres.status=DOWN`, overall `DEGRADED`, HTTP 200 |
| Orchestrator down | `orchestrator.status=DOWN`, `dockerStatus=UNKNOWN`, overall `DEGRADED`, HTTP 200 |
| Docker down | RPC returns `healthy=false` + `error_message`, `dockerStatus=DOWN`, overall `DEGRADED` |
| API down | Browser sees a network error; UI shows "Control plane unreachable" |

## Security posture (Phase 1)

Local only, no authentication, plaintext gRPC on a private bridge network.
The orchestrator mounts the Docker socket, which is effectively root on the
host; acceptable for a local dev harness, never expose it publicly.
