import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace'])
    .default('info'),

  REDIS_URL: z.string().url().default('redis://localhost:6379'),

  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().positive().default(100),

  CACHE_DEFAULT_TTL_S: z.coerce.number().int().positive().default(300),
  CACHE_STALE_WINDOW_S: z.coerce.number().int().positive().default(60),

  DEDUP_TTL_MS: z.coerce.number().int().positive().default(10_000),
  DEDUP_ABORT_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),

  WORKER_CONCURRENCY_EMAIL: z.coerce.number().int().positive().default(5),
  WORKER_CONCURRENCY_PDF: z.coerce.number().int().positive().default(2),
  WORKER_CONCURRENCY_IMAGE: z.coerce.number().int().positive().default(5),
  WORKER_CONCURRENCY_AI: z.coerce.number().int().positive().default(3),

  CIRCUIT_BREAKER_FAILURE_THRESHOLD: z.coerce.number().int().positive().default(5),
  CIRCUIT_BREAKER_SUCCESS_THRESHOLD: z.coerce.number().int().positive().default(2),
  CIRCUIT_BREAKER_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  CIRCUIT_BREAKER_ROLLING_WINDOW_MS: z.coerce.number().int().positive().default(60_000),

  QUEUE_MAX_DEPTH: z.coerce.number().int().positive().default(10_000),
  LOAD_SHED_QUEUE_WARN_PCT: z.coerce.number().int().min(0).max(100).default(80),
  LOAD_SHED_QUEUE_CRITICAL_PCT: z.coerce.number().int().min(0).max(100).default(95),
  LOAD_SHED_HEAP_WARN_PCT: z.coerce.number().int().min(0).max(100).default(75),
  LOAD_SHED_HEAP_CRITICAL_PCT: z.coerce.number().int().min(0).max(100).default(90),

  SHUTDOWN_DRAIN_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  SHUTDOWN_HTTP_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),

  MEMORY_GUARD_THRESHOLD_MB: z.coerce.number().int().positive().default(512),

  SERVICE_NAME: z.string().min(1).default('high-traffic-api'),
  SERVICE_VERSION: z.string().min(1).default('1'),
});

export type Env = z.infer<typeof envSchema>;

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  // Logger is not initialised yet — console.error is intentional here.
  console.error('[FATAL] Invalid environment configuration:');
  console.error(JSON.stringify(parsed.error.flatten().fieldErrors, null, 2));
  process.exit(1);
}

export const env: Env = parsed.data;
