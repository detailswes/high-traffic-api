import type { FastifyInstance } from 'fastify';
import type { Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { register } from '../monitoring/metrics.registry.js';

type ShutdownStep = () => Promise<void>;

/**
 * Races a promise against a timeout. On timeout, logs a warning and resolves
 * (never rejects) so the shutdown sequence can continue.
 */
async function withTimeout(
  promise: Promise<unknown>,
  timeoutMs: number,
  stepName: string,
): Promise<void> {
  const timeout = new Promise<void>((resolve) => {
    setTimeout(() => {
      logger.warn({ stepName, timeoutMs }, 'Shutdown step timed out — proceeding');
      resolve();
    }, timeoutMs);
  });

  await Promise.race([promise.then(() => undefined), timeout]);
}

class ShutdownManager {
  private fastifyInstance: FastifyInstance | null = null;
  private readonly workers: Worker[] = [];
  private readonly redisClients: Redis[] = [];
  private isShuttingDown = false;

  registerFastify(instance: FastifyInstance): void {
    this.fastifyInstance = instance;
  }

  registerWorker(worker: Worker): void {
    this.workers.push(worker);
  }

  registerRedis(client: Redis): void {
    this.redisClients.push(client);
  }

  async shutdown(): Promise<void> {
    if (this.isShuttingDown) {
      logger.warn('Shutdown already in progress');
      return;
    }
    this.isShuttingDown = true;

    logger.info('Graceful shutdown initiated');

    // Step 1: Stop accepting new HTTP connections
    await withTimeout(this.closeHttp(), env.SHUTDOWN_HTTP_TIMEOUT_MS, 'closeHttp');

    // Step 2: Pause all BullMQ workers (stop pulling new jobs)
    await withTimeout(this.pauseWorkers(), 5_000, 'pauseWorkers');

    // Step 3: Drain in-flight jobs
    await withTimeout(this.drainWorkers(), env.SHUTDOWN_DRAIN_TIMEOUT_MS, 'drainWorkers');

    // Step 4: Close Redis connections
    await withTimeout(this.closeRedis(), 5_000, 'closeRedis');

    // Step 5: Flush final metrics (fire-and-forget; best-effort)
    await withTimeout(this.flushMetrics(), 3_000, 'flushMetrics');

    logger.info('Graceful shutdown complete');
    process.exit(0);
  }

  private async closeHttp(): Promise<void> {
    if (this.fastifyInstance === null) return;
    logger.info('Closing HTTP server');
    await this.fastifyInstance.close();
    logger.info('HTTP server closed');
  }

  private async pauseWorkers(): Promise<void> {
    logger.info({ workerCount: this.workers.length }, 'Pausing workers');
    await Promise.all(this.workers.map((w) => w.pause()));
    logger.info('All workers paused');
  }

  private async drainWorkers(): Promise<void> {
    logger.info('Draining in-flight worker jobs');
    // Worker.close() waits for active jobs to finish before resolving.
    await Promise.all(this.workers.map((w) => w.close()));
    logger.info('All workers drained and closed');
  }

  private async closeRedis(): Promise<void> {
    logger.info({ connectionCount: this.redisClients.length }, 'Closing Redis connections');
    await Promise.all(
      this.redisClients.map((c) =>
        c.quit().catch(() => c.disconnect(false)),
      ),
    );
    logger.info('Redis connections closed');
  }

  private async flushMetrics(): Promise<void> {
    // Log final metric snapshot to stdout for scraping before exit
    const snapshot = await register.metrics();
    logger.info({ metricsSnapshotBytes: snapshot.length }, 'Final metrics flushed');
  }
}

export const shutdownManager = new ShutdownManager();

export function registerShutdownHandlers(): void {
  const signals = ['SIGTERM', 'SIGINT'] as const;

  for (const signal of signals) {
    process.on(signal, () => {
      logger.info({ signal }, 'Shutdown signal received');
      shutdownManager.shutdown().catch((err: unknown) => {
        logger.error({ err }, 'Shutdown sequence threw unexpectedly');
        process.exit(1);
      });
    });
  }

  process.on('uncaughtException', (err: Error) => {
    logger.fatal({ err }, 'Uncaught exception — initiating emergency shutdown');
    shutdownManager.shutdown().catch(() => process.exit(1));
  });

  process.on('unhandledRejection', (reason: unknown) => {
    logger.fatal({ reason }, 'Unhandled promise rejection — initiating emergency shutdown');
    shutdownManager.shutdown().catch(() => process.exit(1));
  });
}
