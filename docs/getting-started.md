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

Add `-d` to run detached. First boot builds four images and can take a few
minutes; later boots are cached.

## What you should see

Open http://localhost:3000. The System Health panel shows four cards:

- **Control Plane API** — UP (Spring Boot REST)
- **PostgreSQL** — UP with the live `SELECT 1` probe
- **Go Orchestrator** — UP with version `v0.1.0`
- **Docker Engine** — UP with the Docker version and running container count

The same data lives at http://localhost:8080/api/health:

```json
{"status":"UP","api":"UP","postgres":{"status":"UP","error":null},"orchestrator":{"status":"UP","dockerStatus":"UP","dockerVersion":"29.8.2","runningContainers":5,"orchestratorVersion":"0.1.0","error":null}}
```

`runningContainers` counts the running containers on your Docker engine,
including the five Crucible compose services.

## Service URLs

| Service | URL |
| --- | --- |
| Workbench UI | http://localhost:3000 |
| API health | http://localhost:8080/api/health |
| API actuator | http://localhost:8080/actuator/health |
| gRPC orchestrator | `localhost:50051` |
| Demo target | http://localhost:8081/health |
| PostgreSQL | `localhost:5432` (`crucible`/`crucible`/`crucible`) |

Ports are overridable in `.env` (see `.env.example`).

## Everyday commands

```bash
docker compose ps                 # status
docker compose logs -f api        # API logs
docker compose logs -f orchestrator
docker compose build              # rebuild images after code changes
docker compose up -d              # recreate changed services
docker compose down               # stop
docker compose down -v            # stop and delete the database volume
```

## Local development without Docker for “your” service

### API

```bash
cd services/api
./mvnw spring-boot:run             # Windows: .\mvnw.cmd spring-boot:run
```

Requires PostgreSQL on `localhost:5432` (e.g. `docker compose up -d postgres`)
and the orchestrator on `localhost:50051` for a fully UP health report.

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
go run ./cmd/orchestrator          # needs Docker socket access
```

### Demo target

```bash
cd targets/demo-api
go run .
```

## Regenerating the gRPC stubs

- **Go:** `cd services/orchestrator && make proto` (runs `protoc` in Docker; no host install needed). The generated files are committed.
- **Java:** automatic on every Maven build from `proto/orchestrator.proto`.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| Docker connection errors | Start Docker Desktop and wait for the engine |
| `port is already allocated` | Change `WEB_PORT`/`API_PORT`/`ORCHESTRATOR_PORT`/`DEMO_API_PORT`/`POSTGRES_PORT` in `.env` |
| UI shows DEGRADED | Check `/api/health`; the `error` fields say which dependency failed |
| Postgres login fails after changing credentials | Old volume kept the old password: `docker compose down -v` |
| API image build fails on the gRPC codegen plugin | The API builder must stay glibc-based (`eclipse-temurin:21-jdk`), not Alpine |
| Web changes not visible | `docker compose build web && docker compose up -d web` |

## Verify a fresh checkout

See [verification.md](verification.md) for the exact gate commands and expected
outputs, or run the short version:

```bash
docker compose config --quiet
docker compose build
docker compose up -d
curl -fsS http://localhost:8080/api/health
```
