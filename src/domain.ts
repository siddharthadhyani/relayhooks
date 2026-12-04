/**
 * Domain model for relayhooks.
 *
 * Timestamps are ISO-8601 strings in UTC: they sort lexicographically, which is
 * exactly what the SQLite index on `deliveries.next_attempt_at` relies on.
 */

export type DeliveryStatus = 'pending' | 'delivering' | 'succeeded' | 'failed' | 'dead';

export interface Endpoint {
  id: string;
  url: string;
  description: string | null;
  /** HMAC-SHA256 key used to sign payloads. Never returned by list endpoints. */
  secret: string;
  /** Event types this endpoint subscribes to. Empty means "everything". */
  eventTypes: string[];
  active: boolean;
  createdAt: string;
}

export interface EventRecord {
  id: string;
  type: string;
  payload: unknown;
  createdAt: string;
}

export interface Delivery {
  id: string;
  eventId: string;
  endpointId: string;
  status: DeliveryStatus;
  attempts: number;
  nextAttemptAt: string;
  lastStatusCode: number | null;
  lastError: string | null;
  /** Truncated response body from the receiver, useful when debugging. */
  responseSnippet: string | null;
  latencyMs: number | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

/** A delivery joined with the event and endpoint needed to make the request. */
export interface DeliveryJob {
  delivery: Delivery;
  event: EventRecord;
  endpoint: Endpoint;
}

export interface DeliveryStats {
  pending: number;
  delivering: number;
  succeeded: number;
  failed: number;
  dead: number;
}

export const DELIVERY_STATUSES: readonly DeliveryStatus[] = [
  'pending',
  'delivering',
  'succeeded',
  'failed',
  'dead',
];
