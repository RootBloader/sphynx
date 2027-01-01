import { createHash } from 'node:crypto';
import { ExtensionError } from './errors.ts';
import type { Priority } from './protocol.ts';

const WINDOW_MS = 60_000;

interface Waiter {
  priority: Priority;
  resolve: () => void;
  reject: (reason: unknown) => void;
  signal: AbortSignal | undefined;
  onAbort: (() => void) | undefined;
  enqueuedAt: number;
}

export interface RateLimiterStats {
  granted: number;
  grantedBackground: number;
  throttledByProvider: number;
  queued: number;
  tokens: number;
  pausedUntil: number;
}

/**
 * Token bucket with two priorities. Interactive work (a user pressing Play) may spend
 * the whole budget; background work stops while only the reserve is left, so a
 * catalog refresh can never starve playback. A 429 from the provider pauses the bucket
 * for as long as the provider asked.
 */
export class PriorityRateLimiter {
  // A full bucket can otherwise grant nearly twice its advertised RPM in a rolling minute.
  private readonly grants: number[] = [];
  private tokens: number;
  private lastRefill: number;
  private pausedUntil = 0;
  private nextBackground = 0;
  private backgroundSpacingMs: number;
  private readonly queue: Waiter[] = [];
  private timer: NodeJS.Timeout | undefined;
  private ratePerMs: number;
  private stats = { granted: 0, grantedBackground: 0, throttledByProvider: 0 };

  private perMinute: number;
  private reserve: number;
  private readonly now: () => number;

  constructor(
    perMinute: number,
    reserve: number,
    now: () => number = Date.now,
    backgroundSpacingMs = 0,
  ) {
    this.perMinute = perMinute;
    this.reserve = reserve;
    this.now = now;
    this.backgroundSpacingMs = backgroundSpacingMs;
    this.tokens = perMinute;
    this.lastRefill = now();
    this.ratePerMs = perMinute / WINDOW_MS;
  }

  /** Change the limits. What was already sent still counts. */
  resize(perMinute: number, reserve: number, backgroundSpacingMs: number): void {
    this.refill();
    const tokens = this.tokens + perMinute - this.perMinute;
    // Lowering the limit never adds a debt.
    this.tokens = Math.min(perMinute, Math.max(tokens, Math.min(this.tokens, 0)));
    this.perMinute = perMinute;
    this.reserve = reserve;
    this.backgroundSpacingMs = backgroundSpacingMs;
    this.ratePerMs = perMinute / WINDOW_MS;
    this.pump();
  }

  acquire(priority: Priority, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      const waiter: Waiter = { priority, resolve, reject, signal, onAbort: undefined, enqueuedAt: this.now() };
      if (signal) {
        waiter.onAbort = () => {
          const index = this.queue.indexOf(waiter);
          if (index >= 0) this.queue.splice(index, 1);
          reject(signal.reason);
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      // Interactive waiters go ahead of every background waiter.
      if (priority === 'interactive') {
        const firstBackground = this.queue.findIndex((w) => w.priority === 'background');
        this.queue.splice(firstBackground === -1 ? this.queue.length : firstBackground, 0, waiter);
      } else {
        this.queue.push(waiter);
      }
      this.pump();
    });
  }

  /**
   * Someone is waiting, so go past our own limit. It still counts, so background work makes
   * up for it. Only a pause the provider asked for is respected.
   */
  overdraw(): boolean {
    this.refill();
    const now = this.now();
    if (now < this.pausedUntil) return false;
    this.grants.push(now);
    this.tokens -= 1;
    this.stats.granted++;
    return true;
  }

  /** The provider said slow down. Nothing is granted until the pause ends. */
  penalize(retryAfterMs: number, rejectQueued?: Error): void {
    this.stats.throttledByProvider++;
    this.pausedUntil = Math.max(this.pausedUntil, this.now() + retryAfterMs);
    this.tokens = Math.min(this.tokens, 0);
    if (rejectQueued) {
      for (const waiter of this.queue.splice(0)) {
        if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
        waiter.reject(rejectQueued);
      }
    }
    this.pump();
  }

  backgroundSlots(): number {
    const { tokens, queued, pausedUntil } = this.snapshot();
    return pausedUntil > this.now() ? 0 : Math.max(0, tokens - queued - this.reserve);
  }

  /** When this many more background requests fit, or 0 if they do now. Assumes nothing else is sent first. */
  backgroundAt(count = 1): number {
    if (this.backgroundSlots() >= count) return 0;
    if (this.reserve + count > this.perMinute) return Infinity;
    const now = this.now(), needed = Math.min(this.perMinute, this.reserve + this.queue.length + count);
    // The bucket has to refill, and enough requests have to leave the rolling minute.
    const refilled = now + Math.ceil((needed - this.tokens) / this.ratePerMs);
    const excess = this.grants.length - (this.perMinute - needed);
    return Math.max(now + 1, this.pausedUntil, refilled, excess > 0 ? this.grants[excess - 1]! + WINDOW_MS : 0);
  }

