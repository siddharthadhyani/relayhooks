# Security

Webhooks are unauthenticated inbound traffic on someone else's infrastructure;
the service is built around making that traffic verifiable and bounded.

## Payload signing

Every request carries:

```
X-Relay-Signature: v1=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>
X-Relay-Timestamp: <unix seconds>
```

Receivers must:

1. Reject requests whose timestamp is more than a few minutes old (this repo
   defaults to 300 seconds) — this is the replay window.
2. Recompute the HMAC over the **raw** body. Do not re-serialize parsed JSON;
   key order and whitespace will differ.
3. Compare digests in constant time (`crypto.timingSafeEqual`).

`examples/receiver.mjs` is a complete reference implementation. The signing
secret is generated with 32 bytes of CSPRNG output and returned only once, at
endpoint creation.

## Idempotency

Delivery is **at-least-once**: a receiver may see the same event twice (a timeout
that the receiver actually processed, a crash after sending but before the
database commit, an operator-triggered retry). `X-Relay-Delivery-Id` is stable
across attempts, so receivers should store processed delivery IDs and ignore
duplicates.

## API authentication

Set `API_KEY` (16+ characters) to require `Authorization: Bearer <key>` on every
`/v1` route. The comparison is constant-time. `/healthz`, `/readyz` and
`/metrics` stay open so probes do not need credentials; put them behind your
ingress if the metrics are sensitive.

For multiple keys or per-tenant scoping, terminate authentication at an API
gateway and keep this service on a private network.

## Outbound requests (SSRF)

Webhook targets are user-supplied URLs, which is an SSRF surface. This service
validates that targets are absolute `http`/`https` URLs without embedded
credentials, does not follow redirects, and caps response size and duration. It
does **not** block private IP ranges, because self-hosted receivers on a private
network are a legitimate deployment.

If endpoints are created by untrusted users, add one of:

- resolve the hostname before sending and reject loopback, link-local,
  multicast and RFC1918 ranges (beware DNS rebinding — pin the resolved IP), or
- force all egress through a proxy with an allowlist.

## Resource bounds

| Control | Variable | Default |
| --- | --- | --- |
| Event body size | `MAX_EVENT_BYTES` | 256 KiB |
| Delivery timeout | `DELIVERY_TIMEOUT_MS` | 10 s |
| Response bytes stored | `DELIVERY_MAX_RESPONSE_BYTES` | 2 KiB |
| Attempts per delivery | `MAX_ATTEMPTS` | 8 |
| Worker concurrency | `WORKER_CONCURRENCY` | 8 |

The response snippet is truncated and stored for debugging. Receivers should not
return secrets in error bodies.

## Operational hardening

- Run as the unprivileged `app` user (the Dockerfile does).
- Put TLS in front of the API; webhook receiver TLS is validated by the runtime.
- Back up the SQLite file (or its volume). It contains endpoint secrets.
- Rotate secrets by creating a new endpoint and retiring the old one; rotation
  never invalidates historical delivery rows.
- Keep `LOG_LEVEL=info` in production; the logger never logs request bodies or
  secrets.
