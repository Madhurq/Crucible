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
(`spring.grpc.client.channel.orchestrator.ssl.enabled=false`) with a
`static://orchestrator:50051` target. TLS would add certificate management with
no security benefit on a loopback-only network.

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

## Committed Go stubs, generated Java stubs

Go host builds should work on a machine without `protoc`, so the generated
`*.pb.go` files are committed. Docker builds regenerate them anyway (the build
context excludes `services/orchestrator/gen`), guaranteeing the binary always
matches the proto. Java has no such constraint: Maven downloads `protoc` and
`protoc-gen-grpc-java` itself, so its stubs are generated into `target/` and are
never committed. Either way, `proto/orchestrator.proto` remains the source of
truth.

## A glibc builder for the API image

The Linux `protoc-gen-grpc-java` binary published on Maven Central is linked
against glibc. On musl (Alpine) it cannot run, and protoc reports the misleading
error "program not found or is not executable". The first Docker build failed
exactly this way. The fix was to use the glibc-based `eclipse-temurin:21-jdk`
as the builder while keeping the slim `eclipse-temurin:21-jre-alpine` runtime.
This is the one place where the Alpine-everywhere preference loses to
toolchain reality.

## Health endpoint semantics: HTTP 200 with DEGRADED

`/api/health` is a diagnostic payload for the UI, not a load-balancer gate. If
PostgreSQL or the orchestrator is down, the answer is still 200 with
`status: DEGRADED` and an explanation per dependency, so the UI can render
partial health instead of a generic error. Process liveness is Actuator's job
(`/actuator/health`).

## Proxying `/api` instead of relying on CORS

Vite (dev) and Nginx (prod) both proxy `/api`, keeping browser requests
same-origin. CORS is still configured for direct API access during development,
with origins configurable through `crucible.cors.allowed-origins`.

## Compose conventions

- One named network, `crucible-net`, so service DNS works everywhere.
- The orchestrator and API build from the repo root because they need both
  `proto/` and service sources; Dockerfiles live at
  `services/<name>/Dockerfile`.
- `api` waits for a healthy Postgres; `web` waits for the API to start.
- All published ports are `.env`-overridable.

## The demo target

A single-file Go `net/http` server (no framework) with Go 1.22 method patterns.
It offers `/health`, `/fast`, `/slow?ms=`, `/cpu-burn?ms=`, `POST /mem-leak?mb=`,
and `POST /mem-reset`. The memory leak is intentional and reclaimable: it exists
to give future load and chaos tests something observable to measure.

## What was deliberately left out

No k6 or load engine, no repo cloning, no OpenAPI/Swagger parsing, no auth, and
no invented dashboard metrics. The UI shows only data that actually exists,
which is why the sidebar entries are marked "Soon".
