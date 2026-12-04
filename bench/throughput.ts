/**
 * Queue throughput benchmark.
 *
 * Measures the cost of the queue itself (claim + state transition + SQLite
 * write) with an in-memory send function, and separately the cost of accepting
 * events. Run with: npm run bench -- [deliveries]
 */
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db/database.js';
import { DeliveryWorker } from '../src/delivery/worker.js';
import { newDeliveryId, newEventId } from '../src/ids.js';
import { createLogger } from '../src/logger.js';
import { Metrics } from '../src/metrics/metrics.js';
import { DeliveryRepository } from '../src/store/deliveries.js';
import { EndpointRepository } from '../src/store/endpoints.js';
import { EventRepository } from '../src/store/events.js';

const TOTAL = Number(process.argv[2] ?? 20_000);

const config = loadConfig({
  NODE_ENV: 'test',
  DATABASE_PATH: ':memory:',
  LOG_LEVEL: 'error',
  WORKER_BATCH_SIZE: '500',
  WORKER_CONCURRENCY: '32',
});

const db = openDatabase({ path: ':memory:' });
const endpoints = new EndpointRepository(db);
const events = new EventRepository(db);
const deliveries = new DeliveryRepository(db);

const createdAt = new Date().toISOString();
const endpoint = endpoints.create({
  id: 'ep_bench',
  url: 'http://bench.local/webhook',
  secret: 'whsec_bench',
  eventTypes: [],
  createdAt,
});
const event = events.create({ id: newEventId(), type: 'bench.event', payload: { ok: true }, createdAt });

const enqueueStarted = performance.now();
deliveries.createMany(
  Array.from({ length: TOTAL }, () => ({
    id: newDeliveryId(),
    eventId: event.id,
    endpointId: endpoint.id,
    nextAttemptAt: createdAt,
    createdAt,
  })),
);
const enqueueMs = performance.now() - enqueueStarted;

let sends = 0;
const worker = new DeliveryWorker({
  config,
  endpoints,
  events,
  deliveries,
  metrics: new Metrics(),
  logger: createLogger({ level: 'error', sink: () => undefined }),
  send: async () => {
    sends += 1;
    return {
      ok: true,
      statusCode: 200,
      outcome: { statusCode: 200, latencyMs: 1, responseSnippet: null, error: null },
    };
  },
});

const drainStarted = performance.now();
let processed = 0;
for (;;) {
  const count = await worker.tick();
  processed += count;
  if (count === 0) break;
}
const drainMs = performance.now() - drainStarted;

const seconds = drainMs / 1_000;
console.log(`deliveries:      ${TOTAL.toLocaleString()}`);
console.log(`enqueue:         ${enqueueMs.toFixed(0)} ms (${(TOTAL / (enqueueMs / 1_000)).toFixed(0)}/s)`);
console.log(`claim+complete:  ${drainMs.toFixed(0)} ms (${(processed / seconds).toFixed(0)}/s)`);
console.log(`sends:           ${sends.toLocaleString()}`);
console.log(`final state:     ${JSON.stringify(deliveries.stats())}`);
