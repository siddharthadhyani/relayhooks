/**
 * Delivery worker.
 *
 * One loop, bounded concurrency, no in-memory queue: every tick asks SQLite for
 * due rows, claims them, and records the outcome. That makes restarts safe and
 * the failure semantics easy to state:
 *
 *   success            -> succeeded
 *   2xx? no, retryable -> pending with backoff, until MAX_ATTEMPTS
 *   4xx (not 408/429)  -> dead immediately: the receiver will never accept it
 *   attempts exhausted -> dead
 */
import { backoffDelay } from '../core/backoff.js';
import { signPayload, SIGNATURE_HEADER, TIMESTAMP_HEADER } from '../core/signature.js';
import type { Config } from '../config.js';
import type { Delivery } from '../domain.js';
import type { Logger } from '../logger.js';
import { METRICS, type Metrics } from '../metrics/metrics.js';
import type { EndpointRepository } from '../store/endpoints.js';
import type { DeliveryRepository } from '../store/deliveries.js';
import type { EventRepository } from '../store/events.js';
import { isRetryableStatus, sendWebhook, type SendResult } from './sender.js';

export interface WorkerDependencies {
  endpoints: EndpointRepository;
  events: EventRepository;
  deliveries: DeliveryRepository;
  logger: Logger;
  config: Config;
  metrics?: Metrics;
  send?: typeof sendWebhook;
  now?: () => number;
}

const EVENT_HEADER = 'x-relay-event-type';
const EVENT_ID_HEADER = 'x-relay-event-id';
const DELIVERY_ID_HEADER = 'x-relay-delivery-id';
const ATTEMPT_HEADER = 'x-relay-attempt';

export class DeliveryWorker {
  private readonly now: () => number;
  private readonly send: typeof sendWebhook;
  private stopped = true;
  private loop: Promise<void> | null = null;
  private wake: (() => void) | null = null;
  private lastRecoveryAt = 0;

  constructor(private readonly deps: WorkerDependencies) {
    this.now = deps.now ?? (() => Date.now());
    this.send = deps.send ?? sendWebhook;
  }

