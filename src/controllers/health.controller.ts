import { getHeapStatistics } from 'node:v8';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { checkRedisHealth } from '../infrastructure/redis.client.js';
import type { HealthCheckResult } from '../types/index.js';

export async function handleHealthLive(
  _request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  await reply.status(200).send({ status: 'ok' });
}

export async function handleHealthReady(
  _request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const redisOk = await checkRedisHealth();
  const { used_heap_size } = getHeapStatistics();

  const result: HealthCheckResult = {
    status: redisOk ? 'ok' : 'degraded',
    redis: redisOk ? 'connected' : 'disconnected',
    uptime: Math.floor(process.uptime()),
    memoryMb: Math.round(used_heap_size / 1_048_576),
    timestamp: new Date().toISOString(),
  };

  const statusCode = redisOk ? 200 : 503;
  await reply.status(statusCode).send(result);
}

export async function handleHealthFull(
  _request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const redisOk = await checkRedisHealth();
  const mem = process.memoryUsage();

  const result: HealthCheckResult & {
    heapTotalMb: number;
    externalMb: number;
    rssMb: number;
  } = {
    status: redisOk ? 'ok' : 'degraded',
    redis: redisOk ? 'connected' : 'disconnected',
    uptime: Math.floor(process.uptime()),
    memoryMb: Math.round(mem.heapUsed / 1_048_576),
    heapTotalMb: Math.round(mem.heapTotal / 1_048_576),
    externalMb: Math.round(mem.external / 1_048_576),
    rssMb: Math.round(mem.rss / 1_048_576),
    timestamp: new Date().toISOString(),
  };

  await reply.status(redisOk ? 200 : 503).send(result);
}
