import type { FastifyInstance } from 'fastify';
import { currentSchemaVersion } from '../../db/database.js';
import { METRICS } from '../../metrics/metrics.js';
import type { ServerDependencies } from '../context.js';

export interface SystemRouteOptions {
  db: Parameters<typeof currentSchemaVersion>[0];
  startedAt: number;
}

export function registerSystemRoutes(
  app: FastifyInstance,
  deps: ServerDependencies,
  options: SystemRouteOptions,
): void {
  app.get('/healthz', async () => ({ status: 'ok' }));

  app.get('/readyz', async (_request, reply) => {
    try {
      const version = currentSchemaVersion(options.db);
      return {
        status: 'ready',
        schemaVersion: version,
        uptimeSeconds: Math.round((Date.now() - options.startedAt) / 1_000),
      };
    } catch {
      reply.code(503);
      return { status: 'unavailable' };
    }
  });

  app.get('/metrics', async (_request, reply) => {
    const stats = deps.deliveries.stats();
    deps.metrics.set(
      METRICS.queueDepth,
      'Deliveries waiting to be attempted',
      stats.pending + stats.delivering,
    );

    reply.type('text/plain; version=0.0.4; charset=utf-8');
    return deps.metrics.render();
  });
}
