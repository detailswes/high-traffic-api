import { randomUUID } from 'node:crypto';
import { getEmailQueue } from '../queue.client.js';
import { JobPriorityLevel } from '../../types/index.js';
import type { EmailJobData, JobPriority } from '../../types/index.js';

export interface EnqueueEmailOptions {
  readonly to: string;
  readonly subject: string;
  readonly templateId: string;
  readonly variables: Record<string, string>;
  readonly priority?: JobPriority;
  readonly correlationId?: string;
}

export async function enqueueEmail(options: EnqueueEmailOptions): Promise<string> {
  const correlationId = options.correlationId ?? randomUUID();
  const priority = options.priority ?? JobPriorityLevel.NORMAL;

  const data: EmailJobData = {
    to: options.to,
    subject: options.subject,
    templateId: options.templateId,
    variables: options.variables,
    correlationId,
    createdAt: new Date().toISOString(),
  };

  const job = await getEmailQueue().add(`email:${correlationId}`, data, {
    priority,
    attempts: 5,
    backoff: { type: 'exponential', delay: 1_000 },
  });

  return job.id ?? correlationId;
}