  snapshot(): RateLimiterStats {
    this.refill();
    return {
      ...this.stats,
      queued: this.queue.length,
      tokens: Math.min(Math.floor(this.tokens), this.perMinute - this.grants.length),
      pausedUntil: this.pausedUntil,
    };
  }

  private refill(): void {
    const now = this.now();
    while (this.grants.length && this.grants[0]! <= now - WINDOW_MS) this.grants.shift();
    const elapsed = now - this.lastRefill;
    if (elapsed > 0) {
      this.tokens = Math.min(this.perMinute, this.tokens + elapsed * this.ratePerMs);
      this.lastRefill = now;
    }
  }

  private pump(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.refill();
    const now = this.now();
    while (this.queue.length > 0 && now >= this.pausedUntil) {
      const head = this.queue[0]!;
      const floor = head.priority === 'interactive' ? 1 : this.reserve + 1;
      if (this.tokens < floor || this.grants.length > this.perMinute - floor) break;
      if (head.priority === 'background') {
        if (now < this.nextBackground) break;
        this.nextBackground = now + this.backgroundSpacingMs;
      }
      this.grants.push(now);
      this.queue.shift();
      this.tokens -= 1;
      this.stats.granted++;
      if (head.priority === 'background') this.stats.grantedBackground++;
      if (head.signal && head.onAbort) head.signal.removeEventListener('abort', head.onAbort);
      head.resolve();
    }
    if (this.queue.length === 0) return;
    const head = this.queue[0]!;
    const floor = head.priority === 'interactive' ? 1 : this.reserve + 1;
    const waitForTokens = Math.max(0, (floor - this.tokens) / this.ratePerMs);
    const waitForPause = Math.max(0, this.pausedUntil - now);
    const excess = this.grants.length - (this.perMinute - floor);
    const waitForWindow = excess > 0 ? this.grants[excess - 1]! + WINDOW_MS - now : 0;
    const spacing = head.priority === 'background' ? this.nextBackground - now : 0;
    const delay = Math.max(5, Math.ceil(Math.max(waitForTokens, waitForPause, waitForWindow, spacing)));
    this.timer = setTimeout(() => this.pump(), Math.min(delay, 2_147_483_647));
    this.timer.unref?.();
  }
}

/** Caps how many requests run at once, across every credential. */
export class Semaphore {
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }
}

/** What a service allows. */
export interface Limit {
  /** Defaults to the `requestsPerMinute` setting, or 60. */
  perMinute?: number | undefined;
  /** Kept for people who are waiting, so background work can't use it. Defaults to a quarter, also when it isn't below the limit. */
  reserve?: number | undefined;
  /** What the service counts requests by, such as an API key. Instances with the same key share one budget. Defaults to the instance. */
  key?: string | undefined;
}

/**
 * How long a background search may wait for its turn. Sphynx allows this on top of the time to
 * answer. A season check runs three searches at once, and those can be sent 5 seconds apart.
 */
export const SEARCH_WAIT_MS = 15_000;
/** How long a source gets to answer a search once it has its turn. `ctx.signal` fires after that. */
export const ANSWER_MS = 20_000;
const DEFAULT_PER_MINUTE = 60;
const DEFAULT_PAUSE_MS = 60_000;
/** Background requests are never held further apart than this only to spread them out. */
const MAX_SPACING_MS = 5000;
/** Estimates move by about one request as the budget refills. Ignore that. */
const CHANGE_MS = 1000;

type Notify = (until: number, slots: number) => void;

/**
 * The requests one service allows, shared by every instance with the same key. Members with
 * different limits all get the strictest. Tells them when background work has to wait.
 */
export class Budget {
  private readonly now: () => number;
  private readonly members = new Set<{ perMinute: number; background: number; notify?: Notify }>();
  private limiter: PriorityRateLimiter | undefined;
  private announced = { until: 0, slots: 2 };
  private timer: NodeJS.Timeout | undefined;

  constructor(now: () => number = Date.now) { this.now = now; }

  /**
   * `notify` gets the time background work may continue, and how many requests fit now: 0, 1 or
   * 2 for more. It is called at once and after each change. Returns a function that leaves.
   */
  join({ perMinute, reserve }: Limit, notify: Notify = () => {}): () => void {
    const total = Number.isFinite(perMinute) ? Math.max(1, Math.trunc(perMinute!)) : DEFAULT_PER_MINUTE;
    const kept = Number.isFinite(reserve) && reserve! >= 0 && reserve! < total ? Math.trunc(reserve!) : Math.floor(total / 4);
    const member: { perMinute: number; background: number; notify?: Notify } = { perMinute: total, background: total - kept };
    this.members.add(member);
    this.resize();
    this.refresh();
    member.notify = notify;
    notify(this.announced.until, this.announced.slots);
    return () => {
      // The last limit and what was sent stay, so saving settings never resets the count.
      if (this.members.delete(member) && this.members.size) { this.resize(); this.refresh(); }
    };
  }

