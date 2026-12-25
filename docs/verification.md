# Verification Report

Last verified: **2026-12-25** (Phase 2A: pluggable Hurl/k6 test runs, Flyway
persistence, REST/SSE workbench). Prior passes: 2026-12-22 automated tests and
CI workflow; 2026-12-19 Round 1 hardening; 2026-12-18 Phase 1 baseline.
Everything below was actually executed on the development host unless marked as
run in WSL/Linux or a container; nothing is claimed from inspection alone.

## Environment

| Tool | Version |
| --- | --- |
| Docker Engine | 29.8.2 |
| Docker Compose | v5.5.1 |
| Go (host) | 1.26.3 |
| Go (WSL Ubuntu, `-race`) | 1.26.3 (Linux, gcc available) |
| Java (host) | 22.0.1 (Maven compiles with `release 21`) |
| Maven | 3.9.12 (via wrapper) |
| Node | 26.7.0 |
| `protoc` (host) | not installed — generated via Docker / Maven |

The Windows host gcc cannot build Go `-race`; race gates were run in WSL Ubuntu
with the cached Go toolchain and module cache (`GOMODCACHE` pointed at the
Windows module cache, `GOPROXY=off`, `GOSUMDB=off`, `GOCACHE=/tmp/crucible-gocache`).

## Phase 2A build and static gates

| Component | Command | Result |
| --- | --- | --- |
| Go orchestrator | `gofmt -l .`, `go vet ./...` | clean / exit 0 |
| Go orchestrator | `go test ./...` | exit 0; `cmd/orchestrator`, `internal/orchestrator`, `internal/engine` all pass; 34 top-level tests (registry, Hurl/k6 specs & summaries, executor lifecycle/injection/cleanup/cancel/timeout/orphan sweep, health/pulse/run RPCs) |
| Go orchestrator | WSL: `go vet ./... && go test -race ./...` | exit 0; all 3 packages pass under the race detector |
| Demo target | `go vet ./...`, `go test ./...` | exit 0; 5 top-level tests |
| Demo target | WSL: `go vet ./... && go test -race ./...` | exit 0 |
| Spring API | `.\mvnw.cmd -B test` | exit 0; 42 tests, `BUILD SUCCESS` (breakdown below) |
| Spring API | Docker image build (Maven `-DskipTests package`) | exit 0; image `crucible-api` built |
| Web | `npm run typecheck` | exit 0 |
| Web | `npm test` | exit 0; 7 files, 27 tests passed (Vitest) |
| Web | `npm run build` | exit 0; `dist/index.html` 1.08 kB, CSS 55.81 kB, JS 433.72 kB |
| Compose | `docker compose --env-file .env.example config --quiet` | exit 0 |
| Compose | `docker compose --env-file .env.example build` | exit 0; all four images built (`crucible-api`, `crucible-orchestrator`, `crucible-web`, `crucible-demo-api`) |

API test breakdown (42 total): `EngineCatalogTest` 2, `EngineControllerTest` 2,
`RunEventHubTest` 7, `RunExecutionManagerTest` 6, `RunServiceTest` 9,
`RunControllerTest` 11, existing `HealthControllerTest` 4 and
`CorsConfigTest` 1.

Web test breakdown (27 total): new `api.test.ts` 4, `runs/config.test.ts` 5,
`NewRunPanel.test.tsx` 4, `RunHistoryPanel.test.tsx` 3, plus the existing 11
tests across 3 files.

After the two fixes found during live testing (below), orchestrator host
`gofmt`/`go vet`/`go test` and WSL `go vet`/`go test -race` were rerun and
remained green; the orchestrator image was rebuilt for the live retests.

## Phase 2A live stack

The development host already had a Vite frontend listening on `::1:5173`,
host port 5432 occupied by PostgreSQL, and host port 8080 occupied by another
process. The running frontend was left untouched. The Compose stack was
started on alternate host ports using `$env:POSTGRES_PORT='15432'`,
`$env:API_PORT='18080'`, `$env:WEB_PORT='13000'`; orchestrator stayed on 50051
and demo-api on 8081. Defaults remain 3000/8080/50051/8081/5432.

