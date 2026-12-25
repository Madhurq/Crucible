# Architecture

## Goals

Crucible lets a developer smoke-test and load-test a service locally without
cloud traffic, manual tool setup, or non-deterministic test scripts. Phase 1
established the control-plane skeleton (web, API, orchestrator, database, demo
target, health/pulse streams). Phase 2A adds the pluggable test-run pipeline:
engine contracts for Hurl (`SMOKE`) and k6 (`LOAD`/`STRESS`/`SPIKE`/`SOAK`),
a shared Docker container executor, persisted run history, REST/SSE APIs, and
minimal workbench controls.

## System diagram

```mermaid
flowchart LR
  Browser -->|"HTTP 127.0.0.1:3000"| Web["web<br/>Nginx / Vite dev"]
  Web -->|"REST + SSE /api"| API["api<br/>Spring Boot"]
  API -->|"JDBC / Flyway"| PG[("postgres<br/>PostgreSQL 16")]
  API -->|"gRPC health, engines, run stream, cancel"| ORCH["orchestrator<br/>Go"]
  ORCH -->|"Docker Engine API over socket"| Docker["Docker daemon"]
  Docker --- Demo["demo-api container"]
  Docker --- Runner["runner containers<br/>hurl / k6<br/>crucible.managed=true"]
  Runner -->|"HTTP GET test traffic"| Demo
```

The browser only talks to the web entry point. Host-published ports bind
`127.0.0.1` only for local development. Test runner containers are created on
the same user-defined bridge network as `demo-api`, so `targetUrl` values use
Compose service names such as `http://demo-api:8080`.

## Services

### `web` — React workbench

React 19 + Vite 8 + TypeScript + Tailwind 4. The workbench shell has **New
Run**, **Run History**, and **System Health** views. In development Vite
proxies `/api` to `localhost:8080`; in the container Nginx proxies `/api` to
`api:8080`.

- **New Run** fetches `/api/engines`, auto-selects the engine for the chosen
  test type (`hurl` for `SMOKE`, `k6` for the load profiles), offers demo-api
  presets (`/health`, `/fast`, `/slow?ms=150`, `/cpu-burn?ms=50`), submits
  `POST /api/runs`, and renders live SSE logs plus the final summary through
  `RunMonitor`.
- Request mapping: `SMOKE` sends `targetUrl` as the base URL and one
  `config.checks[]` GET entry for the selected path; k6 types send
  `targetUrl` as base URL + path and stage config (`vus`/`maxVus`/`peakVus`/
  `baselineVus` + `durationSeconds`).
- **Run History** reads `GET /api/runs`, shows saved summaries/statuses, opens
  a monitor for active runs, and supports cancellation via
  `POST /api/runs/{id}/cancel`.
- **System Health** keeps the Phase 1 polling behavior: `/api/health` every 5
  seconds using chained `setTimeout` in `finally` (no overlapping polls), with
  aborts/cleanup on unmount and truthful `UP`/`DOWN`/unavailable cards.
- Nginx proxies paths matching `^/api/.*/(stream|events|ws)` with HTTP/1.1,
  `proxy_buffering off`, `proxy_cache off`, and `proxy_read_timeout 3600s`.
  The run SSE endpoint is the first live user of that streaming location.

### `api` — Spring Boot control plane

Java 21, Spring Boot 4.2.0, Maven wrapper 3.9.12. Persistence uses Spring JDBC
`JdbcClient` (no Hibernate/JPA); schema migrations use Flyway
(`spring-boot-starter-flyway` + `flyway-database-postgresql`). Hikari
connection timeout and JDBC query timeout are 3 seconds.

- **Health:** `GET /api/health` runs two concurrent virtual-thread probes:
  `SELECT 1` via `JdbcTemplate`, and gRPC `CheckEngineHealth` with a 3-second
  deadline. It always returns HTTP 200 with `UP` or `DEGRADED` and raw
  diagnostic errors. Actuator provides standard liveness/readiness groups.
