import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import { createLogger } from '../src/logger.js';
import { createHarness, type Harness } from './support/harness.js';

const apps: { app: FastifyInstance; harness: Harness }[] = [];

function makeApp(overrides: Record<string, string> = {}) {
  const harness = createHarness(overrides);
  const app = buildServer({
    db: harness.db,
    deps: {
      config: harness.config,
      logger: createLogger({ level: 'error', sink: () => undefined }),
      metrics: harness.metrics,
      endpoints: harness.endpoints,
      events: harness.events,
      deliveries: harness.deliveries,
      worker: harness.worker,
    },
  });

  apps.push({ app, harness });
  return { app, harness };
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map(({ app, harness }) => app.close().then(() => harness.db.close())));
});

async function createEndpoint(
  app: FastifyInstance,
  overrides: Record<string, unknown> = {},
) {
  const response = await app.inject({
    method: 'POST',
    url: '/v1/endpoints',
    payload: { url: 'https://example.com/webhook', ...overrides },
  });
  return response;
}

describe('POST /v1/endpoints', () => {
  it('creates an endpoint and reveals the signing secret once', async () => {
    const { app } = makeApp();
    const response = await createEndpoint(app, { description: 'billing receiver' });

    expect(response.statusCode).toBe(201);
    const body = response.json();
    expect(body.endpoint).toMatchObject({
      url: 'https://example.com/webhook',
      description: 'billing receiver',
      eventTypes: [],
      active: true,
    });
    expect(body.endpoint.secret).toBeUndefined();
    expect(body.secret).toMatch(/^whsec_/);

    const list = await app.inject({ method: 'GET', url: '/v1/endpoints' });
    expect(list.statusCode).toBe(200);
    expect(list.json().count).toBe(1);
    expect(list.json().data[0].secret).toBeUndefined();
  });

  it('rejects non-HTTP URLs and credentials in the URL', async () => {
    const { app } = makeApp();

    const ftp = await createEndpoint(app, { url: 'ftp://example.com/hook' });
    expect(ftp.statusCode).toBe(400);
    expect(ftp.json().error.code).toBe('invalid_request');

    const withCredentials = await createEndpoint(app, { url: 'https://user:pass@example.com/hook' });
    expect(withCredentials.statusCode).toBe(400);

    const relative = await createEndpoint(app, { url: '/not-absolute' });
    expect(relative.statusCode).toBe(400);
    expect(relative.json().error.details[0].path).toBe('url');
  });
});

