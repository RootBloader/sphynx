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
