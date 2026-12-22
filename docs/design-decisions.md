# Design Decisions

The reasoning behind the Phase 1 shape. Each decision lists the alternative
that was rejected and why.

## Spring Boot 4.2.0 and the WebMVC starter

The requirements allowed Spring Boot 4.1.3 or 4.2.0; 4.2.0 is the newer line and
is fully supported by the gRPC client starter. Boot 4.2 deprecates the classic
`spring-boot-starter-web` in favour of `spring-boot-starter-webmvc`, so the
project uses the latter to stay warning-free.

## JDBC instead of Hibernate

Phase 1 persists nothing. The only database interaction is a liveness probe
(`SELECT 1`), and the health report must reflect a real round-trip to
PostgreSQL. `JdbcTemplate` does exactly that with no session, cache, or entity
model in between. Hibernate becomes worth its cost only when actual domain
entities exist; that choice is deferred to the phase that introduces them.

## Plaintext gRPC inside the private network

The API and orchestrator communicate over a user-defined Docker bridge on the
same machine. Spring Boot 4.1+ no longer has the old `negotiation-type`
property; plaintext is selected by disabling SSL
(`spring.grpc.client.channel.orchestrator.ssl.enabled=false`). The target is
`dns:///orchestrator:50051`, which resolves Compose service DNS and works with
Boot's default `round_robin` load-balancing policy. TLS would add certificate
management with no security benefit on a loopback-only network.

Keepalive is configured using Boot 4.2's actual binding shape for
`GrpcClientProperties.Channel`:

```yaml
keepalive:
  time: 30s
  timeout: 10s
  without-calls: true
```

The nested `Keepalive` object exposes `time`, `timeout`, and `withoutCalls`;
top-level `keep-alive-*` aliases are not bound. Runtime `/actuator/configprops`
confirmed the values are applied. For running the API directly on the host,
override `ORCHESTRATOR_TARGET=static://localhost:50051` because `orchestrator`
is a Compose DNS name.

## A dependency-free proto

`PulseEvent.timestamp` is an RFC 3339 string rather than
`google.protobuf.Timestamp`. The well-known-type import needs protoc include
paths that the Alpine protobuf package used for Go generation does not provide.
The proto stays free of imports so it compiles identically in every environment;
both Go (`time.RFC3339`) and Java handle the string trivially. If well-known
types become necessary later, they should be reintroduced together with a
guaranteed include path.

## Moby's official Go client

`github.com/moby/moby/client` with `client.New(client.FromEnv)` is the official
Docker Go client. It honours `DOCKER_HOST`, so the same binary works against
the mounted socket in Compose and against `localhost` during development.
Docker calls are bounded by a 2-second internal timeout. `CheckEngineHealth`
calls `Info` and `ContainerList` directly; the redundant `Ping` that originally
preceded `Info` was removed.

## Committed Go stubs, generated Java stubs

Go host builds should work on a machine without `protoc`, so the generated
`*.pb.go` files are committed. Docker builds regenerate them anyway (the build
context excludes `services/orchestrator/gen`), guaranteeing the binary always
matches the proto. Java has no such constraint: Maven downloads `protoc` and
`protoc-gen-grpc-java` itself, so its stubs are generated into `target/` and are
never committed. Either way, `proto/orchestrator.proto` remains the source of
truth. Both Dockerfiles copy manifests, proto files, and scripts before source
so dependency downloads and stub generation cache across code edits.

## A glibc builder for the API image

The Linux `protoc-gen-grpc-java` binary published on Maven Central is linked
against glibc. On musl (Alpine) it cannot run, and protoc reports the misleading
error "program not found or is not executable". The first Docker build failed
exactly this way. The fix was to use the glibc-based `eclipse-temurin:21-jdk`
as the builder while keeping the slim `eclipse-temurin:21-jre-alpine` runtime.
This is the one place where the Alpine-everywhere preference loses to
toolchain reality.

