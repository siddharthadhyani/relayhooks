/** Test harness: an in-memory database wired to a real HTTP receiver. */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadConfig, type Config } from '../../src/config.js';
import { openDatabase, type Database } from '../../src/db/database.js';
import { DeliveryWorker } from '../../src/delivery/worker.js';
import { newDeliveryId, newEndpointId, newEventId, newSecret } from '../../src/ids.js';
import { createLogger } from '../../src/logger.js';
import { Metrics } from '../../src/metrics/metrics.js';
import { DeliveryRepository } from '../../src/store/deliveries.js';
import { EndpointRepository } from '../../src/store/endpoints.js';
import { EventRepository } from '../../src/store/events.js';

export interface ReceiverCall {
  headers: IncomingMessage['headers'];
  body: string;
}

export type ReceiverHandler = (
  request: IncomingMessage,
  body: string,
  response: ServerResponse,
) => void;

export interface Receiver {
  url: string;
  calls: ReceiverCall[];
  close(): Promise<void>;
}

export async function startReceiver(handler: ReceiverHandler): Promise<Receiver> {
  const calls: ReceiverCall[] = [];

  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      calls.push({ headers: request.headers, body });
      handler(request, body, response);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}/webhook`,
    calls,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export function respondWith(status: number, body = ''): ReceiverHandler {
  return (_request, _body, response) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(body);
  };
}

export interface Harness {
  config: Config;
  db: Database;
  endpoints: EndpointRepository;
  events: EventRepository;
  deliveries: DeliveryRepository;
  worker: DeliveryWorker;
  metrics: Metrics;
  now: () => number;
}

export function createHarness(overrides: Record<string, string> = {}): Harness {
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_PATH: ':memory:',
    LOG_LEVEL: 'error',
    WORKER_POLL_INTERVAL_MS: '10',
    ...overrides,
  });

  const db = openDatabase({ path: ':memory:' });
  const endpoints = new EndpointRepository(db);
  const events = new EventRepository(db);
  const deliveries = new DeliveryRepository(db);
  const metrics = new Metrics();
  const now = () => Date.now();

  const worker = new DeliveryWorker({
    config,
    endpoints,
    events,
    deliveries,
    metrics,
    now,
    logger: createLogger({ level: 'error', sink: () => undefined }),
  });

  return { config, db, endpoints, events, deliveries, worker, metrics, now };
}

export interface Enqueued {
  endpointId: string;
  eventId: string;
  deliveryId: string;
  secret: string;
}

export function enqueue(
  harness: Harness,
  url: string,
  options: {
    type?: string;
    payload?: unknown;
    eventTypes?: string[];
    secret?: string;
    createdAt?: string;
  } = {},
): Enqueued {
  const createdAt = options.createdAt ?? new Date(harness.now()).toISOString();
  const secret = options.secret ?? newSecret();

  const endpoint = harness.endpoints.create({
    id: newEndpointId(),
    url,
    secret,
    eventTypes: options.eventTypes ?? [],
    createdAt,
  });

  const event = harness.events.create({
    id: newEventId(),
    type: options.type ?? 'invoice.paid',
    payload: options.payload ?? { amount: 4_200, currency: 'USD' },
    createdAt,
  });

  const deliveryId = newDeliveryId();
  harness.deliveries.createMany([
    { id: deliveryId, eventId: event.id, endpointId: endpoint.id, nextAttemptAt: createdAt, createdAt },
  ]);

  return { endpointId: endpoint.id, eventId: event.id, deliveryId, secret };
}
