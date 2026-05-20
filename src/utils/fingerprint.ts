import { createHash } from 'node:crypto';

/**
 * Builds a deterministic request fingerprint from method, path, and query
 * parameters. Query params are key-sorted so param ordering is irrelevant.
 *
 * The resulting hex string is truncated to 32 chars (128-bit collision space)
 * which is sufficient for in-process deduplication over short time windows.
 */
export function buildRequestFingerprint(
  method: string,
  path: string,
  query: Record<string, unknown>,
): string {
  const sortedQuery = Object.keys(query)
    .sort()
    .reduce<Record<string, unknown>>((acc, key) => {
      acc[key] = query[key];
      return acc;
    }, {});

  const raw = `${method.toUpperCase()}:${path}:${JSON.stringify(sortedQuery)}`;
  return createHash('sha256').update(raw).digest('hex').slice(0, 32);
}
