/** Composition root: wire config, storage, worker and HTTP server together. */
import { buildServer } from './api/server.js';
import { loadConfig } from './config.js';
import { openDatabase } from './db/database.js';
import { DeliveryWorker } from './delivery/worker.js';
import { createLogger, errorFields } from './logger.js';
import { Metrics } from './metrics/metrics.js';
import { DeliveryRepository } from './store/deliveries.js';
import { EndpointRepository } from './store/endpoints.js';
import { EventRepository } from './store/events.js';

const startedAt = Date.now();
const VERSION = '0.1.0';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger({
    level: config.LOG_LEVEL,
    base: { service: 'relayhooks', version: VERSION },
  });

  const db = openDatabase({ path: config.DATABASE_PATH });
  const endpoints = new EndpointRepository(db);
  const events = new EventRepository(db);
  const deliveries = new DeliveryRepository(db);
  const metrics = new Metrics();

  const worker = new DeliveryWorker({ config, logger, metrics, endpoints, events, deliveries });

  const app = buildServer({
    db,
    startedAt,
    deps: { config, logger, metrics, endpoints, events, deliveries, worker },
  });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('shutdown started', { signal });

    // Stop accepting work first, then let in-flight sends finish.
    await worker.stop();
    await app.close();
    db.close();
    logger.info('shutdown complete');
  };

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void shutdown(signal).then(
        () => process.exit(0),
        (error) => {
          logger.error('shutdown failed', errorFields(error));
          process.exit(1);
        },
      );
    });
  }

  if (config.WORKER_ENABLED) worker.start();
  else logger.warn('delivery worker disabled; deliveries will queue up');

  await app.listen({ host: config.HOST, port: config.PORT });

  logger.info('relayhooks listening', {
    host: config.HOST,
    port: config.PORT,
    database: config.DATABASE_PATH,
    workerEnabled: config.WORKER_ENABLED,
    authEnabled: Boolean(config.API_KEY),
  });
}

main().catch((error: unknown) => {
  const logger = createLogger({ level: 'error' });
  logger.error('failed to start relayhooks', errorFields(error));
  process.exit(1);
});
