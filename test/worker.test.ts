import { afterEach, describe, expect, it } from 'vitest';
import { verifySignature, SIGNATURE_HEADER, TIMESTAMP_HEADER } from '../src/core/signature.js';
import { isRetryableStatus, sendWebhook } from '../src/delivery/sender.js';
import {
  createHarness,
  enqueue,
  respondWith,
  startReceiver,
  type Receiver,
} from './support/harness.js';

let receiver: Receiver | null = null;

afterEach(async () => {
  await receiver?.close();
  receiver = null;
});

describe('delivery worker', () => {
  it('posts a signed envelope and marks the delivery succeeded', async () => {
    receiver = await startReceiver(respondWith(204));
    const harness = createHarness();
    const { deliveryId, eventId, secret } = enqueue(harness, receiver.url);

    const processed = await harness.worker.tick();
    expect(processed).toBe(1);

    const delivery = harness.deliveries.findById(deliveryId);
    expect(delivery).toMatchObject({
      status: 'succeeded',
      attempts: 1,
      lastStatusCode: 204,
    });
    expect(delivery?.completedAt).not.toBeNull();
    expect(delivery?.latencyMs).toBeGreaterThanOrEqual(0);

    expect(receiver.calls).toHaveLength(1);
    const call = receiver.calls[0]!;
    expect(call.headers[SIGNATURE_HEADER]).toBeDefined();
    expect(call.headers['x-relay-delivery-id']).toBe(deliveryId);
    expect(call.headers['x-relay-attempt']).toBe('1');

    const header = (name: string): string | undefined => {
      const value = call.headers[name];
      return Array.isArray(value) ? value[0] : value;
    };

    expect(
      verifySignature(secret, header(TIMESTAMP_HEADER), header(SIGNATURE_HEADER), call.body),
    ).toEqual({ valid: true });

    expect(JSON.parse(call.body)).toMatchObject({
      id: eventId,
      type: 'invoice.paid',
      attempt: 1,
      data: { amount: 4_200, currency: 'USD' },
    });
  });

  it('reschedules retryable failures instead of losing them', async () => {
    receiver = await startReceiver(respondWith(503, '{"error":"unavailable"}'));
    const harness = createHarness();
    const { deliveryId } = enqueue(harness, receiver.url);

    await harness.worker.tick();

    const delivery = harness.deliveries.findById(deliveryId);
    expect(delivery?.status).toBe('pending');
    expect(delivery?.attempts).toBe(1);
    expect(delivery?.lastStatusCode).toBe(503);
    expect(delivery?.lastError).toContain('503');
    expect(Date.parse(delivery!.nextAttemptAt)).toBeGreaterThan(Date.now());

    // Not due yet, so a second tick must not send it again.
    await harness.worker.tick();
    expect(receiver.calls).toHaveLength(1);
    expect(harness.deliveries.findById(deliveryId)?.attempts).toBe(1);
  });

  it('dead-letters a delivery once attempts are exhausted', async () => {
    receiver = await startReceiver(respondWith(500, 'boom'));
    const harness = createHarness({ MAX_ATTEMPTS: '1' });
    const { deliveryId } = enqueue(harness, receiver.url);

    await harness.worker.tick();

    const delivery = harness.deliveries.findById(deliveryId);
    expect(delivery?.status).toBe('dead');
    expect(delivery?.attempts).toBe(1);
    expect(delivery?.lastError).toContain('gave up after 1 attempts');
    expect(delivery?.completedAt).not.toBeNull();
  });

  it('does not retry a permanent 400 response', async () => {
    receiver = await startReceiver(respondWith(400, '{"error":"invalid payload"}'));
    const harness = createHarness();
    const { deliveryId } = enqueue(harness, receiver.url);

    await harness.worker.tick();

    expect(harness.deliveries.findById(deliveryId)?.status).toBe('dead');
    expect(receiver.calls).toHaveLength(1);
  });

  it('records timeouts as retryable network failures', async () => {
    receiver = await startReceiver(() => {
      // Never respond: force the client timeout.
    });
    const harness = createHarness({ DELIVERY_TIMEOUT_MS: '150' });
    const { deliveryId } = enqueue(harness, receiver.url);

    await harness.worker.tick();

    const delivery = harness.deliveries.findById(deliveryId);
    expect(delivery?.status).toBe('pending');
    expect(delivery?.lastStatusCode).toBeNull();
    expect(delivery?.lastError).toMatch(/timed out/);
  });

  it('skips deactivated endpoints and dead-letters the delivery', async () => {
    receiver = await startReceiver(respondWith(200));
    const harness = createHarness();
    const { deliveryId, endpointId } = enqueue(harness, receiver.url);
    harness.endpoints.deactivate(endpointId);

    await harness.worker.tick();

    expect(harness.deliveries.findById(deliveryId)?.status).toBe('dead');
    expect(receiver.calls).toHaveLength(0);
  });

  it('selects only endpoints subscribed to an event type', () => {
    const harness = createHarness();
    const createdAt = new Date().toISOString();
    const catchAll = harness.endpoints.create({
      id: 'ep_catch_all',
      url: 'http://127.0.0.1:1/hook',
      secret: 'whsec_catch_all',
      eventTypes: [],
      createdAt,
    });
    const specific = harness.endpoints.create({
      id: 'ep_specific',
      url: 'http://127.0.0.1:1/hook',
      secret: 'whsec_specific',
      eventTypes: ['user.created'],
      createdAt,
    });

    const ids = (type: string) => harness.endpoints.subscribersOf(type).map((e) => e.id);
    expect(ids('user.created').sort()).toEqual([catchAll.id, specific.id].sort());
    expect(ids('invoice.paid')).toEqual([catchAll.id]);
  });

  it('requeues stale in-flight deliveries after a crashed worker', async () => {
    receiver = await startReceiver(respondWith(200));
    const harness = createHarness();
    const { deliveryId } = enqueue(harness, receiver.url);

    harness.deliveries.claim(deliveryId, new Date().toISOString());
    harness.db
      .prepare('UPDATE deliveries SET updated_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 10 * 60_000).toISOString(), deliveryId);

    const recovered = harness.deliveries.recoverStale(
      new Date(Date.now() - 60_000).toISOString(),
      new Date().toISOString(),
    );

    expect(recovered).toBe(1);
    expect(harness.deliveries.findById(deliveryId)?.status).toBe('pending');
  });

  it('cannot be claimed by two workers at once', () => {
    const harness = createHarness();
    const { deliveryId, endpointId } = enqueue(harness, 'http://127.0.0.1:1/hook');
    const at = new Date().toISOString();

    expect(harness.deliveries.claim(deliveryId, at)).not.toBeNull();
    expect(harness.deliveries.claim(deliveryId, at)).toBeNull();
    expect(harness.endpoints.findById(endpointId)?.active).toBe(true);
  });
});

describe('sender classification', () => {
  it('treats 2xx as success and 4xx as terminal except 408/425/429', () => {
    expect(isRetryableStatus(200)).toBe(false);
    expect(isRetryableStatus(204)).toBe(false);
    expect(isRetryableStatus(400)).toBe(false);
    expect(isRetryableStatus(404)).toBe(false);
    expect(isRetryableStatus(408)).toBe(true);
    expect(isRetryableStatus(425)).toBe(true);
    expect(isRetryableStatus(429)).toBe(true);
    expect(isRetryableStatus(500)).toBe(true);
    expect(isRetryableStatus(503)).toBe(true);
    expect(isRetryableStatus(null)).toBe(true);
  });

  it('does not follow redirects', async () => {
    receiver = await startReceiver((_request, _body, response) => {
      response.writeHead(302, { location: 'http://127.0.0.1:1/elsewhere' });
      response.end();
    });

    const result = await sendWebhook(
      { url: receiver.url, body: '{}', headers: {} },
      { timeoutMs: 1_000, maxResponseBytes: 512 },
    );

    expect(result.ok).toBe(false);
    expect(result.statusCode).toBe(302);
  });
});
