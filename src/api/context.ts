import type { Config } from '../config.js';
import type { DeliveryWorker } from '../delivery/worker.js';
import type { Logger } from '../logger.js';
import type { Metrics } from '../metrics/metrics.js';
import type { DeliveryRepository } from '../store/deliveries.js';
import type { EndpointRepository } from '../store/endpoints.js';
import type { EventRepository } from '../store/events.js';

/** Everything the HTTP layer needs, injected so tests can swap any piece. */
export interface ServerDependencies {
  config: Config;
  logger: Logger;
  metrics: Metrics;
  endpoints: EndpointRepository;
  events: EventRepository;
  deliveries: DeliveryRepository;
  worker: DeliveryWorker;
}
