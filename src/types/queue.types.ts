export type JobPriority = 1 | 5 | 10 | 20;

export const JobPriorityLevel = {
  CRITICAL: 1 as const,
  HIGH: 5 as const,
  NORMAL: 10 as const,
  LOW: 20 as const,
} satisfies Record<string, JobPriority>;

export interface BaseJobData {
  readonly correlationId: string;
  readonly createdAt: string; // ISO-8601
}

export interface EmailJobData extends BaseJobData {
  readonly to: string;
  readonly subject: string;
  readonly templateId: string;
  readonly variables: Record<string, string>;
}

export interface PdfJobData extends BaseJobData {
  readonly documentId: string;
  readonly templateName: string;
  readonly data: Record<string, unknown>;
  readonly outputBucket: string;
  readonly outputKey: string;
}

export interface ImageOperation {
  readonly type: 'resize' | 'crop' | 'compress';
  readonly width?: number;
  readonly height?: number;
}

export interface ImageJobData extends BaseJobData {
  readonly imageId: string;
  readonly sourceUrl: string;
  readonly operations: readonly ImageOperation[];
  readonly outputFormat: 'webp' | 'jpeg' | 'png';
  readonly quality: number;
}

export interface AiTaskJobData extends BaseJobData {
  readonly taskId: string;
  readonly model: string;
  readonly prompt: string;
  readonly maxTokens: number;
  readonly callbackUrl?: string;
}

export type QueueName = 'email' | 'pdf-generation' | 'image-processing' | 'ai-tasks';
export type FailedQueueName = `${QueueName}-failed`;

export interface QueueJobDataMap {
  email: EmailJobData;
  'pdf-generation': PdfJobData;
  'image-processing': ImageJobData;
  'ai-tasks': AiTaskJobData;
}

export interface JobResult {
  readonly success: boolean;
  readonly durationMs: number;
  readonly output?: unknown;
}

export interface RetryOptions {
  readonly maxAttempts: number;
  readonly baseDelay: number;
  readonly maxDelay: number;
  readonly jitter: boolean;
  readonly retryIf?: (error: unknown) => boolean;
}
