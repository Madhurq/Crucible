# Architecture

## Goals

Crucible should let a developer stress-test a service without sending traffic
to a cloud provider, without clone-and-configure friction, and without
non-deterministic results. Phase 1 builds the skeleton that makes that possible:
a UI, a control plane, an orchestrator with real access to the container engine,
a database, and a demo target to point at.

## System diagram

```mermaid
flowchart LR
  Browser -->|"HTTP 127.0.0.1:3000"| Web["web<br/>Nginx / Vite dev"]
  Web -->|"proxy /api"| API["api<br/>Spring Boot"]
  API -->|"JDBC SELECT 1"| PG[("postgres<br/>PostgreSQL 16")]
  API -->|"gRPC CheckEngineHealth<br/>3s deadline"| ORCH["orchestrator<br/>Go"]
  ORCH -->|"Docker Engine API<br/>2s timeout"| Docker["Docker daemon"]
  Docker --- Demo["demo-api container"]
```

The browser only talks to the web entry point. Host-published ports bind
`127.0.0.1` only for local development, and the UI still goes through the API.

## Services

### `web` — React workbench

React 19 + Vite 8 + TypeScript + Tailwind 4. A dark, minimal workbench shell with
a sidebar (New Run, Targets, Run History — disabled placeholders in Phase 1) and a
live **System Health** panel. In development Vite proxies `/api` to
`localhost:8080`; in the container Nginx proxies `/api` to `api:8080`.

- Polls `/api/health` every 5 seconds using a chained `setTimeout` scheduled in
  `finally` (no overlapping interval polls), aborts in-flight requests, and
  cleans up on unmount.
- Health cards render only truthful states: "Health RPC reachable" when the
  orchestrator status is `UP`, "Health RPC unreachable" when it is `DOWN`,
  "Probe unavailable" otherwise. The Docker running-container count is shown as
  `—` unless `dockerStatus` is `UP`.
- Nginx includes a WebSocket upgrade map and a streaming location matching
  `^/api/.*/(stream|events|ws)` with HTTP/1.1, `proxy_buffering off`,
  `proxy_cache off`, and `proxy_read_timeout 3600s` for future long-lived
  endpoints.

### `api` — Spring Boot control plane

Java 21, Spring Boot 4.2.0, Maven wrapper 3.9.12. It exposes `GET /api/health`,
which aggregates two live probes run **concurrently** on virtual threads:

1. `SELECT 1` through `JdbcTemplate` against PostgreSQL (Hikari connection
   timeout 3s, JDBC query timeout 3s).
2. `CheckEngineHealth` over gRPC against the Go orchestrator (3-second deadline).

The gRPC client is injected with `@ImportGrpcClients` from
`spring-boot-starter-grpc-client`; the Java stubs are generated from the shared
proto by `io.github.ascopes:protobuf-maven-plugin` 5.1.12. The channel targets
`dns:///orchestrator:50051` with plaintext gRPC (`ssl.enabled=false`) and
keepalive configured under
`spring.grpc.client.channel.orchestrator.keepalive` (`time: 30s`,
`timeout: 10s`, `without-calls: true`). Graceful shutdown is enabled
(`server.shutdown: graceful`, `spring.lifecycle.timeout-per-shutdown-phase: 10s`).
Actuator provides standard liveness/readiness health.

### `orchestrator` — Go gRPC service

Go 1.26 service (`golang:1.26-alpine` builder, `alpine:3.23` runtime). Owns all
Docker Engine access through the official Moby Go client
(`client.New(client.FromEnv)`). It implements:

- `CheckEngineHealth`: Docker `Info` (server version) and running-container
  count via `ContainerList(status=running)`, both under a 2s internal Docker
  timeout (no separate `Ping` call).
- `StreamEnginePulse`: a server stream emitting an event immediately and then
  every 2 seconds, each backed by a 2s Docker list timeout.

Hardening:

- Unary and stream panic-recovery interceptors log and return gRPC `INTERNAL`.
- `grpc.MaxConcurrentStreams(64)`.
- Registers `grpc.health.v1.Health` (`SERVING` for `""` and the orchestrator
  service) always; gRPC reflection is gated behind `ENABLE_REFLECTION`
  (default `true`).
- `--healthcheck` dials `127.0.0.1` and calls `grpc.health.v1.Health/Check`
  with a 3s timeout (used by Compose).
- SIGINT/SIGTERM cancels the shared shutdown context; active pulse streams end
  with `UNAVAILABLE: orchestrator shutting down`; `GracefulStop` is capped at
  5s before forcing `Stop()`.
- Docker errors during streaming return `UNAVAILABLE`; context cancellation and
  deadline errors keep their gRPC context status instead of being masked.

### `postgres` — PostgreSQL 16

Persistent volume `postgres-data`, healthchecked with `pg_isready`. Phase 1 has
no schema; it proves the JDBC path and reserves the datastore for later phases.

### `demo-api` — load-test target

