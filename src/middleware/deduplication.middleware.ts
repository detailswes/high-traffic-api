import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { dedupHitsTotal } from '../monitoring/metrics.registry.js';
import { buildRequestFingerprint } from '../utils/fingerprint.js';

interface Deferred {
  promise: Promise<string | Buffer>;
  resolve: (value: string | Buffer) => void;
  reject: (reason: Error) => void;
  controller: AbortController;
  timeoutTimer: ReturnType<typeof setTimeout>;
}

// Module-level coalescing map — shared across all requests on this process.
const inFlight = new Map<string, Deferred>();

function cleanupEntry(fingerprint: string): void {
  const entry = inFlight.get(fingerprint);
  if (entry !== undefined) {
    clearTimeout(entry.timeoutTimer);
    inFlight.delete(fingerprint);
  }
}

function createDeferred(fingerprint: string): Deferred {
  let resolveFn!: (value: string | Buffer) => void;
  let rejectFn!: (reason: Error) => void;

  const promise = new Promise<string | Buffer>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });

  // Attach a no-op catch so Node.js never sees this as an unhandled rejection
  // during the window between the deferred being rejected and a waiting request
  // consumer calling `.then()` on it. Actual consumers override this with their
  // own await in the preHandler hook.
  promise.catch(() => undefined);

  const controller = new AbortController();

  const timeoutTimer = setTimeout(() => {
    const err = new Error(`Deduplication timeout after ${env.DEDUP_ABORT_TIMEOUT_MS}ms`);
    controller.abort(err);
    rejectFn(err);
    cleanupEntry(fingerprint);
    logger.warn({ fingerprint }, 'Deduplication entry timed out — evicting');
  }, env.DEDUP_ABORT_TIMEOUT_MS);

  return { promise, resolve: resolveFn, reject: rejectFn, controller, timeoutTimer };
}

/**
 * Registers two Fastify hooks to implement transparent request coalescing
 * for GET requests.
 *
 * preHandler: If a request with the same fingerprint is already in flight,
 *             await its promise and reply with the same serialized payload.
 * onSend:     Capture the outgoing payload and resolve any waiting requests.
 * onError:    Reject any waiting requests if the handler throws.
 *
 * Non-GET requests are never deduplicated — mutations must not be coalesced.
 */
export function registerDeduplicationMiddleware(fastify: FastifyInstance): void {
  fastify.addHook('preHandler', async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.method !== 'GET') return;

    // Use routeOptions.url (the pattern, e.g. /api/v1/resource/:id) so all
    // requests to the same route pattern share a fingerprint regardless of
    // which specific :id was requested — combined with the query params,
    // this is still unique per distinct resource.
    const routePath =
      (request.routeOptions as { url?: string } | undefined)?.url ??
      request.url;
    const fingerprint = buildRequestFingerprint(
      request.method,
      routePath,
      request.query as Record<string, unknown>,
    );

    const existing = inFlight.get(fingerprint);
    if (existing !== undefined) {
      dedupHitsTotal.inc();
      logger.debug({ fingerprint }, 'Deduplication hit — coalescing request');

      let payload: string | Buffer;
      try {
        payload = await existing.promise;
      } catch (err) {
        // The original request failed; propagate as 502
        const message = err instanceof Error ? err.message : 'Upstream request failed';
        await reply.status(502).send({ statusCode: 502, error: 'Bad Gateway', message });
        return reply;
      }

      // Send the already-serialized payload from the first request
      void reply.header('Content-Type', 'application/json; charset=utf-8');
      void reply.header('X-Dedup-Hit', 'true');
      await reply.status(200).send(payload);
      return reply;
    }

    // First request for this fingerprint — create deferred and let it proceed
    const deferred = createDeferred(fingerprint);
    inFlight.set(fingerprint, deferred);
    (request as FastifyRequest & { _dedupFingerprint: string })._dedupFingerprint =
      fingerprint;
  });

  fastify.addHook(
    'onSend',
    async (
      request: FastifyRequest,
      _reply: FastifyReply,
      payload: unknown,
    ): Promise<unknown> => {
      const fingerprint = (
        request as FastifyRequest & { _dedupFingerprint?: string }
      )._dedupFingerprint;
      if (fingerprint === undefined) return payload;

      const deferred = inFlight.get(fingerprint);
      if (deferred === undefined) return payload;

      const serialized =
        typeof payload === 'string' || Buffer.isBuffer(payload)
          ? payload
          : JSON.stringify(payload);

      deferred.resolve(serialized as string | Buffer);
      cleanupEntry(fingerprint);

      return payload;
    },
  );

  fastify.addHook('onError', async (request: FastifyRequest, _reply: FastifyReply, error: Error) => {
    const fingerprint = (
      request as FastifyRequest & { _dedupFingerprint?: string }
    )._dedupFingerprint;
    if (fingerprint === undefined) return;

    const deferred = inFlight.get(fingerprint);
    if (deferred === undefined) return;

    deferred.reject(error);
    cleanupEntry(fingerprint);
  });
}

/** Exposed for testing — returns current in-flight map size. */
export function getInFlightCount(): number {
  return inFlight.size;
}
