/**
 * Dependency-free structured logger.
 *
 * Emits one JSON object per line so logs can be shipped straight into any
 * collector (Loki, CloudWatch, Datadog) without a parsing pipeline.
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
  child(fields: Record<string, unknown>): Logger;
}

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface LoggerOptions {
  level?: LogLevel;
  /** Base fields attached to every record, e.g. service name. */
  base?: Record<string, unknown>;
  /** Override for tests and embedding. */
  sink?: (line: Record<string, unknown>) => void;
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const level = options.level ?? 'info';
  const threshold = LEVEL_WEIGHT[level];
  const base = options.base ?? {};
  const sink =
    options.sink ??
    ((record: Record<string, unknown>) => {
      process.stdout.write(`${JSON.stringify(record)}\n`);
    });

  const write = (entryLevel: LogLevel, message: string, fields?: Record<string, unknown>) => {
    if (LEVEL_WEIGHT[entryLevel] < threshold) return;
    sink({
      ts: new Date().toISOString(),
      level: entryLevel,
      msg: message,
      ...base,
      ...fields,
    });
  };

  return {
    debug: (message, fields) => write('debug', message, fields),
    info: (message, fields) => write('info', message, fields),
    warn: (message, fields) => write('warn', message, fields),
    error: (message, fields) => write('error', message, fields),
    child: (fields) => createLogger({ level, base: { ...base, ...fields }, sink }),
  };
}

/** Normalises anything thrown into log-safe fields. */
export function errorFields(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return {
      error: error.message,
      errorName: error.name,
      stack: error.stack,
      ...('cause' in error && error.cause ? { cause: String(error.cause) } : {}),
    };
  }
  return { error: String(error) };
}
