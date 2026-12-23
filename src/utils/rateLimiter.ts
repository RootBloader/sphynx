export type Priority = 'interactive' | 'background';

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
  private readonly backgroundSpacingMs: number;
  private readonly queue: Waiter[] = [];
  private timer: NodeJS.Timeout | undefined;
  private readonly ratePerMs: number;
  private stats = { granted: 0, grantedBackground: 0, throttledByProvider: 0 };

  private readonly perMinute: number;
  private readonly reserve: number;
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
    this.ratePerMs = perMinute / 60_000;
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
    while (this.grants.length && this.grants[0]! <= now - 60_000) this.grants.shift();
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
    const waitForWindow = excess > 0 ? this.grants[excess - 1]! + 60_000 - now : 0;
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
