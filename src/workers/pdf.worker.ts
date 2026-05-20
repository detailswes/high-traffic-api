import { Worker, type Job } from 'bullmq';
import { env } from '../config/env.js';
import { createDedicatedRedisConnection } from '../infrastructure/redis.client.js';
import { logger } from '../utils/logger.js';
import { workerJobsTotal } from '../monitoring/metrics.registry.js';
import type { PdfJobData } from '../types/index.js';

const QUEUE_NAME = 'pdf-generation';
const BYTES_PER_MB = 1_048_576;

async function processPdfJob(job: Job<PdfJobData>): Promise<void> {
  const start = Date.now();
  const jobLogger = logger.child({
    jobId: job.id,
    queue: QUEUE_NAME,
    attempt: job.attemptsMade + 1,
    documentId: job.data.documentId,
    correlationId: job.data.correlationId,
  });

  jobLogger.info(
    { templateName: job.data.templateName, outputKey: job.data.outputKey },
    'Processing PDF generation job',
  );

  await simulateGeneratePdf(job.data);

  const durationMs = Date.now() - start;
  workerJobsTotal.inc({ queue_name: QUEUE_NAME, status: 'completed' });
  jobLogger.info({ durationMs }, 'PDF generation job completed');
}

async function simulateGeneratePdf(data: PdfJobData): Promise<void> {
  // Simulates CPU-bound PDF rendering time (~200ms).
  await new Promise<void>((resolve) => setTimeout(resolve, 200));

  if (!data.outputKey.endsWith('.pdf')) {
    throw new Error(`Output key must end with .pdf: ${data.outputKey}`);
  }
}

function checkMemoryPressure(): boolean {
  const { heapUsed } = process.memoryUsage();
  return heapUsed > env.MEMORY_GUARD_THRESHOLD_MB * BYTES_PER_MB;
}

export function createPdfWorker(): Worker<PdfJobData> {
  // PDF is CPU-bound — concurrency is intentionally low (default 2).
  const worker = new Worker<PdfJobData>(QUEUE_NAME, processPdfJob, {
    connection: createDedicatedRedisConnection(),
    concurrency: env.WORKER_CONCURRENCY_PDF,
    autorun: true,
  });

  worker.on('failed', (job, error: Error) => {
    workerJobsTotal.inc({ queue_name: QUEUE_NAME, status: 'failed' });
    logger.error(
      { jobId: job?.id, attempt: job?.attemptsMade, error: error.message },
      'PDF job failed',
    );
  });

  worker.on('stalled', (jobId: string) => {
    workerJobsTotal.inc({ queue_name: QUEUE_NAME, status: 'stalled' });
    logger.warn({ jobId }, 'PDF job stalled');
  });

  const memoryCheckInterval = setInterval(async () => {
    if (checkMemoryPressure()) {
      logger.warn('Memory pressure — pausing PDF worker');
      await worker.pause();
    } else if (worker.isPaused()) {
      logger.info('Memory pressure relieved — resuming PDF worker');
      worker.resume();
    }
  }, 10_000);

  worker.on('closing', () => clearInterval(memoryCheckInterval));

  return worker;
}
