/** Callers asking for the same key while a request is in flight share its result. */
export class Coalescer<K, V> {
  private readonly inflight = new Map<K, { promise: Promise<V>; refresh: boolean }>();
  private active = 0;

  // A refresh replaces an ordinary lookup for subsequent readers. Count
  // superseded work against the concurrency limit until it actually finishes.
  run(key: K, fn: () => Promise<V>, refresh = false): Promise<V> {
    const existing = this.inflight.get(key);
    if (existing && (!refresh || existing.refresh)) return existing.promise;
    const promise = fn().finally(() => {
      this.active--;
      if (this.inflight.get(key)?.promise === promise) this.inflight.delete(key);
    });
    this.active++;
    this.inflight.set(key, { promise, refresh });
    return promise;
  }

  get size(): number {
    return this.active;
  }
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
