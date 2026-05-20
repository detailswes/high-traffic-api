import { Worker, type Job } from 'bullmq';
import { env } from '../config/env.js';
import { createDedicatedRedisConnection } from '../infrastructure/redis.client.js';
import { logger } from '../utils/logger.js';
import { workerJobsTotal, queueDepth } from '../monitoring/metrics.registry.js';
import type { EmailJobData } from '../types/index.js';

const QUEUE_NAME = 'email';
const BYTES_PER_MB = 1_048_576;

async function processEmailJob(job: Job<EmailJobData>): Promise<void> {
  const start = Date.now();
  const jobLogger = logger.child({
    jobId: job.id,
    queue: QUEUE_NAME,
    attempt: job.attemptsMade + 1,
    correlationId: job.data.correlationId,
  });

  jobLogger.info({ to: job.data.to, templateId: job.data.templateId }, 'Processing email job');

  /**
   * Production integration point: replace with your email provider SDK call
   * (e.g. SendGrid, Postmark, AWS SES). The data contract is enforced by the
   * EmailJobData type — no ad-hoc casting needed.
   */
  await simulateSendEmail(job.data);

  const durationMs = Date.now() - start;
  workerJobsTotal.inc({ queue_name: QUEUE_NAME, status: 'completed' });
  jobLogger.info({ durationMs }, 'Email job completed');
}

async function simulateSendEmail(data: EmailJobData): Promise<void> {
  // Simulates I/O latency for an outbound email API call.
  await new Promise<void>((resolve) => setTimeout(resolve, 10));

  if (!data.to.includes('@')) {
    throw new Error(`Invalid recipient address: ${data.to}`);
  }
}

function checkMemoryPressure(): boolean {
  const { heapUsed } = process.memoryUsage();
  return heapUsed > env.MEMORY_GUARD_THRESHOLD_MB * BYTES_PER_MB;
}

export function createEmailWorker(): Worker<EmailJobData> {
  const worker = new Worker<EmailJobData>(QUEUE_NAME, processEmailJob, {
    connection: createDedicatedRedisConnection(),
    concurrency: env.WORKER_CONCURRENCY_EMAIL,
    autorun: true,
  });

  worker.on('failed', (job, error: Error) => {
    workerJobsTotal.inc({ queue_name: QUEUE_NAME, status: 'failed' });
    logger.error(
      { jobId: job?.id, attempt: job?.attemptsMade, error: error.message },
      'Email job failed',
    );
  });

  worker.on('stalled', (jobId: string) => {
    workerJobsTotal.inc({ queue_name: QUEUE_NAME, status: 'stalled' });
    logger.warn({ jobId }, 'Email job stalled');
  });

  // Memory guard: pause worker if heap exceeds threshold
  const memoryCheckInterval = setInterval(async () => {
    if (checkMemoryPressure()) {
      logger.warn(
        { heapUsedMb: Math.round(process.memoryUsage().heapUsed / BYTES_PER_MB) },
        'Memory pressure detected — pausing email worker',
      );
      await worker.pause();
    } else if (worker.isPaused()) {
      logger.info('Memory pressure relieved — resuming email worker');
      worker.resume();
    }

    // Emit queue depth metric
    try {
      const counts = await worker.client.then(async (client) => {
        const waiting = await client.llen(`bull:${QUEUE_NAME}:wait`);
        return waiting;
      });
      queueDepth.set({ queue_name: QUEUE_NAME }, counts);
    } catch {
      // Non-critical; metrics may lag
    }
  }, 10_000);

  // Ensure interval is cleaned up when process exits
  worker.on('closing', () => clearInterval(memoryCheckInterval));

  return worker;
}
