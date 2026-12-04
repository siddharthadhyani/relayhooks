import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { DeliveryStatus } from '../../domain.js';
import type { ServerDependencies } from '../context.js';
import { conflict, notFound } from '../errors.js';
import { publicDelivery } from '../serializers.js';
import { idSchema } from '../validation.js';

const statusSchema = z.enum(['pending', 'delivering', 'succeeded', 'failed', 'dead']);

export function registerDeliveryRoutes(app: FastifyInstance, deps: ServerDependencies): void {
  app.get('/stats', async () => {
    const deliveries = deps.deliveries.stats();
    return {
      deliveries,
      queueDepth: deliveries.pending + deliveries.delivering,
      deadLetters: deliveries.dead,
      worker: {
        concurrency: deps.config.WORKER_CONCURRENCY,
        pollIntervalMs: deps.config.WORKER_POLL_INTERVAL_MS,
        maxAttempts: deps.config.MAX_ATTEMPTS,
      },
    };
  });

  app.get('/deliveries', async (request) => {
    const query = z
      .object({
        status: statusSchema.optional(),
        endpoint_id: idSchema.optional(),
        event_id: idSchema.optional(),
        limit: z.coerce.number().int().min(1).max(500).default(50),
      })
      .parse(request.query ?? {});

    const data = deps.deliveries
      .list({
        status: query.status as DeliveryStatus | undefined,
        endpointId: query.endpoint_id,
        eventId: query.event_id,
        limit: query.limit,
      })
      .map(publicDelivery);

    return { data, count: data.length };
  });

  app.get('/deliveries/:id', async (request) => {
    const { id } = z.object({ id: idSchema }).parse(request.params);
    const delivery = deps.deliveries.findById(id);
    if (!delivery) throw notFound('delivery');
    return { delivery: publicDelivery(delivery) };
  });

  /** Operator escape hatch: put a dead letter back on the queue. */
  app.post('/deliveries/:id/retry', async (request) => {
    const { id } = z.object({ id: idSchema }).parse(request.params);
    const existing = deps.deliveries.findById(id);
    if (!existing) throw notFound('delivery');

    if (existing.status === 'pending' || existing.status === 'delivering') {
      throw conflict(`delivery is already ${existing.status}`);
    }

    const delivery = deps.deliveries.requeue(id, new Date().toISOString());
    if (!delivery) throw conflict('delivery could not be requeued');

    deps.logger.info('delivery requeued manually', { deliveryId: id });
    return { delivery: publicDelivery(delivery) };
  });
}