- **Engine catalog:** `GET /api/engines` calls `ListEngines` on the Go
  orchestrator (3s deadline) through `EngineCatalog`; gRPC failures map to HTTP
  503 JSON errors.
- **Runs:** `RunService` validates create requests (test type/engine
  normalization, target URL, JSON-object config, size bounds), verifies engine
  support through `ListEngines`, inserts a `QUEUED` row via
  `TestRunRepository`, returns HTTP 202 with `Location`, and starts execution.
  Read/cancel endpoints implement `GET /api/runs`, `GET /api/runs/{id}`, and
  `POST /api/runs/{id}/cancel`. API exceptions are translated to JSON
  `{"error":"..."}` with 400/404/409/503 statuses by `ApiExceptionHandler`.
- **Async execution:** `RunExecutionManager` starts one Java virtual thread per
  run. The worker opens `StartTestRun` with a cancellable gRPC context, consumes
  the stream asynchronously through a queue, marks the row `RUNNING` on the
  first non-terminal event, publishes payloads to `RunEventHub`, and on a
  terminal event persists the final status/summary/error **before** publishing
  the terminal event. SSE streams therefore cannot observe a terminal event
  ahead of the database row.
- **SSE hub:** `RunEventHub` is an in-memory per-active-run fan-out with a
  bounded replay buffer (2000 events; oldest log event evicted first). Late
  subscribers to an active run receive the buffered history then live events.
  Terminal events complete subscribers and release the buffer. Subscribers to
  finished runs get one synthetic snapshot from the database. `RunController`
  exposes `GET /api/runs/{id}/stream` as `text/event-stream` with event name
  `run`. The hub is intentionally single-process/in-memory and logs are not
  persisted.
- **Cancellation:** `POST /api/runs/{id}/cancel` rejects terminal runs with 409,
  calls gRPC `CancelRun`, and also requests cancellation of the local async
  gRPC call context as a fallback. The worker records `CANCELLED` when the
  cancellation resolves.
- **gRPC client:** injected with `@ImportGrpcClients` from
  `spring-boot-starter-grpc-client`; blocking and async stubs are generated
  from `proto/orchestrator.proto` by `protobuf-maven-plugin` 5.1.12. Channel
  target defaults to `dns:///orchestrator:50051`, plaintext, with keepalive
  `time: 30s`, `timeout: 10s`, `without-calls: true`. Graceful shutdown is
  enabled (`server.shutdown: graceful`,
  `spring.lifecycle.timeout-per-shutdown-phase: 10s`).

### `orchestrator` — Go gRPC service

Go 1.26 service (`golang:1.26-alpine` builder, `alpine:3.23` runtime). Owns all
Docker Engine access through the official Moby Go client
(`client.New(client.FromEnv)`) over the mounted Docker socket. It implements
health/pulse RPCs plus engine discovery, run streaming, and cancellation.

- **Health/pulse (Phase 1, unchanged):**
  `CheckEngineHealth` reports Docker `Info` version plus running-container
  count under a 2s Docker timeout; `StreamEnginePulse` emits immediately and
  every 2 seconds. `grpc.health.v1.Health`, reflection (env-gated),
  `--healthcheck`, panic-recovery interceptors, max concurrent streams 64, and
  a 5s graceful-stop cap are unchanged.
- **Engine layer (`internal/engine`):** `Engine` defines `Name()`,
  `DefaultImage()`, `SupportedTypes()`, `BuildSpec(req)`, and
  `ParseSummary(exitCode, stdout, stderr)`. `Registry` holds the built-in
  `hurl` and `k6` engines and exposes them sorted by name. `BuildSpec`
  validates config and deterministically generates runner files:
  - Hurl (`SMOKE`): `/tmp/test.hurl`, checks compiled into Hurl syntax, JSON
    output parsed into the summary/checks contract.
  - k6 (`LOAD`/`STRESS`/`SPIKE`/`SOAK`): `/tmp/script.js` with deterministic
    stages and `handleSummary` writing marked summary JSON to `stdout`; the
    parser extracts the markers and also tolerates logrus-escaped
    `console.log` messages.
