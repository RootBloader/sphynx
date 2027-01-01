import { ExtensionError, explain } from './errors.ts';
import { MAX_MESSAGE_BYTES, reasons, type Reason, type WireError, type WireMessage } from './protocol.ts';

/** Carries whole JSON lines. Standard input and output in production, memory in tests. */
export interface Transport {
  /** Returns false when the other side is slow. Wait for `drain` before sending more. */
  send(line: string): boolean;
  onLine(listener: (line: string) => void): void;
  drain(): Promise<void>;
}

export type Handler = (params: never, signal: AbortSignal) => unknown;

export interface CallOptions { signal?: AbortSignal | undefined; timeoutMs?: number }

interface Pending { resolve(value: unknown): void; reject(error: unknown): void; cleanup(): void }

function toWire(thrown: unknown): WireError {
  const error = explain(thrown);
  if (error instanceof ExtensionError) {
    const { reason, retryAfterMs, status } = error;
    return { code: -32000, message: error.message.slice(0, 300), data: { reason, ...(retryAfterMs !== undefined && { retryAfterMs }), ...(status !== undefined && { status }) } };
  }
  // Unknown errors can quote a request or a file path. Name the type only.
  return { code: -32603, message: error instanceof Error ? error.name : 'Error' };
}

function fromWire(error: WireError | undefined): ExtensionError {
  const { reason, retryAfterMs, status } = error?.data ?? {};
  const known = reasons.includes(reason as Reason) ? reason as Reason : 'unavailable';
  return new ExtensionError(known, typeof error?.message === 'string' ? error.message.slice(0, 300) : known, {
    ...(Number.isFinite(retryAfterMs) && retryAfterMs! >= 0 && { retryAfterMs }), ...(Number.isInteger(status) && { status }),
  });
}

/** One side of a bidirectional JSON-RPC 2.0 conversation. Used by both Sphynx and the SDK. */
export class RpcPeer {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly running = new Map<number, AbortController>();
  private readonly waiting: (() => void)[] = [];
  private closed: Error | undefined;
  private readonly transport: Transport;
  private readonly handlers: Record<string, Handler>;
  private readonly limits: { calls: number; served: number };
  /** Called for a malformed or oversized message. The host stops the process. */
  onViolation: (reason: string) => void = () => {};

  constructor(transport: Transport, handlers: Record<string, Handler>, limits = { calls: 64, served: 64 }) {
    this.transport = transport;
    this.handlers = handlers;
    this.limits = limits;
    transport.onLine(line => this.receive(line));
  }

  get inFlight() { return this.pending.size + this.running.size; }

  async call<T>(method: string, params: unknown, options: CallOptions = {}): Promise<T> {
    const { signal, timeoutMs = 30_000 } = options;
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(timeoutMs);
    const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
    // Queue here when the other side is full, so memory stays bounded on both sides.
    while (this.pending.size >= this.limits.calls && !this.closed) await this.slot(stop, signal);
    if (this.closed) throw this.closed;
    const id = this.nextId++;
    const line = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    if (line.length > MAX_MESSAGE_BYTES) throw new ExtensionError('request', 'Message too large');
    return new Promise<T>((resolve, reject) => {
      const abort = () => {
        this.settle(id)?.cleanup();
        this.notify('$/cancel', { id });
        reject(signal?.aborted ? signal.reason : new ExtensionError('unavailable', `${method} timed out`));
      };
      this.pending.set(id, {
        resolve: value => resolve(value as T), reject,
        cleanup: () => stop.removeEventListener('abort', abort),
      });
      stop.addEventListener('abort', abort, { once: true });
      if (stop.aborted) abort();
      else this.transport.send(line);
    });
  }

  notify(method: string, params: unknown) {
    if (this.closed) return;
    const line = JSON.stringify({ jsonrpc: '2.0', method, params });
    if (line.length <= MAX_MESSAGE_BYTES) this.transport.send(line);
  }

  /** Fail everything in flight. Later calls fail at once. */
  close(error: Error = new ExtensionError('unavailable', 'Connection closed')) {
    if (this.closed) return;
    this.closed = error;
    for (const [id, entry] of [...this.pending]) { this.pending.delete(id); entry.cleanup(); entry.reject(error); }
    for (const controller of this.running.values()) controller.abort(error);
    for (const wake of this.waiting.splice(0)) wake();
  }

