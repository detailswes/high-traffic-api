# High Traffic API Protection System

> **Production-grade Node.js backend demonstrating ten distributed resilience patterns - rate limiting, request deduplication, SWR caching, circuit breaking, job queues, load shedding, and more - built on Fastify, Redis, and BullMQ.**

This repository is a portfolio reference implementation for engineers who need to handle millions of requests reliably. Every pattern solves a specific, real-world failure mode that appears when APIs operate under sustained high load. The system is fully containerised, observable via Prometheus + Grafana, and ships with 25 unit tests covering every critical path.

---

## Table of Contents

1. [The Problem This Solves](#1-the-problem-this-solves)
2. [Tech Stack](#2-tech-stack)
3. [Architecture - The Ten Protection Layers](#3-architecture--the-ten-protection-layers)
4. [How the Layers Interact](#4-how-the-layers-interact)
5. [Project Structure](#5-project-structure)
6. [Getting Started](#6-getting-started)
7. [Environment Variables](#7-environment-variables)
8. [API Reference](#8-api-reference)
9. [Observability - Metrics & Dashboards](#9-observability--metrics--dashboards)
10. [Running Tests](#10-running-tests)
11. [Docker & Infrastructure](#11-docker--infrastructure)
12. [Production Checklist](#12-production-checklist)

---

## 1. The Problem This Solves

A backend API under high traffic faces several distinct failure modes - each requiring a different engineering response:

| Failure Mode | What Goes Wrong | Pattern Applied |
|---|---|---|
| **Traffic spikes** | A single IP or user floods the server with thousands of requests per second | Rate Limiter |
| **Thundering herd** | 200 identical requests arrive at once for the same uncached resource, all hitting the database simultaneously | Request Deduplication |
| **Database overload** | Every request triggers a DB query even for data that rarely changes | SWR Cache |
| **Cascading failures** | A slow/failing downstream service (payment, AI API) holds connections open until the whole system collapses | Circuit Breaker |
| **Flaky dependencies** | Transient network errors cause requests to fail unnecessarily | Retry Engine |
| **Memory exhaustion** | Unbounded job queue or memory leak brings the process down | Load Shedding + Memory Guard |
| **Data loss on shutdown** | SIGTERM kills the process mid-job, corrupting queue state | Graceful Shutdown |
| **Invisible failures** | Engineers cannot tell whether the system is healthy or degraded | Observability |

This codebase implements all eight mitigations together, wired as composable middleware and utility layers on a single Fastify server.

---

## 2. Tech Stack

| Layer | Technology | Version |
|---|---|---|
| **Runtime** | [Node.js](https://nodejs.org) | 20 LTS |
| **Language** | [TypeScript](https://www.typescriptlang.org) - strict mode, `noImplicitAny`, `exactOptionalPropertyTypes` | 5.x |
| **HTTP Framework** | [Fastify](https://fastify.dev) | v4 |
| **Cache / State** | [Redis](https://redis.io) via [ioredis](https://github.com/redis/ioredis) - Lua scripting for atomicity | 7 / v5 |
| **Job Queue** | [BullMQ](https://docs.bullmq.io) - producers, workers, DLQ via `QueueEvents` | v4 |
| **Schema Validation** | [Zod](https://zod.dev) - environment variable validation with fail-fast startup | v3 |
| **Logging** | [pino](https://getpino.io) - structured JSON; `pino-pretty` for development | v9 |
| **Metrics** | [prom-client](https://github.com/siimon/prom-client) - Prometheus-compatible custom + default metrics | v15 |
| **Monitoring** | [Prometheus](https://prometheus.io) + [Grafana](https://grafana.com) | latest |
| **Testing** | [Vitest](https://vitest.dev) - unit tests, fake timers, mocks | v1 |
| **Containers** | Docker + Docker Compose v3.9 - multi-stage build, non-root user | latest |

---

## 3. Architecture - The Ten Protection Layers

### Layer 1 - Distributed Rate Limiter
Implemented as a Fastify `preHandler` hook using a **Redis Lua script** for atomic sliding-window enforcement. Lua guarantees that the read-increment-expire sequence is never interrupted by a concurrent request, making the limit accurate under high parallelism. Violations emit a `429 Too Many Requests` response and increment the `app_rate_limit_hits_total` Prometheus counter.

### Layer 2 - Request Deduplication
An in-process promise coalescing layer. When N identical requests (same route + fingerprint) arrive simultaneously, only the **first** one proceeds to the database. The remaining N−1 requests attach to the same `Promise` and receive the result when it resolves - never issuing a redundant downstream call. An `AbortController` with a configurable timeout prevents memory leaks from indefinitely pending promises.

### Layer 3 - Stale-While-Revalidate (SWR) Cache
Redis-backed cache with a two-tier TTL: a **fresh window** and a **stale window**. Within the fresh window, the cached value is returned immediately. Within the stale window, the stale value is returned immediately (zero latency to the user) while a background revalidation job fetches the new value. A Redis `SET NX` distributed lock prevents multiple instances from revalidating the same key simultaneously.

### Layer 4 - Job Queues (BullMQ)
Four typed queue producers (`email`, `pdf-generation`, `image-processing`, `ai-tasks`) backed by Redis. Jobs use **exponential backoff** with jitter for retries, configurable per-worker concurrency, job prioritisation (`CRITICAL → HIGH → NORMAL → LOW`), and automatic dead-letter queue routing for jobs that exhaust all retries. The DLQ handler uses `QueueEvents` (not a `Worker`) so it listens for failures without consuming jobs itself.

### Layer 5 - Worker Pool
BullMQ workers process background jobs with per-queue concurrency limits. Each worker includes a **memory guard**: if the Node.js heap exceeds `MEMORY_GUARD_THRESHOLD_MB`, the worker pauses new job pickup and emits an alert metric, preventing memory-induced crashes from runaway jobs.

### Layer 6 - Circuit Breaker
A three-state machine (`CLOSED → OPEN → HALF_OPEN`) backed by **Redis for distributed state** - all instances share the same circuit state. State transitions are performed via Lua scripts to prevent race conditions. When a downstream service (e.g., a payment API) exceeds `CIRCUIT_BREAKER_FAILURE_THRESHOLD` failures within the rolling window, the circuit opens and subsequent calls fail immediately with no downstream call, giving the dependency time to recover.

```
CLOSED ──[threshold failures]──▶ OPEN ──[timeout elapsed]──▶ HALF_OPEN
   ▲                                                               │
   └──────────────[success threshold met]─────────────────────────┘
                                    │
                         [failure]──▶ OPEN
```

### Layer 7 - Retry Engine
A standalone `withRetry` utility that wraps any async operation with **exponential backoff + full jitter**. Configurable `maxAttempts`, `baseDelay`, `maxDelay`, and a `retryIf` predicate that can inspect the error to decide whether a particular failure type is worth retrying (e.g., skip retrying `4xx` client errors, only retry `5xx` and network errors).

### Layer 8 - Load Shedding
A Fastify `onRequest` hook that monitors two pressure signals every evaluation cycle:

| Signal | Tier-1 Threshold | Tier-2 Threshold | Action |
|---|---|---|---|
| **Heap usage** | 75% of V8 heap limit | 90% | Drop `LOW`/`NORMAL` → Drop all except `CRITICAL` |
| **Queue depth** | 80% of `QUEUE_MAX_DEPTH` | 95% | Same tiered drop |

Health (`/health`) and metrics (`/metrics`) endpoints are always exempt from shedding to preserve observability under pressure.

### Layer 9 - Observability
A `/metrics` endpoint (Prometheus text format) exposes 15+ custom metrics plus all default Node.js runtime metrics. Every protection layer emits its own counter or gauge so failures are never silent.

### Layer 10 - Graceful Shutdown
`SIGTERM` / `SIGINT` handlers coordinate a multi-phase shutdown: stop accepting new HTTP requests → drain in-flight HTTP requests → drain BullMQ workers → close Redis connections → exit. Each phase has an independent configurable timeout to prevent infinite hangs.

---

## 4. How the Layers Interact

Every incoming HTTP request passes through the protection layers in order:

```
Incoming Request
      │
      ▼
┌─────────────────────┐
│  Load Shedding      │  onRequest hook - checks heap & queue depth
│  (Layer 8)          │  → 503 if shedding active for this priority
└─────────┬───────────┘
          │
          ▼
┌─────────────────────┐
│  Rate Limiter       │  preHandler hook - Lua sliding window in Redis
│  (Layer 1)          │  → 429 if window exhausted
└─────────┬───────────┘
          │
          ▼
┌─────────────────────┐
│  Deduplication      │  preHandler hook - promise coalescing in-process
│  (Layer 2)          │  → attaches to in-flight promise if duplicate
└─────────┬───────────┘
          │
          ▼
┌─────────────────────┐
│  SWR Cache          │  Route handler - checks Redis for fresh/stale entry
│  (Layer 3)          │  → returns immediately if cached; revalidates in bg
└─────────┬───────────┘
          │  (cache miss only)
          ▼
┌─────────────────────┐
│  Circuit Breaker    │  Wraps downstream call - fails fast if OPEN
│  (Layer 6)          │  → 503 if circuit open
└─────────┬───────────┘
          │
          ▼
┌─────────────────────┐
│  Retry Engine       │  Wraps the actual DB/API call
│  (Layer 7)          │  → retries with backoff on transient errors
└─────────┬───────────┘
          │
          ▼
   Downstream Service
  (DB / external API)
```

---

## 5. Project Structure

```
high-traffic-api/
├── src/
│   ├── config/
│   │   └── env.ts                        # Zod env schema - fails fast at startup
│   │
│   ├── types/
│   │   ├── queue.types.ts                # BullMQ job payload interfaces
│   │   ├── cache.types.ts                # Cache options and result types
│   │   ├── circuit-breaker.types.ts      # Circuit breaker state machine types
│   │   └── index.ts                      # Shared barrel (JobPriorityLevel, etc.)
│   │
│   ├── utils/
│   │   ├── logger.ts                     # Pino instance (JSON in prod, pretty in dev)
│   │   └── fingerprint.ts               # Deterministic request fingerprint for dedup
│   │
│   ├── infrastructure/
│   │   ├── redis.client.ts               # ioredis client + dedicated BullMQ connections
│   │   └── shutdown.manager.ts           # Coordinated SIGTERM/SIGINT shutdown
│   │
│   ├── monitoring/
│   │   ├── metrics.registry.ts           # All Prometheus counters, histograms, gauges
│   │   └── metrics.plugin.ts             # Fastify plugin - /metrics endpoint + HTTP instrumentation
│   │
│   ├── cache/
│   │   ├── cache.utils.ts               # Cache key builder, lock key builder
│   │   └── redis-cache.ts               # SWR cache: getOrRevalidate, acquireLock
│   │
│   ├── middleware/
│   │   ├── rate-limiter.middleware.ts    # Lua sliding window rate limiter
│   │   ├── deduplication.middleware.ts  # Promise coalescing + AbortController
│   │   └── load-shedding.middleware.ts  # Heap + queue depth tiered shedding
│   │
│   ├── queues/
│   │   ├── queue.client.ts              # BullMQ Queue factory and accessor
│   │   ├── producers/
│   │   │   ├── email.producer.ts
│   │   │   ├── pdf.producer.ts
│   │   │   ├── image.producer.ts
│   │   │   └── ai-task.producer.ts
│   │   └── dead-letter/
│   │       └── dlq.handler.ts           # QueueEvents-based DLQ listener
│   │
│   ├── workers/
│   │   ├── email.worker.ts
│   │   ├── pdf.worker.ts
│   │   ├── image.worker.ts
│   │   └── ai-task.worker.ts
│   │
│   ├── circuit-breaker/
│   │   ├── circuit-breaker.ts           # State machine with Lua-backed Redis state
│   │   └── breakers.registry.ts         # Named breaker instances (payment, etc.)
│   │
│   ├── retries/
│   │   └── with-retry.ts               # Exponential backoff + full jitter
│   │
│   ├── controllers/
│   │   └── health.controller.ts         # /health/live, /health/ready, /health
│   │
│   ├── routes/
│   │   └── index.ts                     # All Fastify route registrations
│   │
│   ├── __tests__/
│   │   ├── rate-limiter.test.ts         # 8 tests - window enforcement, burst, reset
│   │   ├── deduplication.test.ts        # 7 tests - coalescing, timeout, error propagation
│   │   ├── circuit-breaker.test.ts      # 6 tests - state transitions, half-open probe
│   │   └── retry-engine.test.ts         # 4 tests - backoff, max attempts, retryIf
│   │
│   ├── app.ts                           # Fastify instance builder, plugin registration
│   └── server.ts                        # Entry point - starts server, registers workers
│
├── Dockerfile                           # Multi-stage build, non-root user, node healthcheck
├── docker-compose.yml                   # app + redis + prometheus + grafana
├── prometheus.yml                       # Scrape config (high-traffic-api, prometheus self)
├── grafana-dashboard.json               # Pre-built Grafana dashboard - import in one click
├── .env.example                         # All variables documented with defaults
├── package.json
├── tsconfig.json
└── vitest.config.ts
```

---

## 6. Getting Started

### Prerequisites

- [Docker](https://docs.docker.com/get-docker/) and [Docker Compose](https://docs.docker.com/compose/) *(recommended - runs everything in one command)*
- **Or:** Node.js ≥ 20 + a running Redis 7 instance for local development

### Option A - Docker Compose (recommended)

```bash
# 1. Clone and navigate
git clone <repo-url>
cd high-traffic-api

# 2. Create your environment file
cp .env.example .env

# 3. Start all four services (API, Redis, Prometheus, Grafana)
docker compose up --build
```

Services started:

| Service | URL | Credentials |
|---|---|---|
| API | http://localhost:3000 | - |
| Prometheus | http://localhost:9090 | - |
| Grafana | http://localhost:3001 | `admin` / `admin` |

### Option B - Local Development

```bash
# 1. Install dependencies
npm install

# 2. Configure environment
cp .env.example .env
# Edit .env - set REDIS_URL to your local Redis instance

# 3. Start with hot reload and pretty logs
npm run dev
```

### Verify the system is running

```bash
# API health
curl http://localhost:3000/health

# Raw Prometheus metrics
curl http://localhost:3000/metrics

# Fire 20 test requests to see rate limiting and caching in action
for i in $(seq 1 20); do curl -s "http://localhost:3000/api/v1/resource/test-$i" > /dev/null; done
```

---

## 7. Environment Variables

Copy `.env.example` to `.env` and adjust as needed. All variables are validated by Zod at startup - the process exits immediately with a clear error if a required variable is missing or has an invalid value.

### Runtime

| Variable | Default | Description |
|---|---|---|
| `NODE_ENV` | `development` | Controls log transport. `production` disables `pino-pretty`. |
| `PORT` | `3000` | HTTP port the Fastify server binds to. |
| `LOG_LEVEL` | `info` | Pino log level: `fatal` \| `error` \| `warn` \| `info` \| `debug` \| `trace` |
| `SERVICE_NAME` | `high-traffic-api` | Used in cache key namespacing and Prometheus label values. |
| `SERVICE_VERSION` | `1` | Cache key version - increment to bust all cached entries on deploy. |

### Redis

| Variable | Default | Description |
|---|---|---|
| `REDIS_URL` | `redis://localhost:6379` | Full Redis connection URL. Supports `redis://` and `rediss://` (TLS). |

### Rate Limiter

| Variable | Default | Description |
|---|---|---|
| `RATE_LIMIT_WINDOW_MS` | `60000` | Sliding window duration in milliseconds. |
| `RATE_LIMIT_MAX_REQUESTS` | `100` | Maximum requests per IP within the window before a `429` is returned. |

### Cache

| Variable | Default | Description |
|---|---|---|
| `CACHE_DEFAULT_TTL_S` | `300` | Seconds until a cache entry expires. |
| `CACHE_STALE_WINDOW_S` | `60` | Seconds before expiry at which background SWR revalidation is triggered. |

### Request Deduplication

| Variable | Default | Description |
|---|---|---|
| `DEDUP_TTL_MS` | `10000` | How long to retain a completed in-flight entry before removing it. |
| `DEDUP_ABORT_TIMEOUT_MS` | `30000` | `AbortController` fires after this many ms if the downstream call hangs. |

### Worker Concurrency

| Variable | Default | Description |
|---|---|---|
| `WORKER_CONCURRENCY_EMAIL` | `5` | Concurrent email jobs per worker instance. |
| `WORKER_CONCURRENCY_PDF` | `2` | Concurrent PDF jobs. CPU-bound - keep low. |
| `WORKER_CONCURRENCY_IMAGE` | `5` | Concurrent image processing jobs. |
| `WORKER_CONCURRENCY_AI` | `3` | Concurrent AI API jobs. Low to avoid upstream rate limits. |

### Circuit Breaker

| Variable | Default | Description |
|---|---|---|
| `CIRCUIT_BREAKER_FAILURE_THRESHOLD` | `5` | Failures within rolling window before circuit opens. |
| `CIRCUIT_BREAKER_SUCCESS_THRESHOLD` | `2` | Consecutive successes in `HALF_OPEN` before circuit closes. |
| `CIRCUIT_BREAKER_TIMEOUT_MS` | `30000` | ms the circuit stays `OPEN` before transitioning to `HALF_OPEN`. |
| `CIRCUIT_BREAKER_ROLLING_WINDOW_MS` | `60000` | Rolling window within which failure threshold is evaluated. |

### Load Shedding

| Variable | Default | Description |
|---|---|---|
| `QUEUE_MAX_DEPTH` | `10000` | Expected queue depth ceiling (used to compute shedding tier percentages). |
| `LOAD_SHED_QUEUE_WARN_PCT` | `80` | Queue depth % at which Tier-1 shedding activates. |
| `LOAD_SHED_QUEUE_CRITICAL_PCT` | `95` | Queue depth % at which Tier-2 shedding activates. |
| `LOAD_SHED_HEAP_WARN_PCT` | `75` | Heap usage % at which Tier-1 shedding activates. |
| `LOAD_SHED_HEAP_CRITICAL_PCT` | `90` | Heap usage % at which Tier-2 shedding activates. |

### Graceful Shutdown & Memory Guard

| Variable | Default | Description |
|---|---|---|
| `SHUTDOWN_DRAIN_TIMEOUT_MS` | `30000` | ms to wait for BullMQ workers to finish in-flight jobs before force-exit. |
| `SHUTDOWN_HTTP_TIMEOUT_MS` | `30000` | ms to wait for in-flight HTTP requests to finish after `server.close()`. |
| `MEMORY_GUARD_THRESHOLD_MB` | `512` | Heap threshold in MB. Workers pause and emit a metric when exceeded. |

---

## 8. API Reference

All endpoints accept and return JSON unless otherwise noted.

### Health Endpoints

#### `GET /health/live`
Kubernetes liveness probe. Returns `200` if the process is running.

```json
{ "status": "ok" }
```

#### `GET /health/ready`
Kubernetes readiness probe. Returns `200` only if Redis is reachable.

```json
{ "status": "ok", "redis": "connected" }
```

#### `GET /health`
Full health report including memory usage and service identity.

```json
{
  "status": "ok",
  "redis": "connected",
  "memoryMb": 42.3,
  "uptime": 183,
  "service": "high-traffic-api",
  "version": "1"
}
```

---

### Resource Endpoint (Rate Limited + Cached + Circuit-Protected)

#### `GET /api/v1/resource/:id`

Demonstrates all synchronous protection layers in a single request path. The response is cached in Redis with SWR, protected by a circuit breaker wrapping a retried downstream call, and guarded by a 50 req/min rate limit.

**Rate limit:** 50 requests per IP per minute

**Responses**

| Status | Meaning |
|---|---|
| `200` | Resource returned (from cache or live fetch) |
| `429` | Rate limit exceeded |
| `503` | Circuit breaker open / load shedding active |

**Example**
```bash
curl http://localhost:3000/api/v1/resource/user-123
```
```json
{ "id": "user-123", "name": "Resource user-123", "fetchedAt": "2026-05-20T06:49:00.000Z" }
```

---

### Job Queue Endpoints

All job endpoints respond with `202 Accepted` immediately. Processing happens asynchronously in background workers.

#### `POST /api/v1/jobs/email`

```json
{
  "to": "user@example.com",
  "subject": "Your order is confirmed",
  "templateId": "order-confirmation",
  "variables": { "orderNumber": "ORD-001" }
}
```

**Response**
```json
{ "jobId": "email:1", "queue": "email" }
```

---

#### `POST /api/v1/jobs/pdf`

```json
{
  "documentId": "doc-456",
  "templateName": "invoice",
  "data": { "amount": "99.00" },
  "outputBucket": "my-bucket",
  "outputKey": "invoices/doc-456.pdf"
}
```

**Response**
```json
{ "jobId": "pdf:1", "queue": "pdf-generation" }
```

---

#### `POST /api/v1/jobs/image`

```json
{
  "imageId": "img-789",
  "sourceUrl": "https://example.com/photo.jpg",
  "outputFormat": "webp",
  "quality": 85
}
```

**Response**
```json
{ "jobId": "image:1", "queue": "image-processing" }
```

---

#### `POST /api/v1/jobs/ai`

```json
{
  "taskId": "task-abc",
  "model": "gpt-4o",
  "prompt": "Summarise the following in 3 bullet points: ...",
  "maxTokens": 512,
  "callbackUrl": "https://my-service.com/webhooks/ai"
}
```

**Response**
```json
{ "jobId": "ai:1", "queue": "ai-tasks" }
```

---

### Observability Endpoint

#### `GET /metrics`
Prometheus text-format metrics. This endpoint is exempt from rate limiting and load shedding.

---

## 9. Observability - Metrics & Dashboards

### Custom Prometheus Metrics

| Metric | Type | Labels | Description |
|---|---|---|---|
| `app_http_requests_total` | Counter | `method`, `route`, `status_code` | Total HTTP requests received |
| `app_http_request_duration_ms` | Histogram | `method`, `route` | Request duration in milliseconds |
| `app_rate_limit_hits_total` | Counter | `limit_type` | Requests rejected by the rate limiter |
| `app_cache_operations_total` | Counter | `operation` (`hit`/`miss`/`set`) | Cache operation counts |
| `app_dedup_hits_total` | Counter | - | Requests coalesced by deduplication |
| `app_circuit_breaker_state` | Gauge | `breaker_name`, `state` | Current state (0=CLOSED, 1=OPEN, 2=HALF_OPEN) |
| `app_queue_depth` | Gauge | `queue_name` | Jobs waiting in queue |
| `app_worker_jobs_total` | Counter | `queue_name`, `status` | Jobs processed by workers |
| `app_load_shedding_total` | Counter | `tier` | Requests rejected by load shedding |
| `app_nodejs_*` | Various | - | Default Node.js runtime metrics (heap, GC, event loop lag) |

### Setting Up Grafana (one time)

1. Go to **http://localhost:3001**, login: `admin` / `admin`
2. Left sidebar → gear icon **(⚙)** → **Data sources** → **Add data source** → **Prometheus**
3. URL: `http://prometheus:9090` → **Save & test** → confirm green banner
4. Left sidebar → **Dashboards** → **New** → **Import**
5. Upload `grafana-dashboard.json` from this repository → select Prometheus data source → **Import**

The imported dashboard includes nine panels: total requests, rate limit blocks, cache hit ratio, dedup hits, request rate by route (time series), p99 response time, cache operations, and memory usage.

### Useful PromQL Queries

```promql
# Current request rate per route
sum by (route, status_code) (rate(app_http_requests_total[1m]))

# p99 response time per route
histogram_quantile(0.99, sum by (route, le) (rate(app_http_request_duration_ms_bucket[5m])))

# Cache hit ratio
sum(app_cache_operations_total{operation="hit"}) /
  (sum(app_cache_operations_total{operation="hit"}) + sum(app_cache_operations_total{operation="miss"}))

# Circuit breaker state (1 = OPEN = bad)
app_circuit_breaker_state{state="OPEN"}

# Are all scrape targets up?
up
```

---

## 10. Running Tests

```bash
npm test               # Run all 25 tests once
npm run test:watch     # Watch mode - re-runs on file change
npm run test:coverage  # Coverage report (v8 provider)
npm run typecheck      # TypeScript strict mode check - no emit
```

### Test Coverage

| File | Tests | What is Covered |
|---|---|---|
| `rate-limiter.test.ts` | 8 | Window enforcement, burst handling, per-window reset, Redis Lua script correctness |
| `deduplication.test.ts` | 7 | Promise coalescing, concurrent dedup, `AbortController` timeout, error propagation |
| `circuit-breaker.test.ts` | 6 | `CLOSED → OPEN` transition, `OPEN → HALF_OPEN` timeout, probe success/failure |
| `retry-engine.test.ts` | 4 | Max attempts, exponential backoff timing, `retryIf` predicate filtering |
| **Total** | **25** | **All passing** |

---

## 11. Docker & Infrastructure

### Services

```yaml
# docker-compose.yml spins up four services:
app         → Node.js API  - http://localhost:3000
redis       → Redis 7       - localhost:6379 (internal)
prometheus  → Prometheus    - http://localhost:9090
grafana     → Grafana       - http://localhost:3001
```

### Dockerfile highlights

- **Multi-stage build** - `builder` stage compiles TypeScript; `production` stage copies only `dist/` and `node_modules` (no source or dev tools in the final image)
- **Non-root user** - the container runs as `node` (UID 1000), not `root`
- **Node.js healthcheck** - uses `node -e "require('http').get(...)"` instead of `wget` to ensure reliability inside Alpine without extra packages
- **Redis policy** - `maxmemory-policy noeviction` ensures BullMQ queue keys are never evicted mid-job (BullMQ requires this)

### Useful Docker commands

```bash
# Start all services
docker compose up --build

# View live logs from the API
docker compose logs -f app

# Rebuild only the API after code changes
docker compose up --build app

# Stop and remove all containers + volumes
docker compose down -v

# Open a shell inside the running API container
docker compose exec app sh
```

---

## 12. Production Checklist

- [ ] Set `NODE_ENV=production` in deployment environment
- [ ] Set `REDIS_URL` to a production Redis instance with persistence enabled (`AOF` or `RDB`)
- [ ] Confirm Redis `maxmemory-policy` is `noeviction`
- [ ] Set `SERVICE_VERSION` - increment on each deploy to bust stale cache entries
- [ ] Configure `CIRCUIT_BREAKER_*` thresholds to match observed downstream SLAs
- [ ] Set `MEMORY_GUARD_THRESHOLD_MB` based on container memory limits
- [ ] Set `LOAD_SHED_HEAP_*` thresholds below the container memory limit with headroom
- [ ] Replace `getPaymentBreaker()` stub with real downstream HTTP calls
- [ ] Wire `callbackUrl` in AI worker to deliver results to callers
- [ ] Add authentication middleware before `/api/v1/*` routes
- [ ] Run behind a reverse proxy (nginx / Cloudflare) - strip internal headers, terminate TLS
- [ ] Set up alerting in Grafana for `app_circuit_breaker_state{state="OPEN"} == 1`
- [ ] Set up alerting for `app_load_shedding_total` rate > 0 sustained for > 30s
- [ ] Rotate `LOG_LEVEL` to `warn` or `error` in production to reduce I/O noise

---
