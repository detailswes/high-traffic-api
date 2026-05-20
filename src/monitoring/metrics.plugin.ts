import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { register } from './metrics.registry.js';
import { httpRequestsTotal, httpRequestDurationMs } from './metrics.registry.js';

/**
 * Registers the Prometheus /metrics endpoint and the HTTP instrumentation
 * hooks directly on the root Fastify instance.
 */
export async function registerMetricsPlugin(fastify: FastifyInstance): Promise<void> {
  // Instrument every request for HTTP metrics
  fastify.addHook('onRequest', async (request: FastifyRequest, _reply: FastifyReply) => {
    (request as FastifyRequest & { _startTime: number })._startTime = Date.now();
  });

  fastify.addHook('onResponse', async (request: FastifyRequest, reply: FastifyReply) => {
    const start = (request as FastifyRequest & { _startTime?: number })._startTime;
    const route =
      (request.routeOptions as { url?: string } | undefined)?.url ?? request.url;
    const method = request.method;
    const statusCode = String(reply.statusCode);

    httpRequestsTotal.inc({ method, route, status_code: statusCode });

    if (start !== undefined) {
      httpRequestDurationMs.observe({ method, route }, Date.now() - start);
    }
  });

  fastify.get('/metrics', async (_request: FastifyRequest, reply: FastifyReply) => {
    const metrics = await register.metrics();
    void reply.header('Content-Type', register.contentType);
    return metrics;
  });
}
