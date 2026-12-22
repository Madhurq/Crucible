# Decision Log

Short ADRs. Follow these unless the user explicitly changes direction.

## D1 · Spring Boot 4.2.0 with the WebMVC starter
- **Decision:** `spring-boot-starter-parent` 4.2.0, `spring-boot-starter-webmvc`.
- **Why:** 4.2.0 was an explicitly allowed target; `spring-boot-starter-web` is deprecated in Boot 4.2 in favour of the WebMVC starter.
- **Impact:** Do not "upgrade" back to `spring-boot-starter-web`.

## D2 · Spring JDBC instead of JPA/Hibernate
- **Decision:** `spring-boot-starter-jdbc` + `JdbcTemplate`.
- **Why:** Phase 1 has no entities. The only DB operation is a live `SELECT 1`; an ORM would add sessions, proxies, and mapping with no benefit.
- **Impact:** If persisted models arrive later, decide explicitly between JPA entities or JDBC + Flyway/Liquibase.

## D3 · Plaintext gRPC via `ssl.enabled=false`, DNS target, nested keepalive
- **Decision:** `spring.grpc.client.channel.orchestrator.target: dns:///orchestrator:50051`, `ssl.enabled: false`, and nested:
  ```yaml
  keepalive:
    time: 30s
    timeout: 10s
    without-calls: true
  ```
  Compose env `ORCHESTRATOR_TARGET` also uses `dns:///orchestrator:50051`.
- **Why:** Spring Boot 4.1+/4.2 removed the old `negotiation-type` property; with no SSL bundle, disabling SSL selects plaintext. Boot 4.2's `GrpcClientProperties.Channel` binds keepalive through its nested `Keepalive` fields (`time`, `timeout`, `withoutCalls`); top-level `keep-alive-*` aliases are not bound. Runtime `/actuator/configprops` confirmed `time=PT30S`, `timeout=PT10S`, `withoutCalls=true`. `dns:///` resolves the Compose service through DNS and works with the default `round_robin` load-balancing policy.
- **Impact:** Do not use the old `keep-alive-*` aliases or a `static://` target in Compose. For a host-run API outside Compose, override `ORCHESTRATOR_TARGET=static://localhost:50051` because `orchestrator` is a Compose DNS name.

## D4 · Dependency-free proto (string timestamps)
- **Decision:** `PulseEvent.timestamp` is an RFC 3339 `string`, not `google.protobuf.Timestamp`.
- **Why:** The Alpine `protobuf` package used for Go stub generation does not ship the well-known-type include path; zero imports keeps generation toolchain-agnostic.
- **Impact:** Parse/format RFC 3339 in consumers. Reintroduce well-known types only with an include path that works in every build environment.

## D5 · Official Moby Go client
- **Decision:** `github.com/moby/moby/client v0.6.4`, `client.New(client.FromEnv)`.
- **Why:** Official client, honors `DOCKER_HOST`, and supports the socket mount used in compose.
- **Impact:** Results are wrapped (`Info(...).Info`, `ContainerList(...).Items`); check `go doc` before guessing signatures. Docker calls use a 2s internal timeout; `CheckEngineHealth` uses `Info` + `ContainerList` directly (no redundant `Ping`).

## D6 · Committed Go stubs, generated Java stubs
- **Decision:** `services/orchestrator/gen/orchestratorpb/*.pb.go` is committed; Java stubs are generated into `target/` by Maven.
- **Why:** Go builds work without local `protoc`; Java always builds through Maven, which downloads `protoc` itself.
- **Impact:** `.dockerignore` excludes `services/orchestrator/gen`, so Docker images regenerate stubs from the proto. Never hand-edit them.

## D7 · glibc builder for the API image
- **Decision:** API builder is `eclipse-temurin:21-jdk` (glibc); runtime is `eclipse-temurin:21-jre-alpine`.
- **Why:** The Linux `protoc-gen-grpc-java` binary from Maven Central is glibc-linked. On musl/Alpine protoc reports "program not found or is not executable".
- **Impact:** Do not switch the builder to an Alpine JDK. Runtime slimness is unaffected. The builder copies `pom.xml`, `.mvn/`, `mvnw`, and `proto/` first, runs `generate-sources dependency:go-offline` to warm protoc/plugin/dependencies, then copies `src/` and packages. Runtime adds `-XX:MaxRAMPercentage=75.0`.