describe('endpoint management', () => {
  it('updates and deactivates an endpoint', async () => {
    const { app } = makeApp();
    const created = (await createEndpoint(app)).json();
    const id = created.endpoint.id;

    const patched = await app.inject({
      method: 'PATCH',
      url: `/v1/endpoints/${id}`,
      payload: { event_types: ['invoice.paid'], description: null },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().endpoint.eventTypes).toEqual(['invoice.paid']);

    const deleted = await app.inject({ method: 'DELETE', url: `/v1/endpoints/${id}` });
    expect(deleted.statusCode).toBe(204);

    const list = await app.inject({ method: 'GET', url: '/v1/endpoints' });
    expect(list.json().count).toBe(0);

    const withInactive = await app.inject({
      method: 'GET',
      url: '/v1/endpoints?include_inactive=true',
    });
    expect(withInactive.json().count).toBe(1);
  });

  it('returns 404 for unknown endpoints and 400 for empty patches', async () => {
    const { app } = makeApp();

    const missing = await app.inject({ method: 'GET', url: '/v1/endpoints/ep_missing' });
    expect(missing.statusCode).toBe(404);

    const created = (await createEndpoint(app)).json();
    const empty = await app.inject({
      method: 'PATCH',
      url: `/v1/endpoints/${created.endpoint.id}`,
      payload: {},
    });
    expect(empty.statusCode).toBe(400);
  });
});

describe('POST /v1/events', () => {
  it('fans out to every subscribed endpoint', async () => {
    const { app, harness } = makeApp();
    await createEndpoint(app);
    await createEndpoint(app, { event_types: ['invoice.paid'] });
    await createEndpoint(app, { event_types: ['user.created'] });

    const response = await app.inject({
      method: 'POST',
      url: '/v1/events',
      payload: { type: 'invoice.paid', data: { amount: 100 } },
    });

    expect(response.statusCode).toBe(202);
    const body = response.json();
    expect(body.deliveries).toBe(2);
    expect(body.id).toMatch(/^evt_/);

    const deliveries = await app.inject({
      method: 'GET',
      url: `/v1/deliveries?event_id=${body.id}`,
    });
    expect(deliveries.json().count).toBe(2);
    expect(deliveries.json().data.every((d: { status: string }) => d.status === 'pending')).toBe(true);

    const stats = await app.inject({ method: 'GET', url: '/v1/stats' });
    expect(stats.json().queueDepth).toBe(2);
    expect(harness.deliveries.stats().pending).toBe(2);
  });

  it('accepts an event with no subscribers', async () => {
    const { app } = makeApp();
    const response = await app.inject({
      method: 'POST',
      url: '/v1/events',
      payload: { type: 'nobody.listens' },
    });
    expect(response.statusCode).toBe(202);
    expect(response.json().deliveries).toBe(0);
  });

  it('validates the event type and body', async () => {
    const { app } = makeApp();

    const badType = await app.inject({
      method: 'POST',
      url: '/v1/events',
      payload: { type: 'not valid!' },
    });
    expect(badType.statusCode).toBe(400);

    const malformed = await app.inject({
      method: 'POST',
      url: '/v1/events',
      headers: { 'content-type': 'application/json' },
      payload: '{"type":',
    });
    expect(malformed.statusCode).toBe(400);
  });
});

describe('delivery inspection and retry', () => {
  it('lists deliveries and reports dead letters', async () => {
    const { app } = makeApp();
    await createEndpoint(app);
    const event = (
      await app.inject({ method: 'POST', url: '/v1/events', payload: { type: 'invoice.paid' } })
    ).json();

    const [delivery] = (
      await app.inject({ method: 'GET', url: `/v1/deliveries?event_id=${event.id}` })
    ).json().data;

    const one = await app.inject({ method: 'GET', url: `/v1/deliveries/${delivery.id}` });
    expect(one.statusCode).toBe(200);
    expect(one.json().delivery.id).toBe(delivery.id);

    const missing = await app.inject({ method: 'GET', url: '/v1/deliveries/dlv_missing' });
    expect(missing.statusCode).toBe(404);
  });

  it('requeues a finished delivery but refuses one already in flight', async () => {
    const { app, harness } = makeApp();
    await createEndpoint(app);
    const event = (
      await app.inject({ method: 'POST', url: '/v1/events', payload: { type: 'invoice.paid' } })
    ).json();

    const [delivery] = (
      await app.inject({ method: 'GET', url: `/v1/deliveries?event_id=${event.id}` })
    ).json().data;

    const inFlight = await app.inject({
      method: 'POST',
      url: `/v1/deliveries/${delivery.id}/retry`,
    });
    expect(inFlight.statusCode).toBe(409);

    harness.deliveries.markDead(
      delivery.id,
      { statusCode: 500, latencyMs: 10, responseSnippet: 'boom', error: 'gave up' },
      new Date().toISOString(),
    );

    const retried = await app.inject({
      method: 'POST',
      url: `/v1/deliveries/${delivery.id}/retry`,
    });
    expect(retried.statusCode).toBe(200);
    expect(retried.json().delivery).toMatchObject({ status: 'pending', attempts: 0 });
  });
});

describe('system endpoints', () => {
  it('serves health, readiness and Prometheus metrics', async () => {
    const { app } = makeApp();

    expect((await app.inject({ method: 'GET', url: '/healthz' })).json()).toEqual({ status: 'ok' });

    const ready = await app.inject({ method: 'GET', url: '/readyz' });
    expect(ready.json()).toMatchObject({ status: 'ready', schemaVersion: 1 });

    const metrics = await app.inject({ method: 'GET', url: '/metrics' });
    expect(metrics.statusCode).toBe(200);
    expect(metrics.headers['content-type']).toContain('text/plain');
    expect(metrics.body).toContain('relayhooks_queue_depth');
  });

  it('returns a JSON 404 for unknown routes', async () => {
    const { app } = makeApp();
    const response = await app.inject({ method: 'GET', url: '/v1/nope' });
    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe('not_found');
  });
});

describe('authentication', () => {
  const API_KEY = 'test_api_key_0123456789';

  it('requires a bearer token on /v1 when API_KEY is set', async () => {
    const { app } = makeApp({ API_KEY });

    const rejected = await app.inject({ method: 'GET', url: '/v1/endpoints' });
    expect(rejected.statusCode).toBe(401);
    expect(rejected.headers['www-authenticate']).toBe('Bearer');

    const wrong = await app.inject({
      method: 'GET',
      url: '/v1/endpoints',
      headers: { authorization: 'Bearer nope' },
    });
    expect(wrong.statusCode).toBe(401);

    const accepted = await app.inject({
      method: 'GET',
      url: '/v1/endpoints',
      headers: { authorization: `Bearer ${API_KEY}` },
    });
    expect(accepted.statusCode).toBe(200);
  });

  it('leaves health and metrics open', async () => {
    const { app } = makeApp({ API_KEY });
    expect((await app.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/metrics' })).statusCode).toBe(200);
  });
});
