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

## D3 · Plaintext gRPC via `ssl.enabled=false`
- **Decision:** `spring.grpc.client.channel.orchestrator.target=static://orchestrator:50051` plus `ssl.enabled=false`.
- **Why:** Spring Boot 4.1+/4.2 removed the old `negotiation-type` property; with no SSL bundle, disabling SSL is how plaintext is selected.
- **Impact:** Do not add TLS config for the local compose network.

## D4 · Dependency-free proto (string timestamps)
- **Decision:** `PulseEvent.timestamp` is an RFC 3339 `string`, not `google.protobuf.Timestamp`.
- **Why:** The Alpine `protobuf` package used for Go stub generation does not ship the well-known-type include path; zero imports keeps generation toolchain-agnostic.
- **Impact:** Parse/format RFC 3339 in consumers. Reintroduce well-known types only with an include path that works in every build environment.

## D5 · Official Moby Go client
- **Decision:** `github.com/moby/moby/client v0.6.4`, `client.New(client.FromEnv)`.
- **Why:** Official client, honors `DOCKER_HOST`, and supports the socket mount used in compose.
- **Impact:** Results are wrapped (`Info(...).Info`, `ContainerList(...).Items`); check `go doc` before guessing signatures.

## D6 · Committed Go stubs, generated Java stubs
- **Decision:** `services/orchestrator/gen/orchestratorpb/*.pb.go` is committed; Java stubs are generated into `target/` by Maven.
- **Why:** Go builds work without local `protoc`; Java always builds through Maven, which downloads `protoc` itself.
- **Impact:** `.dockerignore` excludes `services/orchestrator/gen`, so Docker images regenerate stubs from the proto. Never hand-edit them.

## D7 · glibc builder for the API image
- **Decision:** API builder is `eclipse-temurin:21-jdk` (glibc); runtime is `eclipse-temurin:21-jre-alpine`.
- **Why:** The Linux `protoc-gen-grpc-java` binary from Maven Central is glibc-linked. On musl/Alpine protoc reports "program not found or is not executable".
- **Impact:** Do not switch the builder to an Alpine JDK. Runtime slimness is unaffected.

## D8 · Health endpoint always returns HTTP 200
- **Decision:** `GET /api/health` returns 200 with `status: UP|DEGRADED`; dependencies are reported in the body.
- **Why:** This endpoint is a diagnostic payload, not a load-balancer gate. A 503 would hide partial detail from the UI. Actuator owns process liveness.
- **Impact:** Never signal dependency failure by throwing a 5xx from this controller.

## D9 · `/api` proxy in dev and prod, CORS as backup
- **Decision:** Vite proxies `/api` → `localhost:8080`; Nginx proxies `/api` → `api:8080`. CORS is still configured (default `http://localhost:5173`, `http://127.0.0.1:5173`).
- **Why:** Same-origin requests keep the normal browser path simple; CORS covers direct API access during development.
- **Impact:** CORS origins are configurable via `crucible.cors.allowed-origins`.

## D10 · One network, root build contexts
- **Decision:** Compose network `crucible-net`; `orchestrator` and `api` build from the repo root with `dockerfile: services/<name>/Dockerfile`.
- **Why:** Both need `proto/` plus their service sources; the root context makes that explicit and cacheable.
- **Impact:** Keep `.dockerignore` accurate so context stays small.

## D11 · Host ports
- **Decision:** web 3000, api 8080, orchestrator 50051, demo-api 8081, postgres 5432, all overridable in `.env`.
- **Why:** Memorable defaults; `.env.example` documents overrides for conflicts.

## D12 · Demo target design
- **Decision:** Single-file Go `net/http` server with method+path patterns (`GET /health`, `POST /mem-leak`, ...).
- **Why:** Minimal, dependency-free, and deliberately unhealthy in controlled ways (latency, CPU, retained memory) to become a load-test subject.
- **Impact:** The memory leak is intentional; `/mem-reset` releases it. Do not "fix" it.

## D13 · Container users
- **Decision:** `api` (crucible) and `demo-api` (uid 10001) run non-root; the orchestrator keeps the container default user because it needs the mounted Docker socket.
- **Why:** Least privilege where it is free; socket access dictates the orchestrator's setup.

## D14 · No database schema yet
- **Decision:** PostgreSQL exists with a persistent volume but no tables or migrations.
- **Why:** Phase 1 only proves connectivity; inventing a schema now would be speculative.
- **Impact:** Add migrations (Flyway/Liquibase) together with the first real persisted model.

## D15 · Ignore rules
- **Decision:** `.gitignore` covers env files, Java/Maven output, Go binaries, Node/Vite output, IDE/OS files; `.dockerignore` also excludes `services/orchestrator/gen`.
- **Why:** Keep the repo and build context clean; the Go stubs are the one generated exception that is committed.

## D16 · Maven wrapper committed
- **Decision:** `mvnw`, `mvnw.cmd`, and `.mvn/wrapper/maven-wrapper.properties` (Maven 3.9.12) are in the repo.
- **Why:** Reproducible builds without a host Maven install.
- **Impact:** On Windows the scripts may be CRLF; the API Dockerfile strips CR and `chmod +x` before use.

## D17 · No AI/LLM dependencies, ever
- **Decision:** The product contains no AI/LLM APIs, SDKs, or agent libraries.
- **Why:** Explicit product constraint: Crucible is deterministic tooling.
- **Impact:** Reject any dependency or feature that violates this, regardless of convenience.
