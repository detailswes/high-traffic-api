import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CircuitOpenError } from '../types/circuit-breaker.types.js';

// ─── Mock Redis ───────────────────────────────────────────────────────────────
const mockEval = vi.fn();
const mockHgetall = vi.fn();

vi.mock('ioredis', () => {
  const Redis = vi.fn().mockImplementation(() => ({
    eval: mockEval,
    hgetall: mockHgetall,
    on: vi.fn(),
    ping: vi.fn().mockResolvedValue('PONG'),
    quit: vi.fn().mockResolvedValue('OK'),
    set: vi.fn().mockResolvedValue('OK'),
    del: vi.fn().mockResolvedValue(1),
    get: vi.fn().mockResolvedValue(null),
  }));
  return { default: Redis };
});

vi.mock('../config/env.js', () => ({
  env: {
    CIRCUIT_BREAKER_FAILURE_THRESHOLD: 3,
    CIRCUIT_BREAKER_SUCCESS_THRESHOLD: 2,
    CIRCUIT_BREAKER_TIMEOUT_MS: 30_000,
    CIRCUIT_BREAKER_ROLLING_WINDOW_MS: 60_000,
    LOG_LEVEL: 'silent',
    NODE_ENV: 'test',
    REDIS_URL: 'redis://localhost:6379',
  },
}));

vi.mock('../utils/logger.js', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: vi.fn().mockReturnThis(),
  },
}));

vi.mock('../monitoring/metrics.registry.js', () => ({
  circuitBreakerState: { set: vi.fn() },
}));

// ─── Helpers ──────────────────────────────────────────────────────────────────
async function createBreaker() {
  const Redis = (await import('ioredis')).default;
  const redisInstance = new Redis();
  const { CircuitBreaker } = await import('../circuit-breaker/circuit-breaker.js');
  return new CircuitBreaker(
    {
      name: 'test-breaker',
      failureThreshold: 3,
      successThreshold: 2,
      timeoutMs: 30_000,
      rollingWindowMs: 60_000,
    },
    redisInstance,
  );
}

// ─── Tests ────────────────────────────────────────────────────────────────────
describe('CircuitBreaker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('CLOSED state', () => {
    it('allows calls through and returns the result when closed', async () => {
      mockEval.mockResolvedValue('CLOSED'); // getState
      mockEval.mockResolvedValueOnce('CLOSED'); // recordSuccess

      const breaker = await createBreaker();
      const result = await breaker.execute(async () => 42);

      expect(result).toBe(42);
    });

    it('opens the circuit after failure threshold is exceeded', async () => {
      const breaker = await createBreaker();

      // First three calls: state=CLOSED, each failure returns CLOSED then OPEN
      mockEval
        .mockResolvedValueOnce('CLOSED') // getState call 1
        .mockResolvedValueOnce('CLOSED') // recordFailure → still CLOSED
        .mockResolvedValueOnce('CLOSED') // getState call 2
        .mockResolvedValueOnce('CLOSED') // recordFailure → still CLOSED
        .mockResolvedValueOnce('CLOSED') // getState call 3
        .mockResolvedValueOnce('OPEN'); // recordFailure → threshold reached

      const failingFn = async (): Promise<never> => {
        throw new Error('upstream error');
      };

      await expect(breaker.execute(failingFn)).rejects.toThrow('upstream error');
      await expect(breaker.execute(failingFn)).rejects.toThrow('upstream error');
      await expect(breaker.execute(failingFn)).rejects.toThrow('upstream error');

      expect(mockEval).toHaveBeenCalledTimes(6);
    });
  });

  describe('OPEN state', () => {
    it('rejects calls immediately with CircuitOpenError when open', async () => {
      mockEval.mockResolvedValue('OPEN'); // getState returns OPEN

      const breaker = await createBreaker();
      const fn = vi.fn().mockResolvedValue('result');

      await expect(breaker.execute(fn)).rejects.toThrow(CircuitOpenError);
      // The wrapped function must NEVER be called
      expect(fn).not.toHaveBeenCalled();
    });

    it('CircuitOpenError carries breaker name and state', async () => {
      mockEval.mockResolvedValue('OPEN');

      const breaker = await createBreaker();

      try {
        await breaker.execute(async () => 'ok');
        expect.fail('Should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(CircuitOpenError);
        const cbErr = err as CircuitOpenError;
        expect(cbErr.breakerName).toBe('test-breaker');
        expect(cbErr.breakerState).toBe('OPEN');
      }
    });
  });

  describe('HALF_OPEN state', () => {
    it('allows a single probe and closes on success', async () => {
      mockEval
        .mockResolvedValueOnce('HALF_OPEN') // getState
        .mockResolvedValueOnce(1) // claimProbeSlot → acquired
        .mockResolvedValueOnce('CLOSED'); // recordSuccess → closed

      const breaker = await createBreaker();
      const result = await breaker.execute(async () => 'probe-ok');

      expect(result).toBe('probe-ok');
    });

    it('rejects concurrent callers when probe slot is taken', async () => {
      mockEval
        .mockResolvedValueOnce('HALF_OPEN') // getState
        .mockResolvedValueOnce(0); // claimProbeSlot → not acquired

      const breaker = await createBreaker();

      await expect(breaker.execute(async () => 'concurrent')).rejects.toThrow(CircuitOpenError);
    });

    it('reopens circuit when probe fails', async () => {
      mockEval
        .mockResolvedValueOnce('HALF_OPEN') // getState
        .mockResolvedValueOnce(1) // claimProbeSlot → acquired
        .mockResolvedValueOnce('OPEN'); // recordFailure → re-open

      const breaker = await createBreaker();
      const failingFn = async (): Promise<never> => {
        throw new Error('probe failed');
      };

      await expect(breaker.execute(failingFn)).rejects.toThrow('probe failed');
    });
  });
});
