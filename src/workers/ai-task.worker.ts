import { Worker, type Job } from 'bullmq';
import { env } from '../config/env.js';
import { createDedicatedRedisConnection } from '../infrastructure/redis.client.js';
import { logger } from '../utils/logger.js';
import { workerJobsTotal } from '../monitoring/metrics.registry.js';
import type { AiTaskJobData } from '../types/index.js';

const QUEUE_NAME = 'ai-tasks';
const BYTES_PER_MB = 1_048_576;

async function processAiTaskJob(job: Job<AiTaskJobData>): Promise<void> {
  const start = Date.now();
  const jobLogger = logger.child({
    jobId: job.id,
    queue: QUEUE_NAME,
    attempt: job.attemptsMade + 1,
    taskId: job.data.taskId,
    model: job.data.model,
    correlationId: job.data.correlationId,
  });

  jobLogger.info({ maxTokens: job.data.maxTokens }, 'Processing AI task job');

  await simulateAiApiCall(job.data);

  const durationMs = Date.now() - start;
  workerJobsTotal.inc({ queue_name: QUEUE_NAME, status: 'completed' });
  jobLogger.info({ durationMs }, 'AI task job completed');

  if (job.data.callbackUrl !== undefined) {
    jobLogger.info({ callbackUrl: job.data.callbackUrl }, 'AI task result dispatched to callback');
  }
}

async function simulateAiApiCall(data: AiTaskJobData): Promise<void> {
  // Simulates AI inference latency proportional to requested tokens.
  const latencyMs = Math.min(data.maxTokens * 0.5, 3_000);
  await new Promise<void>((resolve) => setTimeout(resolve, latencyMs));

  if (data.prompt.trim().length === 0) {
    throw new Error('AI task rejected: empty prompt');
  }
}

function checkMemoryPressure(): boolean {
  const { heapUsed } = process.memoryUsage();
  return heapUsed > env.MEMORY_GUARD_THRESHOLD_MB * BYTES_PER_MB;
}

export function createAiWorker(): Worker<AiTaskJobData> {
  const worker = new Worker<AiTaskJobData>(QUEUE_NAME, processAiTaskJob, {
    connection: createDedicatedRedisConnection(),
    concurrency: env.WORKER_CONCURRENCY_AI,
    autorun: true,
    // Rate-limit awareness: AI providers have per-minute rate limits.
    // Honour them via BullMQ's built-in limiter.
    limiter: {
      max: 60,
      duration: 60_000, // 60 requests per minute
    },
  });

  worker.on('failed', (job, error: Error) => {
    workerJobsTotal.inc({ queue_name: QUEUE_NAME, status: 'failed' });
    logger.error(
      { jobId: job?.id, attempt: job?.attemptsMade, error: error.message },
      'AI task job failed',
    );
  });

  worker.on('stalled', (jobId: string) => {
    workerJobsTotal.inc({ queue_name: QUEUE_NAME, status: 'stalled' });
    logger.warn({ jobId }, 'AI task job stalled');
  });

  const memoryCheckInterval = setInterval(async () => {
    if (checkMemoryPressure()) {
      logger.warn('Memory pressure — pausing AI worker');
      await worker.pause();
    } else if (worker.isPaused()) {
      logger.info('Memory pressure relieved — resuming AI worker');
      worker.resume();
    }
  }, 10_000);

  worker.on('closing', () => clearInterval(memoryCheckInterval));

  return worker;
}
