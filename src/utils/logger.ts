import pino from 'pino';
import { env } from '../config/env.js';

function buildTransport(): pino.TransportSingleOptions | undefined {
  if (env.NODE_ENV !== 'development') return undefined;
  return {
    target: 'pino-pretty',
    options: {
      colorize: true,
      translateTime: 'HH:MM:ss Z',
      ignore: 'pid,hostname',
    },
  };
}

const transport = buildTransport();

export const logger = pino({
  level: env.LOG_LEVEL,
  ...(transport !== undefined ? { transport } : {}),
  ...(env.NODE_ENV !== 'development'
    ? {
        formatters: {
          level: (label: string) => ({ level: label }),
        },
        timestamp: pino.stdTimeFunctions.isoTime,
      }
    : {}),
  base: {
    service: env.SERVICE_NAME,
    version: env.SERVICE_VERSION,
  },
});
