import { Queue } from 'bullmq';
import { createDedicatedRedisConnection } from '../infrastructure/redis.client.js';
import type { QueueName, QueueJobDataMap } from '../types/index.js';

/**
 * Returns a typed BullMQ Queue instance for the given queue name.
 * Each queue uses its own ioredis connection (BullMQ requirement).
 */
export function createQueue<N extends QueueName>(name: N): Queue<QueueJobDataMap[N]> {
  return new Queue<QueueJobDataMap[N]>(name, {
    connection: createDedicatedRedisConnection(),
    defaultJobOptions: {
      removeOnComplete: { count: 1_000 },
      removeOnFail: false, // Failed jobs are moved to DLQ by the DLQ handler
    },
  });
}

// Singleton queues — one per named queue, reused across producers
let _emailQueue: Queue<QueueJobDataMap['email']> | undefined;
let _pdfQueue: Queue<QueueJobDataMap['pdf-generation']> | undefined;
let _imageQueue: Queue<QueueJobDataMap['image-processing']> | undefined;
let _aiQueue: Queue<QueueJobDataMap['ai-tasks']> | undefined;

export function getEmailQueue(): Queue<QueueJobDataMap['email']> {
  if (_emailQueue === undefined) _emailQueue = createQueue('email');
  return _emailQueue;
}

export function getPdfQueue(): Queue<QueueJobDataMap['pdf-generation']> {
  if (_pdfQueue === undefined) _pdfQueue = createQueue('pdf-generation');
  return _pdfQueue;
}

export function getImageQueue(): Queue<QueueJobDataMap['image-processing']> {
  if (_imageQueue === undefined) _imageQueue = createQueue('image-processing');
  return _imageQueue;
}

export function getAiQueue(): Queue<QueueJobDataMap['ai-tasks']> {
  if (_aiQueue === undefined) _aiQueue = createQueue('ai-tasks');
  return _aiQueue;
}

export function getAllQueues(): Queue[] {
  return [getEmailQueue(), getPdfQueue(), getImageQueue(), getAiQueue()];
}
