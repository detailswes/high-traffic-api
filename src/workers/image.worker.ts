import { Worker, type Job } from 'bullmq';
import { env } from '../config/env.js';
import { createDedicatedRedisConnection } from '../infrastructure/redis.client.js';
import { logger } from '../utils/logger.js';
import { workerJobsTotal } from '../monitoring/metrics.registry.js';
import type { ImageJobData, ImageOperation } from '../types/index.js';

const QUEUE_NAME = 'image-processing';
const BYTES_PER_MB = 1_048_576;

async function processImageJob(job: Job<ImageJobData>): Promise<void> {
  const start = Date.now();
  const jobLogger = logger.child({
    jobId: job.id,
    queue: QUEUE_NAME,
    attempt: job.attemptsMade + 1,
    imageId: job.data.imageId,
    correlationId: job.data.correlationId,
  });

  jobLogger.info(
    {
      operationCount: job.data.operations.length,
      outputFormat: job.data.outputFormat,
    },
    'Processing image job',
  );

  await simulateImagePipeline(job.data);

  const durationMs = Date.now() - start;
  workerJobsTotal.inc({ queue_name: QUEUE_NAME, status: 'completed' });
  jobLogger.info({ durationMs }, 'Image job completed');
}

async function simulateImagePipeline(data: ImageJobData): Promise<void> {
  for (const op of data.operations) {
    await applyOperation(op);
  }
}

async function applyOperation(op: ImageOperation): Promise<void> {
  // Simulates per-operation latency for resize/crop/compress.
  const latencyMs = op.type === 'compress' ? 50 : 20;
  await new Promise<void>((resolve) => setTimeout(resolve, latencyMs));
}

function checkMemoryPressure(): boolean {
  const { heapUsed } = process.memoryUsage();
  return heapUsed > env.MEMORY_GUARD_THRESHOLD_MB * BYTES_PER_MB;
}

export function createImageWorker(): Worker<ImageJobData> {
  const worker = new Worker<ImageJobData>(QUEUE_NAME, processImageJob, {
    connection: createDedicatedRedisConnection(),
    concurrency: env.WORKER_CONCURRENCY_IMAGE,
    autorun: true,
  });

  worker.on('failed', (job, error: Error) => {
    workerJobsTotal.inc({ queue_name: QUEUE_NAME, status: 'failed' });
    logger.error(
      { jobId: job?.id, attempt: job?.attemptsMade, error: error.message },
      'Image job failed',
    );
  });

  worker.on('stalled', (jobId: string) => {
    workerJobsTotal.inc({ queue_name: QUEUE_NAME, status: 'stalled' });
    logger.warn({ jobId }, 'Image job stalled');
  });

  const memoryCheckInterval = setInterval(async () => {
    if (checkMemoryPressure()) {
      logger.warn('Memory pressure — pausing image worker');
      await worker.pause();
    } else if (worker.isPaused()) {
      logger.info('Memory pressure relieved — resuming image worker');
      worker.resume();
    }
  }, 10_000);

  worker.on('closing', () => clearInterval(memoryCheckInterval));

  return worker;
}