`docker compose --env-file .env.example up -d --wait --wait-timeout 180`
exited 0 and all five containers reported healthy; unrelated containers were
not removed or touched:

| Service | Observed status | Host port |
| --- | --- | --- |
| `crucible-postgres-1` | healthy | `127.0.0.1:15432->5432` |
| `crucible-orchestrator-1` | healthy (`orchestrator --healthcheck`) | `127.0.0.1:50051->50051` |
| `crucible-api-1` | healthy (`/actuator/health`) | `127.0.0.1:18080->8080` |
| `crucible-web-1` | healthy | `127.0.0.1:13000->80` |
| `crucible-demo-api-1` | up | `127.0.0.1:8081->8080` |

Container inspection confirmed:
- `crucible-orchestrator-1`: `CRUCIBLE_DOCKER_NETWORK=crucible-net`,
  `CapDrop=["ALL"]`, `SecurityOpt=["no-new-privileges:true"]`, default user
  preserved for Docker socket access.
- `crucible-api-1`: `ORCHESTRATOR_TARGET=dns:///orchestrator:50051`.
- All published ports bind loopback `127.0.0.1` only.

### Flyway and schema

API startup logs showed PostgreSQL 16.15, creation of
`public.flyway_schema_history`, migration
`1 - create test runs`, and `Successfully applied 1 migration ... now at
version v1`. Live `psql` checks confirmed `flyway_schema_history` has one
successful row and `test_runs` contains the 11 documented columns plus indexes
`idx_test_runs_created_at` and `idx_test_runs_status`.

### HTTP, engine, and SSE checks

