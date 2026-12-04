/**
 * Environment configuration, validated once at startup.
 *
 * Everything the service can tune lives here so there are no scattered
 * `process.env` reads and no magic numbers in the delivery loop.
 */
import { z } from 'zod';

const booleanish = z
  .enum(['true', 'false', '1', '0'])
  .transform((value) => value === 'true' || value === '1');

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(0).max(65_535).default(8080),

  DATABASE_PATH: z.string().min(1).default('./data/relayhooks.db'),

  /** When set, every /v1 route requires `Authorization: Bearer <key>`. */
  API_KEY: z.string().min(16).optional(),

  WORKER_ENABLED: booleanish.default('true'),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(128).default(8),
  WORKER_POLL_INTERVAL_MS: z.coerce.number().int().min(10).max(60_000).default(250),
  WORKER_BATCH_SIZE: z.coerce.number().int().min(1).max(500).default(25),
  WORKER_LEASE_MS: z.coerce.number().int().min(1_000).max(3_600_000).default(60_000),

  DELIVERY_TIMEOUT_MS: z.coerce.number().int().min(100).max(120_000).default(10_000),
  DELIVERY_MAX_RESPONSE_BYTES: z.coerce.number().int().min(256).max(1_048_576).default(2_048),

  /** Total attempts per delivery before it is dead-lettered. */
  MAX_ATTEMPTS: z.coerce.number().int().min(1).max(50).default(8),
  BACKOFF_BASE_MS: z.coerce.number().int().min(10).max(600_000).default(1_000),
  BACKOFF_MAX_MS: z.coerce.number().int().min(100).max(86_400_000).default(3_600_000),

  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  MAX_EVENT_BYTES: z.coerce.number().int().min(1_024).max(5_242_880).default(262_144),
});

export type Config = z.infer<typeof envSchema> & {
  isTest: boolean;
  isProduction: boolean;
};

export class ConfigError extends Error {
  override name = 'ConfigError';
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(env);

  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new ConfigError(`Invalid configuration: ${details}`);
  }

  const raw = parsed.data;

  if (raw.BACKOFF_BASE_MS > raw.BACKOFF_MAX_MS) {
    throw new ConfigError('BACKOFF_BASE_MS must not exceed BACKOFF_MAX_MS');
  }

  return {
    ...raw,
    isTest: raw.NODE_ENV === 'test',
    isProduction: raw.NODE_ENV === 'production',
  };
}
