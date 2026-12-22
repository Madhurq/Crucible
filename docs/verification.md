# Verification Report

Last verified: **2026-12-22** (automated tests and CI workflow added; Round 1
hardening pass verified 2026-12-19; Phase 1 baseline verified 2026-12-18).
Everything below was actually executed on the development host unless marked
as run in a Linux container; nothing is claimed from inspection alone.

## Environment

| Tool | Version |
| --- | --- |
| Docker Engine | 29.8.2 |
| Docker Compose | v5.5.1 |
| Go (host) | 1.26.3 |
| Java (host) | 22.0.1 (Maven compiles with `release 21`) |
| Maven | 3.9.12 (via wrapper) |
| Node | 26.7.0 |
| `protoc` (host) | not installed — generated via Docker / Maven |

## Build and static gates (post-hardening)

| Component | Command | Result |
| --- | --- | --- |
| Go orchestrator | `gofmt -l .`, `go mod verify`, `go build ./...`, `go vet ./...` | clean / exit 0 |
| Go orchestrator | `go test ./...` | exit 0; 5 tests across `cmd/orchestrator` and `internal/orchestrator` (panic recovery, health, pulse, shutdown cancellation) |
| Go orchestrator | `CGO_ENABLED=1 go test -race ./...` in `golang:1.26` (Linux container) | exit 0; matches CI's `-race` run (host Windows gcc cannot build `-race`) |
| Demo target | `gofmt -l .`, `go mod verify`, `go build ./...`, `go vet ./...` | clean / exit 0 |
| Demo target | `go test ./...` | exit 0; tests cover endpoints, query bounds, CPU burn, cancellation, memory guard |
| Demo target | `CGO_ENABLED=1 go test -race ./...` in `golang:1.26` (Linux container) | exit 0 |
| Spring API | `.\mvnw.cmd -B -DskipTests package` | `BUILD SUCCESS`, `target/crucible-api.jar`; log confirmed `protobuf:5.1.12:generate` + `PROTOC SUCCEEDED` |
| Spring API | `.\mvnw.cmd -B test` | `BUILD SUCCESS`; 5 tests passed (CorsConfigTest 1, HealthControllerTest 4) |
| Web | `npm ci` | exit 0 (clean install from lockfile) |
| Web | `npm run typecheck` | exit 0 |
| Web | `npm test` | exit 0; 3 files, 11 tests passed (Vitest) |
| Web | `npm run build` | exit 0; `dist/index.html` 0.62 kB, CSS 24.17 kB (gzip 5.30 kB), JS 232.44 kB (gzip 71.89 kB) |
| Compose | `docker compose config --quiet` and `docker compose --env-file .env.example config --quiet` | exit 0 |
| Compose | `docker compose build` | all four images built: `crucible-api`, `crucible-orchestrator`, `crucible-web`, `crucible-demo-api` |
| CI workflow | PyYAML parse + `actionlint` v1.7.12 on `.github/workflows/ci.yml` | exit 0; triggers, permissions, concurrency, and five jobs validated |

Resolved Compose configuration was inspected for the hardening changes:

- Every published port has `host_ip: 127.0.0.1` (web, API, orchestrator,
  demo-api, PostgreSQL).
- `api` environment has `ORCHESTRATOR_TARGET: dns:///orchestrator:50051`.
- `api.depends_on` uses `condition: service_healthy` for `postgres` and
  `orchestrator`; `web.depends_on` uses `condition: service_healthy` for `api`.
- `orchestrator` has `cap_drop: [ALL]` and `security_opt: [no-new-privileges:true]`.
- `demo-api` has `mem_limit: 536870912` (512 MiB), `cpus: 1`, `pids_limit: 64`.
- Healthchecks are defined for `postgres`, `orchestrator` (`--healthcheck`),
  `api`, and `web`.

Runtime inspect checks:

- API container command/entrypoint includes `-XX:MaxRAMPercentage=75.0`.
- Orchestrator container: `CapDrop=["ALL"]`, `SecurityOpt=["no-new-privileges:true"]`.
- Demo container: `Memory=536870912`, `NanoCpus=1000000000`, `PidsLimit=64`.

## Runtime stack

During the live run the development host already had unrelated services using
default host ports 5432 and 8080, so the stack was started with environment
overrides `POSTGRES_PORT=15432`, `API_PORT=18080`, `WEB_PORT=13000`;
orchestrator stayed on 50051 and demo-api on 8081. This is an environment port
conflict, not a code change; documented defaults remain 3000/8080/50051/8081/5432.

