# Crucible

**A local-first, deterministic, all-in-one containerized testing workbench for developers.**

Crucible lets you stress-test, load-test, throttle, and run custom test suites against your applications inside isolated Docker environments—without wiring up five different testing tools, writing YAML glue, or paying for cloud SaaS platforms.

> **Zero AI black boxes. Zero vendor lock-in. Pure deterministic DevOps and container orchestration.**

---

## Why Crucible?

Testing how an application actually behaves under pressure is usually a chore:
- Load generators like JMeter, k6, and Locust each demand their own setup, scripts, and reporting pipelines.
- Running a load tester directly on the same host or container as your app causes CPU and memory contention, producing skewed benchmarks.
- Reproducing resource-starved production failures (OOM kills, CPU throttling, high network latency) takes manual Docker and networking gymnastics.

**Crucible unifies all of this into a single repeatable workflow.** Point it at a target, pick your test engines, configure load or hardware constraints, and let Crucible handle isolated container spin-up, live telemetry collection, structured reporting, and automatic teardown.

---

## High-Level Architecture

Crucible separates the **target under test** from the **testing engine** into distinct containers connected over an ephemeral, isolated Docker bridge network so test runners never starve the application they are measuring.

```mermaid
flowchart LR
    UI[Web Workbench UI] --> API[Control Plane API]
    API --> Queue[Job Queue]
    Queue --> Orch[Container Orchestrator]
    Orch --> Docker[Docker Engine API]

    subgraph Ephemeral Isolated Network
        Runner[Test Runner Container<br/>k6 / JMeter / Custom] -->|HTTP / Traffic| Target[Target App Container<br/>CPU & RAM Capped]
    end

    Docker -. Spins up & Tears down .-> Runner
    Docker -. Spins up & Tears down .-> Target
    Docker -. Live CPU / RAM / Logs .-> Telemetry[Telemetry & Reports]
    Telemetry --> UI
```

---

## Planned Target Modes

Not every developer wants to publish a Docker image just to run a benchmark. Crucible is designed around pluggable **Target Adapters**:

- **Local or Staging URL:** Point Crucible directly at a locally running service or staging endpoint—zero target container build required.
- **GitHub Repository:** Clone and build repositories that provide a `Dockerfile` (with plans to support auto-containerization for standard stacks).
- **Docker Image (BYOI):** Pull any public or local image tag, attach it to the isolated test network, and test immediately regardless of language or framework.
- **Built-in Demo Targets:** Pre-packaged, intentionally flawed sample services (memory leaks, CPU spikes, slow responses) for instant local experimentation.

---

## Core Testing Capabilities

- **Load & Stress Testing:** Deterministically generate and execute containerized load profiles (virtual users, ramp-up stages, spike tests, duration) using open-source engines like **k6**, **Apache JMeter**, or **Locust**.
- **Hardware Throttling & Chaos:** Enforce strict CPU and memory limits on target containers via the Docker Engine API and inject artificial network latency or packet loss to observe real degradation curves.
- **Custom Test Case Runner:** Mount your own test scripts or API collections (e.g., Postman/Newman, k6 scripts, Pytest, Jest) into ephemeral runner containers and collect unified pass/fail reports.
- **Live Telemetry & Auto-Cleanup:** Stream container CPU, memory usage, and runner logs in real time, then guarantee full container and network cleanup on completion, crash, or timeout.
- **Mutation Testing *(Future Milestone)*:** Source-level mutation testing plugins (such as Stryker or PITest) to evaluate unit test suite effectiveness.

---

## Design Principles

- **Local-First & Free to Run:** Built entirely on open-source tooling and designed to run locally with a single compose command—no paid APIs or mandatory cloud subscriptions.
- **Deterministic Execution:** Every test run is driven by explicit parameters, reproducible container configurations, and structured outputs.
- **Strict Isolation:** Target applications and test runners never share a container or fight over the same resource budget.
- **Zero-Friction Defaults:** Manual endpoint forms work out of the box, with optional OpenAPI/Swagger import later for convenience—never as a hard requirement.

---

## Roadmap

- [x] **Phase 0 — Architecture & Specification:** Define isolation model, target adapter contract, and core testing scope.
- [ ] **Phase 1 — Core Orchestrator:** Select tech stack, wire up Docker Engine API lifecycle management, ephemeral networks, and health checks.
- [ ] **Phase 2 — Load & Stress Engine:** Deterministic runner template generation, live log/metric streaming, and built-in demo targets.
- [ ] **Phase 3 — Resource Limits & Custom Suites:** Container CPU/RAM caps, chaos network proxies, and user-uploaded custom test script execution.
- [ ] **Phase 4 — Extended Adapters & Mutation Testing:** Automated GitHub repo builds, optional OpenAPI discovery, and white-box mutation runners.

---

## Status

**Active Architecture & Planning Phase.** Tech stack selection and Phase 1 core orchestrator scaffolding are currently underway.

---

## Local Setup (Phase 1)

Prerequisites: Docker Desktop, or Docker Engine with Compose v2. Everything compiles inside containers, so local Java, Go, Node, and `protoc` installations are not required.

```bash
cp .env.example .env   # optional: change ports or local credentials
docker compose up --build
```

| Service | Local URL |
| --- | --- |
| Workbench UI | http://localhost:3000 |
| Control plane health | http://localhost:8080/api/health |
| gRPC orchestrator | `localhost:50051` (reflection + health enabled) |
| Demo target | http://localhost:8081/health |
| PostgreSQL | `localhost:5432` |

The UI proxies `/api` to the control plane in both Vite dev and the production Nginx container, so the workbench needs no CORS configuration.

### Local development (outside Docker)

- **API:** `cd services/api && ./mvnw spring-boot:run` (needs PostgreSQL on `localhost:5432`).
- **Web:** `cd apps/web && npm install && npm run dev` (proxies `/api` to `localhost:8080`).
- **Orchestrator:** `cd services/orchestrator && make proto && go run ./cmd/orchestrator` (needs Docker socket access).

Regenerate Go stubs with `cd services/orchestrator && make proto`; it runs in Docker and needs no local `protoc`. Maven regenerates Java stubs from `proto/orchestrator.proto` on every build.

Stop with `docker compose down`; add `-v` to delete PostgreSQL data.