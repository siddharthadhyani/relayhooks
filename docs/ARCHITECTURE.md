# Architecture

relayhooks is a webhook delivery service: producers `POST /v1/events`, and the
service delivers a signed HTTP request to every subscribed endpoint, retrying
transient failures and dead-lettering permanent ones.

The design goal is **at-least-once delivery with no lost work across restarts**,
without running a separate message broker. SQLite is the queue.

```
producer ──POST /v1/events──▶ API
                               │  fan-out (one row per subscriber)
                               ▼
                       ┌───────────────┐
                       │  deliveries   │  status, attempts, next_attempt_at
                       └───────┬───────┘
                               │ claim (UPDATE ... WHERE status='pending')
                               ▼
                          delivery worker ──signed POST──▶ receiver
                               │
                    success ◀──┴──▶ retry (backoff) ──▶ dead letter
```

## Delivery lifecycle

```
           enqueue
             │
             ▼
        ┌─────────┐  claim   ┌────────────┐  2xx   ┌───────────┐
        │ pending │─────────▶│ delivering │───────▶│ succeeded │
        └─────────┘          └────────────┘        └───────────┘
             ▲                     │
             │   retryable failure │
             │   (attempts < max)  ▼
             └──────────────── failed attempt
                                   │
                          attempts ≥ max, or 4xx
                                   ▼
                              ┌────────┐
                              │  dead  │──POST /v1/deliveries/:id/retry──▶ pending
                              └────────┘
```

`delivering` also acts as a **lease**. If a worker crashes after claiming a row,
the row would otherwise stay in flight forever. Each tick, the worker requeues
deliveries whose `updated_at` is older than `WORKER_LEASE_MS`.

## Why these choices

### Durable rows instead of an in-memory queue

An `events` row plus one `deliveries` row per subscriber is committed before the
API returns `202`. A crash cannot lose accepted work. Redis or SQS would work
too, but they would add an operational dependency and still need a store for
delivery state — the queue and the state are the same rows here.

### Claim by update

```sql
UPDATE deliveries
   SET status = 'delivering', attempts = attempts + 1, updated_at = ?
 WHERE id = ? AND status = 'pending';
```

Exactly one worker sees `changes = 1`. This is the same optimistic-concurrency
trick as `SELECT ... FOR UPDATE SKIP LOCKED` in Postgres, and it means multiple
processes can share the database safely.

### Retry scheduling with full jitter

`delay = random(0, min(cap, base * 2^attempt))`, floored at a quarter of the
ceiling. When a receiver goes down, all in-flight deliveries fail together; full
jitter spreads the retry wave instead of re-creating the thundering herd that
caused the failure. 4xx responses other than 408/425/429 are terminal because
retrying a rejected payload just wastes the retry budget.

### Signature over `timestamp.body`

Signing only the body allows an attacker who captures one request to replay it
later. Signing `timestamp.body` and rejecting timestamps outside a tolerance
window closes that hole; the receiver must also persist delivery IDs if it needs
strict idempotency.

### Fan-out at accept time

Subscription changes do not retroactively rewrite history: an endpoint added
after an event was accepted does not receive that event. This is what most
producers expect, and it keeps delivery rows immutable.

## Scaling notes

The current layout is a single process plus SQLite in WAL mode, which is a good
fit for small and mid-sized workloads and keeps the project dependency-light.
The write path is the limit; the claim query is indexed and short.

To scale out without changing the domain model:

1. Swap SQLite for Postgres and keep the same repository interfaces. The claim
   query becomes `FOR UPDATE SKIP LOCKED`.
2. Run API instances and worker instances from the same image with
   `WORKER_ENABLED=false` on the API side.
3. Move delivery state and event storage to separate tables/tiers once the
   events table outgrows a single node.
4. Add per-endpoint circuit breaking so a persistently failing receiver does not
   consume the whole retry budget.

## Failure modes

| Failure | Behaviour |
| --- | --- |
| Receiver returns 5xx | Retried with jittered backoff |
| Receiver returns 4xx | Dead-lettered immediately (except 408/425/429) |
| Receiver times out | Treated as a retryable network failure |
| Receiver redirects | Not followed; recorded as a failed attempt |
| Process crashes mid-send | Lease expires, delivery is requeued and retried |
| Database is locked | `busy_timeout` waits up to 5s before failing the tick |
| Worker is disabled | Deliveries queue durably and drain when a worker starts |

## Observability

- `GET /metrics` — Prometheus text format: attempt outcomes, attempt latency
  histogram, accepted events, enqueued deliveries, dead letters, queue depth.
- `GET /readyz` — process is up **and** the schema migration has been applied.
- `GET /healthz` — liveness only, no dependencies.
- Structured JSON logs with request IDs and delivery IDs on every state change.