`docker compose up -d --remove-orphans --wait --wait-timeout 180` exit 0:

| Service | Status observed |
| --- | --- |
| `crucible-postgres-1` | Up, healthy |
| `crucible-orchestrator-1` | Up, healthy (`orchestrator --healthcheck` exit 0) |
| `crucible-api-1` | Up, healthy (`/actuator/health` via `wget` exit 0) |
| `crucible-web-1` | Up, healthy (`GET /` via `wget` exit 0) |
| `crucible-demo-api-1` | Up (no healthcheck by design) |

| Check | Result |
| --- | --- |
| `GET /api/health` directly on API port | HTTP 200, `status=UP`, postgres `UP`, orchestrator `UP`, Docker `29.8.2`, live running count, version `0.1.0` |
| `GET /api/health` through Nginx | HTTP 200, identical payload |
| `GET /actuator/health` | `{"groups":["liveness","readiness"],"status":"UP"}` |
| CORS preflight `OPTIONS /api/health` with `Origin: http://localhost:5173` | HTTP 200; `Access-Control-Allow-Origin: http://localhost:5173`; methods `GET,POST,PUT,PATCH,DELETE,OPTIONS`; `Access-Control-Max-Age: 3600` |
| CORS preflight with disallowed `Origin: http://evil.example` | HTTP 403 |
| Nginx config (`nginx -T` inside web container) | `map $http_upgrade $connection_upgrade`, streaming location `^/api/.*/(stream|events|ws)`, `proxy_http_version 1.1`, `proxy_buffering off`, `proxy_cache off`, `proxy_read_timeout 3600s` present |

### gRPC keepalive config binding check

To verify the Boot 4.2 property shape was actually bound (not silently ignored),
a temporary API container was started on `crucible-net` with
`MANAGEMENT_ENDPOINTS_WEB_EXPOSURE_INCLUDE=health,configprops` and
`MANAGEMENT_ENDPOINT_CONFIGPROPS_SHOW_VALUES=always` (test-only overrides; the
temporary container was removed afterward). `/actuator/configprops` showed
`spring.grpc.client` → `orchestrator`:

- `target`: `dns:///orchestrator:50051`
- `ssl.enabled`: `false`
- `keepalive.time`: `PT30S`
- `keepalive.timeout`: `PT10S`
- `keepalive.withoutCalls`: `true`

## gRPC checks (grpcurl in `crucible-net`)

| Check | Result |
| --- | --- |
| `docker compose exec -T orchestrator orchestrator --healthcheck` | exit 0 |
| `grpcurl ... orchestrator:50051 list` (default reflection on) | lists `crucible.orchestrator.v1.OrchestratorService`, `grpc.health.v1.Health`, `grpc.reflection.v1.ServerReflection`, `grpc.reflection.v1alpha.ServerReflection` |
| `grpc.health.v1.Health/Check` for `""` | `{"status":"SERVING"}` |
| `CheckEngineHealth` | `healthy=true`, `dockerVersion=29.8.2`, `orchestratorVersion=0.1.0`, running count reflected live containers (6 observed during this probe) |
| `StreamEnginePulse` over a 4.5s window | events emitted immediately and every 2s (3 events: t=0, +2s, +4s) with RFC 3339 timestamps and live counts; client cutoff returned expected `DeadlineExceeded` |
| Graceful stop with an active pulse stream | stream received events, then `docker compose stop orchestrator` completed in 1.65s; client received `Code: Unavailable`, `Message: orchestrator shutting down`; orchestrator container exited with code 0 |
| Reflection disabled (`ENABLE_REFLECTION=false` temporary container) | `orchestrator --healthcheck` exit 0; `grpcurl list` failed exit 1 with "server does not support the reflection API"; startup log showed `reflection=false`; temp container removed |

## Resilience (graceful degradation)

| Scenario | Observed | Recovery |
| --- | --- | --- |
| `docker compose stop orchestrator` | API `/api/health`: HTTP 200 in ~0.013s, `status=DEGRADED`, `postgres=UP`, `orchestrator.status=DOWN`, `dockerStatus=UNKNOWN`, error `UNAVAILABLE: io exception`; same via Nginx | after `docker compose start orchestrator`, healthcheck became healthy and `/api/health` returned `UP` |
| Orchestrator and PostgreSQL both stopped | API `/api/health`: HTTP 200 in 3.01s, `status=DEGRADED`, `postgres.status=DOWN` (`Failed to obtain JDBC Connection`), `orchestrator.status=DOWN`, `dockerStatus=UNKNOWN` (`DEADLINE_EXCEEDED: CallOptions deadline exceeded after ~3s`), proving concurrent probes (~3s total, not ~6s) | after starting both, health returned `UP` |