  /** Start the polling loop. Idempotent. */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.loop = this.run();
  }

  /** Stop polling and wait for in-flight sends to settle. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.wake?.();
    await this.loop;
    this.loop = null;
  }

  private async run(): Promise<void> {
    this.deps.logger.info('delivery worker started', {
      pollIntervalMs: this.deps.config.WORKER_POLL_INTERVAL_MS,
      concurrency: this.deps.config.WORKER_CONCURRENCY,
    });

    while (!this.stopped) {
      try {
        await this.tick();
      } catch (error) {
        this.deps.logger.error('delivery tick failed', { error: String(error) });
      }

      if (this.stopped) break;

      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.wake = null;
          resolve();
        }, this.deps.config.WORKER_POLL_INTERVAL_MS);

        this.wake = () => {
          clearTimeout(timer);
          this.wake = null;
          resolve();
        };
      });
    }

    this.deps.logger.info('delivery worker stopped');
  }

  /** Process a single batch. Public so tests and operators can drive it. */
  async tick(): Promise<number> {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    this.recoverStale(nowMs, nowIso);

    const due = this.deps.deliveries.listDue(nowIso, this.deps.config.WORKER_BATCH_SIZE);
    if (due.length === 0) return 0;

    const concurrency = this.deps.config.WORKER_CONCURRENCY;
    let processed = 0;

    for (let offset = 0; offset < due.length; offset += concurrency) {
      const slice = due.slice(offset, offset + concurrency);
      const results = await Promise.allSettled(slice.map((delivery) => this.deliver(delivery)));
      processed += results.filter((result) => result.status === 'fulfilled').length;
    }

    return processed;
  }

  private recoverStale(nowMs: number, nowIso: string): void {
    const interval = Math.max(this.deps.config.WORKER_LEASE_MS, 1_000);
    if (nowMs - this.lastRecoveryAt < interval) return;
    this.lastRecoveryAt = nowMs;

    const cutoff = new Date(nowMs - this.deps.config.WORKER_LEASE_MS).toISOString();
    const recovered = this.deps.deliveries.recoverStale(cutoff, nowIso);
    if (recovered > 0) {
      this.deps.logger.warn('recovered deliveries with expired leases', { count: recovered });
    }
  }

  private async deliver(candidate: Delivery): Promise<void> {
    const startedAt = new Date(this.now()).toISOString();
    const delivery = this.deps.deliveries.claim(candidate.id, startedAt);
    if (!delivery) return; // Another worker owns it.

    const event = this.deps.events.findById(delivery.eventId);
    const endpoint = this.deps.endpoints.findById(delivery.endpointId);

    if (!event || !endpoint || !endpoint.active) {
      this.finishDead(delivery, {
        statusCode: null,
        latencyMs: null,
        responseSnippet: null,
        error: !endpoint ? 'endpoint no longer exists' : !event ? 'event no longer exists' : 'endpoint is deactivated',
      });
      return;
    }

    const timestamp = Math.floor(this.now() / 1000);
    const body = JSON.stringify({
      id: event.id,
      type: event.type,
      createdAt: event.createdAt,
      attempt: delivery.attempts,
      data: event.payload,
    });

    const result = await this.send(
      {
        url: endpoint.url,
        body,
        headers: {
          [EVENT_HEADER]: event.type,
          [EVENT_ID_HEADER]: event.id,
          [DELIVERY_ID_HEADER]: delivery.id,
          [ATTEMPT_HEADER]: String(delivery.attempts),
          [TIMESTAMP_HEADER]: String(timestamp),
          [SIGNATURE_HEADER]: signPayload(endpoint.secret, timestamp, body),
        },
      },
      {
        timeoutMs: this.deps.config.DELIVERY_TIMEOUT_MS,
        maxResponseBytes: this.deps.config.DELIVERY_MAX_RESPONSE_BYTES,
      },
    );

    this.recordAttempt(result);

    if (result.ok) {
      this.deps.deliveries.markSucceeded(delivery.id, result.outcome, new Date(this.now()).toISOString());
      return;
    }

    const retryable = isRetryableStatus(result.statusCode);
    const exhausted = delivery.attempts >= this.deps.config.MAX_ATTEMPTS;

    if (!retryable || exhausted) {
      this.finishDead(
        delivery,
        exhausted && retryable
          ? { ...result.outcome, error: `gave up after ${delivery.attempts} attempts: ${result.outcome.error ?? 'unknown error'}` }
          : result.outcome,
      );
      return;
    }

    const nowMs = this.now();
    const nextAt = new Date(
      nowMs +
        backoffDelay(delivery.attempts, {
          baseMs: this.deps.config.BACKOFF_BASE_MS,
          maxMs: this.deps.config.BACKOFF_MAX_MS,
        }),
    ).toISOString();

    this.deps.deliveries.markPending(delivery.id, result.outcome, nextAt, new Date(nowMs).toISOString());

    this.deps.logger.warn('delivery failed, retry scheduled', {
      deliveryId: delivery.id,
      endpointId: endpoint.id,
      attempt: delivery.attempts,
      statusCode: result.statusCode,
      nextAttemptAt: nextAt,
    });
  }

  private finishDead(delivery: Delivery, outcome: SendResult['outcome']): void {
    const at = new Date(this.now()).toISOString();
    this.deps.deliveries.markDead(delivery.id, outcome, at);
    this.deps.metrics?.inc(METRICS.deadLetters, 'Deliveries moved to the dead-letter queue', {
      reason: outcome.statusCode === null ? 'network' : String(outcome.statusCode),
    });
    this.deps.logger.error('delivery dead-lettered', {
      deliveryId: delivery.id,
      endpointId: delivery.endpointId,
      attempts: delivery.attempts,
      statusCode: outcome.statusCode,
      error: outcome.error,
    });
  }

  private recordAttempt(result: SendResult): void {
    if (!this.deps.metrics) return;
    const outcome = result.ok ? 'succeeded' : isRetryableStatus(result.statusCode) ? 'retryable' : 'rejected';
    this.deps.metrics.inc(METRICS.attempts, 'Webhook delivery attempts by outcome', { outcome });
    if (result.outcome.latencyMs !== null) {
      this.deps.metrics.observe(
        METRICS.attemptDuration,
        'Webhook delivery attempt duration in milliseconds',
        result.outcome.latencyMs,
        { outcome },
      );
    }
  }
}
