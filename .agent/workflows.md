# Workflows

Exact, runnable recipes. Host is Windows/PowerShell; containers are Linux.

## Prerequisites

- Docker Desktop running: `docker info --format '{{.ServerVersion}}'` prints a version.
- Docker Compose v2 (`docker compose version`).
- Optional host tooling for non-container checks: Go 1.26+, Java 21+, Node 20+.
- `protoc` is not required; generation runs in Docker or Maven.

## Full stack

```bash
docker compose config --quiet
docker compose build
docker compose up -d --wait --wait-timeout 180
docker compose ps                 # postgres/orchestrator/api/web (healthy), demo-api Up
docker compose logs -f api        # follow
docker compose down               # stop
docker compose down -v            # stop and wipe postgres-data
```

All host ports bind `127.0.0.1` only. Endpoints (defaults):
UI http://127.0.0.1:3000 · API http://127.0.0.1:8080/api/health ·
gRPC `127.0.0.1:50051` · demo http://127.0.0.1:8081/health ·
Postgres `127.0.0.1:5432`.

If a port is occupied (common for 5432/8080), override with environment or
`.env` (see `.env.example`), e.g.
`POSTGRES_PORT=15432 API_PORT=18080 WEB_PORT=13000 docker compose up -d --wait`.

## Gates per component

### Go orchestrator (`services/orchestrator`)

```bash
gofmt -l .        # must be empty
go mod verify     # all modules verified
go build ./...
go vet ./...
go test ./...     # CI runs `go test -race ./...`; use a golang:1.26 container with CGO_ENABLED=1 if host gcc lacks -race support
```

### Demo target (`targets/demo-api`)

```bash
gofmt -l .        # must be empty
go mod verify
go build ./...
go vet ./...
go test ./...     # CI runs `go test -race ./...` in a Linux runner
```

### Spring API (`services/api`)

Windows:

```powershell
.\mvnw.cmd -B test
.\mvnw.cmd -B -DskipTests package
```

Linux/macOS:

```bash
./mvnw -B test
./mvnw -B -DskipTests package
```

Output: `target/crucible-api.jar`. The `protobuf-maven-plugin` (5.1.12) compiles
`../../proto`. The builder must stay glibc-based (`eclipse-temurin:21-jdk`).
CI runs `./mvnw -B test` on Temurin 21.

### Web (`apps/web`)

```bash
npm ci             # clean install from package-lock.json
npm run typecheck
npm test           # Vitest
npm run build      # tsc --noEmit && vite build
```

### Compose

```bash
docker compose config --quiet
docker compose --env-file .env.example config --quiet   # CI command
docker compose config --services
docker compose build
```

### CI workflow

`.github/workflows/ci.yml` runs on `push` and `pull_request` targeting `main` with
five parallel `ubuntu-latest` jobs: `orchestrator`, `demo-api`, `api`, `web`, and
`compose-validate`. It uses only `actions/checkout`, `setup-go`, `setup-java`, and
`setup-node`; Go versions come from each `go.mod`, Java is Temurin 21 with Maven
cache, Node is 26 with npm cache. Concurrency group `ci-${{ github.ref }}` cancels
superseded runs, and permissions are `contents: read`.

## Proto changes

1. Edit `proto/orchestrator.proto`.
2. Regenerate Go stubs (no host `protoc` needed):

   ```bash
   cd services/orchestrator
   make proto
   ```

   `make proto` uses `golang:1.26-alpine` (matching `go.mod`).

3. `go build ./...` to catch drift between stubs and server code.
4. Java regenerates automatically on the next Maven build.
5. Rebuild images: `docker compose build`.

`make proto-local` exists for hosts that already have `protoc`.

## Verification checklist

Adjust host ports below if you overrode them in `.env`.