Helpful raw error details were preserved in the payload; the failure was not
converted to a 5xx.

## UI render (headless Chrome, production build served by Nginx)

| State | DOM observations |
| --- | --- |
| Everything healthy | System Health cards present (Control Plane API, PostgreSQL, Go Orchestrator, Docker Engine); `v29.8.2` present; "Health RPC reachable" present; "Health RPC unreachable" absent; running-container count rendered from live payload |
| Orchestrator stopped | "Health RPC unreachable" present; "Health RPC reachable" absent; Docker running-container count rendered as `—` |

## Demo target

| Check | Result |
| --- | --- |
| `GET /health` | HTTP 200 `{"status":"ok"}` |
| `GET /fast` | HTTP 200 `{"mode":"fast","ok":true}` |
| `GET /slow?ms=300` | HTTP 200 in 0.304s `{"slept_ms":300}` |
| `GET /cpu-burn?ms=150` | HTTP 200 in 0.154s `{"burned_ms":150,"iterations":236500000}` (real loop count) |
| `POST /mem-leak?mb=0` | HTTP 400 `{"error":"mb must be at least 1"}` |
| `POST /mem-leak?mb=1` | HTTP 200 `{"leaked_mb":1,"retained_mb":1}` |
| `POST /mem-reset` | HTTP 200 `{"reset":true,"retained_mb":0}` |
| Client cancels `/cpu-burn?ms=10000` after 0.5s | curl timed out (exit 28); container CPU was 0.00% before and back to 0.00% within 700ms after cancellation, confirming request-context cancellation stopped the busy loop |
| Graceful SIGTERM drain during `/slow?ms=2000` | `docker compose stop demo-api` started ~0.4s into the request; container stop took 2.33s; in-flight client received HTTP 200 `{"slept_ms":2000}` in 2.007s; container exit code 0; restart returned `/health` ok |

## Fixes made during verification

1. **gRPC Java codegen on Alpine.** The Docker API build failed with
   `protoc-gen-grpc-java-...exe: program not found or is not executable`.
   The plugin binary is glibc-linked and cannot run on musl. The builder stage
   was switched from `eclipse-temurin:21-jdk-alpine` to
   `eclipse-temurin:21-jdk`; the runtime stays `21-jre-alpine`.
2. **Proto timestamp.** `google/protobuf/timestamp.proto` could not be resolved
   during Go generation in the Alpine image (missing well-known-type include).
   `PulseEvent.timestamp` became an RFC 3339 `string`, removing all proto
   imports.
3. **Maven wrapper CRLF.** `mvnw` generated on Windows is normalized
   (`sed 's/\r$//'`) and made executable inside the API Dockerfile.
4. **Maven wrapper URL.** The wrapper initially pointed at
   `apache-maven-3-bin.zip`; it was regenerated as Maven 3.9.12.
5. **Shutdown noise.** The orchestrator ignores `grpc.ErrServerStopped` after a
   graceful stop.
6. **Round 1 API dependency warm layer.** The dependency-warming layer in the
   API Dockerfile runs `generate-sources` before `dependency:go-offline` so the
   Java stubs and protoc plugin are generated/cached before `src/` is copied.

## Not yet covered

- Automated tests are unit-level only (Go handlers/interceptors, Spring
  controller/CORS, Vitest hook/components); no container, browser, or
  end-to-end test suite runs in CI yet.
- No database schema or migrations.
- No authentication or authorization.
- The pulse stream is implemented but not yet surfaced in the UI.
- The Nginx streaming location directives were verified via `nginx -T`, but no
  streaming REST endpoint exists yet to exercise end-to-end through the proxy.
- Panic-recovery interceptors and the 5s forced-stop fallback were compile/vet
  verified and code-reviewed, not fault-injected in a live run.
- No run engine, load profiles, or history.

## Reproduce

Follow the gates in [getting-started.md](getting-started.md) or the full command
list in `.agent/workflows.md`. The same checks run in CI via
`.github/workflows/ci.yml` on pushes and pull requests targeting `main`.