| Check | Observed result |
| --- | --- |
| `GET /api/health` directly and through Nginx | HTTP 200, identical payloads: `status=UP`, `postgres=UP`, orchestrator `UP`, Docker `29.8.2`, live running-container count, version `0.1.0` |
| `GET /api/engines` directly and through Nginx | HTTP 200, identical catalog: `hurl` (`SMOKE`, image `ghcr.io/orange-opensource/hurl:latest`), `k6` (`LOAD,STRESS,SPIKE,SOAK`, image `grafana/k6:2.4.0`) |
| `GET /api/runs` initially | HTTP 200 `[]` |
| `SMOKE` via Hurl (`db3ea29c-8cfe-44ca-a57a-c7f70e77c06c`) | Through Nginx: POST 202 `QUEUED`; SSE streamed PROVISIONING/RUNNING logs, TEARDOWN removal, then `COMPLETED`; 2 checks (`/health`, `/fast` with `bodyContains`) passed; summary `{passed:true,totalChecks:2,passedChecks:2,failedChecks:0,durationMs:13}`; persisted with started/finished timestamps; runner removed |
| `STRESS` via k6 first attempt (`26bc0a6c-c2ee-4775-8840-5deacb64b533`) | k6 ran 8s and completed ~27k requests, then summary parsing failed because `console.log` marks were logrus-escaped (`errorMessage: ... parse k6 summary JSON ... invalid character '\\\\'`). This exposed and drove Fix 1 below. |
| `STRESS` retest via k6 (`dd0e6f9c-5bd1-4228-a931-164dc787521d`) | POST 202; SSE via Nginx completed in 8.8s; container ran 4 VUs / 8s; terminal `COMPLETED`; summary `{passed:true,totalRequests:27342,requestsPerSecond:3400.43,errorRate:0,avgLatencyMs:0.42,minLatencyMs:0.07,p95LatencyMs:0.53,p99LatencyMs:1.16,maxLatencyMs:56.92}`; persisted in `test_runs`; runner removed |
| Incremental SSE through Nginx (LOAD, `867fffdd-2533-4713-bccf-b3222de144b8`) | After 2 seconds the SSE output file already had 28 lines while run status was `RUNNING` and curl was still running; after completion it had 60 lines, status `COMPLETED`, summary passed with 15,795 requests and 0 error rate. Confirms the Nginx streaming location is unbuffered in practice. |
| Finished-run SSE (STRESS `dd0e6f9c...`) | HTTP 200 with exactly one `event:run` snapshot (`stage=COMPLETED`, full summary) and immediate stream close |
| Cancel active SOAK (`13a2d873-2442-4945-863a-85dd222b649a`) | Run reached `RUNNING`; `POST /cancel` through Nginx returned HTTP 200 `{"id":"...","cancelled":true,"message":"cancellation requested"}`; row became `CANCELLED` with `errorMessage="run cancelled"` and `finishedAt`; late SSE returned one `CANCELLED` snapshot; second cancel returned HTTP 409 `{"error":"run is not active"}`; managed runner count was 0 |
| Invalid engine config async failure | `LOAD` with config `{"durationSeconds":5}` returned HTTP 202 `QUEUED`; row later became `FAILED` with `summary=null` and clean message `orchestrator error: INVALID_ARGUMENT: vus must be between 1 and 500 for LOAD` after Fix 2 |
| Error contract (JSON via temp files to avoid PowerShell 5 quote stripping) | malformed JSON -> 400 `{"error":"invalid request body"}`; `SMOKE`+`k6` -> 400 engine does not support test type; unknown engine -> 400 unknown engine; `ftp://` -> 400 targetUrl must use http or https; array config -> 400 config must be a JSON object; unknown UUID -> 404 `{"error":"run not found"}`; malformed UUID -> 400 `{"error":"invalid id"}` |
| DB final state | 8 rows: `COMPLETED` 4, `FAILED` 3, `CANCELLED` 1; summaries JSONB persisted for completed runs; failed/cancelled rows have terminal timestamps and appropriate null/summary values |
| Runner cleanup | `docker ps -a --filter label=crucible.managed=true` returned 0 containers at the end (and after every live run/cancel) |
| Startup orphan sweep | Planted a stopped container `crucible-orphan-check` with `crucible.managed=true`, recreated orchestrator; log showed `removed orphaned runner container container=f9903f...`, `docker inspect` then reported no such object, orchestrator healthy |

### Web UI render

Headless Chrome (`--headless=new --dump-dom`) loaded the production build
through Nginx at `http://127.0.0.1:13000/workbench` (HTTP 200; `/` also 200).
Rendered DOM included the workbench navigation (`New Run`, `Run History`,
`System Health`), "Configure a run", test-type options `SMOKE LOAD STRESS SPIKE
SOAK`, the auto-selected `hurl` engine and image, target base URL, demo-api
presets (`/health`, `/fast`, `/slow?ms=150`, `/cpu-burn?ms=50`), and the smoke
check path. This was a render check of the built UI; API behavior and run
execution were exercised with curl/SSE, while form mapping and monitor/history
behavior are covered by the 27 Vitest tests rather than a browser click-through.

## Fixes made during Phase 2A verification

1. **k6 summary output escaping.** The first live `STRESS` run exited 0 with
   tens of thousands of requests but failed summary parsing. k6's non-TTY
   `console.log` is formatted by logrus as one escaped `msg="...\\n{\\"passed\\":...}"`
   line, so the JSON became backslash-escaped. The generated k6 script now
   returns the marked summary through `handleSummary`'s `stdout` mapping
   (verified against k6 2.4.0 before changing code), producing raw marker/JSON
   lines. The parser also decodes logrus-quoted `msg` fields for compatibility.
   Regression tests were added; orchestrator tests and live `STRESS` retest
   passed.
2. **Duplicate request-validation message.** Live invalid-config output was
   `INVALID_ARGUMENT: vus ...: vus ...` because the executor wrapped a
   `*RequestError` whose `Message` already contained `err.Error()` as its
   `Err`. The executor now sets `Message` only for BuildSpec/normalize/tar
   validation errors, and a test asserts the support error text appears once.
   Live retest produced the clean message above.
