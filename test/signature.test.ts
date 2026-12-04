import { describe, expect, it } from 'vitest';
import { signPayload, verifySignature } from '../src/core/signature.js';

const SECRET = 'whsec_test_secret_value';
const BODY = JSON.stringify({ id: 'evt_1', type: 'user.created' });
const NOW = 1_700_000_000_000;
const TS = Math.floor(NOW / 1000);

describe('signPayload', () => {
  it('is deterministic and versioned', () => {
    const first = signPayload(SECRET, TS, BODY);
    const second = signPayload(SECRET, TS, BODY);
    expect(first).toBe(second);
    expect(first).toMatch(/^v1=[0-9a-f]{64}$/);
  });

  it('changes when the timestamp changes', () => {
    expect(signPayload(SECRET, TS, BODY)).not.toBe(signPayload(SECRET, TS + 1, BODY));
  });

  it('changes when the body or secret changes', () => {
    const base = signPayload(SECRET, TS, BODY);
    expect(signPayload(SECRET, TS, `${BODY} `)).not.toBe(base);
    expect(signPayload('whsec_other', TS, BODY)).not.toBe(base);
  });
});

describe('verifySignature', () => {
  const signature = signPayload(SECRET, TS, BODY);

  it('accepts a freshly signed request', () => {
    expect(verifySignature(SECRET, TS, signature, BODY, { now: NOW })).toEqual({ valid: true });
  });

  it('rejects a tampered body', () => {
    expect(
      verifySignature(SECRET, TS, signature, `${BODY} }`, { now: NOW }),
    ).toEqual({ valid: false, reason: 'signature_mismatch' });
  });

  it('rejects the wrong secret', () => {
    expect(verifySignature('whsec_wrong', TS, signature, BODY, { now: NOW })).toEqual({
      valid: false,
      reason: 'signature_mismatch',
    });
  });

  it('rejects replays outside the tolerance window', () => {
    const stale = verifySignature(SECRET, TS, signature, BODY, {
      now: NOW + 301_000,
      toleranceSeconds: 300,
    });
    expect(stale).toEqual({ valid: false, reason: 'timestamp_out_of_tolerance' });
  });

  it('rejects signatures without the version prefix', () => {
    expect(
      verifySignature(SECRET, TS, signature.replace('v1=', ''), BODY, { now: NOW }),
    ).toEqual({ valid: false, reason: 'malformed_header' });
  });

  it('rejects missing headers', () => {
    expect(verifySignature(SECRET, undefined, signature, BODY, { now: NOW })).toEqual({
      valid: false,
      reason: 'malformed_header',
    });
    expect(verifySignature(SECRET, TS, undefined, BODY, { now: NOW })).toEqual({
      valid: false,
      reason: 'malformed_header',
    });
  });
});
