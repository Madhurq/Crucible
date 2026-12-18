# Crucible · Agent Handbook

Crucible is a local-first, deterministic, containerized testing workbench.
A React UI drives a Spring Boot control plane, which talks gRPC to a Go
orchestrator that inspects Docker. Nothing leaves the machine.

This folder is the agent-facing reference: terse, factual, action-oriented.
Human documentation lives in [`docs/`](../docs/README.md).

## Non-negotiable rules

1. **No AI/LLM in the product.** Never add AI/LLM APIs, SDKs, or agent libraries to any service.
2. **Root `README.md` is user-owned.** Append only; never rewrite, reorder, or delete it.
3. **`proto/orchestrator.proto` is the contract.** Change it first, then regenerate Go and Java consumers.
4. **Phase 1 scope.** No k6, repo cloning, OpenAPI/Swagger parsing, auth, or fabricated dashboard metrics.
5. **Never claim unverified success.** Run the matching gate before reporting (see `workflows.md`).
6. **Do not hand-edit generated code:** `services/orchestrator/gen/**`, `target/`, `dist/`, `node_modules/`.

## Repo map

| Path | Purpose |
| --- | --- |
| `proto/orchestrator.proto` | Shared gRPC contract (`crucible.orchestrator.v1`) |
| `services/orchestrator/cmd/orchestrator/main.go` | Go server bootstrap: gRPC, health, reflection, shutdown |
| `services/orchestrator/internal/orchestrator/server.go` | RPCs backed by the Docker Engine |
| `services/orchestrator/gen/orchestratorpb/` | Committed generated Go stubs (`*.pb.go`) |
| `services/orchestrator/scripts/gen-proto.sh` | Go stub generation (needs `protoc`) |
| `services/orchestrator/Makefile` | `proto` (Docker), `proto-local`, `build`, `test` |
| `services/orchestrator/Dockerfile` | Go 1.27 Alpine builder, Alpine runtime |
| `services/api/` | Spring Boot control plane (REST + gRPC client + JDBC) |
| `services/api/src/main/java/dev/crucible/api/health/HealthController.java` | `GET /api/health` aggregation |
| `services/api/src/main/java/dev/crucible/api/config/CorsConfig.java` | CORS for the Vite dev origin |
| `services/api/src/main/resources/application.yml` | Ports, datasource, gRPC channel config |
| `services/api/Dockerfile` | glibc Temurin JDK builder, Alpine JRE runtime |
| `apps/web/` | React 19 + Vite 8 + Tailwind 4 workbench shell |
| `apps/web/src/App.tsx` | Layout, nav placeholders, health section |
| `apps/web/src/components/SystemHealth.tsx` | Health cards (API, Postgres, gRPC, Docker) |
| `apps/web/src/useHealth.ts` | 5s polling hook with abort handling |
| `apps/web/nginx.conf` | Production `/api` reverse proxy |
| `targets/demo-api/` | Single-file Go load-test target |
| `docker-compose.yml` | Five-service stack on `crucible-net` |
| `.env.example` | Port/credential overrides |
| `docs/` | Human-facing documentation |
| `.agent/` | This handbook |

## Stack

| Layer | Technology |
| --- | --- |
| Contract | Protocol Buffers 3 + gRPC |
| Orchestrator | Go 1.26 module, `golang:1.27-alpine` build image |
| Control plane | Java 21, Spring Boot 4.2.0, Maven wrapper 3.9.12 |
| UI | React 19.3.1, Vite 8.4.4, TypeScript ~7.0.2, Tailwind 4.3.5 |
| Data | PostgreSQL 16 |
| Packaging | Docker + Docker Compose |

## Host ports

| Port | Service |
| --- | --- |
| 3000 | Web (Nginx) |
| 8080 | API (Spring Boot) |
| 50051 | Orchestrator (gRPC) |
| 8081 | Demo target |
| 5432 | PostgreSQL |

## Fast commands

```bash
docker compose up --build -d     # full stack
docker compose ps               # status
docker compose logs -f api      # follow logs
docker compose down             # stop (add -v to wipe Postgres)

cd services/orchestrator && go build ./... && go vet ./... && go test ./...
cd services/api && ./mvnw -B -DskipTests package
cd apps/web && npm run typecheck && npm run build
```

## Environment facts

- Development host is **Windows + PowerShell**; containers are Linux.
- Keep shell scripts (`.sh`) and `mvnw` LF-only. A CRLF `mvnw` breaks in Linux containers (the API Dockerfile normalizes it anyway).
- `protoc` is **not installed on the host** by default. Generate via Docker (`make proto`) or let Maven generate the Java stubs.
- Docker Desktop must be running; verify with `docker info --format '{{.ServerVersion}}'`.
- The orchestrator container reaches Docker through `/var/run/docker.sock`.
