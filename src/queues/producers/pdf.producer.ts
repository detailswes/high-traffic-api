import { randomUUID } from 'node:crypto';
import { getPdfQueue } from '../queue.client.js';
import { JobPriorityLevel } from '../../types/index.js';
import type { PdfJobData, JobPriority } from '../../types/index.js';

export interface EnqueuePdfOptions {
  readonly documentId: string;
  readonly templateName: string;
  readonly data: Record<string, unknown>;
  readonly outputBucket: string;
  readonly outputKey: string;
  readonly priority?: JobPriority;
  readonly correlationId?: string;
}

export async function enqueuePdf(options: EnqueuePdfOptions): Promise<string> {
  const correlationId = options.correlationId ?? randomUUID();
  const priority = options.priority ?? JobPriorityLevel.NORMAL;

  const jobData: PdfJobData = {
    documentId: options.documentId,
    templateName: options.templateName,
    data: options.data,
    outputBucket: options.outputBucket,
    outputKey: options.outputKey,
    correlationId,
    createdAt: new Date().toISOString(),
  };

  const job = await getPdfQueue().add(`pdf:${options.documentId}`, jobData, {
    priority,
    attempts: 3,
    backoff: { type: 'exponential', delay: 2_000 },
  });

  return job.id ?? correlationId;
}
