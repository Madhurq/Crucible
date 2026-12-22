# Crucible Documentation

Crucible is a **local-first, deterministic, containerized testing workbench**.
You point it at a service, run load and stress profiles against it inside Docker,
and watch results stream back to a web UI. Everything runs on your machine.

Phase 1 is implemented and verified: the full connectivity chain
(web → API → gRPC orchestrator → Docker Engine, plus API → PostgreSQL)
works end to end, including graceful degradation when a dependency is down.
The stack is hardened for local use: published ports bind `127.0.0.1` only,
Compose wires real healthchecks, the orchestrator shuts down gracefully, and
the health endpoint probes PostgreSQL and gRPC concurrently.

## Contents

| Document | What it covers |
| --- | --- |
| [architecture.md](architecture.md) | System design, services, contracts, request flows |
| [getting-started.md](getting-started.md) | Boot the stack, URLs, local dev loops, troubleshooting |
| [api-contract.md](api-contract.md) | REST health payload, gRPC service, demo target endpoints |
| [design-decisions.md](design-decisions.md) | Why the stack and code look the way they do |
| [verification.md](verification.md) | What was built, what was actually tested, exact results |

## Quick start

```bash
cp .env.example .env      # optional
docker compose up --build
```

All published host ports bind to `127.0.0.1` only. Override ports in `.env` if
a default is already in use on your machine.

| What | Where |
| --- | --- |
| Workbench UI | http://127.0.0.1:3000 |
| Control plane health | http://127.0.0.1:8080/api/health |
| gRPC orchestrator | `127.0.0.1:50051` |
| Demo target | http://127.0.0.1:8081/health |
| PostgreSQL | `127.0.0.1:5432` |

Stop with `docker compose down` (add `-v` to delete the database volume).

## Repository layout

```text
Crucible/
├── proto/orchestrator.proto        shared gRPC contract
├── services/
│   ├── orchestrator/              Go gRPC service (Docker-backed)
│   └── api/                       Spring Boot control plane
├── apps/web/                      React + Vite + Tailwind workbench
├── targets/demo-api/              Go load-test target
├── docker-compose.yml             five-service local stack
├── docs/                          you are here
└── .agent/                        agent-facing handbook
```

## Status

- Phase 1: connectivity, health aggregation, containerized build, hardening, verified.
- Not yet: run engine, load profiles, target adapters, run history, auth.

The project is intentionally deterministic tooling: it contains **no AI/LLM
features or dependencies**. See the root `README.md` for the product vision and
roadmap.