3. **Orchestrator image rebuilt** after both fixes and recreated with
   `--no-deps` so the running frontend and other services were not disturbed.

## Prior phase verification (retained from 2026-12-22 / 2026-12-19 / 2026-12-18)

The Phase 1 and hardening checks were executed previously and remain part of
the verified baseline:

- Go health/pulse and panic-recovery tests, demo-api endpoint/cancellation
  tests, Spring controller/CORS tests, and Vitest hook/component tests passed;
  CI workflow YAML parsed and `actionlint` v1.7.12 passed.
- Live Compose health, direct/Nginx `/api/health`, `/actuator/health`, CORS
  allowed/denied preflight, and Nginx streaming directive inspection passed.
- Temporary Actuator config-probe container confirmed Spring Boot 4.2 binding:
  `spring.grpc.client.orchestrator` target `dns:///orchestrator:50051`,
  `ssl.enabled=false`, `keepalive.time=PT30S`, `keepalive.timeout=PT10S`,
  `keepalive.withoutCalls=true`.
- `grpcurl` in `crucible-net`: reflection listed the service, `Health/Check`
  for `""` returned `SERVING`, `CheckEngineHealth` returned live Docker/count/
  version data, `StreamEnginePulse` emitted immediately and every 2s over a
  4.5s window, graceful stop with an active pulse stream produced
  `UNAVAILABLE: orchestrator shutting down` in 1.65s, and disabling reflection
  with `ENABLE_REFLECTION=false` removed it while healthcheck stayed green.
- Resilience: stopping orchestrator made `/api/health` return HTTP 200
  `DEGRADED` with raw gRPC error quickly and recovered after restart; stopping
  both orchestrator and PostgreSQL returned in ~3.0s (concurrent probes), with
  JDBC/gRPC/DEADLINE_EXCEEDED details preserved.
- Phase 1 headless Chrome health render verified healthy and orchestrator-down
  states, including the `—` container count when `dockerStatus` is `UNKNOWN`.
- Demo target live checks: `/health`, `/fast`, `/slow?ms=300`, `/cpu-burn`,
  `/mem-leak?mb=0` 400, `/mem-leak?mb=1` + `/mem-reset`, client cancellation
  of `/cpu-burn` stopping CPU usage, and graceful SIGTERM drain during
  `/slow?ms=2000`.

Earlier fixes retained: glibc JDK builder for Java protoc plugin (Alpine musl
could not execute it), proto timestamps kept as import-free RFC 3339 strings,
Maven wrapper CRLF normalization and corrected wrapper URL, ignored
`grpc.ErrServerStopped` during graceful stop, and the API Dockerfile
dependency-warming layer.

## Not yet covered

- Automated tests remain unit-level; CI does not run Docker-in-Docker live
  engine tests.
- API run history persists, but live logs are not stored and SSE replay is
  in-memory per active run; restarting the API loses active workers/buffers.
  In-flight `QUEUED`/`RUNNING` rows are not reconciled after an API crash
  (orchestrator startup does sweep orphan runner containers).
- Single API instance assumption for SSE fan-out; no multi-instance broker.
- Browser UI operation was verified by production DOM render and component
  tests, not a full browser click-through E2E test.
- Only built-in `hurl` and `k6` engines exist; no custom target/auth support.
- No authentication or authorization; local-only loopback bindings remain the
  security boundary.
- Load profiles are validated/generated for `LOAD`, `STRESS`, `SPIKE`, `SOAK`,
  but live verification specifically executed `LOAD`, `STRESS`, `SOAK`
  (cancelled), and `SMOKE`; `SPIKE` was unit-tested only.

## Reproduce

Follow the gates in [getting-started.md](getting-started.md), the API examples
in [api-contract.md](api-contract.md), and `.agent/workflows.md`. CI runs the
same unit/build gates via `.github/workflows/ci.yml` on pushes and pull
requests targeting `main`.
