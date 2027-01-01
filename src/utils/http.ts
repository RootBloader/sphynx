/**
 * Outbound HTTP for provider clients: hard timeouts, response size caps, no silent
 * redirects, and retries with exponential backoff and full jitter.
 */

export class HttpError extends Error {
  readonly status: number;
  readonly body: string;
  readonly retryAfterMs: number | undefined;
  constructor(status: number, body: string, retryAfterMs: number | undefined, message: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.body = body;
    this.retryAfterMs = retryAfterMs;
  }
}

export class NetworkError extends Error {
  readonly kind: 'timeout' | 'network' | 'too_large' | 'redirect';
  constructor(kind: NetworkError['kind'], message: string) {
    super(message);
    this.name = 'NetworkError';
    this.kind = kind;
  }
}

export interface HttpRequest {
  method?: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'DELETE';
  headers?: Record<string, string>;
  body?: string | URLSearchParams | FormData;
  /** Defaults to 30 seconds. `signal` can end the request sooner. */
  timeoutMs?: number;
  maxBytes: number;
  signal?: AbortSignal;
  /** Name used in errors instead of the URL, which may carry a credential. */
  label: string;
}

export interface HttpResponse {
  status: number;
  headers: Headers;
  text: string;
}

export type Fetch = typeof fetch;

export async function httpRequest(fetchImpl: Fetch, url: string, req: HttpRequest): Promise<HttpResponse> {
  const { timeoutMs = 30_000 } = req;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = req.signal ? AbortSignal.any([timeout, req.signal]) : timeout;
  const failed = (message: string) => {
    if (req.signal?.aborted) return req.signal.reason;
    if (timeout.aborted) return new NetworkError('timeout', `${req.label} timed out after ${timeoutMs} ms`);
    return new NetworkError('network', `${req.label} ${message}`);
  };
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: req.method ?? 'GET',
      headers: req.headers,
      body: req.body ?? null,
      signal,
      redirect: 'manual',
    });
  } catch {
    throw failed('could not be reached');
  }

  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel();
    throw new NetworkError('redirect', `${req.label} answered with a redirect, which is not followed`);
  }

  // The body can stall or reset after the headers arrive. Callers retry that like a failed connection.
  const text = await readLimited(res, req.maxBytes, req.label).catch(error => {
    throw error instanceof NetworkError ? error : failed('stopped responding');
  });
  if (res.status >= 400) {
    throw new HttpError(res.status, text, parseRetryAfter(res.headers.get('retry-after')), `${req.label} failed with HTTP ${res.status}`);
  }
  return { status: res.status, headers: res.headers, text };
}

export async function readLimited(res: Response, maxBytes: number, label: string): Promise<string> {
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > maxBytes) {
    await res.body?.cancel();
    throw new NetworkError('too_large', `${label} response is larger than ${maxBytes} bytes`);
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new NetworkError('too_large', `${label} response is larger than ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, Number.MAX_SAFE_INTEGER - now);
  const date = Date.parse(value);
  if (!Number.isNaN(date)) return Math.max(0, date - now);
  return undefined;
}

export interface RetryPolicy {
  retries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  isRetryable: (error: unknown) => boolean;
  /** Delay the error itself asks for, such as Retry-After. */
  delayFor?: (error: unknown) => number | undefined;
  onRetry?: (error: unknown, attempt: number, delayMs: number) => void;
  random?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
}

export async function withRetry<T>(fn: (attempt: number) => Promise<T>, policy: RetryPolicy): Promise<T> {
  const random = policy.random ?? Math.random;
  const pause = policy.sleep ?? sleep;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (error) {
      if (attempt >= policy.retries || !policy.isRetryable(error)) throw error;
      const ceiling = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** attempt);
      const asked = policy.delayFor?.(error);
      const delay = asked !== undefined ? Math.max(asked, 0) : Math.round(random() * ceiling);
      policy.onRetry?.(error, attempt + 1, delay);
      await pause(delay, policy.signal);
    }
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
