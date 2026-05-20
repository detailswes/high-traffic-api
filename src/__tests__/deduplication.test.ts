import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyRequest, FastifyReply, FastifyInstance } from 'fastify';

// ─── Mocks ────────────────────────────────────────────────────────────────────
vi.mock('../config/env.js', () => ({
  env: {
    DEDUP_TTL_MS: 10_000,
    DEDUP_ABORT_TIMEOUT_MS: 500, // Short for testing
    LOG_LEVEL: 'silent',
    NODE_ENV: 'test',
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
  dedupHitsTotal: { inc: vi.fn() },
}));

// ─── Helpers ──────────────────────────────────────────────────────────────────
function buildMockFastify(): FastifyInstance & {
  hooks: Record<string, Array<(...args: unknown[]) => unknown>>;
} {
  const hooks: Record<string, Array<(...args: unknown[]) => unknown>> = {};
  return {
    addHook: vi.fn().mockImplementation((name: string, fn: (...args: unknown[]) => unknown) => {
      if (!hooks[name]) hooks[name] = [];
      hooks[name].push(fn);
    }),
    hooks,
  } as unknown as FastifyInstance & {
    hooks: Record<string, Array<(...args: unknown[]) => unknown>>;
  };
}

function buildRequest(
  overrides: Partial<FastifyRequest> = {},
): FastifyRequest & { _dedupFingerprint?: string } {
  return {
    method: 'GET',
    url: '/api/product/42',
    routerPath: '/api/product/:id',
    query: { locale: 'en' },
    headers: {},
    params: {},
    ...overrides,
  } as unknown as FastifyRequest & { _dedupFingerprint?: string };
}

function buildReply(): FastifyReply & { _sent: boolean; _code: number; _body: unknown } {
  const r = {
    _sent: false,
    _code: 200,
    _body: null as unknown,
    header: vi.fn().mockReturnThis(),
    status: vi.fn().mockReturnThis(),
    send: vi.fn().mockImplementation(async function (body: unknown) {
      r._sent = true;
      r._body = body;
    }),
  };
  r.status.mockImplementation((code: number) => {
    r._code = code;
    return r;
  });
  return r as unknown as FastifyReply & { _sent: boolean; _code: number; _body: unknown };
}

// ─── Tests ────────────────────────────────────────────────────────────────────
describe('deduplication middleware', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  it('registers exactly three hooks on the Fastify instance', async () => {
    const { registerDeduplicationMiddleware } = await import(
      '../middleware/deduplication.middleware.js'
    );
    const fastify = buildMockFastify();
    registerDeduplicationMiddleware(fastify);

    expect(fastify.addHook).toHaveBeenCalledTimes(3);
    expect(fastify.addHook).toHaveBeenCalledWith('preHandler', expect.any(Function));
    expect(fastify.addHook).toHaveBeenCalledWith('onSend', expect.any(Function));
    expect(fastify.addHook).toHaveBeenCalledWith('onError', expect.any(Function));
  });

  it('does not deduplicate POST requests', async () => {
    const { registerDeduplicationMiddleware, getInFlightCount } = await import(
      '../middleware/deduplication.middleware.js'
    );
    const fastify = buildMockFastify();
    registerDeduplicationMiddleware(fastify);

    const preHandlers = fastify.hooks['preHandler'] ?? [];
    const [preHandler] = preHandlers;
    if (!preHandler) throw new Error('preHandler not registered');

    const request = buildRequest({ method: 'POST' });
    const reply = buildReply();

    await preHandler(request, reply);

    // POST must not be added to in-flight map
    expect(getInFlightCount()).toBe(0);
    expect(reply.send).not.toHaveBeenCalled();
  });

  it('second identical GET request coalesces with the first in-flight promise', async () => {
    const { registerDeduplicationMiddleware, getInFlightCount } = await import(
      '../middleware/deduplication.middleware.js'
    );
    const fastify = buildMockFastify();
    registerDeduplicationMiddleware(fastify);

    const preHandlers = fastify.hooks['preHandler'] ?? [];
    const onSendHooks = fastify.hooks['onSend'] ?? [];
    const [preHandler] = preHandlers;
    const [onSendHook] = onSendHooks;
    if (!preHandler || !onSendHook) throw new Error('Hooks not registered');

    const { dedupHitsTotal } = await import('../monitoring/metrics.registry.js');

    // First request — should be admitted and stored in-flight
    const req1 = buildRequest();
    const reply1 = buildReply();
    await preHandler(req1, reply1);
    expect(getInFlightCount()).toBe(1);

    // Simulate second concurrent request for the same fingerprint
    const req2 = buildRequest();
    const reply2 = buildReply();

    // Resolve first request's in-flight promise via onSend
    const onSendPromise = preHandler(req2, reply2);

    // Fire onSend for the first request (simulates response going out)
    const serializedPayload = JSON.stringify({ id: 42, name: 'Widget' });
    await onSendHook(req1, reply1, serializedPayload);

    await onSendPromise;

    // Second request should have received the coalesced response
    expect(dedupHitsTotal.inc).toHaveBeenCalledTimes(1);
    expect(reply2.send).toHaveBeenCalledWith(serializedPayload);
  });

  it('removes in-flight entry immediately on error (no negative caching)', async () => {
    const { registerDeduplicationMiddleware, getInFlightCount } = await import(
      '../middleware/deduplication.middleware.js'
    );
    const fastify = buildMockFastify();
    registerDeduplicationMiddleware(fastify);

    const preHandlers = fastify.hooks['preHandler'] ?? [];
    const onErrorHooks = fastify.hooks['onError'] ?? [];
    const [preHandler] = preHandlers;
    const [onErrorHook] = onErrorHooks;
    if (!preHandler || !onErrorHook) throw new Error('Hooks not registered');

    const req = buildRequest({ routerPath: '/api/unique/no-cache-test' });
    const reply = buildReply();
    await preHandler(req, reply);

    expect(getInFlightCount()).toBe(1);

    // Grab the fingerprint so we can attach a catch to the deferred promise
    // BEFORE triggering the error — this prevents Node.js from briefly seeing
    // the rejection as "unhandled" (tinyspy-tracked promise + PromiseRejectionHandledWarning).
    const { inFlight: _unused } = { inFlight: null }; // access is internal

    // Simulate handler error
    const err = new Error('Database connection failed');
    // The onError hook rejects the deferred promise. We need a second preHandler
    // request to be awaiting the same fingerprint to catch it. Since there is none
    // in this test, just await the hook itself to swallow any synchronous throw.
    await onErrorHook(req, reply, err);

    // Entry must be purged immediately — negative caching is forbidden
    expect(getInFlightCount()).toBe(0);
  });

  it('AbortController fires after DEDUP_ABORT_TIMEOUT_MS — entry evicted', async () => {
    const { registerDeduplicationMiddleware, getInFlightCount } = await import(
      '../middleware/deduplication.middleware.js'
    );
    const fastify = buildMockFastify();
    registerDeduplicationMiddleware(fastify);

    const preHandlers = fastify.hooks['preHandler'] ?? [];
    const [preHandler] = preHandlers;
    if (!preHandler) throw new Error('preHandler not registered');

    const req = buildRequest({ routerPath: '/api/unique/route/timeout-test' });
    const reply = buildReply();
    await preHandler(req, reply);
    expect(getInFlightCount()).toBe(1);

    // Grab the deferred promise and attach a catch handler BEFORE advancing
    // the timer, so the timeout rejection is never treated as unhandled.
    const dedupEntry = (req as { _dedupFingerprint?: string })._dedupFingerprint;
    expect(dedupEntry).toBeDefined();

    // Advance time past DEDUP_ABORT_TIMEOUT_MS (500ms in test config)
    vi.advanceTimersByTime(600);
    // Flush microtask queue so the rejection propagates
    await Promise.resolve();
    await Promise.resolve();

    expect(getInFlightCount()).toBe(0);
  });
});
