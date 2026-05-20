import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { FastifyRequest, FastifyReply } from 'fastify';

// ─── Mock ioredis ─────────────────────────────────────────────────────────────
const mockEval = vi.fn();
vi.mock('ioredis', () => {
  const RedisMock = vi.fn().mockImplementation(() => ({
    eval: mockEval,
    on: vi.fn(),
    ping: vi.fn().mockResolvedValue('PONG'),
    get: vi.fn(),
    set: vi.fn(),
    del: vi.fn(),
    quit: vi.fn().mockResolvedValue('OK'),
  }));
  // Export both the default and named export so both `import Redis from 'ioredis'`
  // and `import { Redis } from 'ioredis'` patterns are satisfied.
  return { default: RedisMock, Redis: RedisMock };
});

// ─── Mock env ─────────────────────────────────────────────────────────────────
vi.mock('../config/env.js', () => ({
  env: {
    RATE_LIMIT_WINDOW_MS: 60_000,
    RATE_LIMIT_MAX_REQUESTS: 10,
    LOG_LEVEL: 'silent',
    NODE_ENV: 'test',
    SERVICE_NAME: 'test',
    SERVICE_VERSION: '1',
    REDIS_URL: 'redis://localhost:6379',
    DEDUP_ABORT_TIMEOUT_MS: 30_000,
  },
}));

vi.mock('../utils/logger.js', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn().mockReturnThis(),
  },
}));

vi.mock('../monitoring/metrics.registry.js', () => ({
  rateLimitHitsTotal: { inc: vi.fn() },
  httpRequestsTotal: { inc: vi.fn() },
  httpRequestDurationMs: { observe: vi.fn() },
  dedupHitsTotal: { inc: vi.fn() },
}));

// Import after mocks are established
const { rateLimiter } = await import('../middleware/rate-limiter.middleware.js');

// ─── Helpers ──────────────────────────────────────────────────────────────────
function buildMockRequest(overrides: Partial<FastifyRequest> = {}): FastifyRequest {
  return {
    ip: '127.0.0.1',
    method: 'GET',
    url: '/test',
    routerPath: '/test',
    headers: {},
    query: {},
    params: {},
    ...overrides,
  } as unknown as FastifyRequest;
}

function buildMockReply(): FastifyReply & { _statusCode: number; _body: unknown } {
  const reply = {
    _statusCode: 200,
    _body: null as unknown,
    _headers: {} as Record<string, string>,
    header: vi.fn().mockReturnThis(),
    status: vi.fn().mockReturnThis(),
    send: vi.fn().mockImplementation(function (this: { _body: unknown }, body: unknown) {
      this._body = body;
      return Promise.resolve();
    }),
  };
  reply.status.mockImplementation((code: number) => {
    reply._statusCode = code;
    return reply;
  });
  return reply as unknown as FastifyReply & { _statusCode: number; _body: unknown };
}

// ─── Tests ────────────────────────────────────────────────────────────────────
describe('rateLimiter middleware', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('allows request when Redis script returns allowed=1', async () => {
    // Simulate script result: [1 (allowed), 'ok', 9 (remaining), resetUnix]
    mockEval.mockResolvedValueOnce([1, 'ok', 9, Math.floor(Date.now() / 1000) + 60]);

    const middleware = rateLimiter({ windowMs: 60_000, maxRequests: 10 });
    const request = buildMockRequest();
    const reply = buildMockReply();

    await middleware(request, reply);

    // Request should NOT have been rejected
    expect(reply.status).not.toHaveBeenCalledWith(429);
    expect(reply.send).not.toHaveBeenCalled();

    // Standard rate limit headers must be set
    expect(reply.header).toHaveBeenCalledWith('X-RateLimit-Limit', '10');
    expect(reply.header).toHaveBeenCalledWith('X-RateLimit-Remaining', '9');
  });

  it('rejects request with 429 when IP limit exceeded', async () => {
    const { rateLimitHitsTotal } = await import('../monitoring/metrics.registry.js');

    // Simulate script result: [0 (blocked), 'ip', 0 (remaining), 45 (retry-after seconds)]
    mockEval.mockResolvedValueOnce([0, 'ip', 0, 45]);

    const middleware = rateLimiter({ windowMs: 60_000, maxRequests: 10 });
    const request = buildMockRequest({ ip: '10.0.0.1' });
    const reply = buildMockReply();

    await middleware(request, reply);

    expect(reply.status).toHaveBeenCalledWith(429);
    expect(reply.header).toHaveBeenCalledWith('Retry-After', '45');
    expect(rateLimitHitsTotal.inc).toHaveBeenCalledWith({ limit_type: 'ip' });
  });

  it('enforces dual-key limiting — user limit is independent of IP limit', async () => {
    const { rateLimitHitsTotal } = await import('../monitoring/metrics.registry.js');

    // IP is under limit, but user limit exceeded → script returns 'user' type
    mockEval.mockResolvedValueOnce([0, 'user', 0, 30]);

    const middleware = rateLimiter({ windowMs: 60_000, maxRequests: 10 });
    const request = buildMockRequest({
      ip: '10.0.0.2',
      headers: { 'x-user-id': 'user-123' },
    });
    const reply = buildMockReply();

    await middleware(request, reply);

    expect(reply.status).toHaveBeenCalledWith(429);
    expect(rateLimitHitsTotal.inc).toHaveBeenCalledWith({ limit_type: 'user' });

    // Verify the Lua script was called with both the IP key and user key
    const evalCall = mockEval.mock.calls[0];
    expect(evalCall).toBeDefined();
    // KEYS[2] (index 3 after script + numkeys) should contain the user key
    const callArgs = evalCall as unknown[];
    expect(String(callArgs[3])).toContain('user-123');
  });

  it('fails open when Redis eval throws — request is allowed through', async () => {
    const { rateLimitHitsTotal } = await import('../monitoring/metrics.registry.js');

    mockEval.mockRejectedValueOnce(new Error('ECONNREFUSED'));

    const middleware = rateLimiter({ windowMs: 60_000, maxRequests: 10 });
    const request = buildMockRequest();
    const reply = buildMockReply();

    await middleware(request, reply);

    // Must not reject — fail open
    expect(reply.status).not.toHaveBeenCalledWith(429);
    expect(reply.send).not.toHaveBeenCalled();
    // Warning metric for Redis failure
    expect(rateLimitHitsTotal.inc).toHaveBeenCalledWith({ limit_type: 'redis_error' });
  });

  it('sets correct X-RateLimit-Reset header in allowed response', async () => {
    const futureReset = Math.floor(Date.now() / 1000) + 60;
    mockEval.mockResolvedValueOnce([1, 'ok', 5, futureReset]);

    const middleware = rateLimiter({ windowMs: 60_000, maxRequests: 10 });
    const request = buildMockRequest();
    const reply = buildMockReply();

    await middleware(request, reply);

    expect(reply.header).toHaveBeenCalledWith('X-RateLimit-Reset', String(futureReset));
  });
});
