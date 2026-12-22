# Getting Started

## Prerequisites

- Docker Desktop (or Docker Engine + Compose v2).
- Optional for running things outside containers: Go 1.26+, Java 21+, Node 20+.

You do **not** need `protoc`, Maven, or a Go/Java/Node installation to build the
stack: every component compiles inside its Docker image.

## Boot the stack

```bash
cp .env.example .env    # optional; defaults work out of the box
docker compose up --build
```

Add `-d` to run detached, or `-d --wait` to return after healthchecks pass.
First boot builds four images and can take a few minutes; later boots are cached
(the orchestrator and API Dockerfiles warm dependency layers before copying
source).

All published ports bind `127.0.0.1` only. If a default port is already used on
your host (5432 and 8080 are common), override it in `.env` or via environment
variables (see `.env.example`).

## What you should see

Open http://127.0.0.1:3000 (or `http://localhost:3000`). The System Health panel
shows four cards:

- **Control Plane API** — UP (Spring Boot REST)
- **PostgreSQL** — UP with the live `SELECT 1` probe
- **Go Orchestrator** — UP with version `v0.1.0` and "Health RPC reachable"
- **Docker Engine** — UP with the Docker version and live running-container count

`docker compose ps` shows `postgres`, `orchestrator`, `api`, and `web` as
`(healthy)`; `demo-api` is `Up` (it has no healthcheck in Phase 1).

The same health data lives at http://127.0.0.1:8080/api/health:

```json
{"status":"UP","api":"UP","postgres":{"status":"UP","error":null},"orchestrator":{"status":"UP","dockerStatus":"UP","dockerVersion":"29.8.2","runningContainers":5,"orchestratorVersion":"0.1.0","error":null}}
```

`runningContainers` counts running containers on your Docker engine, including
the five Crucible compose services (and any other running containers).

## Service URLs

| Service | URL (loopback-bound) |
| --- | --- |
| Workbench UI | http://127.0.0.1:3000 |
| API health | http://127.0.0.1:8080/api/health |
| API actuator | http://127.0.0.1:8080/actuator/health |
| gRPC orchestrator | `127.0.0.1:50051` |
| Demo target | http://127.0.0.1:8081/health |
| PostgreSQL | `127.0.0.1:5432` (`crucible`/`crucible`/`crucible`) |

Ports are overridable in `.env` (`POSTGRES_PORT`, `ORCHESTRATOR_PORT`,
`API_PORT`, `WEB_PORT`, `DEMO_API_PORT`).

## Everyday commands

```bash
docker compose ps                 # status
docker compose logs -f api        # API logs
docker compose logs -f orchestrator
docker compose build              # rebuild images after code changes
docker compose up -d --wait       # recreate changed services and wait for health
docker compose down               # stop
docker compose down -v            # stop and delete the database volume
```

## Local development without Docker for "your" service

### API

```bash
cd services/api
./mvnw spring-boot:run             # Windows: .\mvnw.cmd spring-boot:run
```

Requires PostgreSQL on `localhost:5432` and the orchestrator on
`localhost:50051` for a fully UP health report. The compiled default gRPC target
is `dns:///orchestrator:50051` for Compose, so when running the API on the host
override it:

```powershell
$env:ORCHESTRATOR_TARGET = 'static://localhost:50051'
.\mvnw.cmd spring-boot:run
```

### Web

```bash
cd apps/web
npm install
npm run dev                       # http://localhost:5173, proxies /api to :8080
```

### Orchestrator

```bash
cd services/orchestrator
make proto                        # regenerate stubs via Docker if proto changed
go run ./cmd/orchestrator         # needs Docker socket access
```

The orchestrator also supports `orchestrator --healthcheck` (dials
`127.0.0.1:50051` and checks `grpc.health.v1.Health`). Set
`ENABLE_REFLECTION=false` to disable gRPC reflection; the health service and
`--healthcheck` remain available.

### Demo target

```bash
cd targets/demo-api
go run .
```

## Regenerating the gRPC stubs

- **Go:** `cd services/orchestrator && make proto` (runs `protoc` in
  `golang:1.26-alpine`; no host install needed). The generated files are committed.
- **Java:** automatic on every Maven build from `proto/orchestrator.proto`.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| Docker connection errors | Start Docker Desktop and wait for the engine |
| `port is already allocated` | Change `WEB_PORT`/`API_PORT`/`ORCHESTRATOR_PORT`/`DEMO_API_PORT`/`POSTGRES_PORT` in `.env` or environment |
| UI shows DEGRADED | Check `/api/health`; the `error` fields say which dependency failed |
| UI orchestrator card says "Health RPC unreachable" | Orchestrator container is stopped/unhealthy; check `docker compose ps` and `docker compose logs orchestrator` |
| Postgres login fails after changing credentials | Old volume kept the old password: `docker compose down -v` |
| API image build fails on the gRPC codegen plugin | The API builder must stay glibc-based (`eclipse-temurin:21-jdk`), not Alpine |
| Host-run API cannot reach `orchestrator` | Set `ORCHESTRATOR_TARGET=static://localhost:50051` for host dev |
| Reflection client says "server does not support the reflection API" | `ENABLE_REFLECTION=false` is set; expected |
| Web changes not visible | `docker compose build web && docker compose up -d web` |

## Verify a fresh checkout

See [verification.md](verification.md) for the exact gate commands and expected
outputs, or run the short version:

```bash
docker compose config --quiet
docker compose build
docker compose up -d --wait
curl -fsS http://127.0.0.1:8080/api/health
```
