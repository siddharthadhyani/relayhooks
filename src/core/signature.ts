/**
 * Webhook signing.
 *
 * Receivers verify that a request really came from relayhooks, that the body
 * was not modified in transit, and that it is not a replay:
 *
 *   X-Relay-Signature: v1=<hex hmac-sha256(secret, `${timestamp}.${body}`)>
 *   X-Relay-Timestamp: <unix seconds>
 *
 * Including the timestamp in the signed string stops an attacker from lifting a
 * signature off one request and attaching it to a fresh one.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export const SIGNATURE_HEADER = 'x-relay-signature';
export const TIMESTAMP_HEADER = 'x-relay-timestamp';
export const SIGNATURE_VERSION = 'v1';

export function signPayload(secret: string, timestamp: number, body: string): string {
  const mac = createHmac('sha256', secret)
    .update(`${timestamp}.${body}`)
    .digest('hex');
  return `${SIGNATURE_VERSION}=${mac}`;
}

export interface VerifyOptions {
  toleranceSeconds?: number;
  now?: number;
}

export type VerifyResult =
  | { valid: true }
  | { valid: false; reason: 'malformed_header' | 'timestamp_out_of_tolerance' | 'signature_mismatch' };

/**
 * Verify a signature exactly the way a receiver should. `timingSafeEqual`
 * avoids leaking the expected MAC through response timing.
 */
export function verifySignature(
  secret: string,
  timestampHeader: string | number | undefined,
  signatureHeader: string | undefined,
  body: string,
  options: VerifyOptions = {},
): VerifyResult {
  if (!signatureHeader || !timestampHeader) {
    return { valid: false, reason: 'malformed_header' };
  }

  const version = `${SIGNATURE_VERSION}=`;
  if (!signatureHeader.startsWith(version)) {
    return { valid: false, reason: 'malformed_header' };
  }

  const timestamp = Number(timestampHeader);
  if (!Number.isFinite(timestamp)) {
    return { valid: false, reason: 'malformed_header' };
  }

  const tolerance = options.toleranceSeconds ?? 300;
  const nowSeconds = Math.floor((options.now ?? Date.now()) / 1000);
  if (Math.abs(nowSeconds - timestamp) > tolerance) {
    return { valid: false, reason: 'timestamp_out_of_tolerance' };
  }

  const expected = Buffer.from(signPayload(secret, timestamp, body), 'utf8');
  const received = Buffer.from(signatureHeader, 'utf8');
  if (expected.length !== received.length) {
    return { valid: false, reason: 'signature_mismatch' };
  }

  return timingSafeEqual(expected, received)
    ? { valid: true }
    : { valid: false, reason: 'signature_mismatch' };
}
