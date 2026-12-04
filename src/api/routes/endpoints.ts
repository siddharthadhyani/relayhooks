import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { newEndpointId, newSecret } from '../../ids.js';
import type { ServerDependencies } from '../context.js';
import { notFound } from '../errors.js';
import { publicEndpoint } from '../serializers.js';
import { eventTypeSchema, idSchema, webhookUrlSchema } from '../validation.js';

const createBodySchema = z.object({
  url: webhookUrlSchema,
  description: z.string().trim().max(280).optional(),
  event_types: z.array(eventTypeSchema).max(50).optional(),
});

const updateBodySchema = z
  .object({
    url: webhookUrlSchema.optional(),
    description: z.string().trim().max(280).nullable().optional(),
    event_types: z.array(eventTypeSchema).max(50).optional(),
    active: z.boolean().optional(),
  })
  .refine((body) => Object.keys(body).length > 0, { message: 'no fields to update' });

export function registerEndpointRoutes(app: FastifyInstance, deps: ServerDependencies): void {
  app.post('/endpoints', async (request, reply) => {
    const body = createBodySchema.parse(request.body);

    const endpoint = deps.endpoints.create({
      id: newEndpointId(),
      url: body.url,
      description: body.description ?? null,
      secret: newSecret(),
      eventTypes: body.event_types ?? [],
      createdAt: new Date().toISOString(),
    });

    deps.logger.info('endpoint created', { endpointId: endpoint.id, url: endpoint.url });
    reply.code(201);
    // The secret is returned exactly once, at creation time.
    return { endpoint: publicEndpoint(endpoint), secret: endpoint.secret };
  });

  app.get('/endpoints', async (request) => {
    const query = z
      .object({ include_inactive: z.enum(['true', 'false']).optional() })
      .parse(request.query ?? {});

    const data = deps.endpoints
      .list(query.include_inactive === 'true')
      .map(publicEndpoint);
    return { data, count: data.length };
  });

  app.get('/endpoints/:id', async (request) => {
    const { id } = z.object({ id: idSchema }).parse(request.params);
    const endpoint = deps.endpoints.findById(id);
    if (!endpoint) throw notFound('endpoint');
    return { endpoint: publicEndpoint(endpoint) };
  });

  app.patch('/endpoints/:id', async (request) => {
    const { id } = z.object({ id: idSchema }).parse(request.params);
    const body = updateBodySchema.parse(request.body);

    const endpoint = deps.endpoints.update(id, {
      url: body.url,
      description: body.description,
      eventTypes: body.event_types,
      active: body.active,
    });
    if (!endpoint) throw notFound('endpoint');

    deps.logger.info('endpoint updated', { endpointId: id });
    return { endpoint: publicEndpoint(endpoint) };
  });

  app.delete('/endpoints/:id', async (request, reply) => {
    const { id } = z.object({ id: idSchema }).parse(request.params);
    const deactivated = deps.endpoints.deactivate(id);
    if (!deactivated) throw notFound('active endpoint');

    deps.logger.info('endpoint deactivated', { endpointId: id });
    return reply.code(204).send();
  });
}
