import { TtlCache } from '../utils/coalesce.ts';

const STEPS = [1, 3, 12, 72];
const LONGEST = 6 * 60 * 60_000;

/**
 * Waits longer for a title that keeps failing while its services work. During an outage every
 * title fails, so those failures never lengthen the wait. In memory: a restart starts over.
 */
export class FailureBackoff {
  private readonly failures: TtlCache<string, { step: number; at: number }>;
  private readonly now: () => number;

  constructor(now: () => number) {
    this.now = now;
    this.failures = new TtlCache(4096, now);
  }

  /** @param working whether every service involved has answered since the given time */
  next(key: string, shortestMs: number, working: (since: number) => boolean): number {
    const last = this.failures.get(key), now = this.now();
    const alone = !!last && working(last.at);
    const step = last ? Math.min(STEPS.length - 1, last.step + Number(alone)) : 0;
    this.failures.set(key, { step, at: now }, 2 * LONGEST);
    return alone ? Math.min(LONGEST, shortestMs * STEPS[step]!) : shortestMs;
  }

  clear(key: string) { this.failures.delete(key); }
}