- **Shared executor (`internal/engine/executor.go`):** one lifecycle for all
  engines:
  1. Validate request and build a normalized `ContainerSpec` (image, command,
     env, injected files, resources, timeout); reject duplicate active run IDs.
  2. Inspect the image and pull it if missing; emit `PROVISIONING` logs.
  3. Create a uniquely named container (`crucible-run-<runID>`) on the network
     from `CRUCIBLE_DOCKER_NETWORK` (default `crucible-net`), with labels
     `crucible.managed=true`, `crucible.run_id`, `crucible.engine`, resource
     limits (memory/memory-swap, NanoCPUs, pids), `CapDrop: [ALL]`, and
     `no-new-privileges:true`. No host files are bind-mounted.
  4. Inject generated files as an in-memory deterministic tar archive over Moby
     `CopyToContainer` (destination `/`), start the container, and stream
     demuxed stdout/stderr with `stdcopy`/line sinks.
  5. Enforce timeout, user cancellation, and orchestrator shutdown through a
     shared cancellable context; on interruption kill the container, drain
     logs, and force-remove it.
  6. Wait for exit, drain logs, call `ParseSummary`, emit a terminal event, and
     always force-remove the container (`RemoveVolumes: true`) before the
     terminal event. A `summaryBlockFilter` suppresses marked summary blocks
     from live logs.
  7. On startup, `SweepOrphans` lists all containers with
     `crucible.managed=true` and force-removes them before serving.
- `Server.WithRuns(registry, executor)` attaches run support while preserving
  health/pulse construction; `StartTestRun`/`CancelRun` return
  `UNIMPLEMENTED` when no executor is attached.
- Persistent state is not stored in the orchestrator; it is stateless across
  restarts apart from sweeping orphan runner containers.

### `postgres` — PostgreSQL 16

Persistent volume `postgres-data`, healthchecked with `pg_isready`. Flyway
migration `V1__create_test_runs.sql` creates `test_runs`:

| Column | Type | Notes |
| --- | --- | --- |
| `id` | `UUID PRIMARY KEY` | API-generated run ID |
| `test_type` | `VARCHAR(24) NOT NULL` | `SMOKE`, `LOAD`, `STRESS`, `SPIKE`, `SOAK` |
| `engine` | `VARCHAR(32) NOT NULL` | `hurl` or `k6` |
| `target_url` | `TEXT NOT NULL` | Validated target URL |
| `config_json` | `JSONB NOT NULL` | Engine config |
| `status` | `VARCHAR(24) NOT NULL` | `QUEUED`, `RUNNING`, `COMPLETED`, `FAILED`, `CANCELLED` |
| `summary_json` | `JSONB` | Engine summary when available |
| `error_message` | `TEXT` | Terminal failure/cancel reason |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` | Created timestamp |
| `started_at` | `TIMESTAMPTZ` | First non-terminal event |
| `finished_at` | `TIMESTAMPTZ` | Terminal event |

Indexes: `idx_test_runs_created_at (created_at DESC)` and
`idx_test_runs_status (status)`. List queries order by
`created_at DESC, id DESC`. Repository updates use `JdbcClient`; terminal
updates use empty-string sentinels with `CASE`/`NULLIF` so nullable JSONB/text
parameters remain typed.

### `demo-api` — load-test target

Single-file Go `net/http` server with endpoints for normal responses, latency,
CPU burn, and an intentional memory leak. It is dependency-free, cancels
`/slow` and `/cpu-burn` when the client disconnects, rejects
`POST /mem-leak?mb=0` with HTTP 400, and uses explicit HTTP server timeouts plus
graceful SIGTERM shutdown. During tests it is reached from runner containers as
`http://demo-api:8080`. Compose limits it to 512 MiB memory, 1 CPU, and 64 pids,
running as non-root uid `10001`.

## The contract

`proto/orchestrator.proto` is the single source of truth, shared by Go and Java:

