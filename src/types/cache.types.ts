export interface CacheEntry<T> {
  readonly data: T;
  /** Unix timestamp (ms) after which the entry is stale but still served. */
  readonly stale_at: number;
  /** Unix timestamp (ms) after which the entry must not be served. */
  readonly expires_at: number;
  readonly set_at: number;
}

export interface CacheOptions {
  readonly ttlSeconds: number;
  readonly staleWindowSeconds: number;
  readonly namespace?: string;
}

export interface CacheKeyComponents {
  readonly service: string;
  readonly version: string;
  readonly resource: string;
  readonly id: string;
}

export type RevalidateFn<T> = (signal: AbortSignal) => Promise<T>;

export type CacheHitType = 'fresh' | 'stale' | 'miss';

export interface CacheGetResult<T> {
  readonly data: T;
  readonly isStale: boolean;
  readonly hitType: CacheHitType;
}
