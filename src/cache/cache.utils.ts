import type { CacheKeyComponents } from '../types/index.js';

/**
 * Builds a namespaced Redis key in the form:
 *   {service}:{version}:{resource}:{id}
 *
 * Curly braces around the service+version segment form a Redis hash-tag,
 * which ensures cluster-consistent slot assignment for invalidateByPattern.
 */
export function buildCacheKey(components: CacheKeyComponents): string {
  const { service, version, resource, id } = components;
  return `{${service}:${version}}:${resource}:${id}`;
}

/**
 * Builds the Redis key used to hold a revalidation lock (SET NX PX).
 * Only one process should revalidate a stale entry at a time.
 */
export function buildLockKey(cacheKey: string): string {
  return `lock:${cacheKey}`;
}

/**
 * Derives the lock TTL: slightly longer than the expected revalidation time.
 * We use 5 seconds as a safe upper bound for any single cache revalidation.
 */
export const REVALIDATION_LOCK_TTL_MS = 5_000;

/** Validates that a value parsed from JSON is a plain object. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
