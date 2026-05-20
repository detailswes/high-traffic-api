import { describe, it, expect, vi, beforeEach } from 'vitest';
import { withRetry } from '../retries/with-retry.js';
import type { RetryOptions } from '../types/index.js';

vi.mock('../utils/logger.js', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: vi.fn().mockReturnThis(),
  },
}));

// ─── Helpers ──────────────────────────────────────────────────────────────────
const FAST_OPTIONS: RetryOptions = {
  maxAttempts: 3,
  baseDelay: 1,
  maxDelay: 10,
  jitter: false,
};

// ─── Tests ────────────────────────────────────────────────────────────────────
describe('withRetry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  it('returns immediately on first-attempt success without any retries', async () => {
    const fn = vi.fn().mockResolvedValue('success');

    const promise = withRetry(fn, FAST_OPTIONS);
    await vi.runAllTimersAsync();
    const result = await promise;

    expect(result).toBe('success');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('retries on transient failure and succeeds on second attempt', async () => {
    const transientError = new Error('ECONNRESET');
    const fn = vi.fn()
      .mockRejectedValueOnce(transientError)
      .mockResolvedValueOnce('recovered');

    const promise = withRetry(fn, FAST_OPTIONS);
    await vi.runAllTimersAsync();
    const result = await promise;

    expect(result).toBe('recovered');
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('exhausts all attempts and rethrows the final error', async () => {
    const fn = vi.fn().mockImplementation(() => {
      throw new Error('Persistent upstream failure');
    });

    const promise = withRetry(fn, FAST_OPTIONS);
    // Attach a catch BEFORE running timers: prevents Vitest from seeing a brief
    // unhandled-rejection window between timer completion and the assertion below.
    promise.catch(() => undefined);
    await vi.runAllTimersAsync();

    await expect(promise).rejects.toThrow('Persistent upstream failure');
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('does not retry when retryIf predicate returns false', async () => {
    const fn = vi.fn().mockImplementation(() => {
      throw new Error('400 Bad Request');
    });

    const options: RetryOptions = {
      ...FAST_OPTIONS,
      retryIf: (err) => {
        if (err instanceof Error) return !err.message.includes('400');
        return true;
      },
    };

    const promise = withRetry(fn, options);
    promise.catch(() => undefined);
    await vi.runAllTimersAsync();

    await expect(promise).rejects.toThrow('400 Bad Request');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('retryIf allows auth errors to bypass retries immediately', async () => {
    const fn = vi.fn().mockImplementation(() => {
      throw new Error('401 Unauthorized');
    });

    const options: RetryOptions = {
      ...FAST_OPTIONS,
      retryIf: (err) => {
        if (!(err instanceof Error)) return true;
        return !err.message.startsWith('401') && !err.message.startsWith('403');
      },
    };

    const promise = withRetry(fn, options);
    promise.catch(() => undefined);
    await vi.runAllTimersAsync();

    await expect(promise).rejects.toThrow('401 Unauthorized');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  describe('exponential backoff math', () => {
    it('delay doubles with each attempt (no jitter)', async () => {
      const delays: number[] = [];
      const originalSetTimeout = globalThis.setTimeout;

      vi.spyOn(globalThis, 'setTimeout').mockImplementation((fn, ms, ...args) => {
        if (typeof ms === 'number' && ms > 0) delays.push(ms);
        return originalSetTimeout(fn, 0, ...args);
      });

      const fn = vi.fn().mockImplementation(() => { throw new Error('fail'); });
      const options: RetryOptions = {
        maxAttempts: 4,
        baseDelay: 100,
        maxDelay: 10_000,
        jitter: false,
      };

      const promise = withRetry(fn, options);
      promise.catch(() => undefined);
      await vi.runAllTimersAsync();
      await promise.catch(() => undefined);

      // attempt 0: 100 * 2^0 = 100, attempt 1: 100 * 2^1 = 200, attempt 2: 100 * 2^2 = 400
      expect(delays[0]).toBe(100);
      expect(delays[1]).toBe(200);
      expect(delays[2]).toBe(400);
    });

    it('delay is capped at maxDelay regardless of attempt count', async () => {
      const delays: number[] = [];
      const originalSetTimeout = globalThis.setTimeout;

      vi.spyOn(globalThis, 'setTimeout').mockImplementation((fn, ms, ...args) => {
        if (typeof ms === 'number' && ms > 0) delays.push(ms);
        return originalSetTimeout(fn, 0, ...args);
      });

      const fn = vi.fn().mockImplementation(() => { throw new Error('fail'); });
      const options: RetryOptions = {
        maxAttempts: 5,
        baseDelay: 1_000,
        maxDelay: 2_000, // Cap at 2s
        jitter: false,
      };

      const promise = withRetry(fn, options);
      promise.catch(() => undefined);
      await vi.runAllTimersAsync();
      await promise.catch(() => undefined);

      // All delays after the first must be ≤ maxDelay
      for (const d of delays) {
        expect(d).toBeLessThanOrEqual(2_000);
      }
    });

    it('jitter produces delay within [0, cappedDelay] range', async () => {
      const spy = vi.spyOn(Math, 'random').mockReturnValue(0.5);

      const delays: number[] = [];
      const originalSetTimeout = globalThis.setTimeout;
      vi.spyOn(globalThis, 'setTimeout').mockImplementation((fn, ms, ...args) => {
        if (typeof ms === 'number' && ms > 0) delays.push(ms);
        return originalSetTimeout(fn, 0, ...args);
      });

      const fn = vi.fn().mockImplementation(() => { throw new Error('fail'); });
      const options: RetryOptions = {
        maxAttempts: 3,
        baseDelay: 100,
        maxDelay: 1_000,
        jitter: true,
      };

      const promise = withRetry(fn, options);
      promise.catch(() => undefined);
      await vi.runAllTimersAsync();
      await promise.catch(() => undefined);

      // With random=0.5, delay = 0.5 * cappedExponential
      // attempt 0: 0.5 * min(1000, 100) = 50
      expect(delays[0]).toBe(50);

      spy.mockRestore();
    });
  });
});