## D8 · Health endpoint always returns HTTP 200 with concurrent probes
- **Decision:** `GET /api/health` returns 200 with `status: UP|DEGRADED`; dependencies are reported in the body. The Postgres and orchestrator checks run concurrently on a virtual-thread-per-task executor, each bounded at ~3s (gRPC deadline 3s; Hikari connection timeout 3s and JDBC query timeout 3s).
- **Why:** This endpoint is a diagnostic payload, not a load-balancer gate. A 503 would hide partial detail from the UI. Actuator owns process liveness. Concurrency keeps worst-case latency ~3s instead of ~6s. Raw error strings are intentionally preserved for local debugging.
- **Impact:** Never signal dependency failure by throwing a 5xx from this controller, and do not strip helpful error messages from the payload.

## D9 · `/api` proxy in dev and prod, CORS as backup
- **Decision:** Vite proxies `/api` → `localhost:8080`; Nginx proxies `/api` → `api:8080`. CORS remains configured (default `http://localhost:5173,http://127.0.0.1:5173`); `CorsConfig` trims entries and drops blank ones.
- **Why:** Same-origin requests keep the normal browser path simple; CORS covers direct API access during development. Trimming/filtering avoids broken origin matching from whitespace/trailing commas.
- **Impact:** CORS origins are configurable via `crucible.cors.allowed-origins`.

## D10 · One network, root build contexts
- **Decision:** Compose network `crucible-net`; `orchestrator`, `api`, `web`, and `demo-api` build from the repo root with `dockerfile: <service>/Dockerfile`.
- **Why:** Services need `proto/` plus their service sources; the root context makes that explicit and cacheable.
- **Impact:** Keep `.dockerignore` accurate so context stays small. It excludes `.git`, `.env`, `README.md`, `docs/`, `.agent/`, `.github/`, build output, logs, IDE/OS noise, and `services/orchestrator/gen`. Bootstrap layers copy manifests/proto/scripts first so dependency downloads and stub generation cache before source edits.

## D11 · Host ports are loopback-only; Go image matches module
- **Decision:** Publish web 3000, api 8080, orchestrator 50051, demo-api 8081, postgres 5432 on `127.0.0.1` only, all overridable in `.env`. Go orchestrator and demo-api build on `golang:1.26-alpine` to match `go 1.26.0`; runtime is `alpine:3.23`.
- **Why:** Loopback binding avoids exposing the Docker-adjacent dev stack on LAN interfaces. Memorable defaults plus `.env` overrides handle host port conflicts; aligning the Go image with `go.mod` guarantees toolchain consistency.
- **Impact:** Use `POSTGRES_PORT`, `API_PORT`, `WEB_PORT`, etc. in `.env` when defaults are occupied. Keep the Go builder image aligned with `go.mod` (`golang:1.26-alpine`).

## D12 · Demo target design
- **Decision:** Single-file Go `net/http` server with method+path patterns (`GET /health`, `POST /mem-leak`, ...), query clamping (`invalid/negative` → default, above max → capped), explicit `http.Server` timeouts (ReadHeader 5s, Read 15s, Write 15s, Idle 60s), and graceful SIGTERM/SIGINT shutdown with a 5s cap.
- **Why:** Minimal, dependency-free, and deliberately unhealthy in controlled ways (latency, CPU, retained memory) to become a load-test subject. `r.Context().Done()` exits `/slow` and `/cpu-burn` when the client disconnects, preventing leaked work. `/mem-leak?mb=0` returns HTTP 400 `{"error":"mb must be at least 1"}` instead of retaining an empty slice. `/cpu-burn` reports the actual loop iteration count (not a timestamp-derived value).
- **Impact:** The memory leak is intentional; `/mem-reset` releases it. Do not "fix" the leak, and keep cancellation/zero-MB guard/timeouts. Compose caps it at 512 MiB, 1 CPU, 64 pids; it runs as uid 10001.

## D13 · Container users and capability posture
- **Decision:** `api` (`crucible`) and `demo-api` (uid `10001`) run non-root. The orchestrator keeps the container default user because it needs the mounted Docker socket, but Compose sets `cap_drop: [ALL]` and `security_opt: [no-new-privileges:true]`.
- **Why:** Least privilege where it is free; socket access dictates the orchestrator's user setup. Dropping caps/privilege escalation limits blast radius without breaking local Docker socket use.
- **Impact:** Do not add a Docker socket proxy and do not switch the orchestrator container to non-root; keep the socket mount local-only and ports loopback-only.

## D14 · No database schema yet
- **Decision:** PostgreSQL exists with a persistent volume and `pg_isready` healthcheck but no tables or migrations.
- **Why:** Phase 1 only proves connectivity; inventing a schema now would be speculative.
- **Impact:** Add migrations (Flyway/Liquibase) together with the first real persisted model.

