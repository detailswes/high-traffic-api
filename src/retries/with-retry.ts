import { logger } from '../utils/logger.js';
import type { RetryOptions } from '../types/index.js';

/**
 * Computes the next retry delay using exponential backoff with optional full
 * jitter to prevent thundering-herd on shared upstream services.
 *
 * Full jitter formula: delay = random(0, min(maxDelay, baseDelay * 2^attempt))
 * Without jitter:      delay = min(maxDelay, baseDelay * 2^attempt)
 */
function computeDelay(attempt: number, options: RetryOptions): number {
  const exponential = options.baseDelay * Math.pow(2, attempt);
  const capped = Math.min(options.maxDelay, exponential);
  return options.jitter ? Math.random() * capped : capped;
}

function isRetriable(error: unknown, options: RetryOptions): boolean {
  if (options.retryIf === undefined) return true;
  return options.retryIf(error);
}

/**
 * Wraps an async function with configurable exponential-backoff retry logic.
 *
 * - Non-retriable errors (determined by `retryIf`) bypass all retry logic and
 *   are rethrown immediately to avoid wasting latency budget on 4xx errors.
 * - Each retry emits a structured warning log with attempt context.
 * - The final error after exhausting all attempts is rethrown as-is.
 */
export async function withRetry<T>(fn: () => Promise<T>, options: RetryOptions): Promise<T> {
  let lastError: unknown;

  for (let attempt = 0; attempt < options.maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;

      if (!isRetriable(err, options)) {
        logger.debug(
          { attempt: attempt + 1, error: err instanceof Error ? err.message : String(err) },
          'Non-retriable error — not retrying',
        );
        throw err;
      }

      const remainingAttempts = options.maxAttempts - attempt - 1;
      if (remainingAttempts === 0) break;

      const delayMs = computeDelay(attempt, options);

      logger.warn(
        {
          attempt: attempt + 1,
          maxAttempts: options.maxAttempts,
          delayMs: Math.round(delayMs),
          error: err instanceof Error ? err.message : String(err),
        },
        'Retrying after failure',
      );

      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    }
  }

  throw lastError;
}
