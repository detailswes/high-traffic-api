import Fastify, { type FastifyError } from 'fastify';
import { env } from './config/env.js';
import { registerMetricsPlugin } from './monitoring/metrics.plugin.js';
import { registerDeduplicationMiddleware } from './middleware/deduplication.middleware.js';
import { loadShedder } from './middleware/load-shedding.middleware.js';
import { rateLimiter } from './middleware/rate-limiter.middleware.js';
import { registerRoutes } from './routes/index.js';
import { getAllQueues } from './queues/queue.client.js';

export async function buildApp() {
  // Fastify's logger option accepts { level } and routes the rest through pino.
  // Pretty-printing in development is handled at the CLI level:
  //   npm run dev | pino-pretty
  const fastify = Fastify({
    logger: { level: env.LOG_LEVEL },
    trustProxy: true, // Required for accurate req.ip behind load balancers
    disableRequestLogging: false,
  });

  // ─── Global middleware ───────────────────────────────────────────────────
  // Order matters: load shedding runs first to protect the system, then
  // global rate limiting, then deduplication.

  fastify.addHook(
    'preHandler',
    loadShedder({ queues: getAllQueues() }),
  );

  fastify.addHook(
    'preHandler',
    rateLimiter({
      windowMs: env.RATE_LIMIT_WINDOW_MS,
      maxRequests: env.RATE_LIMIT_MAX_REQUESTS,
      keyPrefix: 'rl:global',
    }),
  );

  registerDeduplicationMiddleware(fastify);

  // ─── Plugins ─────────────────────────────────────────────────────────────
  await registerMetricsPlugin(fastify);

  // ─── Routes ──────────────────────────────────────────────────────────────
  await registerRoutes(fastify);

  // ─── Default 404 handler ─────────────────────────────────────────────────
  fastify.setNotFoundHandler(async (_request, reply) => {
    await reply.status(404).send({
      statusCode: 404,
      error: 'Not Found',
      message: 'The requested resource does not exist',
    });
  });

  // ─── Global error handler ─────────────────────────────────────────────────
  fastify.setErrorHandler(async (error: FastifyError, _request, reply) => {
    const statusCode = error.statusCode ?? 500;

    if (statusCode >= 500) {
      fastify.log.error({ err: error }, 'Unhandled request error');
    }

    await reply.status(statusCode).send({
      statusCode,
      error: error.name,
      message: error.message,
    });
  });

  return fastify;
}
