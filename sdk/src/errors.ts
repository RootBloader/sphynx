import { HttpError, NetworkError } from '../../src/utils/http.ts';
import type { Reason } from './protocol.ts';

/**
 * A failure Sphynx can act on. The message is for server logs only, so never put a key,
 * a private address or a raw service response in it.
 */
export class ExtensionError extends Error {
  readonly reason: Reason;
  readonly retryAfterMs: number | undefined;
  readonly status: number | undefined;
  constructor(reason: Reason, message: string = reason, extra: { retryAfterMs?: number; status?: number } = {}) {
    super(message);
    this.name = 'ExtensionError';
    this.reason = reason;
    this.retryAfterMs = extra.retryAfterMs;
    this.status = extra.status;
  }
}

/**
 * Give an error from `httpRequest`, `fetch` or `JSON.parse` its reason, so an extension only has to
 * translate what its service does differently. Anything else is returned as it is.
 */
export function explain(error: unknown): unknown {
  if (error instanceof HttpError) {
    const { status, retryAfterMs, message } = error;
    const reason = status === 401 ? 'auth' : status === 429 ? 'rate_limit' : status === 408 || status >= 500 ? 'unavailable' : 'request';
    return new ExtensionError(reason, message, { status, ...(retryAfterMs !== undefined && { retryAfterMs }) });
  }
  if (error instanceof NetworkError)
    return new ExtensionError(error.kind === 'too_large' || error.kind === 'redirect' ? 'invalid_response' : 'unavailable', error.message);
  // These messages can quote the response, so replace them.
  if (error instanceof SyntaxError) return new ExtensionError('invalid_response', 'Unreadable response');
  if (error instanceof DOMException && error.name === 'TimeoutError') return new ExtensionError('unavailable', 'Request timed out');
  return error;
}
