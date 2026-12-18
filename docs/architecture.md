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
  Browser -->|"HTTP :3000"| Web["web<br/>Nginx / Vite dev"]
  Web -->|"proxy /api"| API["api<br/>Spring Boot"]
  API -->|"JDBC SELECT 1"| PG[("postgres<br/>PostgreSQL 16")]
  API -->|"gRPC CheckEngineHealth"| ORCH["orchestrator<br/>Go"]
  ORCH -->|"Docker Engine API"| Docker["Docker daemon"]
  Docker --- Demo["demo-api container"]
```

Only the web app is exposed to the browser. The orchestrator and database are
reachable from the host for development, but the UI goes through the API.

## Services

### `web` — React workbench

React 19 + Vite 8 + TypeScript + Tailwind 4. A dark, minimal workbench shell with
a sidebar (New Run, Targets, Run History — disabled placeholders in Phase 1) and a
live **System Health** panel. In development Vite proxies `/api` to
`localhost:8080`; in the container Nginx proxies `/api` to `api:8080`. It polls
`/api/health` every 5 seconds with `AbortController` cleanup.

### `api` — Spring Boot control plane

Java 21, Spring Boot 4.2.0, Maven wrapper. It exposes `GET /api/health`, which
aggregates two live probes:

1. `SELECT 1` through `JdbcTemplate` against PostgreSQL.
2. `CheckEngineHealth` over gRPC against the Go orchestrator (2-second deadline).

The gRPC client is injected with `@ImportGrpcClients` from
`spring-boot-starter-grpc-client`; the Java stubs are generated from the shared
proto by the ascopes protobuf Maven plugin. Actuator provides standard
liveness/readiness health.

### `orchestrator` — Go gRPC service

Owns all Docker Engine access through the official Moby Go client
(`client.New(client.FromEnv)`). It implements:

- `CheckEngineHealth`: Docker `Ping`, `Info` (server version), and a running-container count.
- `StreamEnginePulse`: a server stream emitting an event immediately and then every 2 seconds.

It also registers `grpc.health.v1.Health`, gRPC reflection, and graceful shutdown
on SIGINT/SIGTERM.

### `postgres` — PostgreSQL 16

Persistent volume `postgres-data`, healthchecked with `pg_isready`. Phase 1 has no
schema; it proves the JDBC path and reserves the datastore for later phases.

### `demo-api` — load-test target

A single-file Go `net/http` server with endpoints for normal responses, latency,
CPU burn, and an intentional memory leak. It exists to be the first subject of
the benchmark engine.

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
  A->>P: SELECT 1
  P-->>A: 1
  A->>O: CheckEngineHealth (2s deadline)
  O->>D: Ping + Info + ContainerList(status=running)
  D-->>O: Docker 29.x, N containers
  O-->>A: HealthResponse
  A-->>W: aggregated JSON
  W-->>U: aggregated JSON
```

The response is always HTTP 200 while the API is alive. The top-level `status`
is `UP` only when PostgreSQL, the gRPC call, and Docker are all healthy;
otherwise it is `DEGRADED` and each section explains what failed. This keeps the
UI fully renderable during partial outages.

## Pulse streaming

```mermaid
sequenceDiagram
  participant C as gRPC client
  participant O as Go orchestrator
  participant D as Docker Engine

  C->>O: StreamEnginePulse
  loop every 2 seconds
    O->>D: ContainerList(status=running)
    D-->>O: containers
    O-->>C: PulseEvent(timestamp, activeContainers)
  end
```

The stream is the foundation for live run metrics in later phases.

## Networking and ports

All services share the user-defined bridge network `crucible-net`, so they
resolve each other by service name (`orchestrator:50051`, `api:8080`,
`postgres:5432`). Host-published ports are configurable through `.env`:
web 3000, API 8080, orchestrator 50051, demo target 8081, PostgreSQL 5432.

gRPC inside the network is plaintext HTTP/2 (`ssl.enabled=false`); this is a
private, local-only network.

## State

The only persistent state is the PostgreSQL volume. The orchestrator is
stateless; the API is stateless; the web app is static files.

## Boundaries and planned growth

- The orchestrator owns Docker access; the API never talks to Docker directly.
- The proto is the seam for future RPCs (run creation, log streaming, metrics).
- The demo target is the first load-test subject; the run engine, profiles, and
  history are Phase 2+ and deliberately absent.
- No authentication in Phase 1; the stack is local-only by design.
