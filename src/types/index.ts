export * from './queue.types.js';
export * from './cache.types.js';
export * from './circuit-breaker.types.js';

export interface RateLimiterOptions {
  readonly windowMs?: number;
  readonly maxRequests?: number;
  readonly keyPrefix?: string;
}

export type LoadSheddingTierNumber = 1 | 2;

export interface LoadSheddingTier {
  readonly tier: LoadSheddingTierNumber;
  readonly reason: 'queue_depth' | 'heap_memory';
  readonly currentPct: number;
  readonly threshold: number;
}

export interface HealthCheckResult {
  readonly status: 'ok' | 'degraded' | 'down';
  readonly redis: 'connected' | 'disconnected';
  readonly uptime: number;
  readonly memoryMb: number;
  readonly timestamp: string;
}
