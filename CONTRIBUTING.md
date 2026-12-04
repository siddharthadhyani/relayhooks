# Contributing

## Setup

Requires Node.js 24 or newer (the service uses the built-in `node:sqlite`
driver, which is available without flags from Node 23.4).

```bash
npm ci
npm run dev          # watch mode on :8080
npm test             # 39 tests
npm run typecheck
npm run build
npm run bench        # queue throughput
```

Use `WEBHOOK_SECRET=<secret> node examples/receiver.mjs` to watch deliveries
arrive and verify signing end to end.

## Layout

```
src/
  index.ts          composition root, graceful shutdown
  config.ts         env parsing and validation
  domain.ts         endpoint / event / delivery types
  core/             signing and backoff, no I/O
  db/               connection, PRAGMAs, migrations
  store/            repositories, one per table
  delivery/         sender (HTTP), worker (the loop)
  api/              Fastify server, routes, validation, serializers
  metrics/          Prometheus registry
test/               unit, worker and API tests
bench/              throughput benchmark
docs/               architecture, API, security
```

## Guidelines

- Keep I/O at the edges. `core/` stays pure so it can be tested without a
  database or a network.
- Every retry or delivery decision needs a test; these are the behaviours that
  fail silently in production.
- New configuration belongs in `src/config.ts` with a bounded zod schema and a
  line in `.env.example`.
- Prefer explicit over clever: a readable `if` beats a clever expression in the
  delivery path.
- Commit messages: `type: imperative summary`, then a short paragraph on *why*.

## Pull requests

1. `npm run typecheck && npm test && npm run build` must pass.
2. New endpoints need API tests; new worker behaviour needs worker tests.
3. Update `docs/API.md` for any public route change.
4. Keep the diff focused — one concern per PR.
