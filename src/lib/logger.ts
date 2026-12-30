import { createRequire } from 'node:module';
import type { FastifyBaseLogger } from 'fastify';
import { pino, type LoggerOptions } from 'pino';

export type Logger = FastifyBaseLogger;

/** `pino-pretty` is a dev dependency, so the Docker image does not have it whatever NODE_ENV says. */
function hasPinoPretty(): boolean {
  try {
    createRequire(import.meta.url).resolve('pino-pretty');
    return true;
  } catch {
    return false;
  }
}

export function loggerOptions(level: string, pretty: boolean, available = hasPinoPretty()): LoggerOptions {
  return {
    level,
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        '*.refreshToken',
        '*.accessToken',
        '*.secret',
        '*.signature',
        '*.signedTransaction',
      ],
      censor: '[redacted]',
    },
    ...(pretty && available
      ? { transport: { target: 'pino-pretty', options: { translateTime: 'SYS:HH:MM:ss' } } }
      : {}),
  };
}

export function createLogger(level: string, pretty: boolean): Logger {
  return pino(loggerOptions(level, pretty));
}
