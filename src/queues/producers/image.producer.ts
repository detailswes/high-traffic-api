import { randomUUID } from 'node:crypto';
import { getImageQueue } from '../queue.client.js';
import { JobPriorityLevel } from '../../types/index.js';
import type { ImageJobData, ImageOperation, JobPriority } from '../../types/index.js';

export interface EnqueueImageOptions {
  readonly imageId: string;
  readonly sourceUrl: string;
  readonly operations: readonly ImageOperation[];
  readonly outputFormat: 'webp' | 'jpeg' | 'png';
  readonly quality: number;
  readonly priority?: JobPriority;
  readonly correlationId?: string;
}

export async function enqueueImage(options: EnqueueImageOptions): Promise<string> {
  const correlationId = options.correlationId ?? randomUUID();
  const priority = options.priority ?? JobPriorityLevel.NORMAL;

  const jobData: ImageJobData = {
    imageId: options.imageId,
    sourceUrl: options.sourceUrl,
    operations: options.operations,
    outputFormat: options.outputFormat,
    quality: options.quality,
    correlationId,
    createdAt: new Date().toISOString(),
  };

  const job = await getImageQueue().add(`image:${options.imageId}`, jobData, {
    priority,
    attempts: 3,
    backoff: { type: 'exponential', delay: 500 },
  });

  return job.id ?? correlationId;
}
