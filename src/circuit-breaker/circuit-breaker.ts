import type { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { circuitBreakerState as circuitBreakerStateMetric } from '../monitoring/metrics.registry.js';
import {
  CircuitOpenError,
  type CircuitBreakerConfig,
  type CircuitBreakerState,
  type CircuitBreakerStatus,
} from '../types/index.js';

// ─── Lua Scripts ──────────────────────────────────────────────────────────────

/**
 * Reads the current state from Redis, auto-transitioning OPEN → HALF_OPEN
 * if the recovery timeout has elapsed.
 *
 * KEYS[1] = state hash key (cb:{name})
 * ARGV[1] = now (ms)
 * ARGV[2] = recovery timeout (ms)
 *
 * Returns: current state string
 */
const SCRIPT_GET_STATE = `
local key           = KEYS[1]
local now           = tonumber(ARGV[1])
local timeout_ms    = tonumber(ARGV[2])

local state = redis.call('HGET', key, 'state')
if not state or state == false then
  redis.call('HMSET', key, 'state', 'CLOSED', 'failures', 0, 'successes', 0,
             'lastFailureAt', 0, 'stateChangedAt', now)
  return 'CLOSED'
end

if state == 'OPEN' then
  local changed_at = tonumber(redis.call('HGET', key, 'stateChangedAt')) or 0
  if now - changed_at >= timeout_ms then
    redis.call('HMSET', key, 'state', 'HALF_OPEN', 'successes', 0, 'stateChangedAt', now)
    return 'HALF_OPEN'
  end
end

return state
`;

/**
 * Records a failure. Transitions CLOSED → OPEN if threshold exceeded within
 * the rolling window. Transitions HALF_OPEN → OPEN immediately.
 *
 * KEYS[1] = state hash key
 * KEYS[2] = failure sorted-set key (cb:{name}:failures)
 * ARGV[1] = now (ms)
 * ARGV[2] = failure threshold
 * ARGV[3] = rolling window (ms)
 * ARGV[4] = unique entry id
 *
 * Returns: new state string
 */
const SCRIPT_RECORD_FAILURE = `
local hash_key    = KEYS[1]
local zset_key    = KEYS[2]
local now         = tonumber(ARGV[1])
local threshold   = tonumber(ARGV[2])
local window      = tonumber(ARGV[3])
local entry_id    = ARGV[4]

local state = redis.call('HGET', hash_key, 'state') or 'CLOSED'

if state == 'HALF_OPEN' then
  redis.call('HMSET', hash_key, 'state', 'OPEN', 'failures', 1,
             'lastFailureAt', now, 'stateChangedAt', now)
  return 'OPEN'
end

if state == 'CLOSED' then
  -- Add failure to rolling window set
  redis.call('ZADD', zset_key, now, entry_id)
  redis.call('ZREMRANGEBYSCORE', zset_key, '-inf', now - window)
  redis.call('PEXPIRE', zset_key, window)

  local count = redis.call('ZCARD', zset_key)
  redis.call('HMSET', hash_key, 'failures', count, 'lastFailureAt', now)

  if count >= threshold then
    redis.call('HMSET', hash_key, 'state', 'OPEN', 'stateChangedAt', now)
    return 'OPEN'
  end
  return 'CLOSED'
end

return state
`;

/**
 * Records a success. Transitions HALF_OPEN → CLOSED once successThreshold
 * is reached. Resets failure count in CLOSED state.
 *
 * KEYS[1] = state hash key
 * ARGV[1] = success threshold
 * ARGV[2] = now (ms)
 *
 * Returns: new state string
 */
const SCRIPT_RECORD_SUCCESS = `
local hash_key  = KEYS[1]
local threshold = tonumber(ARGV[1])
local now       = tonumber(ARGV[2])

local state = redis.call('HGET', hash_key, 'state') or 'CLOSED'

if state == 'HALF_OPEN' then
  local successes = (tonumber(redis.call('HGET', hash_key, 'successes')) or 0) + 1
  redis.call('HSET', hash_key, 'successes', successes)
  if successes >= threshold then
    redis.call('HMSET', hash_key, 'state', 'CLOSED', 'failures', 0,
               'successes', 0, 'stateChangedAt', now)
    return 'CLOSED'
  end
  return 'HALF_OPEN'
end

if state == 'CLOSED' then
  redis.call('HSET', hash_key, 'failures', 0)
  return 'CLOSED'
end

return state
`;

/**
 * Atomically claims the HALF_OPEN probe slot.
 * Only one caller at a time may execute the probe.
 *
 * KEYS[1] = probe lock key (cb:{name}:probe)
 * ARGV[1] = lock TTL (ms) — should be ≥ max expected downstream latency
 *
 * Returns: 1 if slot claimed, 0 if already taken
 */
const SCRIPT_CLAIM_PROBE = `
local result = redis.call('SET', KEYS[1], '1', 'NX', 'PX', tonumber(ARGV[1]))
if result == false then return 0 end
return 1
`;

// ─── CircuitBreaker ───────────────────────────────────────────────────────────

const STATE_NUMERIC: Record<CircuitBreakerState, number> = {
  CLOSED: 0,
  OPEN: 1,
  HALF_OPEN: 2,
};

export class CircuitBreaker {
  private readonly config: CircuitBreakerConfig;
  private readonly redisClient: Redis;
  private readonly hashKey: string;
  private readonly zsetKey: string;
  private readonly probeKey: string;
  private currentState: CircuitBreakerState = 'CLOSED';

  constructor(config: CircuitBreakerConfig, redisClient: Redis) {
    this.config = config;
    this.redisClient = redisClient;
    this.hashKey = `cb:${config.name}`;
    this.zsetKey = `cb:${config.name}:failures`;
    this.probeKey = `cb:${config.name}:probe`;
  }

  async execute<T>(fn: () => Promise<T>): Promise<T> {
    const state = await this.getState();

    if (state === 'OPEN') {
      throw new CircuitOpenError(this.config.name, 'OPEN');
    }

    if (state === 'HALF_OPEN') {
      const claimed = await this.claimProbeSlot();
      if (!claimed) {
        throw new CircuitOpenError(this.config.name, 'HALF_OPEN');
      }
    }

    try {
      const result = await fn();
      await this.recordSuccess();
      return result;
    } catch (err) {
      await this.recordFailure();
      throw err;
    }
  }

  async getStatus(): Promise<CircuitBreakerStatus> {
    const raw = await this.redisClient.hgetall(this.hashKey);
    if (Object.keys(raw).length === 0) {
      return {
        state: 'CLOSED',
        failures: 0,
        successes: 0,
        lastFailureAt: 0,
        stateChangedAt: Date.now(),
      };
    }

    const state = (raw['state'] as CircuitBreakerState | undefined) ?? 'CLOSED';
    return {
      state,
      failures: parseInt(raw['failures'] ?? '0', 10),
      successes: parseInt(raw['successes'] ?? '0', 10),
      lastFailureAt: parseInt(raw['lastFailureAt'] ?? '0', 10),
      stateChangedAt: parseInt(raw['stateChangedAt'] ?? '0', 10),
    };
  }

  private async getState(): Promise<CircuitBreakerState> {
    const result = await this.redisClient.eval(
      SCRIPT_GET_STATE,
      1,
      this.hashKey,
      String(Date.now()),
      String(this.config.timeoutMs),
    );

    const state = this.validateState(result);
    this.emitStateMetric(state);
    return state;
  }

  private async recordFailure(): Promise<void> {
    const entryId = `${Date.now()}-${Math.random()}`;
    const result = await this.redisClient.eval(
      SCRIPT_RECORD_FAILURE,
      2,
      this.hashKey,
      this.zsetKey,
      String(Date.now()),
      String(this.config.failureThreshold),
      String(this.config.rollingWindowMs),
      entryId,
    );

    const newState = this.validateState(result);
    if (newState !== this.currentState) {
      logger.warn(
        { breaker: this.config.name, from: this.currentState, to: newState },
        'Circuit breaker state transition',
      );
      this.currentState = newState;
      this.emitStateMetric(newState);
    }
  }

  private async recordSuccess(): Promise<void> {
    const result = await this.redisClient.eval(
      SCRIPT_RECORD_SUCCESS,
      1,
      this.hashKey,
      String(this.config.successThreshold),
      String(Date.now()),
    );

    const newState = this.validateState(result);
    if (newState !== this.currentState) {
      logger.info(
        { breaker: this.config.name, from: this.currentState, to: newState },
        'Circuit breaker state transition',
      );
      this.currentState = newState;
      this.emitStateMetric(newState);
    }
  }

  private async claimProbeSlot(): Promise<boolean> {
    const result = await this.redisClient.eval(
      SCRIPT_CLAIM_PROBE,
      1,
      this.probeKey,
      String(this.config.timeoutMs),
    );
    return result === 1;
  }

  private validateState(raw: unknown): CircuitBreakerState {
    if (raw === 'CLOSED' || raw === 'OPEN' || raw === 'HALF_OPEN') {
      return raw;
    }
    logger.error({ raw, breaker: this.config.name }, 'Unexpected circuit breaker state from Redis');
    return 'CLOSED';
  }

  private emitStateMetric(state: CircuitBreakerState): void {
    // Reset all state gauges for this breaker, then set the current one
    for (const s of ['CLOSED', 'OPEN', 'HALF_OPEN'] as CircuitBreakerState[]) {
      circuitBreakerStateMetric.set(
        { breaker_name: this.config.name, state: s },
        STATE_NUMERIC[s] === STATE_NUMERIC[state] ? 1 : 0,
      );
    }
  }
}

export function createCircuitBreaker(
  name: string,
  redisClient: Redis,
  overrides: Partial<Omit<CircuitBreakerConfig, 'name'>> = {},
): CircuitBreaker {
  return new CircuitBreaker(
    {
      name,
      failureThreshold: overrides.failureThreshold ?? env.CIRCUIT_BREAKER_FAILURE_THRESHOLD,
      successThreshold: overrides.successThreshold ?? env.CIRCUIT_BREAKER_SUCCESS_THRESHOLD,
      timeoutMs: overrides.timeoutMs ?? env.CIRCUIT_BREAKER_TIMEOUT_MS,
      rollingWindowMs: overrides.rollingWindowMs ?? env.CIRCUIT_BREAKER_ROLLING_WINDOW_MS,
    },
    redisClient,
  );
}
