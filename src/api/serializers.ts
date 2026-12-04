/** Response shapes. Secrets are write-once and never serialized afterwards. */
import type { Delivery, Endpoint, EventRecord } from '../domain.js';

export function publicEndpoint(endpoint: Endpoint) {
  return {
    id: endpoint.id,
    url: endpoint.url,
    description: endpoint.description,
    eventTypes: endpoint.eventTypes,
    active: endpoint.active,
    createdAt: endpoint.createdAt,
  };
}

export function publicEvent(event: EventRecord) {
  return {
    id: event.id,
    type: event.type,
    data: event.payload,
    createdAt: event.createdAt,
  };
}

export function publicDelivery(delivery: Delivery) {
  return {
    id: delivery.id,
    eventId: delivery.eventId,
    endpointId: delivery.endpointId,
    status: delivery.status,
    attempts: delivery.attempts,
    nextAttemptAt: delivery.nextAttemptAt,
    lastStatusCode: delivery.lastStatusCode,
    lastError: delivery.lastError,
    responseSnippet: delivery.responseSnippet,
    latencyMs: delivery.latencyMs,
    createdAt: delivery.createdAt,
    updatedAt: delivery.updatedAt,
    completedAt: delivery.completedAt,
  };
}