The API builder copies `pom.xml`, `.mvn/`, `mvnw`, and `proto/` first and runs
`generate-sources dependency:go-offline`, so `protoc`, the gRPC plugin, and
Maven dependencies are cached before `src/` is copied. `protobuf-maven-plugin`
is explicitly pinned to `5.1.12` (Boot 4.2.0's BOM-managed version). The runtime
sets `-XX:MaxRAMPercentage=75.0` so the JVM respects container memory limits.
The Go builder and helper images use `golang:1.26-alpine` to match `go 1.26.0`.

## Health endpoint semantics: HTTP 200 with DEGRADED, concurrent probes

`/api/health` is a diagnostic payload for the UI, not a load-balancer gate. If
PostgreSQL or the orchestrator is down, the answer is still 200 with
`status: DEGRADED` and an explanation per dependency, so the UI can render
partial health instead of a generic error. Process liveness is Actuator's job
(`/actuator/health`). Error strings are kept intact for local debugging; do not
strip them.

The PostgreSQL and orchestrator probes run concurrently on virtual threads,
each bounded at roughly 3 seconds (gRPC deadline 3s; Hikari connection timeout
3s and JDBC query timeout 3s). That keeps worst-case latency near 3 seconds
instead of stacking two timeouts to ~6 seconds.

## Proxying `/api` instead of relying on CORS

Vite (dev) and Nginx (prod) both proxy `/api`, keeping browser requests
same-origin. CORS is still configured for direct API access during development,
with origins configurable through `crucible.cors.allowed-origins`; entries are
trimmed and blank entries are filtered out. Nginx also maps WebSocket upgrades
and adds a streaming location (`^/api/.*/(stream|events|ws)`) with HTTP/1.1,
`proxy_buffering off`, `proxy_cache off`, and `proxy_read_timeout 3600s` so
future streaming endpoints are not buffered or cut off.

## Compose conventions

- One named network, `crucible-net`, so service DNS works everywhere.
- The orchestrator and API build from the repo root because they need both
  `proto/` and service sources; Dockerfiles live at
  `services/<name>/Dockerfile`.
- All published host ports bind `127.0.0.1` only and are `.env`-overridable.
  Loopback binding keeps the Docker-adjacent stack off LAN interfaces; port
  overrides handle host conflicts.
- Real healthchecks exist for `postgres` (`pg_isready`), `orchestrator`
  (`orchestrator --healthcheck`), `api` (`/actuator/health`), and `web` (`/`).
  `api` depends on healthy `postgres` and `orchestrator`; `web` depends on
  healthy `api`.
- The orchestrator mounts the Docker socket and needs its default user for
  compatibility, but gets `cap_drop: [ALL]` and
  `security_opt: [no-new-privileges:true]`. Do not add a Docker socket proxy or
  switch the orchestrator container to non-root.
- `demo-api` gets `mem_limit: 512m`, `cpus: 1.0`, and `pids_limit: 64`.
- `.dockerignore` excludes `.git`, `.env`, `README.md`, `docs/`, `.agent/`,
  `.github/`, build output, logs, IDE/OS noise, and `services/orchestrator/gen`.

## The demo target

A single-file Go `net/http` server (no framework) with Go 1.22 method patterns.
It offers `/health`, `/fast`, `/slow?ms=`, `/cpu-burn?ms=`, `POST /mem-leak?mb=`,
and `POST /mem-reset`. The memory leak is intentional and reclaimable: it exists
to give future load and chaos tests something observable to measure.

For safe controlled testing, the server clamps query parameters, cancels
`/slow` and `/cpu-burn` when the request context is done, rejects
`/mem-leak?mb=0` with HTTP 400 instead of retaining an empty slice, uses explicit
`http.Server` timeouts, and drains gracefully on SIGTERM with a 5s cap.
`/cpu-burn` reports the actual loop iteration count in its JSON response.

## Orchestrator lifecycle and resilience

The orchestrator receives the signal-derived shutdown context and watches it
inside `StreamEnginePulse`, ending active streams with
`UNAVAILABLE: orchestrator shutting down` so graceful stop does not hang. The
`GracefulStop` call is capped at 5s before forcing `Stop()`. Server setup lives
in `run() error` so deferred cleanup always executes.

Lightweight unary and stream interceptors recover panics and return `INTERNAL`
instead of crashing the process. `MaxConcurrentStreams(64)` bounds concurrent
streams. Reflection is enabled by default but can be disabled with
`ENABLE_REFLECTION=false`; the health service and the `--healthcheck` CLI flag
remain available. Docker context cancellation and deadline errors are
propagated rather than masked as `UNAVAILABLE`.

## UI polling and status truthfulness

`useHealth` schedules its next poll with a chained `setTimeout` inside
`finally`, aborting in-flight requests and clearing the timer on unmount. This
avoids overlapping polls and stale updates. `SystemHealth` never labels a
`DOWN` orchestrator as reachable and shows `—` for the Docker container count
unless `dockerStatus` is `UP`.

## What was deliberately left out

No k6 or load engine, no repo cloning, no OpenAPI/Swagger parsing, no auth, and
no invented dashboard metrics. The UI shows only data that actually exists,
which is why the sidebar entries are marked "Soon".
