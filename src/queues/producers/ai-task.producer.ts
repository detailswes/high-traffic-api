import { randomUUID } from 'node:crypto';
import { getAiQueue } from '../queue.client.js';
import { JobPriorityLevel } from '../../types/index.js';
import type { AiTaskJobData, JobPriority } from '../../types/index.js';

export interface EnqueueAiTaskOptions {
  readonly taskId: string;
  readonly model: string;
  readonly prompt: string;
  readonly maxTokens: number;
  readonly callbackUrl?: string;
  readonly priority?: JobPriority;
  readonly correlationId?: string;
}

export async function enqueueAiTask(options: EnqueueAiTaskOptions): Promise<string> {
  const correlationId = options.correlationId ?? randomUUID();
  const priority = options.priority ?? JobPriorityLevel.NORMAL;

  const jobData: AiTaskJobData = {
    taskId: options.taskId,
    model: options.model,
    prompt: options.prompt,
    maxTokens: options.maxTokens,
    correlationId,
    createdAt: new Date().toISOString(),
    ...(options.callbackUrl !== undefined ? { callbackUrl: options.callbackUrl } : {}),
  };

  // BullMQ jobId deduplication: identical taskIds will not re-enqueue within
  // the active window. Use the taskId as the job ID for idempotency.
  const job = await getAiQueue().add(`ai:${options.taskId}`, jobData, {
    priority,
    attempts: 4,
    backoff: { type: 'exponential', delay: 3_000 },
    jobId: `ai:${options.taskId}`,
  });

  return job.id ?? correlationId;
}
