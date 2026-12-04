/**
 * The only place that talks to receivers.
 *
 * Sending is deliberately boring: one POST, a hard timeout, a bounded response
 * read, and a result object. Interpreting the result (retry vs dead-letter) is
 * the worker's job, which keeps this module trivially testable.
 */
import type { AttemptOutcome } from '../store/deliveries.js';

export interface SendOptions {
  timeoutMs: number;
  maxResponseBytes: number;
  userAgent?: string;
}

export interface SendRequest {
  url: string;
  body: string;
  headers: Record<string, string>;
}

export interface SendResult {
  ok: boolean;
  outcome: AttemptOutcome;
  /** HTTP status, or null when the request never completed. */
  statusCode: number | null;
}

/** 2xx is success. 408, 425, 429 and 5xx are worth retrying; other 4xx are not. */
export function isRetryableStatus(statusCode: number | null): boolean {
  if (statusCode === null) return true;
  if (statusCode >= 200 && statusCode < 300) return false;
  if (statusCode === 408 || statusCode === 425 || statusCode === 429) return true;
  if (statusCode >= 500) return true;
  return false;
}

async function readBounded(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;

  try {
    while (received < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const slice = value.subarray(0, maxBytes - received);
      chunks.push(slice);
      received += slice.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }

  return Buffer.concat(chunks).toString('utf8');
}

export async function sendWebhook(
  request: SendRequest,
  options: SendOptions,
): Promise<SendResult> {
  const startedAt = performance.now();

  try {
    const response = await fetch(request.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': options.userAgent ?? 'relayhooks/0.1',
        ...request.headers,
      },
      body: request.body,
      // A redirect is a misconfigured receiver, not a delivery.
      redirect: 'manual',
      signal: AbortSignal.timeout(options.timeoutMs),
    });

    const latencyMs = Math.round(performance.now() - startedAt);
    const snippet = await readBounded(response, options.maxResponseBytes).catch(() => '');

    return {
      ok: response.status >= 200 && response.status < 300,
      statusCode: response.status,
      outcome: {
        statusCode: response.status,
        latencyMs,
        responseSnippet: snippet.length > 0 ? snippet : null,
        error:
          response.status >= 200 && response.status < 300
            ? null
            : `receiver responded with HTTP ${response.status}`,
      },
    };
  } catch (error) {
    const latencyMs = Math.round(performance.now() - startedAt);
    const timedOut =
      error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');

    return {
      ok: false,
      statusCode: null,
      outcome: {
        statusCode: null,
        latencyMs,
        responseSnippet: null,
        error: timedOut
          ? `request timed out after ${options.timeoutMs}ms`
          : `request failed: ${error instanceof Error ? error.message : String(error)}`,
      },
    };
  }
}
