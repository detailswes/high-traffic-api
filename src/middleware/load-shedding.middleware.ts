import { getHeapStatistics } from 'node:v8';
import type { FastifyRequest, FastifyReply } from 'fastify';
import type { Queue } from 'bullmq';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { loadSheddingTotal } from '../monitoring/metrics.registry.js';
import { JobPriorityLevel, type LoadSheddingTierNumber } from '../types/index.js';

interface LoadSheddingConfig {
  /**
   * BullMQ Queue instances to sample for depth. Combined active+waiting count
   * is compared against QUEUE_MAX_DEPTH.
   */
  readonly queues: ReadonlyArray<Queue>;
}

interface SystemPressure {
  readonly heapPct: number;
  readonly queueDepthPct: number;
  readonly activeTier: LoadSheddingTierNumber | null;
  readonly reason: 'queue_depth' | 'heap_memory' | null;
}

async function measureSystemPressure(queues: ReadonlyArray<Queue>): Promise<SystemPressure> {
  // Use V8's heap_size_limit as the denominator — this is the actual OOM
  // boundary (controlled by --max-old-space-size or container memory limits),
  // not the currently-allocated heap which can be a small fraction of the max.
  // heapUsed / heapTotal would give a misleadingly high ratio at startup.
  const { used_heap_size, heap_size_limit } = getHeapStatistics();
  const heapPct = Math.round((used_heap_size / heap_size_limit) * 100);

  let totalDepth = 0;
  for (const q of queues) {
    try {
      const counts = await q.getJobCounts('waiting', 'active', 'delayed');
      totalDepth += (counts['waiting'] ?? 0) + (counts['active'] ?? 0) + (counts['delayed'] ?? 0);
    } catch {
      // If a queue is unreachable, treat its depth as 0 — don't shed on stale data
    }
  }

  const queueDepthPct = Math.round((totalDepth / env.QUEUE_MAX_DEPTH) * 100);

  const criticalHeap = heapPct >= env.LOAD_SHED_HEAP_CRITICAL_PCT;
  const criticalQueue = queueDepthPct >= env.LOAD_SHED_QUEUE_CRITICAL_PCT;
  const warnHeap = heapPct >= env.LOAD_SHED_HEAP_WARN_PCT;
  const warnQueue = queueDepthPct >= env.LOAD_SHED_QUEUE_WARN_PCT;

  if (criticalHeap) {
    return { heapPct, queueDepthPct, activeTier: 2, reason: 'heap_memory' };
  }
  if (criticalQueue) {
    return { heapPct, queueDepthPct, activeTier: 2, reason: 'queue_depth' };
  }
  if (warnHeap) {
    return { heapPct, queueDepthPct, activeTier: 1, reason: 'heap_memory' };
  }
  if (warnQueue) {
    return { heapPct, queueDepthPct, activeTier: 1, reason: 'queue_depth' };
  }

  return { heapPct, queueDepthPct, activeTier: null, reason: null };
}

function getRequestPriority(request: FastifyRequest): number {
  const header = request.headers['x-request-priority'];
  if (typeof header !== 'string') return JobPriorityLevel.NORMAL;

  const parsed = parseInt(header, 10);
  // Validate it's a known priority level
  const valid = [
    JobPriorityLevel.CRITICAL,
    JobPriorityLevel.HIGH,
    JobPriorityLevel.NORMAL,
    JobPriorityLevel.LOW,
  ] as number[];
  return valid.includes(parsed) ? parsed : JobPriorityLevel.NORMAL;
}

// Routes exempt from load shedding — observability and health probes must always respond.
const EXEMPT_PREFIXES = ['/health', '/metrics'];

/**
 * Returns a Fastify preHandler hook that sheds load based on queue depth and
 * heap usage.
 *
 * Tier 1 (warn): Drop requests with priority NORMAL (10) or LOW (20).
 * Tier 2 (critical): Drop all requests except CRITICAL (1).
 *
 * Shedded requests receive 503 with a Retry-After header.
 * Health and metrics endpoints are always exempt.
 */
export function loadShedder(config: LoadSheddingConfig) {
  return async function loadSheddingHook(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    // Never shed observability endpoints — Prometheus scraping and k8s probes
    // must succeed even when the system is under maximum load.
    const path = request.url.split('?')[0] ?? request.url;
    if (EXEMPT_PREFIXES.some((prefix) => path.startsWith(prefix))) return;

    const pressure = await measureSystemPressure(config.queues);

    if (pressure.activeTier === null) return;

    const requestPriority = getRequestPriority(request);

    let shouldShed = false;

    if (pressure.activeTier === 2) {
      // Keep only CRITICAL
      shouldShed = requestPriority > JobPriorityLevel.CRITICAL;
    } else {
      // Tier 1: keep CRITICAL and HIGH
      shouldShed = requestPriority > JobPriorityLevel.HIGH;
    }

    if (!shouldShed) return;

    loadSheddingTotal.inc({ tier: String(pressure.activeTier) });

    logger.warn(
      {
        tier: pressure.activeTier,
        reason: pressure.reason,
        heapPct: pressure.heapPct,
        queueDepthPct: pressure.queueDepthPct,
        requestPriority,
        path: request.url,
      },
      'Load shedding activated',
    );

    void reply.header('Retry-After', '30');
    await reply.status(503).send({
      statusCode: 503,
      error: 'Service Unavailable',
      message: `System under load (tier ${pressure.activeTier}). Retry after 30s.`,
    });
  };
}
