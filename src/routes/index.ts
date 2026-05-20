import type { FastifyInstance } from 'fastify';
import {
  handleHealthLive,
  handleHealthReady,
  handleHealthFull,
} from '../controllers/health.controller.js';
import { rateLimiter } from '../middleware/rate-limiter.middleware.js';
import { redis } from '../infrastructure/redis.client.js';
import { RedisCache } from '../cache/redis-cache.js';
import { buildCacheKey } from '../cache/cache.utils.js';
import { getPaymentBreaker } from '../circuit-breaker/breakers.registry.js';
import { withRetry } from '../retries/with-retry.js';
import { enqueueEmail } from '../queues/producers/email.producer.js';
import { enqueuePdf } from '../queues/producers/pdf.producer.js';
import { enqueueImage } from '../queues/producers/image.producer.js';
import { enqueueAiTask } from '../queues/producers/ai-task.producer.js';
import { JobPriorityLevel } from '../types/index.js';
import { env } from '../config/env.js';

const cache = new RedisCache(redis);

export async function registerRoutes(fastify: FastifyInstance): Promise<void> {
  // ─── Health ──────────────────────────────────────────────────────────────
  fastify.get('/health/live', handleHealthLive);
  fastify.get('/health/ready', handleHealthReady);
  fastify.get('/health', handleHealthFull);

  // ─── Rate-limited demo endpoint ──────────────────────────────────────────
  fastify.get(
    '/api/v1/resource/:id',
    {
      preHandler: rateLimiter({ windowMs: 60_000, maxRequests: 50 }),
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const cacheKey = buildCacheKey({
        service: env.SERVICE_NAME,
        version: env.SERVICE_VERSION,
        resource: 'resource',
        id,
      });

      const result = await cache.getOrRevalidate<{ id: string; name: string }>(
        cacheKey,
        async (_signal) => {
          // Simulates a database call protected by a circuit breaker
          return getPaymentBreaker().execute(async () =>
            withRetry(
              async () => ({
                id,
                name: `Resource ${id}`,
                fetchedAt: new Date().toISOString(),
              }),
              { maxAttempts: 3, baseDelay: 100, maxDelay: 1_000, jitter: true },
            ),
          );
        },
        { ttlSeconds: 60, staleWindowSeconds: 10 },
      );

      return reply.send(result);
    },
  );

  // ─── Job enqueueing endpoints ─────────────────────────────────────────────
  fastify.post('/api/v1/jobs/email', async (request, reply) => {
    const body = request.body as {
      to: string;
      subject: string;
      templateId: string;
      variables?: Record<string, string>;
    };
    const jobId = await enqueueEmail({
      to: body.to,
      subject: body.subject,
      templateId: body.templateId,
      variables: body.variables ?? {},
      priority: JobPriorityLevel.NORMAL,
    });
    return reply.status(202).send({ jobId, queue: 'email' });
  });

  fastify.post('/api/v1/jobs/pdf', async (request, reply) => {
    const body = request.body as {
      documentId: string;
      templateName: string;
      data?: Record<string, unknown>;
      outputBucket: string;
      outputKey: string;
    };
    const jobId = await enqueuePdf({
      documentId: body.documentId,
      templateName: body.templateName,
      data: body.data ?? {},
      outputBucket: body.outputBucket,
      outputKey: body.outputKey,
    });
    return reply.status(202).send({ jobId, queue: 'pdf-generation' });
  });

  fastify.post('/api/v1/jobs/image', async (request, reply) => {
    const body = request.body as {
      imageId: string;
      sourceUrl: string;
      outputFormat?: 'webp' | 'jpeg' | 'png';
      quality?: number;
    };
    const jobId = await enqueueImage({
      imageId: body.imageId,
      sourceUrl: body.sourceUrl,
      operations: [{ type: 'compress' }],
      outputFormat: body.outputFormat ?? 'webp',
      quality: body.quality ?? 80,
    });
    return reply.status(202).send({ jobId, queue: 'image-processing' });
  });

  fastify.post('/api/v1/jobs/ai', async (request, reply) => {
    const body = request.body as {
      taskId: string;
      model: string;
      prompt: string;
      maxTokens?: number;
      callbackUrl?: string;
    };
    const jobId = await enqueueAiTask({
      taskId: body.taskId,
      model: body.model,
      prompt: body.prompt,
      maxTokens: body.maxTokens ?? 1_024,
      ...(body.callbackUrl !== undefined ? { callbackUrl: body.callbackUrl } : {}),
    });
    return reply.status(202).send({ jobId, queue: 'ai-tasks' });
  });
}
