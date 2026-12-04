/**
 * Retry scheduling.
 *
 * Full-jitter exponential backoff (AWS "Exponential Backoff and Jitter"):
 * sleep = random(0, min(cap, base * 2^attempt)). Randomising the whole interval
 * — rather than adding a small wobble — is what prevents a fleet of retries
 * that failed together from stampeding the receiver on the next attempt.
 */

export interface BackoffOptions {
  baseMs: number;
  maxMs: number;
  /** Injectable for deterministic tests. */
  random?: () => number;
}

export function backoffDelay(attempt: number, options: BackoffOptions): number {
  const { baseMs, maxMs, random = Math.random } = options;

  if (!Number.isFinite(attempt) || attempt < 0) {
    throw new RangeError(`attempt must be a non-negative finite number, got ${attempt}`);
  }

  const exponential = baseMs * 2 ** Math.min(attempt, 30);
  const ceiling = Math.min(maxMs, exponential);
  const jittered = Math.floor(random() * ceiling);

  // Never schedule sooner than a quarter of the ceiling, so a zero-roll does
  // not turn into a tight retry loop against a struggling endpoint.
  return Math.max(Math.floor(ceiling / 4), jittered);
}

/** ISO timestamp for the next attempt, relative to now. */
export function nextAttemptAt(attempt: number, options: BackoffOptions, now = Date.now()): string {
  return new Date(now + backoffDelay(attempt, options)).toISOString();
}