A single-file Go `net/http` server with endpoints for normal responses, latency,
CPU burn, and an intentional memory leak. It is dependency-free, cancels
`/slow` and `/cpu-burn` when the client disconnects, rejects
`POST /mem-leak?mb=0` with HTTP 400, and uses explicit HTTP server timeouts plus
graceful SIGTERM shutdown. It exists to be the first subject of the benchmark
engine. Compose limits it to 512 MiB memory, 1 CPU, and 64 pids, running as
non-root uid `10001`.

## The contract

`proto/orchestrator.proto` is the single source of truth, shared by Go and Java:

```proto
service OrchestratorService {
  rpc CheckEngineHealth(HealthRequest) returns (HealthResponse);
  rpc StreamEnginePulse(PulseRequest) returns (stream PulseEvent);
}
```

Go stubs are generated with `protoc-gen-go`/`protoc-gen-go-grpc` and committed so
host builds work without `protoc`. Java stubs are generated at Maven build time
into `target/`. The proto stays import-free (timestamps are RFC 3339 strings) so
generation works on every toolchain in use.

## Request lifecycle: `/api/health`

```mermaid
sequenceDiagram
  participant U as Browser
  participant W as Web (Nginx/Vite)
  participant A as Spring API
  participant P as PostgreSQL
  participant O as Go orchestrator
  participant D as Docker Engine

  U->>W: GET /api/health
  W->>A: GET /api/health (proxy)
  par Concurrent probes (virtual threads, ~3s bound each)
    A->>P: SELECT 1
    P-->>A: 1
  and
    A->>O: CheckEngineHealth (3s deadline)
    O->>D: Info + ContainerList(status=running) (2s timeout)
    D-->>O: Docker 29.x, N containers
    O-->>A: HealthResponse
  end
  A-->>W: aggregated JSON
  W-->>U: aggregated JSON
```

The response is always HTTP 200 while the API is alive. The top-level `status`
is `UP` only when PostgreSQL, the gRPC call, and Docker are all healthy;
otherwise it is `DEGRADED` and each section explains what failed. Because the
probes run concurrently, worst-case latency is roughly 3 seconds, not 6. Raw
error details are intentionally kept in the payload for local diagnosis.

## Pulse streaming

```mermaid
sequenceDiagram
  participant C as gRPC client
  participant O as Go orchestrator
  participant D as Docker Engine

  C->>O: StreamEnginePulse
  O->>D: ContainerList(status=running)
  D-->>O: containers
  O-->>C: PulseEvent(timestamp, activeContainers)
  loop every 2 seconds
    O->>D: ContainerList(status=running) (2s timeout)
    D-->>O: containers
    O-->>C: PulseEvent(timestamp, activeContainers)
  end
```

The stream is the foundation for live run metrics in later phases. On
orchestrator shutdown or client cancellation the stream terminates cleanly.

## Networking and ports

All services share the user-defined bridge network `crucible-net`, so they
resolve each other by service name (`orchestrator:50051`, `api:8080`,
`postgres:5432`). Host-published ports bind `127.0.0.1` only and are
configurable through `.env`: web 3000, API 8080, orchestrator 50051, demo target
8081, PostgreSQL 5432.

gRPC inside the network is plaintext HTTP/2 (`ssl.enabled=false`); this is a
private, local-only network. Compose healthchecks cover `postgres`,
`orchestrator`, `api`, and `web`; `api` waits for healthy `postgres` and
`orchestrator`, and `web` waits for healthy `api`. The orchestrator drops all
capabilities (`cap_drop: [ALL]`) and sets `no-new-privileges:true` while keeping
the container default user for Docker socket compatibility.

## Failure semantics

| Dependency | Behavior |
| --- | --- |
| PostgreSQL down | `postgres.status=DOWN`, raw JDBC error preserved, overall `DEGRADED`, HTTP 200, bounded ~3s |
| Orchestrator down | `orchestrator.status=DOWN`, `dockerStatus=UNKNOWN`, raw gRPC error preserved, overall `DEGRADED`, HTTP 200 |
| Orchestrator stopped gracefully | Fast `UNAVAILABLE: io exception` (or similar transport error); UI shows "Health RPC unreachable" and `—` for container count |
| Orchestrator unresponsive | gRPC `DEADLINE_EXCEEDED` after the API's 3s deadline |
| Docker down | RPC returns `healthy=false` + `error_message`; API reports orchestrator `UP` (RPC worked) with `dockerStatus=DOWN`, overall `DEGRADED`; UI shows Docker `DOWN` and count `—` |
| API down | Browser sees a network error; UI shows "Control plane unreachable", gRPC card "Probe unavailable", count `—` |
| Both Postgres and orchestrator down | Probes run concurrently; HTTP 200 `DEGRADED` returns in ~3s total |

## State

The only persistent state is the PostgreSQL volume. The orchestrator is
stateless; the API is stateless; the web app is static files.

## Boundaries and planned growth

- The orchestrator owns Docker access; the API never talks to Docker directly.
- The proto is the seam for future RPCs (run creation, log streaming, metrics).
- The demo target is the first load-test subject; the run engine, profiles, and
  history are Phase 2+ and deliberately absent.
- No authentication in Phase 1; the stack is local-only by design.
