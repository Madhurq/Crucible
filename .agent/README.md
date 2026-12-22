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
7. **Keep local guardrails.** No Docker socket proxy; keep loopback-only host ports; keep helpful error details in `/api/health`; keep the orchestrator container's default user for Docker socket compatibility.

## Repo map

| Path | Purpose |
| --- | --- |
| `proto/orchestrator.proto` | Shared gRPC contract (`crucible.orchestrator.v1`) |
| `services/orchestrator/cmd/orchestrator/main.go` | Go bootstrap: gRPC, health/reflection, panic recovery, graceful shutdown, `--healthcheck` |
| `services/orchestrator/internal/orchestrator/server.go` | RPCs backed by the Docker Engine (2s Docker timeout) |
| `services/orchestrator/gen/orchestratorpb/` | Committed generated Go stubs (`*.pb.go`) |
| `services/orchestrator/scripts/gen-proto.sh` | Go stub generation (needs `protoc`) |
| `services/orchestrator/Makefile` | `proto` (Docker), `proto-local`, `build`, `test` |
| `services/orchestrator/Dockerfile` | Go 1.26 Alpine builder (cached deps + regenerated stubs), Alpine runtime |
| `services/api/` | Spring Boot control plane (REST + gRPC client + JDBC) |
| `services/api/src/main/java/dev/crucible/api/health/HealthController.java` | `GET /api/health` concurrent 3s probes |
| `services/api/src/main/java/dev/crucible/api/config/CorsConfig.java` | CORS for the Vite dev origin (trimmed/filtered list) |
| `services/api/src/main/resources/application.yml` | Ports, datasource, gRPC target/keepalive, graceful shutdown |
| `services/api/Dockerfile` | glibc Temurin JDK builder (warms deps + stubs before `src/`), Alpine JRE runtime |
| `apps/web/` | React 19 + Vite 8 + Tailwind 4 workbench shell |
| `apps/web/src/App.tsx` | Layout, nav placeholders, health section |
| `apps/web/src/components/SystemHealth.tsx` | Health cards (API, Postgres, gRPC, Docker) |
| `apps/web/src/useHealth.ts` | 5s chained-timeout polling hook with abort cleanup |
| `apps/web/nginx.conf` | Production `/api` reverse proxy + streaming/WebSocket location |
| `targets/demo-api/` | Single-file Go load-test target (cancellation, timeouts, graceful shutdown) |
| `docker-compose.yml` | Five-service stack on `crucible-net`: loopback ports, healthchecks, limits |
| `.github/workflows/ci.yml` | CI: five parallel jobs on push/PR to `main` (`orchestrator`, `demo-api`, `api`, `web`, `compose-validate`) |
| `.env.example` | Port/credential overrides |
| `docs/` | Human-facing documentation |
| `.agent/` | This handbook |

## Stack

| Layer | Technology |
| --- | --- |
| Contract | Protocol Buffers 3 + gRPC |
| Orchestrator | Go 1.26 module, `golang:1.26-alpine` build/helper image, `alpine:3.23` runtime |
| Control plane | Java 21, Spring Boot 4.2.0, Maven wrapper 3.9.12 |
| UI | React 19.3.1, Vite 8.4.4, TypeScript ~7.0.2, Tailwind 4.3.5 |
| Data | PostgreSQL 16 |
| Packaging | Docker + Docker Compose |

## Host ports (loopback-only)

All published ports bind `127.0.0.1`, not all interfaces.

| Port | Service |
| --- | --- |
| 3000 | Web (Nginx) |
| 8080 | API (Spring Boot) |
| 50051 | Orchestrator (gRPC) |
| 8081 | Demo target |
| 5432 | PostgreSQL |

Override any port via `.env` (see `.env.example`) if a host service already
uses the default. Never commit `.env`.

## Fast commands

```bash
docker compose config --quiet
docker compose build             # all four images from root context
docker compose up -d --wait      # full stack; waits for healthchecks
docker compose ps                # status
docker compose logs -f api       # follow logs
docker compose down              # stop (add -v to wipe Postgres)

cd services/orchestrator && gofmt -l . && go mod verify && go build ./... && go vet ./... && go test ./...
cd targets/demo-api && gofmt -l . && go mod verify && go build ./... && go vet ./... && go test ./...
cd services/api && ./mvnw -B test
cd apps/web && npm run typecheck && npm test && npm run build
```

Automated tests are unit-level: Go `*_test.go`, JUnit under `services/api/src/test/`,
and Vitest under `apps/web/src/**/*.test.*`. CI runs `go test -race ./...` for both
Go modules; this Windows host's gcc cannot build `-race`, so verify race locally in
a `golang:1.26` container (`CGO_ENABLED=1`) or rely on CI's `ubuntu-latest`.

## Environment facts

- Development host is **Windows + PowerShell**; containers are Linux.
- Keep shell scripts (`.sh`) and `mvnw` LF-only. A CRLF `mvnw` breaks in Linux containers (the API Dockerfile normalizes it anyway).
- `protoc` is **not installed on the host** by default. Generate via Docker (`make proto`) or let Maven generate the Java stubs.
- Docker Desktop must be running; verify with `docker info --format '{{.ServerVersion}}'`.
- The orchestrator container reaches Docker through `/var/run/docker.sock`. It runs as the image default user (required for socket compatibility) with `cap_drop: [ALL]` and `no-new-privileges:true`.
- Compose healthchecks cover `postgres` (`pg_isready`), `orchestrator` (`orchestrator --healthcheck`), `api` (`/actuator/health` via busybox `wget`), and `web` (`/` via busybox `wget`). `demo-api` intentionally has no healthcheck in Phase 1.
- `api` waits for `postgres` and `orchestrator` to be healthy; `web` waits for `api` to be healthy.
- gRPC reflection is enabled by default. Set `ENABLE_REFLECTION=false` to turn it off; `grpc.health.v1.Health` and `--healthcheck` stay enabled.
- Default host ports 5432 and 8080 may be occupied on a dev machine; run with env overrides (for example `POSTGRES_PORT=15432 API_PORT=18080 WEB_PORT=13000`) rather than changing defaults in code.
- The API's gRPC target default is `dns:///orchestrator:50051` (matches Compose). For host-run API outside Compose, set `ORCHESTRATOR_TARGET=static://localhost:50051`.
