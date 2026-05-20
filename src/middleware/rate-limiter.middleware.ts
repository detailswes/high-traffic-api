import type { FastifyRequest, FastifyReply } from 'fastify';
import { randomUUID } from 'node:crypto';
import { redis } from '../infrastructure/redis.client.js';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { rateLimitHitsTotal } from '../monitoring/metrics.registry.js';
import type { RateLimiterOptions } from '../types/index.js';

/**
 * Atomic sliding-window Lua script.
 *
 * KEYS[1] = IP rate-limit sorted-set key
 * KEYS[2] = user rate-limit sorted-set key (empty string = skip)
 * ARGV[1] = now (Unix ms)
 * ARGV[2] = window size (ms)
 * ARGV[3] = IP limit (max requests)
 * ARGV[4] = user limit (max requests, 0 = skip)
 * ARGV[5] = unique request ID (member of the sorted set)
 *
 * Returns: [allowed (0|1), limitType ('ip'|'user'|'ok'), remaining, resetMs]
 */
const RATE_LIMIT_SCRIPT = `
local ip_key    = KEYS[1]
local user_key  = KEYS[2]
local now       = tonumber(ARGV[1])
local window    = tonumber(ARGV[2])
local ip_limit  = tonumber(ARGV[3])
local u_limit   = tonumber(ARGV[4])
local req_id    = ARGV[5]

-- Prune expired entries from the IP window
redis.call('ZREMRANGEBYSCORE', ip_key, '-inf', now - window)
local ip_count = redis.call('ZCARD', ip_key)

-- Check IP limit first
if ip_count >= ip_limit then
  local oldest = redis.call('ZRANGE', ip_key, 0, 0, 'WITHSCORES')
  local retry_after = math.ceil((tonumber(oldest[2]) + window - now) / 1000)
  return {0, 'ip', 0, retry_after}
end

-- Check user limit if applicable
if user_key ~= '' and u_limit > 0 then
  redis.call('ZREMRANGEBYSCORE', user_key, '-inf', now - window)
  local u_count = redis.call('ZCARD', user_key)
  if u_count >= u_limit then
    local oldest = redis.call('ZRANGE', user_key, 0, 0, 'WITHSCORES')
    local retry_after = math.ceil((tonumber(oldest[2]) + window - now) / 1000)
    return {0, 'user', 0, retry_after}
  end
  -- Admit: record in user set
  redis.call('ZADD', user_key, now, req_id .. ':u')
  redis.call('PEXPIRE', user_key, window)
end

-- Admit: record in IP set
redis.call('ZADD', ip_key, now, req_id)
redis.call('PEXPIRE', ip_key, window)

local remaining = ip_limit - ip_count - 1
local reset_ms  = math.ceil((now + window) / 1000)
return {1, 'ok', remaining, reset_ms}
`;

function parseScriptResult(
  result: unknown,
): { allowed: boolean; limitType: string; remaining: number; resetOrRetryAfter: number } {
  if (!Array.isArray(result) || result.length < 4) {
    throw new Error('Unexpected rate-limit script result shape');
  }
  return {
    allowed: result[0] === 1,
    limitType: String(result[1]),
    remaining: Number(result[2]),
    resetOrRetryAfter: Number(result[3]),
  };
}

/**
 * Returns a Fastify preHandler hook that enforces sliding-window rate limits.
 * Apply per-route for route-specific limits; install globally for defaults.
 *
 * Fails open (allow) if Redis is unreachable — a warning metric is emitted.
 */
export function rateLimiter(options: RateLimiterOptions = {}) {
  const windowMs = options.windowMs ?? env.RATE_LIMIT_WINDOW_MS;
  const maxRequests = options.maxRequests ?? env.RATE_LIMIT_MAX_REQUESTS;
  const prefix = options.keyPrefix ?? 'rl';

  return async function rateLimiterHook(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    const ip = request.ip;
    // Authenticated user ID from a JWT claim or session — callers may set it
    // on request.headers['x-user-id']; absent = IP-only limiting.
    const userId = request.headers['x-user-id'];
    const userKey =
      typeof userId === 'string' && userId.length > 0
        ? `${prefix}:u:${userId}`
        : '';

    const ipKey = `${prefix}:ip:${ip}`;
    const reqId = randomUUID();
    const now = Date.now();

    let scriptResult: unknown;
    try {
      scriptResult = await redis.eval(
        RATE_LIMIT_SCRIPT,
        2,
        ipKey,
        userKey,
        String(now),
        String(windowMs),
        String(maxRequests),
        String(maxRequests),
        reqId,
      );
    } catch (err) {
      // Fail open: Redis unreachable
      logger.warn({ err, ip }, 'Rate limiter Redis call failed — failing open');
      rateLimitHitsTotal.inc({ limit_type: 'redis_error' });
      return;
    }

    const { allowed, limitType, remaining, resetOrRetryAfter } =
      parseScriptResult(scriptResult);

    const resetUnix = allowed
      ? resetOrRetryAfter
      : Math.floor(Date.now() / 1_000) + resetOrRetryAfter;

    void reply.header('X-RateLimit-Limit', String(maxRequests));
    void reply.header('X-RateLimit-Remaining', String(Math.max(0, remaining)));
    void reply.header('X-RateLimit-Reset', String(resetUnix));

    if (!allowed) {
      void reply.header('Retry-After', String(resetOrRetryAfter));
      rateLimitHitsTotal.inc({ limit_type: limitType });
      logger.info({ ip, userId, limitType }, 'Rate limit exceeded');
      await reply.status(429).send({
        statusCode: 429,
        error: 'Too Many Requests',
        message: `Rate limit exceeded (${limitType}). Retry after ${resetOrRetryAfter}s.`,
      });
    }
  };
}
