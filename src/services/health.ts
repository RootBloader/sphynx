/** A service problem the dashboard should show until the service works again. */
export interface Problem {
  title: string;
  fix: string;
  /** action needs the administrator. temporary usually clears by itself. */
  kind: 'action' | 'temporary';
}

// Nothing may contact a service again for a while, so don't show an old outage as current.
const TEMPORARY_MS = 15 * 60_000;

/** In memory only. Startup work reports a persisting problem again. */
export class ServiceHealth {
  private readonly problems = new Map<string, Problem & { since: number; seen: number }>();
  private readonly now: () => number;
  constructor(now: () => number = Date.now) { this.now = now; }

  fail(id: string, problem: Problem) {
    const since = this.problems.get(id)?.since ?? this.now();
    this.problems.set(id, { ...problem, since, seen: this.now() });
  }

  ok(id: string) { this.problems.delete(id); }

  list() {
    for (const [id, p] of this.problems)
      if (p.kind === 'temporary' && p.seen < this.now() - TEMPORARY_MS) this.problems.delete(id);
    return [...this.problems].map(([id, { seen: _seen, ...problem }]) => ({ id, ...problem }));
  }
}
