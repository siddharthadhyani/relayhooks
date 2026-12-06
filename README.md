# relayhooks

**Reliable webhook delivery infrastructure.** Post an event once, and relayhooks
delivers a signed HTTP request to every subscribed receiver — retrying
transient failures with jittered backoff and dead-lettering the permanent ones.

[![CI](https://github.com/siddharthadhyani/relayhooks/actions/workflows/ci.yml/badge.svg)](https://github.com/siddharthadhyani/relayhooks/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node 24+](https://img.shields.io/badge/node-%E2%89%A524-339933.svg)](package.json)

```
POST /v1/events ──▶ durable outbox ──▶ worker ──▶ signed POST ──▶ receiver
                                         │
                          retry with backoff │ dead-letter queue
```

## What this is

Sending a webhook is easy. Sending it **reliably** is not: receivers go down,
responses time out, processes restart mid-request, and a retry storm can take
out the receiver that just came back. relayhooks is a small service that solves
those problems end to end:

- **Durable outbox** — an event and one delivery row per subscriber are committed
  before the API returns `202`. A crash loses nothing.
- **Atomic claims** — workers take work with
  `UPDATE ... WHERE status = 'pending'`, so multiple processes can never send the
  same delivery twice concurrently.
- **Signed payloads** — every request is HMAC-SHA256 signed over
  `timestamp.body`, with a replay window (`docs/SECURITY.md`).
- **Full-jitter backoff** — retries spread out instead of stampeding a receiver
  that just recovered. Permanent 4xx responses are not retried.
- **Dead-letter queue** — exhausted deliveries are inspectable and can be
  requeued with one API call after the receiver is fixed.
- **Crash recovery** — deliveries abandoned by a dead worker are re-queued when
  their lease expires.
- **Observability** — Prometheus metrics, readiness that checks the schema, and
  structured logs carrying request and delivery IDs.
- **No broker to operate** — SQLite in WAL mode is the queue.

## Quick start

```bash
git clone https://github.com/siddharthadhyani/relayhooks.git
cd relayhooks
npm ci
npm run dev          # http://localhost:8080
```

Or with Docker:

```bash
docker compose up --build
```

### See a delivery in 60 seconds

Start the example receiver in one terminal (it verifies the signature):

```bash
WEBHOOK_SECRET=whsec_placeholder node examples/receiver.mjs
```

Register a receiver and send an event:

```bash
curl -X POST localhost:8080/v1/endpoints \
  -H 'content-type: application/json' \
  -d '{"url":"http://127.0.0.1:4000/hook"}'

# use the `secret` returned above when starting the receiver, then:
curl -X POST localhost:8080/v1/events \
  -H 'content-type: application/json' \
  -d '{"type":"invoice.paid","data":{"amount":4200}}'

curl 'localhost:8080/v1/deliveries?status=succeeded'
```

The receiver prints the event and returns `200`; the delivery row records the
status code, latency and a response snippet.

## How it works

1. `POST /v1/events` validates the event, stores it, resolves subscribers and
   inserts one `pending` delivery per subscriber — in a single request.
2. The worker polls for due rows, then claims each one atomically. Claiming sets
   `delivering` and increments `attempts`.
3. A signed `POST` goes to the receiver with a hard timeout and a bounded
   response read.
4. `2xx` → `succeeded`. Retryable failure → `pending` with a jittered
   `next_attempt_at`. Non-retryable 4xx or exhausted attempts → `dead`.
5. Rows stuck in `delivering` past `WORKER_LEASE_MS` are requeued, so a crashed
   worker costs one lease interval, not a lost delivery.

Deeper design notes and the state machine are in
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## Verifying a webhook

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

const expected = `v1=${createHmac('sha256', process.env.WEBHOOK_SECRET)
  .update(`${req.headers['x-relay-timestamp']}.${rawBody}`)
  .digest('hex')}`;

const received = req.headers['x-relay-signature'];
const ok = received.length === expected.length
  && timingSafeEqual(Buffer.from(received), Buffer.from(expected));
```

Sign the **raw** body, not re-serialized JSON, and reject timestamps outside
your tolerance. Working implementation: [`examples/receiver.mjs`](examples/receiver.mjs).

## API

| Method | Route | Purpose |
| --- | --- | --- |
| `POST` | `/v1/endpoints` | Register a receiver; returns its secret once |
| `GET` | `/v1/endpoints` | List receivers |
| `PATCH` | `/v1/endpoints/:id` | Update URL, subscriptions or active flag |
| `DELETE` | `/v1/endpoints/:id` | Deactivate a receiver |
| `POST` | `/v1/events` | Accept an event and fan out deliveries |
| `GET` | `/v1/events/:id` | Event plus its deliveries |
| `GET` | `/v1/deliveries` | Filter by status, endpoint or event |
| `POST` | `/v1/deliveries/:id/retry` | Requeue a dead letter |
| `GET` | `/v1/stats` | Queue depth and dead-letter count |
| `GET` | `/healthz`, `/readyz`, `/metrics` | Probes and Prometheus metrics |

Full request/response reference: [`docs/API.md`](docs/API.md).

## Configuration

All configuration is environment based and validated at startup; see
[`.env.example`](.env.example).

| Variable | Default | Notes |
| --- | --- | --- |
| `PORT` / `HOST` | `8080` / `0.0.0.0` | HTTP listener |
| `DATABASE_PATH` | `./data/relayhooks.db` | SQLite file |
| `API_KEY` | unset | Enables bearer auth on `/v1` |
| `WORKER_ENABLED` | `true` | Set `false` on API-only replicas |
| `WORKER_CONCURRENCY` | `8` | Parallel sends per tick |
| `WORKER_POLL_INTERVAL_MS` | `250` | Idle poll interval |
| `WORKER_LEASE_MS` | `60000` | Crash-recovery threshold |
| `DELIVERY_TIMEOUT_MS` | `10000` | Hard per-request timeout |
| `MAX_ATTEMPTS` | `8` | Attempts before dead-lettering |
| `BACKOFF_BASE_MS` / `BACKOFF_MAX_MS` | `1000` / `3600000` | Retry envelope |
| `MAX_EVENT_BYTES` | `262144` | Event payload limit |

## Tests and benchmarks

```bash
npm test         # 39 tests: signing, backoff, worker, API
npm run bench    # queue throughput, no network
```

The suite includes an integration harness that runs a **real HTTP receiver**
against the worker, covering signed delivery, retry scheduling, dead-lettering,
timeouts, deactivation and lease recovery.

Measured on an Apple M-series laptop, Node 26, in-memory SQLite
(`npm run bench -- 20000`):

| Operation | Throughput |
| --- | --- |
| Enqueue deliveries | ~274,000 rows/s |
| Claim + complete deliveries | ~21,700 deliveries/s |

These numbers measure the queue hot path with a stubbed sender, not network
throughput; real delivery rate is bounded by receiver latency.

## Project layout

```
src/
  core/       signing and backoff (pure, no I/O)
  db/         connection, PRAGMAs, migrations
  store/      repositories: endpoints, events, deliveries
  delivery/   HTTP sender and the worker loop
  api/        Fastify server, routes, validation, serializers
  metrics/    Prometheus registry
test/         unit, worker and API tests
bench/        throughput benchmark
docs/         architecture, API reference, security
examples/     signature-verifying receiver
```

## Design decisions and trade-offs

- **SQLite as the queue.** Removes a moving part, keeps the project runnable
  with `npm ci && npm run dev`, and still gives transactional durability. The
  repository interfaces are the seam for swapping in Postgres `SKIP LOCKED`
  when writes become the bottleneck.
- **At-least-once, not exactly-once.** Exactly-once delivery to an external
  system is not achievable without receiver cooperation; stable delivery IDs
  make idempotency the receiver's cheap choice.
- **Full jitter over fixed backoff.** A fixed schedule re-synchronises failures;
  jitter turns a retry wave into a ramp.
- **No dependency injection framework.** One composition root in `index.ts`
  keeps the wiring readable and the tests able to swap any repository.

## Known limitations

- Single-writer SQLite; horizontal scale-out means Postgres (see architecture
  notes).
- No per-endpoint rate limiting or circuit breaker yet.
- Delivery attempts are sequential per delivery; ordering across deliveries is
  not guaranteed.
- Metrics are per-process; aggregate them at the scrapers.

## License

MIT © Siddharth Adhyani
Commit number 1 - automated addition
Commit number 2 - automated addition
Commit number 3 - automated addition
Commit number 4 - automated addition
Commit number 5 - automated addition
Commit number 6 - automated addition
Commit number 7 - automated addition
Commit number 8 - automated addition
Commit number 9 - automated addition
Commit number 10 - automated addition
Commit number 11 - automated addition
Commit number 12 - automated addition
Commit number 13 - automated addition
Commit number 14 - automated addition
Commit number 15 - automated addition
Commit number 16 - automated addition
Commit number 17 - automated addition
Commit number 18 - automated addition
Commit number 19 - automated addition
Commit number 20 - automated addition
Commit number 21 - automated addition
Commit number 22 - automated addition
Commit number 23 - automated addition
Commit number 24 - automated addition
Commit number 25 - automated addition
Commit number 26 - automated addition
Commit number 27 - automated addition
Commit number 28 - automated addition
Commit number 29 - automated addition
Commit number 30 - automated addition
Commit number 31 - automated addition
Commit number 32 - automated addition
Commit number 33 - automated addition
Commit number 34 - automated addition
Commit number 35 - automated addition
Commit number 36 - automated addition
Commit number 37 - automated addition
Commit number 38 - automated addition
Commit number 39 - automated addition
Commit number 40 - automated addition
Commit number 41 - automated addition
Commit number 42 - automated addition
Commit number 43 - automated addition
Commit number 44 - automated addition
Commit number 45 - automated addition
Commit number 46 - automated addition
Commit number 47 - automated addition
Commit number 48 - automated addition
Commit number 49 - automated addition
Commit number 50 - automated addition
Commit number 51 - automated addition
Commit number 52 - automated addition
Commit number 53 - automated addition
Commit number 54 - automated addition
Commit number 55 - automated addition
Commit number 56 - automated addition
Commit number 57 - automated addition
Commit number 58 - automated addition
Commit number 59 - automated addition
Commit number 60 - automated addition
Commit number 61 - automated addition
Commit number 62 - automated addition
Commit number 63 - automated addition
Commit number 64 - automated addition
Commit number 65 - automated addition
