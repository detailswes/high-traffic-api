import {
  Registry,
  Counter,
  Histogram,
  Gauge,
  collectDefaultMetrics,
} from 'prom-client';

export const register = new Registry();

collectDefaultMetrics({ register, prefix: 'app_nodejs_' });

// ─── HTTP ─────────────────────────────────────────────────────────────────────

export const httpRequestsTotal = new Counter({
  name: 'app_http_requests_total',
  help: 'Total HTTP requests received',
  labelNames: ['method', 'route', 'status_code'] as const,
  registers: [register],
});

export const httpRequestDurationMs = new Histogram({
  name: 'app_http_request_duration_ms',
  help: 'HTTP request duration in milliseconds',
  labelNames: ['method', 'route'] as const,
  buckets: [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000],
  registers: [register],
});

// ─── Rate Limiter ─────────────────────────────────────────────────────────────

export const rateLimitHitsTotal = new Counter({
  name: 'app_rate_limit_hits_total',
  help: 'Number of requests rejected by the rate limiter',
  labelNames: ['limit_type'] as const,
  registers: [register],
});

// ─── Cache ────────────────────────────────────────────────────────────────────

export const cacheOperationsTotal = new Counter({
  name: 'app_cache_operations_total',
  help: 'Cache operation counts',
  labelNames: ['operation'] as const,
  registers: [register],
});

// ─── Deduplication ────────────────────────────────────────────────────────────

export const dedupHitsTotal = new Counter({
  name: 'app_dedup_hits_total',
  help: 'Number of requests coalesced by the deduplication layer',
  registers: [register],
});

// ─── Circuit Breaker ──────────────────────────────────────────────────────────

export const circuitBreakerState = new Gauge({
  name: 'app_circuit_breaker_state',
  help: 'Current circuit breaker state (0=CLOSED, 1=OPEN, 2=HALF_OPEN)',
  labelNames: ['breaker_name', 'state'] as const,
  registers: [register],
});

// ─── Queue ────────────────────────────────────────────────────────────────────

export const queueDepth = new Gauge({
  name: 'app_queue_depth',
  help: 'Current number of jobs waiting in queue',
  labelNames: ['queue_name'] as const,
  registers: [register],
});

export const workerJobsTotal = new Counter({
  name: 'app_worker_jobs_total',
  help: 'Total jobs processed by workers',
  labelNames: ['queue_name', 'status'] as const,
  registers: [register],
});

// ─── Load Shedding ────────────────────────────────────────────────────────────

export const loadSheddingTotal = new Counter({
  name: 'app_load_shedding_total',
  help: 'Requests rejected by load shedding',
  labelNames: ['tier'] as const,
  registers: [register],
});
