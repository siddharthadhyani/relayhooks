/**
 * Identifier helpers.
 *
 * Prefixed IDs make logs and support tickets readable at a glance
 * (`dlv_...` is always a delivery) while remaining unguessable.
 */
import { randomBytes, randomUUID } from 'node:crypto';

function token(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll('-', '')}`;
}

export const newEndpointId = (): string => token('ep');
export const newEventId = (): string => token('evt');
export const newDeliveryId = (): string => token('dlv');

/** 32 random bytes, base64url encoded: the per-endpoint HMAC key. */
export function newSecret(): string {
  return `whsec_${randomBytes(32).toString('base64url')}`;
}