```proto
service OrchestratorService {
  rpc CheckEngineHealth(HealthRequest) returns (HealthResponse);
  rpc StreamEnginePulse(PulseRequest) returns (stream PulseEvent);
  rpc StartTestRun(TestRunRequest) returns (stream RunEvent);
  rpc CancelRun(CancelRunRequest) returns (CancelRunResponse);
  rpc ListEngines(ListEnginesRequest) returns (ListEnginesResponse);
}
```

Messages include `TestRunRequest`, `RunEvent` (stages `PROVISIONING`,
`RUNNING`, `TEARDOWN`, `COMPLETED`, `FAILED`, `CANCELLED`; RFC 3339 string
timestamp), `CancelRunRequest`/`CancelRunResponse`, and
`ListEnginesRequest`/`EngineInfo`/`ListEnginesResponse` (all defined in
`docs/api-contract.md`). Go stubs are generated with
`protoc-gen-go`/`protoc-gen-go-grpc` and committed so host builds work without
`protoc`; Java stubs are generated at Maven build time into `target/`. The
proto stays import-free (timestamps are RFC 3339 strings).

## Request lifecycle: `/api/runs` and SSE

```mermaid
sequenceDiagram
  participant B as Browser
  participant W as Web (Nginx/Vite)
  participant A as Spring API
  participant P as PostgreSQL
  participant O as Go orchestrator
  participant D as Docker Engine
  participant R as Runner container

  B->>W: POST /api/runs
  W->>A: POST /api/runs
  A->>O: ListEngines (3s deadline)
  O-->>A: hurl/k6 capabilities
  A->>P: INSERT test_runs QUEUED
  A-->>B: 202 Location /api/runs/{id}
  par Virtual-thread worker
    A->>O: StartTestRun (server stream)
    O->>D: ImageInspect / ImagePull if missing
    O->>D: ContainerCreate on crucible-net + labels + limits
    O->>D: CopyToContainer (in-memory tar)
    O->>D: ContainerStart
    D-->>R: run generated /tmp/test.hurl or /tmp/script.js
    O-->>A: PROVISIONING / RUNNING RunEvent
    A->>P: markRunning on first non-terminal event
    A-->>B: SSE events (via RunEventHub)
    R-->>D: logs + exit code
    O->>D: ContainerLogs (demux stdout/stderr)
    O->>D: ContainerRemove force (teardown)
    O-->>A: terminal RunEvent + summary/error
  and SSE subscriber
    B->>W: GET /api/runs/{id}/stream
    W->>A: SSE (proxy_buffering off)
    A-->>B: event:run data:...
  end
  A->>P: finish status/summary/error
  A-->>B: publish terminal SSE event, complete stream
  B->>A: GET /api/runs/{id}
  A->>P: SELECT test_runs
  A-->>B: persisted RunResponse
```

For an active run, the API's `RunEventHub` buffers events for late SSE
subscribers. Terminal persistence happens first; the terminal event then
completes all SSE connections and releases the buffer.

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

## Cancellation flow

`POST /api/runs/{id}/cancel` calls gRPC `CancelRun` (3s deadline) and also
cancels the local async gRPC call context. When the executor sees
cancellation it kills the running container (if needed), drains logs, force-
removes the container, and emits a terminal `CANCELLED` event. The API worker
persists `status=CANCELLED`, `errorMessage="run cancelled"`, `finished_at`, and
publishes the terminal SSE event to close subscribers. Cancellation is
cooperative/asynchronous from HTTP's point of view; a repeat cancel after the
row is terminal returns HTTP 409. Shutdown signals follow the same cleanup path
inside the orchestrator executor, with the RPC stream returning unavailable/
context status if the client connection is gone.

## Networking, ports, and isolation

All Compose services and runner containers share the user-defined bridge
network `crucible-net` (`CRUCIBLE_DOCKER_NETWORK: "crucible-net"`), so services
resolve each other by name (`orchestrator:50051`, `api:8080`, `postgres:5432`,
`demo-api:8080`) and runner containers can reach `demo-api`. Host-published
ports bind `127.0.0.1` only and are configurable through `.env`: web 3000, API
8080, orchestrator 50051, demo target 8081, PostgreSQL 5432.

- gRPC inside the network is plaintext HTTP/2 (`ssl.enabled=false`) on a
  private local network.
