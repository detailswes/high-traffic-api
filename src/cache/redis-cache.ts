import type { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { cacheOperationsTotal } from '../monitoring/metrics.registry.js';
import type {
  CacheEntry,
  CacheOptions,
  CacheGetResult,
  RevalidateFn,
} from '../types/index.js';
import { buildLockKey, isPlainObject, REVALIDATION_LOCK_TTL_MS } from './cache.utils.js';

function isCacheEntry<T>(value: unknown): value is CacheEntry<T> {
  if (!isPlainObject(value)) return false;
  return (
    'data' in value &&
    typeof value['stale_at'] === 'number' &&
    typeof value['expires_at'] === 'number' &&
    typeof value['set_at'] === 'number'
  );
}

export class RedisCache {
  private readonly redisClient: Redis;
  private readonly defaultOptions: Required<CacheOptions>;

  constructor(
    redisClient: Redis,
    defaults: CacheOptions = {
      ttlSeconds: env.CACHE_DEFAULT_TTL_S,
      staleWindowSeconds: env.CACHE_STALE_WINDOW_S,
    },
  ) {
    this.redisClient = redisClient;
    this.defaultOptions = {
      ttlSeconds: defaults.ttlSeconds,
      staleWindowSeconds: defaults.staleWindowSeconds,
      namespace: defaults.namespace ?? 'default',
    };
  }

  async get<T>(key: string): Promise<CacheGetResult<T> | null> {
    let raw: string | null;
    try {
      raw = await this.redisClient.get(key);
    } catch (err) {
      logger.error({ err, key }, 'Cache GET failed — treating as miss');
      cacheOperationsTotal.inc({ operation: 'miss' });
      return null;
    }

    if (raw === null) {
      cacheOperationsTotal.inc({ operation: 'miss' });
      return null;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      logger.warn({ key }, 'Cache entry has invalid JSON — evicting');
      await this.del(key);
      cacheOperationsTotal.inc({ operation: 'miss' });
      return null;
    }

    if (!isCacheEntry<T>(parsed)) {
      logger.warn({ key }, 'Cache entry missing metadata — evicting');
      await this.del(key);
      cacheOperationsTotal.inc({ operation: 'miss' });
      return null;
    }

    const now = Date.now();

    if (now >= parsed.expires_at) {
      cacheOperationsTotal.inc({ operation: 'miss' });
      return null;
    }

    const isStale = now >= parsed.stale_at;
    cacheOperationsTotal.inc({ operation: 'hit' });

    return {
      data: parsed.data as T,
      isStale,
      hitType: isStale ? 'stale' : 'fresh',
    };
  }

  async set<T>(key: string, data: T, options?: Partial<CacheOptions>): Promise<void> {
    const ttlSeconds = options?.ttlSeconds ?? this.defaultOptions.ttlSeconds;
    const staleWindowSeconds =
      options?.staleWindowSeconds ?? this.defaultOptions.staleWindowSeconds;

    const now = Date.now();
    const entry: CacheEntry<T> = {
      data,
      set_at: now,
      stale_at: now + (ttlSeconds - staleWindowSeconds) * 1_000,
      expires_at: now + ttlSeconds * 1_000,
    };

    try {
      await this.redisClient.set(key, JSON.stringify(entry), 'PX', ttlSeconds * 1_000);
      cacheOperationsTotal.inc({ operation: 'set' });
    } catch (err) {
      logger.error({ err, key }, 'Cache SET failed');
      throw err;
    }
  }

  async del(key: string): Promise<void> {
    try {
      await this.redisClient.del(key);
      cacheOperationsTotal.inc({ operation: 'del' });
    } catch (err) {
      logger.error({ err, key }, 'Cache DEL failed');
      throw err;
    }
  }

  async invalidateByPattern(pattern: string): Promise<number> {
    let cursor = '0';
    let deletedCount = 0;

    do {
      const [nextCursor, keys] = await this.redisClient.scan(
        cursor,
        'MATCH',
        pattern,
        'COUNT',
        100,
      );
      cursor = nextCursor;

      if (keys.length > 0) {
        await this.redisClient.del(...keys);
        deletedCount += keys.length;
        for (let i = 0; i < keys.length; i++) {
          cacheOperationsTotal.inc({ operation: 'del' });
        }
      }
    } while (cursor !== '0');

    logger.info({ pattern, deletedCount }, 'Cache invalidated by pattern');
    return deletedCount;
  }

  /**
   * Cache-aside with stale-while-revalidate.
   *
   * - Returns fresh data immediately if not stale.
   * - Returns stale data and fires background revalidation if stale but not expired.
   * - Uses a Redis lock (SET NX PX) to ensure only one process revalidates at a time.
   * - Returns null and triggers synchronous revalidation on cache miss.
   */
  async getOrRevalidate<T>(
    key: string,
    revalidate: RevalidateFn<T>,
    options?: Partial<CacheOptions>,
  ): Promise<T> {
    const result = await this.get<T>(key);

    if (result !== null && !result.isStale) {
      return result.data;
    }

    if (result !== null && result.isStale) {
      // Serve stale immediately; trigger background revalidation if lock acquired
      void this.backgroundRevalidate(key, revalidate, options);
      return result.data;
    }

    // Cache miss: revalidate synchronously
    return this.synchronousRevalidate(key, revalidate, options);
  }

  private async synchronousRevalidate<T>(
    key: string,
    revalidate: RevalidateFn<T>,
    options?: Partial<CacheOptions>,
  ): Promise<T> {
    const lockKey = buildLockKey(key);
    const lockAcquired = await this.acquireLock(lockKey);

    if (!lockAcquired) {
      // Another process is revalidating; do a short wait and retry GET
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      const retryResult = await this.get<T>(key);
      if (retryResult !== null) return retryResult.data;
    }

    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(new Error('Revalidation timeout')),
      10_000,
    );

    try {
      const freshData = await revalidate(controller.signal);
      await this.set(key, freshData, options);
      return freshData;
    } finally {
      clearTimeout(timeout);
      if (lockAcquired) await this.releaseLock(lockKey);
    }
  }

  private backgroundRevalidate<T>(
    key: string,
    revalidate: RevalidateFn<T>,
    options?: Partial<CacheOptions>,
  ): Promise<void> {
    const lockKey = buildLockKey(key);

    return this.acquireLock(lockKey).then(async (lockAcquired) => {
      if (!lockAcquired) return; // Another process is already revalidating

      const controller = new AbortController();
      const timeout = setTimeout(
        () => controller.abort(new Error('Background revalidation timeout')),
        10_000,
      );

      try {
        const freshData = await revalidate(controller.signal);
        await this.set(key, freshData, options);
        logger.debug({ key }, 'Background cache revalidation complete');
      } catch (err) {
        logger.error({ err, key }, 'Background cache revalidation failed');
      } finally {
        clearTimeout(timeout);
        await this.releaseLock(lockKey);
      }
    });
  }

  private async acquireLock(lockKey: string): Promise<boolean> {
    try {
      // ioredis v5 SET NX PX argument order: key, value, 'PX', ms, 'NX'
      const result = await this.redisClient.set(
        lockKey,
        '1',
        'PX',
        REVALIDATION_LOCK_TTL_MS,
        'NX',
      );
      return result === 'OK';
    } catch {
      return false;
    }
  }

  private async releaseLock(lockKey: string): Promise<void> {
    try {
      await this.redisClient.del(lockKey);
    } catch (err) {
      logger.warn({ err, lockKey }, 'Failed to release revalidation lock');
    }
  }
}