  private slot(stop: AbortSignal, signal: AbortSignal | undefined) {
    return new Promise<void>((resolve, reject) => {
      const wake = () => { stop.removeEventListener('abort', abort); resolve(); };
      const abort = () => {
        const index = this.waiting.indexOf(wake);
        if (index >= 0) this.waiting.splice(index, 1);
        reject(signal?.aborted ? signal.reason : new ExtensionError('unavailable', 'Too many requests are waiting'));
      };
      stop.addEventListener('abort', abort, { once: true });
      this.waiting.push(wake);
    });
  }

  private settle(id: number) {
    const entry = this.pending.get(id);
    this.pending.delete(id);
    this.waiting.shift()?.();
    return entry;
  }

  private receive(line: string) {
    if (this.closed || !line) return;
    let message: WireMessage;
    try { message = JSON.parse(line) as WireMessage; } catch { return this.onViolation('Invalid JSON'); }
    if (typeof message !== 'object' || message === null || message.jsonrpc !== '2.0') return this.onViolation('Invalid message');
    if ('method' in message) {
      if (typeof message.method !== 'string') return this.onViolation('Invalid method');
      if ('id' in message) void this.serve(message.id, message.method, message.params);
      else if (message.method === '$/cancel') this.running.get((message.params as { id: number })?.id)?.abort(new ExtensionError('cancelled'));
      else void Promise.try(this.handlers[message.method] ?? (() => {}), message.params as never, AbortSignal.any([])).catch(() => {});
      return;
    }
    // A late answer to a cancelled call has no entry. Ignore it.
    const entry = this.settle(message.id);
    if (!entry) return;
    entry.cleanup();
    if (message.error) entry.reject(fromWire(message.error));
    else entry.resolve(message.result ?? null);
  }

  private async serve(id: number, method: string, params: unknown) {
    if (typeof id !== 'number' || this.running.has(id)) return this.onViolation('Invalid request ID');
    if (this.running.size >= this.limits.served) return this.onViolation('Too many requests');
    const controller = new AbortController();
    this.running.set(id, controller);
    let reply: object;
    try {
      const handler = Object.hasOwn(this.handlers, method) ? this.handlers[method] : undefined;
      if (!handler) reply = { error: { code: -32601, message: 'Unknown method' } };
      else reply = { result: await handler(params as never, controller.signal) ?? null };
    } catch (error) {
      reply = { error: toWire(controller.signal.aborted ? new ExtensionError('cancelled') : error) };
    }
    this.running.delete(id);
    if (this.closed) return;
    let line = JSON.stringify({ jsonrpc: '2.0', id, ...reply });
    if (line.length > MAX_MESSAGE_BYTES)
      line = JSON.stringify({ jsonrpc: '2.0', id, error: toWire(new ExtensionError('invalid_response', 'Response too large')) });
    if (!this.transport.send(line)) await this.transport.drain();
  }
}

/** Split a byte stream into lines without ever buffering more than one message. */
export function lineSplitter(onLine: (line: string) => void, onOverflow: () => void) {
  let parts: Buffer[] = [];
  let size = 0;
  return (chunk: Buffer) => {
    let start = 0;
    for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
      parts.push(chunk.subarray(start, end));
      const line = Buffer.concat(parts).toString('utf8');
      parts = []; size = 0; start = end + 1;
      onLine(line);
    }
    if (start < chunk.length) {
      const rest = chunk.subarray(start);
      size += rest.length;
      if (size > MAX_MESSAGE_BYTES * 2) { parts = []; size = 0; return onOverflow(); }
      parts.push(rest);
    }
  };
}

/** Two connected transports for tests. Messages are still serialized and delivered asynchronously. */
export function memoryTransports(): [Transport, Transport] {
  const listeners: ((line: string) => void)[] = [];
  const side = (self: number): Transport => ({
    send(line) { setImmediate(() => listeners[1 - self]?.(line)); return true; },
    onLine(listener) { listeners[self] = listener; },
    drain: async () => {},
  });
  return [side(0), side(1)];
}