- Compose healthchecks cover `postgres`, `orchestrator` (`--healthcheck`),
  `api`, and `web`; dependency conditions wait for healthy services.
- The orchestrator mounts `/var/run/docker.sock`, drops all capabilities
  (`cap_drop: [ALL]`), sets `no-new-privileges:true`, and keeps the container
  default user so the mounted Docker socket remains usable.
- The API runs as non-root user `crucible`; the demo target runs as uid
  `10001` with Compose resource limits.
- Runner containers never bind-mount host directories. Generated scripts are
  injected from memory through the Docker API. Runner containers drop all
  capabilities, set `no-new-privileges:true`, join `crucible-net`, and receive
  per-engine memory/CPU/pid limits plus a timeout. They carry
  `crucible.managed=true` for startup orphan cleanup.

## Failure semantics

| Condition | Behavior |
| --- | --- |
| PostgreSQL down | `/api/health` returns HTTP 200 `DEGRADED`, `postgres.status=DOWN`, raw error, bounded ~3s. Run create/read fail via JDBC/HTTP error paths. |
| Orchestrator down | `/api/health`: `DEGRADED`, `orchestrator.status=DOWN`, `dockerStatus=UNKNOWN`. `/api/engines`, create-run engine lookup, and cancel return HTTP 503 JSON (`orchestrator unavailable: ...`). |
| Orchestrator stopped gracefully | Fast gRPC `UNAVAILABLE`; UI health shows "Health RPC unreachable" and container count `—`. |
| Orchestrator unresponsive | gRPC `DEADLINE_EXCEEDED` after the API's 3s deadline. |
| Docker down | Health RPC returns `healthy=false` + error; API reports orchestrator RPC `UP` with `dockerStatus=DOWN`, overall `DEGRADED`. A run submitted during Docker failure finishes `FAILED` with an executor error. |
| Invalid REST input | HTTP 400 `{"error":"..."}` (or 404/409/503 per table in `docs/api-contract.md`). |
| Invalid engine config | POST accepted (202), then async run ends `FAILED` with gRPC/orchestrator error text (e.g. `INVALID_ARGUMENT: ...`). |
| Non-zero engine exit / failed assertions / thresholds | Run ends `FAILED`; summary is stored when parseable (e.g. k6 threshold failure exit 99). |
| Engine timeout | Executor kills and removes container, run ends `FAILED` with timeout message. |
| Summary markers/JSON unparseable | Run ends `FAILED` with parse error; no summary stored. |
| User cancel | Run ends `CANCELLED`; container killed/removed; SSE terminal event; repeat cancel 409. |
| Orchestrator shutdown/crash | Active executor contexts cancel and clean up their containers; startup `SweepOrphans` removes any remaining `crucible.managed=true` containers. DB rows already terminal remain; in-flight API rows are not reconciled after API restart. |
| API restart | In-memory SSE buffers/workers are lost; existing `test_runs` rows remain. A late stream request for a finished run returns a DB snapshot; non-terminal stale rows have no worker to finish them. |
| SSE subscriber connects late/finished | Active: buffered replay then live. Finished: one snapshot event, then stream closes. |

## State

The only persistent application state is the PostgreSQL volume (`test_runs`,
plus Flyway history). The orchestrator is stateless and cleans orphaned runner
containers at startup; the API holds active-run workers and SSE replay buffers
in memory; the web app is static files. Logs are streamed only and not stored.

## Boundaries and planned growth

- Only the compiled-in `hurl` and `k6` engines exist; adding an engine means
  implementing `Engine` in Go and registering it (the REST/API catalog is
  already registry-driven).
- The API is single-instance oriented: SSE fan-out/replay is in-process, and
  crash recovery/reconciliation of `QUEUED`/`RUNNING` DB rows is not
  implemented.
- No authentication or authorization; the stack is local-only by design.
- CI runs unit tests/builds, not a live Docker E2E suite.
- The demo target remains the first benchmark subject; custom targets are
  addressed by any reachable `http`/`https` URL on the runner network.