  private resize() {
    const all = [...this.members];
    const perMinute = Math.min(...all.map(m => m.perMinute)), background = Math.min(...all.map(m => m.background));
    const spacing = Math.min(MAX_SPACING_MS, Math.ceil(WINDOW_MS / background));
    if (this.limiter) this.limiter.resize(perMinute, perMinute - background, spacing);
    else this.limiter = new PriorityRateLimiter(perMinute, perMinute - background, this.now, spacing);
  }

  /** Wait until one request fits. People go first, and background work leaves them the reserve. */
  async acquire(priority: Priority, signal?: AbortSignal): Promise<void> {
    const granted = this.limiter!.acquire(priority, signal);
    this.refresh();
    try { await granted; } finally { this.refresh(); }
  }

  /**
   * Count one request that is about to be sent. Background work waits for room. Someone waiting
   * goes past the limit, and background work makes up for it later. Throws `busy` if the
   * service asked for a pause, or if room would take longer than `waitMs`.
   */
  async take(priority: Priority, { signal, waitMs = Infinity }: { signal?: AbortSignal | undefined; waitMs?: number } = {}): Promise<void> {
    signal?.throwIfAborted();
    if (priority === 'interactive') {
      const sent = this.limiter!.overdraw();
      this.refresh();
      if (!sent) throw this.busy();
      return;
    }
    if (this.limiter!.backgroundAt() - this.now() > waitMs) throw this.busy();
    const late = waitMs === Infinity ? undefined : AbortSignal.timeout(waitMs);
    try { await this.acquire(priority, signal && late ? AbortSignal.any([signal, late]) : signal ?? late); }
    catch (error) { throw late?.aborted && !signal?.aborted ? this.busy() : error; }
  }

  /**
   * Run one search. It calls `slot` before each request it sends. Only the first waits, so a
   * search that was let through can finish. A refusal by the service pauses everyone.
   */
  async search<T>(priority: Priority, { signal, started = false }: { signal?: AbortSignal | undefined; started?: boolean | undefined },
                  run: (slot: () => Promise<void>) => Promise<T>): Promise<T> {
    try {
      return await run(async () => {
        const waits = priority === 'background' && !started;
        await this.take(waits ? 'background' : 'interactive', { signal, ...(waits && { waitMs: SEARCH_WAIT_MS }) });
        started = true;
      });
    } catch (error) {
      const { reason, retryAfterMs = DEFAULT_PAUSE_MS } = error as Partial<ExtensionError>;
      if (reason === 'rate_limit') this.penalize(Math.max(1000, retryAfterMs));
      throw error;
    }
  }

  /** The service asked for a pause. */
  penalize(ms: number, rejectQueued?: Error): void {
    this.limiter!.penalize(ms, rejectQueued);
    this.refresh();
  }

  /** What is left of a pause the service asked for, or 0. */
  pauseLeft(): number { return Math.max(0, this.limiter!.snapshot().pausedUntil - this.now()); }
  backgroundSlots(): number { return this.limiter!.backgroundSlots(); }
  snapshot(): RateLimiterStats { return this.limiter!.snapshot(); }

  private busy() {
    const at = Math.max(this.limiter!.backgroundAt(), this.limiter!.snapshot().pausedUntil);
    return new ExtensionError('busy', 'Waiting for the request limit', { retryAfterMs: Math.max(0, at - this.now()) });
  }

  private refresh() {
    clearTimeout(this.timer);
    const now = this.now(), until = this.limiter!.backgroundAt();
    const slots = until ? 0 : Math.min(2, this.limiter!.backgroundSlots());
    const before = this.announced;
    if (slots !== before.slots || Math.abs(until - before.until) >= CHANGE_MS) {
      this.announced = { until, slots };
      for (const { notify } of this.members) notify?.(until, slots);
    }
    // Look again when the estimate runs out. The budget may have been spent since.
    const next = until || (slots === 1 ? this.limiter!.backgroundAt(2) : 0);
    if (!next || next === Infinity) return;
    this.timer = setTimeout(() => this.refresh(), Math.min(Math.max(0, next - now) + 5, 2_147_483_647));
    this.timer.unref();
  }
}

/** The budgets of one extension. They stay after an instance is gone, so its key isn't kept in the clear. */
export class Budgets {
  private readonly byKey = new Map<string, Budget>();
  private readonly now: () => number;
  constructor(now: () => number = Date.now) { this.now = now; }

  get(instance: string, key?: string): Budget {
    const id = key === undefined ? 'instance:' + instance : 'key:' + createHash('sha256').update(key).digest('hex');
    let budget = this.byKey.get(id);
    if (!budget) this.byKey.set(id, budget = new Budget(this.now));
    return budget;
  }
}
