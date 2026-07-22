import { buildApp } from './app.js';
import { env } from './config/env.js';
import { logger } from './utils/logger.js'; // Used for worker/non-HTTP logging only
import { redis } from './infrastructure/redis.client.js';
import { shutdownManager, registerShutdownHandlers } from './infrastructure/shutdown.manager.js';
import { createEmailWorker } from './workers/email.worker.js';
import { createPdfWorker } from './workers/pdf.worker.js';
import { createImageWorker } from './workers/image.worker.js';
import { createAiWorker } from './workers/ai-task.worker.js';
// import { dlqHandler } from './queues/dead-letter/dlq.handler.js';

async function main(): Promise<void> {
  registerShutdownHandlers();

  // ─── Start workers ────────────────────────────────────────────────────────
  const emailWorker = createEmailWorker();
  const pdfWorker = createPdfWorker();
  const imageWorker = createImageWorker();
  const aiWorker = createAiWorker();

  shutdownManager.registerWorker(emailWorker);
  shutdownManager.registerWorker(pdfWorker);
  shutdownManager.registerWorker(imageWorker);
  shutdownManager.registerWorker(aiWorker);
  shutdownManager.registerRedis(redis);

  // Start DLQ monitoring
  // dlqHandler.start();

  // ─── Build and start HTTP server ──────────────────────────────────────────
  const app = await buildApp();
  shutdownManager.registerFastify(app);

  await app.listen({ port: env.PORT, host: '0.0.0.0' });

  logger.info(
    { port: env.PORT, nodeEnv: env.NODE_ENV, pid: process.pid },
    'Server started',
  );
}

main().catch((err: unknown) => {
  logger.fatal({ err }, 'Server failed to start');
  process.exit(1);
});
