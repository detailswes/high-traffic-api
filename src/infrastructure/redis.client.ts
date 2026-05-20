import { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';

function parseRedisConnectionOptions(url: string): {
  host: string;
  port: number;
  password?: string;
  db?: number;
  tls?: object;
} {
  const parsed = new URL(url);
  const isTls = parsed.protocol === 'rediss:';
  const password =
    parsed.password.length > 0 ? decodeURIComponent(parsed.password) : undefined;
  const dbStr = parsed.pathname.replace('/', '');
  const db = dbStr.length > 0 ? parseInt(dbStr, 10) : undefined;

  return {
    host: parsed.hostname,
    port: parseInt(parsed.port || '6379', 10),
    ...(password !== undefined ? { password } : {}),
    ...(db !== undefined ? { db } : {}),
    ...(isTls ? { tls: {} } : {}),
  };
}

const connectionOptions = parseRedisConnectionOptions(env.REDIS_URL);

export const redis = new Redis({
  ...connectionOptions,
  maxRetriesPerRequest: null, // Required by BullMQ
  enableReadyCheck: true,
  lazyConnect: false,
  retryStrategy: (times: number) => {
    const delay = Math.min(times * 100, 3_000);
    logger.warn({ attempt: times, delayMs: delay }, 'Redis reconnecting');
    return delay;
  },
  reconnectOnError: (err: Error) => {
    const targetErrors = ['READONLY', 'ECONNRESET', 'ECONNREFUSED'];
    return targetErrors.some((e) => err.message.includes(e));
  },
});

redis.on('connect', () => logger.info('Redis connected'));
redis.on('ready', () => logger.info('Redis ready'));
redis.on('error', (err: Error) => logger.error({ err }, 'Redis error'));
redis.on('close', () => logger.warn('Redis connection closed'));
redis.on('reconnecting', () => logger.warn('Redis reconnecting'));

/**
 * Returns a fresh ioredis instance using the same connection options.
 * BullMQ workers must each have their own dedicated connection.
 */
export function createDedicatedRedisConnection(): Redis {
  return new Redis({
    ...connectionOptions,
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    lazyConnect: false,
  });
}

export async function checkRedisHealth(): Promise<boolean> {
  try {
    const pong = await redis.ping();
    return pong === 'PONG';
  } catch {
    return false;
  }
}
