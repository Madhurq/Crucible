# Workflows

Exact, runnable recipes. Host is Windows/PowerShell; containers are Linux.

## Prerequisites

- Docker Desktop running: `docker info --format '{{.ServerVersion}}'` prints a version.
- Docker Compose v2 (`docker compose version`).
- Optional host tooling for non-container checks: Go 1.26+, Java 21+, Node 20+.
- `protoc` is not required; generation runs in Docker or Maven.

## Full stack

```bash
docker compose up --build -d
docker compose ps                 # all five services Up; postgres healthy
docker compose logs -f api        # follow
docker compose down               # stop
docker compose down -v            # stop and wipe postgres-data
```

Endpoints: UI http://localhost:3000 · API http://localhost:8080/api/health ·
gRPC localhost:50051 · demo http://localhost:8081/health · Postgres localhost:5432.

## Gates per component

### Go orchestrator (`services/orchestrator`)

```bash
gofmt -l .        # must be empty
go mod verify     # all modules verified
go build ./...
go vet ./...
go test ./...
```

### Spring API (`services/api`)

Windows:

```powershell
.\mvnw.cmd -B -DskipTests package
```

Linux/macOS:

```bash
./mvnw -B -DskipTests package
```

Output: `target/crucible-api.jar`. The protobuf plugin compiles `../../proto`.

### Web (`apps/web`)

```bash
npm install        # only when package.json changes; commit package-lock.json
npm run typecheck
npm run build      # tsc --noEmit && vite build
```

### Compose

```bash
docker compose config --quiet
docker compose config --services
docker compose build
```

## Proto changes

1. Edit `proto/orchestrator.proto`.
2. Regenerate Go stubs (no host `protoc` needed):

   ```bash
   cd services/orchestrator
   make proto
   ```

3. `go build ./...` to catch drift between stubs and server code.
4. Java regenerates automatically on the next Maven build.
5. Rebuild images: `docker compose build`.

`make proto-local` exists for hosts that already have `protoc`.

## Verification checklist

```bash
# HTTP
curl -fsS http://localhost:8080/api/health
curl -fsS http://localhost:3000/api/health
curl -fsS http://localhost:8081/health

# gRPC (uses the compose network)
docker run --rm --network crucible-net fullstorydev/grpcurl -plaintext orchestrator:50051 list
docker run --rm --network crucible-net fullstorydev/grpcurl -plaintext -d '{}' \
  orchestrator:50051 crucible.orchestrator.v1.OrchestratorService/CheckEngineHealth
docker run --rm --network crucible-net fullstorydev/grpcurl -plaintext -max-time 5 -d '{}' \
  orchestrator:50051 crucible.orchestrator.v1.OrchestratorService/StreamEnginePulse
```

PowerShell tip: quote-dropping mangles inline JSON for `grpc.health.v1.Health/Check`.
Pipe it instead: `'{"service":"crucible.orchestrator.v1.OrchestratorService"}' | docker run --rm -i --network crucible-net fullstorydev/grpcurl -plaintext -d '@' orchestrator:50051 grpc.health.v1.Health/Check`.

Degradation checks (expected HTTP 200 + `DEGRADED`):

```bash
docker compose stop orchestrator && curl -s http://localhost:8080/api/health
docker compose start orchestrator
docker compose stop postgres   && curl -s http://localhost:8080/api/health
docker compose start postgres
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
| `port is already allocated` | Host port conflict | Override in `.env` (`WEB_PORT`, `API_PORT`, ...) |
| Postgres auth errors after changing credentials | Old volume keeps old credentials | `docker compose down -v` |
| UI shows DEGRADED | A dependency is down | Read `http://localhost:8080/api/health` for which one |
| Go build fails after proto change | Stale committed stubs | `make proto && go build ./...` |

## Housekeeping

- Commit `package-lock.json`, `go.sum`, and the Go stubs; never commit `node_modules`, `dist`, `target`, or `bin`.
- Keep `.env` out of git (`.env.example` is the template).
- Keep shell scripts LF-only.
