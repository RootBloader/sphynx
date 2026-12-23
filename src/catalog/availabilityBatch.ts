// One queue per account and batch. Discovery uses the provider rate limiter.
// Only cache lookups wait for releaseIds from other titles.
/** `unknown` lists releaseIds nobody could answer for. They are neither ready nor missing. */
export type Hits = Set<string> & { unknown?: ReadonlySet<string> };
export type CheckAvailability = (releaseIds: string[]) => Promise<Hits>;

export class AvailabilityBatch {
  private pending = new Map<string, PromiseWithResolvers<boolean>>();
  private tasks: Promise<void>[] = [];
  private arrived = Promise.withResolvers<void>();
  private readonly limit: number;
  private readonly check: CheckAvailability;

  constructor(limit: number, check: CheckAvailability) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid cache batch size');
    this.limit = limit;
    this.check = check;
  }

  async stage(work: (lookup: CheckAvailability) => Promise<void>) {
    const queued = Promise.withResolvers<void>();
    const task = work(async releaseIds => {
      const results = releaseIds.map(releaseId => {
        let slot = this.pending.get(releaseId);
        if (!slot) {
          slot = Promise.withResolvers<boolean>();
          this.pending.set(releaseId, slot);
        }
        return slot.promise;
      });
      queued.resolve();
      this.arrived.resolve();
      const settled = await Promise.allSettled(results);
      const hits: Hits = new Set(releaseIds.filter((_, i) => { const r = settled[i]!; return r.status === 'fulfilled' && r.value; }));
      const failed = settled.find(r => r.status === 'rejected');
      // Another service may still have confirmed something. Only give up when nothing was.
      if (failed && !hits.size) throw failed.reason;
      return hits;
    });
    this.tasks.push(task);
    // Some titles have no candidates or already have fresh observations.
    await Promise.race([queued.promise, task]);
    while (this.pending.size >= this.limit) await this.flush();
  }

  private async flush() {
    const chunk = [...this.pending].slice(0, this.limit);
    for (const [releaseId] of chunk) this.pending.delete(releaseId);
    try {
      const hits = await this.check(chunk.map(([releaseId]) => releaseId));
      for (const [releaseId, slot] of chunk) {
        if (hits.unknown?.has(releaseId)) slot.reject(new Error('Availability unknown'));
        else slot.resolve(hits.has(releaseId));
      }
    } catch (error) {
      // A failed request is unknown, never a negative cache observation.
      for (const [, slot] of chunk) slot.reject(error);
    }
  }

  async finish() {
    // On cancellation let every title release its in-flight state before shutdown.
    let settled = false;
    const all = Promise.allSettled(this.tasks).finally(() => { settled = true; });
    // A title whose first releaseIds were not ready may ask about a backup's after that answer.
    while (!settled) {
      this.arrived = Promise.withResolvers<void>();
      if (this.pending.size) await this.flush();
      else await Promise.race([all, this.arrived.promise]);
    }
    const results = await all;
    for (const result of results) if (result.status === 'rejected') throw result.reason;
  }
}