## D15 · Ignore rules
- **Decision:** `.gitignore` covers env files, Java/Maven output, Go binaries, Node/Vite output (including `.vitest/`), IDE/OS files, local `.github/modernize/` tooling, and host-built Go binaries; `.dockerignore` also excludes `docs/`, `.agent/`, `.github/`, and `services/orchestrator/gen`.
- **Why:** Keep the repo and build context clean; the Go stubs are the one generated exception that is committed. Docs, agent notes, and CI metadata are not needed to build images; `.github/modernize/` is local tooling that must never be committed.
- **Impact:** Update both files together when adding generated output or context-only assets. Add workflow files explicitly (`git add .github/workflows/...`); never `git add -f .github/`.

## D16 · Maven wrapper committed
- **Decision:** `mvnw`, `mvnw.cmd`, and `.mvn/wrapper/maven-wrapper.properties` (Maven 3.9.12) are in the repo.
- **Why:** Reproducible builds without a host Maven install. `protobuf-maven-plugin` is pinned to `5.1.12` (Boot 4.2.0 BOM's managed version).
- **Impact:** On Windows the scripts may be CRLF; the API Dockerfile strips CR and `chmod +x` before use.

## D17 · No AI/LLM dependencies, ever
- **Decision:** The product contains no AI/LLM APIs, SDKs, or agent libraries.
- **Why:** Explicit product constraint: Crucible is deterministic tooling.
- **Impact:** Reject any dependency or feature that violates this, regardless of convenience.

## D18 · Orchestrator lifecycle and resilience hardening
- **Decision:** Pass the signal `shutdownCtx` into `orchestrator.New(...)`; `StreamEnginePulse` selects on it and returns `codes.Unavailable` ("orchestrator shutting down"). Cap `GracefulStop` at 5s then call `Stop()`. Keep `main` setup in `run() error` so defers run. Add unary/stream panic recovery interceptors, `MaxConcurrentStreams(64)`, and gate reflection behind `ENABLE_REFLECTION` (default true). Add `--healthcheck` querying `grpc.health.v1.Health` on `127.0.0.1:${GRPC_PORT:-50051}` for Compose. Use a 2s internal Docker timeout, drop redundant `Ping`, and do not mask `Canceled`/`DeadlineExceeded` as `Unavailable`.
- **Why:** Streams must terminate cleanly during deploys/shutdown; panics shouldn't crash the process; reflection is optional for hardened/automated environments while health checking stays available; timeouts bound dependency stalls; preserving context status codes avoids misleading errors.
- **Impact:** Keep the health service independent of reflection. Keep healthcheck wiring and 5s graceful-stop fallback. Do not reintroduce `Ping` or strip context-error handling.

## D19 · Web polling and proxy resilience
- **Decision:** `useHealth` uses a chained `setTimeout` scheduled in `finally`, aborts in-flight requests on manual refresh/unmount, and clears its timer on unmount. `SystemHealth` shows "Health RPC unreachable" for orchestrator DOWN and only displays running containers when `dockerStatus === 'UP'` (otherwise `—`). Nginx maps `$http_upgrade`/`$connection_upgrade` and adds a streaming location matching `^/api/.*/(stream|events|ws)` with HTTP/1.1, `proxy_buffering off`, `proxy_cache off`, and `proxy_read_timeout 3600s`.
- **Why:** Prevents overlapping polls and stale state, gives accurate diagnostic text instead of showing "reachable" for a DOWN dependency, and prepares the proxy for future long-lived streaming endpoints without buffering/caching interruptions.
- **Impact:** Preserve the cleanup logic and truthful labels; keep the Nginx `map` at http context (top level of `conf.d/default.conf`).

## D20 · Minimal five-job CI
- **Decision:** `.github/workflows/ci.yml` runs five parallel `ubuntu-latest` jobs on `push` and `pull_request` targeting `main`: `orchestrator` (`go-version-file`, gofmt check, `go vet`, `go test -race`), `demo-api` (`go-version-file`, `go vet`, `go test -race`), `api` (Temurin 21, Maven cache, `chmod +x mvnw && ./mvnw -B test`), `web` (Node 26, npm cache, `npm ci`, typecheck, test, build), and `compose-validate` (`docker compose --env-file .env.example config --quiet`). It uses only the official `actions/checkout`, `setup-go`, `setup-java`, and `setup-node` actions, with `concurrency: ci-${{ github.ref }}` (`cancel-in-progress: true`) and `permissions: contents: read`.
- **Why:** Fast feedback with no third-party actions or duplicated service containers; toolchain versions come from on-disk manifests rather than hard-coded guesses.
- **Impact:** Keep job commands aligned with the local gates; extend existing jobs rather than adding services unless a test truly needs them. Unit tests cover Go handlers/interceptors, Spring controller/CORS, and Vitest hook/components; there are no CI container/e2e tests yet.