```bash
# HTTP
curl -fsS http://127.0.0.1:8080/api/health
curl -fsS http://127.0.0.1:3000/api/health
curl -fsS http://127.0.0.1:8081/health

# Orchestrator health binary (used by Compose healthcheck)
docker compose exec -T orchestrator orchestrator --healthcheck

# gRPC (uses the compose network)
docker run --rm --network crucible-net fullstorydev/grpcurl -plaintext orchestrator:50051 list
docker run --rm --network crucible-net fullstorydev/grpcurl -plaintext -d '{}' \
  orchestrator:50051 crucible.orchestrator.v1.OrchestratorService/CheckEngineHealth
docker run --rm --network crucible-net fullstorydev/grpcurl -plaintext -max-time 5 -d '{}' \
  orchestrator:50051 crucible.orchestrator.v1.OrchestratorService/StreamEnginePulse
```

PowerShell tip: quote-dropping mangles inline JSON for `grpc.health.v1.Health/Check`.
Pipe it instead: `'{"service":""}' | docker run --rm -i --network crucible-net fullstorydev/grpcurl -plaintext -d '@' orchestrator:50051 grpc.health.v1.Health/Check`.

Reflection is enabled by default. To verify the gate, run a temporary container
with `-e ENABLE_REFLECTION=false` (same network): `list` should fail with
"server does not support the reflection API" while `orchestrator --healthcheck`
still exits 0.

Degradation checks (expected HTTP 200 + `DEGRADED`):

```bash
docker compose stop orchestrator && curl -s http://127.0.0.1:8080/api/health
docker compose start orchestrator
docker compose stop postgres   && curl -s http://127.0.0.1:8080/api/health
docker compose start postgres
```

- Orchestrator stopped: `orchestrator.status=DOWN`, `dockerStatus=UNKNOWN`,
  error typically `UNAVAILABLE: io exception` (fast) or `DEADLINE_EXCEEDED`
  (3s deadline).
- Postgres stopped: `postgres.status=DOWN`, error typically
  `Failed to obtain JDBC Connection`.
- Both stopped: probes are concurrent, so `/api/health` returns in ~3s, not ~6s.
- UI: orchestrator DOWN shows "Health RPC unreachable" and Docker count `—`.

Demo target smoke checks:

```bash
curl -s http://127.0.0.1:8081/health
curl -s 'http://127.0.0.1:8081/slow?ms=300'
curl -s 'http://127.0.0.1:8081/cpu-burn?ms=150'
curl -s -w '\nHTTP %{http_code}\n' -X POST 'http://127.0.0.1:8081/mem-leak?mb=0'   # expect 400
curl -s -X POST 'http://127.0.0.1:8081/mem-leak?mb=1'
curl -s -X POST http://127.0.0.1:8081/mem-reset
```

## Docker builds

```bash
docker compose build            # all images from the root context
docker compose build api        # one service
docker compose build --no-cache # full rebuild
docker images | grep crucible
```

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `failed to connect ... npipe:////./pipe/dockerDesktopLinuxEngine` | Docker Desktop stopped | Start Docker Desktop, wait for the engine |
| `protoc: program not found or is not executable` during API image build | musl builder with glibc-only gRPC codegen | Keep `eclipse-temurin:21-jdk` (glibc) as the API builder |
| `mvnw: not found` / `\r` errors | CRLF wrapper in a Linux container | The Dockerfile strips CR + chmods; locally use `mvnw.cmd` on Windows |
| `port is already allocated` | Host port conflict (5432/8080 are common) | Override in `.env` or env (`WEB_PORT`, `API_PORT`, `POSTGRES_PORT`, ...) |
| Postgres auth errors after changing credentials | Old volume keeps old credentials | `docker compose down -v` |
| UI shows DEGRADED | A dependency is down | Read `/api/health`; error fields identify which one |
| Host-run API can't reach orchestrator | Default target is `dns:///orchestrator:50051` (Compose DNS) | Set `ORCHESTRATOR_TARGET=static://localhost:50051` for host dev |
| `server does not support the reflection API` | `ENABLE_REFLECTION=false` | Expected; health service and `--healthcheck` still work |
| Go build fails after proto change | Stale committed stubs | `make proto && go build ./...` |

## Housekeeping

- Commit `package-lock.json`, `go.sum`, and the Go stubs; never commit `node_modules`, `dist`, `target`, or `bin`.
- Keep `.env` out of git (`.env.example` is the template).
- Keep shell scripts LF-only.
