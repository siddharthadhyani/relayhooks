/**
 * A minimal webhook receiver that verifies relayhooks signatures.
 *
 *   WEBHOOK_SECRET=whsec_... node examples/receiver.mjs
 *
 * Copy this verification logic into your own service; it only needs node:crypto.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

const SECRET = process.env.WEBHOOK_SECRET ?? 'whsec_replace_me';
const PORT = Number(process.env.PORT ?? 4000);
const TOLERANCE_SECONDS = 300;

function verify(timestamp, signature, body) {
  if (!timestamp || !signature?.startsWith('v1=')) return 'malformed headers';

  const age = Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp));
  if (age > TOLERANCE_SECONDS) return 'timestamp outside tolerance';

  const expected = `v1=${createHmac('sha256', SECRET)
    .update(`${timestamp}.${body}`)
    .digest('hex')}`;
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return 'signature mismatch';

  return null;
}

createServer((request, response) => {
  if (request.method !== 'POST') {
    response.writeHead(405).end();
    return;
  }

  const chunks = [];
  request.on('data', (chunk) => chunks.push(chunk));
  request.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    const failure = verify(
      request.headers['x-relay-timestamp'],
      request.headers['x-relay-signature'],
      body,
    );

    if (failure) {
      console.warn(`[reject] ${failure}`);
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: failure }));
      return;
    }

    const event = JSON.parse(body);
    console.log(`[${event.type}] delivery ${request.headers['x-relay-delivery-id']} (attempt ${event.attempt})`);
    console.log(JSON.stringify(event.data, null, 2));

    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ received: true }));
  });
}).listen(PORT, () => {
  console.log(`receiver listening on http://127.0.0.1:${PORT}`);
});
