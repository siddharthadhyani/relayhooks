import { timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import type { Database } from '../db/database.js';
import { errorFields } from '../logger.js';
import type { ServerDependencies } from './context.js';
import { HttpError, unauthorized } from './errors.js';
import { registerDeliveryRoutes } from './routes/deliveries.js';
import { registerEndpointRoutes } from './routes/endpoints.js';
import { registerEventRoutes } from './routes/events.js';
import { registerSystemRoutes } from './routes/system.js';

export interface BuildServerOptions {
  deps: ServerDependencies;
  db: Database;
  startedAt?: number;
}

export function buildServer({
  deps,
  db,
  startedAt = Date.now(),
}: BuildServerOptions): FastifyInstance {
  const app = Fastify({
    logger: false,
    bodyLimit: deps.config.MAX_EVENT_BYTES,
    // Fastify's own logger is off; requests are logged by the onResponse hook.
    trustProxy: true,
  });

  app.setNotFoundHandler((request, reply) => {
    reply.code(404).send({
      error: {
        code: 'not_found',
        message: `route ${request.method} ${request.url} does not exist`,
      },
    });
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error instanceof ZodError) {
      reply.code(400).send({
        error: {
          code: 'invalid_request',
          message: 'request validation failed',
          details: error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        },
      });
      return;
    }

    if (error instanceof HttpError) {
      if (error.statusCode === 401) {
        reply.header('www-authenticate', 'Bearer');
      }
      reply.code(error.statusCode).send({
        error: {
          code: error.code,
          message: error.message,
          ...(error.details === undefined ? {} : { details: error.details }),
        },
      });
      return;
    }

    // Malformed JSON and payloads over the body limit arrive as Fastify errors.
    if (typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 500) {
      reply.code(error.statusCode).send({
        error: { code: 'invalid_request', message: error.message },
      });
      return;
    }

    deps.logger.error('unhandled request error', {
      ...errorFields(error),
      method: request.method,
      url: request.url,
      requestId: request.id,
    });
    reply.code(500).send({
      error: { code: 'internal_error', message: 'internal server error' },
    });
  });

  app.addHook('onResponse', async (request, reply) => {
    if (request.url === '/metrics') return;
    deps.logger.info('request completed', {
      method: request.method,
      path: request.url,
      statusCode: reply.statusCode,
      durationMs: Math.round(reply.elapsedTime),
      requestId: request.id,
    });
  });

  if (deps.config.API_KEY) {
    const expected = Buffer.from(`Bearer ${deps.config.API_KEY}`, 'utf8');
    app.addHook('onRequest', async (request) => {
      if (!request.url.startsWith('/v1')) return;
      const received = Buffer.from(request.headers.authorization ?? '', 'utf8');
      const matches = received.length === expected.length && timingSafeEqual(received, expected);
      if (!matches) throw unauthorized();
    });
  }

  app.get('/', async () => ({
    service: 'relayhooks',
    version: '0.1.0',
    description: 'Reliable webhook delivery API',
    endpoints: [
      'POST /v1/endpoints',
      'GET /v1/endpoints',
      'POST /v1/events',
      'GET /v1/deliveries',
      'POST /v1/deliveries/:id/retry',
      'GET /v1/stats',
      'GET /healthz',
      'GET /metrics',
    ],
  }));

  app.register(
    async (v1) => {
      registerEndpointRoutes(v1, deps);
      registerEventRoutes(v1, deps);
      registerDeliveryRoutes(v1, deps);
    },
    { prefix: '/v1' },
  );

  registerSystemRoutes(app, deps, { db, startedAt });

  return app;
}
