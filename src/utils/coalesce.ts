/** Callers asking for the same key while a request is in flight share its result. */
export class Coalescer<K, V> {
  private readonly inflight = new Map<K, { promise: Promise<V>; refresh: boolean }>();
  private active = 0;

  // A refresh replaces an ordinary lookup for subsequent readers. Count
  // superseded work against the concurrency limit until it actually finishes.
  run(key: K, fn: () => Promise<V>, refresh = false): Promise<V> {
    if (this.joins(key, refresh)) return this.inflight.get(key)!.promise;
    const promise = fn().finally(() => {
      this.active--;
      if (this.inflight.get(key)?.promise === promise) this.inflight.delete(key);
    });
    this.active++;
    this.inflight.set(key, { promise, refresh });
    return promise;
  }

  /** Whether `run` would share work that has already started. */
  joins(key: K, refresh = false): boolean {
    const existing = this.inflight.get(key);
    return !!existing && (!refresh || existing.refresh);
  }

  get size(): number {
    return this.active;
  }
}

/** Wait for shared work until `signal` fires. The work itself goes on, and its failure is handled here. */
export function waitFor<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const leave = () => reject(signal.reason);
    if (signal.aborted) leave();
    else signal.addEventListener('abort', leave, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', leave));
  });
}

/** Small in-memory cache with a per-entry lifetime and a size cap (oldest entry evicted). */
export class TtlCache<K, V> {
  private readonly entries = new Map<K, { value: V; expiresAt: number }>();
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(
    maxEntries: number,
    now: () => number = Date.now,
  ) {
    this.maxEntries = maxEntries;
    this.now = now;
  }

  get(key: K): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: K, value: V, ttlMs: number): void {
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAt: this.now() + ttlMs });
    if (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as K;
      this.entries.delete(oldest);
    }
  }

  delete(key: K): void {
    this.entries.delete(key);
  }
}
