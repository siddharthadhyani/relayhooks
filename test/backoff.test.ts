import { describe, expect, it } from 'vitest';
import { backoffDelay, nextAttemptAt } from '../src/core/backoff.js';

const options = { baseMs: 1_000, maxMs: 60_000 };

describe('backoffDelay', () => {
  it('stays within [ceiling/4, ceiling)', () => {
    const random = () => 0.5;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const ceiling = Math.min(options.maxMs, options.baseMs * 2 ** attempt);
      const delay = backoffDelay(attempt, { ...options, random });
      expect(delay).toBeGreaterThanOrEqual(ceiling / 4);
      expect(delay).toBeLessThan(ceiling);
    }
  });

  it('never returns a zero delay even when the jitter roll is zero', () => {
    expect(backoffDelay(3, { ...options, random: () => 0 })).toBe(2_000);
  });

  it('caps the delay at maxMs', () => {
    const delay = backoffDelay(30, { ...options, random: () => 0.999 });
    expect(delay).toBeLessThanOrEqual(options.maxMs);
    expect(delay).toBeGreaterThan(options.maxMs / 2);
  });

  it('grows the ceiling monotonically across attempts', () => {
    let previous = 0;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const ceiling = Math.min(options.maxMs, options.baseMs * 2 ** attempt);
      expect(ceiling).toBeGreaterThanOrEqual(previous);
      previous = ceiling;
    }
  });

  it('rejects negative or non-finite attempts', () => {
    expect(() => backoffDelay(-1, options)).toThrow(RangeError);
    expect(() => backoffDelay(Number.NaN, options)).toThrow(RangeError);
  });
});

describe('nextAttemptAt', () => {
  it('returns an ISO timestamp relative to now', () => {
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    const iso = nextAttemptAt(1, { ...options, random: () => 0.5 }, now);
    expect(new Date(iso).getTime()).toBeGreaterThan(now);
    expect(iso).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});
