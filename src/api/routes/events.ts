import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { newDeliveryId, newEventId } from '../../ids.js';
import { METRICS } from '../../metrics/metrics.js';
import type { ServerDependencies } from '../context.js';
import { notFound } from '../errors.js';
import { publicDelivery, publicEvent } from '../serializers.js';
import { eventTypeSchema, idSchema } from '../validation.js';

const createEventSchema = z.object({
  type: eventTypeSchema,
  data: z.unknown().optional(),
});

export function registerEventRoutes(app: FastifyInstance, deps: ServerDependencies): void {
  app.post('/events', async (request, reply) => {
    const body = createEventSchema.parse(request.body);
    const createdAt = new Date().toISOString();

    const event = deps.events.create({
      id: newEventId(),
      type: body.type,
      payload: body.data ?? null,
      createdAt,
    });

    // Fan-out is resolved once, at accept time: an endpoint registered after
    // this call does not receive the event.
    const subscribers = deps.endpoints.subscribersOf(body.type);
    deps.deliveries.createMany(
      subscribers.map((endpoint) => ({
        id: newDeliveryId(),
        eventId: event.id,
        endpointId: endpoint.id,
        nextAttemptAt: createdAt,
        createdAt,
      })),
    );

    deps.metrics.inc(METRICS.eventsAccepted, 'Events accepted for delivery', {}, 1);
    if (subscribers.length > 0) {
      deps.metrics.inc(
        METRICS.deliveriesEnqueued,
        'Deliveries enqueued for delivery',
        {},
        subscribers.length,
      );
    }

    deps.logger.info('event accepted', {
      eventId: event.id,
      type: event.type,
      deliveries: subscribers.length,
    });

    reply.code(202);
    return {
      id: event.id,
      type: event.type,
      createdAt: event.createdAt,
      deliveries: subscribers.length,
    };
  });

  app.get('/events', async (request) => {
    const query = z
      .object({ limit: z.coerce.number().int().min(1).max(200).default(50) })
      .parse(request.query ?? {});
    const data = deps.events.list(query.limit).map(publicEvent);
    return { data, count: data.length };
  });

  app.get('/events/:id', async (request) => {
    const { id } = z.object({ id: idSchema }).parse(request.params);
    const event = deps.events.findById(id);
    if (!event) throw notFound('event');

    return {
      event: publicEvent(event),
      deliveries: deps.deliveries.list({ eventId: id, limit: 200 }).map(publicDelivery),
    };
  });
}
