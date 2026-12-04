/** Errors that map cleanly onto an HTTP response. */
export class HttpError extends Error {
  override name = 'HttpError';

  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export const notFound = (what: string) =>
  new HttpError(404, 'not_found', `${what} not found`);

export const conflict = (message: string) =>
  new HttpError(409, 'conflict', message);

export const unauthorized = (message = 'missing or invalid API key') =>
  new HttpError(401, 'unauthorized', message);
