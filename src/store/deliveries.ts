/**
 * The delivery queue.
 *
 * A delivery is a durable row, not an in-memory message: a crash between
 * enqueue and send loses nothing. Workers durably claim work by flipping the
 * status to `delivering` and incrementing the attempt counter in one statement,
 * so two workers can never send the same delivery concurrently.
 */
import type { Database } from '../db/database.js';
import type { Delivery, DeliveryStats, DeliveryStatus } from '../domain.js';

interface DeliveryRow {
  id: string;
  event_id: string;
  endpoint_id: string;
  status: DeliveryStatus;
  attempts: number;
  next_attempt_at: string;
  last_status_code: number | null;
  last_error: string | null;
  response_snippet: string | null;
  latency_ms: number | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

function toDelivery(row: DeliveryRow): Delivery {
  return {
    id: row.id,
    eventId: row.event_id,
    endpointId: row.endpoint_id,
    status: row.status,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    lastStatusCode: row.last_status_code,
    lastError: row.last_error,
    responseSnippet: row.response_snippet,
    latencyMs: row.latency_ms,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}

export interface NewDelivery {
  id: string;
  eventId: string;
  endpointId: string;
  nextAttemptAt: string;
  createdAt: string;
}

export interface ListDeliveriesFilter {
  status?: DeliveryStatus;
  endpointId?: string;
  eventId?: string;
  limit?: number;
}

export interface AttemptOutcome {
  statusCode: number | null;
  latencyMs: number | null;
  responseSnippet: string | null;
  error: string | null;
}

export class DeliveryRepository {
  constructor(private readonly db: Database) {}

  createMany(deliveries: NewDelivery[]): void {
    if (deliveries.length === 0) return;

    const statement = this.db.prepare(
      `INSERT INTO deliveries
         (id, event_id, endpoint_id, status, attempts, next_attempt_at, created_at, updated_at)
       VALUES (?, ?, ?, 'pending', 0, ?, ?, ?)`,
    );

    this.db.exec('BEGIN');
    try {
      for (const delivery of deliveries) {
        statement.run(
          delivery.id,
          delivery.eventId,
          delivery.endpointId,
          delivery.nextAttemptAt,
          delivery.createdAt,
          delivery.createdAt,
        );
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Oldest due deliveries first; `limit` bounds a single worker tick. */
  listDue(nowIso: string, limit: number): Delivery[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM deliveries
          WHERE status = 'pending' AND next_attempt_at <= ?
          ORDER BY next_attempt_at ASC
          LIMIT ?`,
      )
      .all(nowIso, limit) as unknown as DeliveryRow[];
    return rows.map(toDelivery);
  }

  /**
   * Atomically take ownership of a delivery. Returns false when another worker
   * won the race or the delivery is no longer pending.
   */
  claim(id: string, nowIso: string): Delivery | null {
    const result = this.db
      .prepare(
        `UPDATE deliveries
            SET status = 'delivering',
                attempts = attempts + 1,
                updated_at = ?
          WHERE id = ? AND status = 'pending'`,
      )
      .run(nowIso, id);

    return Number(result.changes) === 1 ? this.findById(id) : null;
  }

  markSucceeded(id: string, outcome: AttemptOutcome, at: string): void {
    this.db
      .prepare(
        `UPDATE deliveries
            SET status = 'succeeded', last_status_code = ?, last_error = NULL,
                response_snippet = ?, latency_ms = ?, updated_at = ?, completed_at = ?
          WHERE id = ?`,
      )
      .run(outcome.statusCode, outcome.responseSnippet, outcome.latencyMs, at, at, id);
  }

  /** Reschedule a failed attempt, recording what the receiver said. */
  markPending(
    id: string,
    outcome: AttemptOutcome,
    nextAttemptAt: string,
    at: string,
  ): void {
    this.db
      .prepare(
        `UPDATE deliveries
            SET status = 'pending', last_status_code = ?, last_error = ?,
                response_snippet = ?, latency_ms = ?, next_attempt_at = ?,
                updated_at = ?, completed_at = NULL
          WHERE id = ?`,
      )
      .run(
        outcome.statusCode,
        outcome.error,
        outcome.responseSnippet,
        outcome.latencyMs,
        nextAttemptAt,
        at,
        id,
      );
  }

  markDead(id: string, outcome: AttemptOutcome, at: string): void {
    this.db
      .prepare(
        `UPDATE deliveries
            SET status = 'dead', last_status_code = ?, last_error = ?,
                response_snippet = ?, latency_ms = ?, updated_at = ?, completed_at = ?
          WHERE id = ?`,
      )
      .run(outcome.statusCode, outcome.error, outcome.responseSnippet, outcome.latencyMs, at, at, id);
  }

  findById(id: string): Delivery | null {
    const row = this.db.prepare('SELECT * FROM deliveries WHERE id = ?').get(id) as
      | DeliveryRow
      | undefined;
    return row ? toDelivery(row) : null;
  }

  list(filter: ListDeliveriesFilter = {}): Delivery[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (filter.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter.endpointId) {
      clauses.push('endpoint_id = ?');
      params.push(filter.endpointId);
    }
    if (filter.eventId) {
      clauses.push('event_id = ?');
      params.push(filter.eventId);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 500);

    const rows = this.db
      .prepare(`SELECT * FROM deliveries ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params, limit) as unknown as DeliveryRow[];
    return rows.map(toDelivery);
  }

  stats(): DeliveryStats {
    const rows = this.db
      .prepare('SELECT status, COUNT(*) AS count FROM deliveries GROUP BY status')
      .all() as unknown as { status: DeliveryStatus; count: number }[];

    const stats: DeliveryStats = {
      pending: 0,
      delivering: 0,
      succeeded: 0,
      failed: 0,
      dead: 0,
    };
    for (const row of rows) stats[row.status] = Number(row.count);
    return stats;
  }

  /**
   * Put a dead letter (or any finished delivery) back on the queue. Attempts
   * are reset so an operator gets a fresh retry budget after fixing a receiver.
   */
  requeue(id: string, nowIso: string): Delivery | null {
    const result = this.db
      .prepare(
        `UPDATE deliveries
            SET status = 'pending', attempts = 0, next_attempt_at = ?,
                updated_at = ?, completed_at = NULL, last_error = NULL
          WHERE id = ? AND status IN ('dead', 'failed', 'succeeded')`,
      )
      .run(nowIso, nowIso, id);
    return Number(result.changes) === 1 ? this.findById(id) : null;
  }

  /**
   * Recover deliveries whose worker died mid-flight. Any attempt that is still
   * `delivering` past the lease is returned to the queue.
   */
  recoverStale(leaseCutoffIso: string, nowIso: string): number {
    const result = this.db
      .prepare(
        `UPDATE deliveries
            SET status = 'pending', next_attempt_at = ?, updated_at = ?,
                last_error = COALESCE(last_error, 'worker lease expired')
          WHERE status = 'delivering' AND updated_at < ?`,
      )
      .run(nowIso, nowIso, leaseCutoffIso);
    return Number(result.changes);
  }
}
