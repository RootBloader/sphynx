import { activity, jobMessage, sourceOf, summarize } from '../admin/events.ts';
import type { Database } from '../database/db.ts';

export interface JobContext {
  signal: AbortSignal;
  log: (message: string, fields?: Record<string, unknown>) => void;
}

export interface JobDefinition {
  name: string;
  intervalMs: number;
  /** Keep a regular cadence even when scanning a large pool. Never overlap runs. */
  fixedCadence?: boolean;
  nextDue?: (now: number) => number;
  /** Abort the run after this long. */
  timeoutMs: number;
  /** Delay before the first run after a fresh start (no saved state). */
  initialDelayMs?: number;
  /** A result with `againMs` starts the next run that soon instead of after the interval. */
  run: (ctx: JobContext) => Promise<Record<string, unknown> | void>;
}

export interface SchedulerLogger {
  debug: (obj: Record<string, unknown>, msg: string) => void;
  info: (obj: Record<string, unknown>, msg: string) => void;
  warn: (obj: Record<string, unknown>, msg: string) => void;
  error: (obj: Record<string, unknown>, msg: string) => void;
}

interface JobRow {
  name: string;
  status: string;
  next_run_at: number | null;
  failure_count: number;
}

/**
 * In-process scheduler with state in SQLite. One process, so the lock is a lease
 * (locked_until) rather than a distributed lock; it exists so a crash mid-run is
 * detected on restart. Jobs run at most maxConcurrent at a time and are only ever
 * awaited by the scheduler, never by a request.
 */
export class Scheduler {
  private readonly jobs = new Map<string, JobDefinition>();
  private readonly running = new Map<string, { controller: AbortController; promise: Promise<void> }>();
  private readonly reserved = new Set<string>();
  /** Jobs woken while stopped. They move up once the saved schedule is in use. */
  private readonly early = new Set<string>();
  private timer: NodeJS.Timeout | undefined;
  private stopped = true;

  private readonly db: Database;
  private readonly log: SchedulerLogger;
  private readonly maxConcurrent: number;
  private readonly now: () => number;

  constructor(
    db: Database,
    log: SchedulerLogger,
    maxConcurrent: number,
    now: () => number = Date.now,
  ) {
    this.db = db;
    this.log = log;
    this.maxConcurrent = maxConcurrent;
    this.now = now;
  }

  register(job: JobDefinition): void {
    this.jobs.set(job.name, job);
  }

  start(): void {
    this.stopped = false;
    const now = this.now();
    // A run that was in progress when the process died never finished.
    const interrupted = this.db.run(
      `UPDATE job_state SET status = 'failed', last_error = 'interrupted by restart', locked_until = NULL
       WHERE status = 'running'`,
    ).changes;
    if (interrupted > 0) this.log.warn({ source: 'Jobs' }, `${interrupted} unfinished ${interrupted === 1 ? 'job' : 'jobs'} from the last run will start again`);
    for (const job of this.jobs.values()) {
      this.db.run(
        `INSERT INTO job_state (name, next_run_at) VALUES (:n, :next) ON CONFLICT (name) DO NOTHING`,
        { n: job.name, next: now + (job.initialDelayMs ?? 5_000) },
      );
    }
    for (const name of this.early) this.advance(name);
    this.early.clear();
    this.schedule();
  }

  async stop(graceMs = 10_000): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    for (const { controller } of this.running.values()) controller.abort(new Error('server shutting down'));
    const all = Promise.allSettled([...this.running.values()].map((r) => r.promise));
    await Promise.race([all, new Promise((resolve) => setTimeout(resolve, graceMs).unref())]);
  }

  activeJobs() {
    return [...this.running.keys()];
  }

  // Reserve an optional second stage so its timer cannot race the first stage.
  // Both stages use the same slot and keep their own timeouts and activity logs.
  trigger(name: string, thenIfRegistered?: string): boolean {
    const job = this.jobs.get(name);
    const next = thenIfRegistered ? this.jobs.get(thenIfRegistered) : undefined;
    if (!job || this.stopped || this.running.size >= this.maxConcurrent) return false;
    if ([name, ...(next ? [next.name] : [])].some(n => this.running.has(n) || this.reserved.has(n))) return false;
    if (next) this.reserved.add(next.name);
    this.execute(job, next);
    return true;
  }

  // A storage sync can introduce work while matching is asleep. If a pass
  // is already running it computes its next due time from the updated files.
  wake(name: string) {
    if (!this.jobs.has(name)) return;
    if (this.stopped) { this.early.add(name); return; }
    if (this.running.has(name) || this.reserved.has(name)) return;
    if (this.advance(name)) this.schedule();
  }

  private advance(name: string) {
    const next = this.now() + 1000;
    return this.db.run('UPDATE job_state SET next_run_at=:next WHERE name=:name AND next_run_at>:next', { name, next }).changes > 0;
  }

  private schedule(): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    const now = this.now();
    const rows = this.db.all<JobRow>('SELECT name, status, next_run_at, failure_count FROM job_state ORDER BY next_run_at, name');
    let nextWake = now + 60_000;
    for (const row of rows) {
      const job = this.jobs.get(row.name);
      if (!job || this.running.has(row.name) || this.reserved.has(row.name)) continue;
      const due = row.next_run_at ?? now;
      if (due <= now && this.running.size < this.maxConcurrent) {
        this.execute(job);
      } else {
        nextWake = Math.min(nextWake, Math.max(due, now + 1_000));
      }
    }
    this.timer = setTimeout(() => this.schedule(), Math.max(1_000, nextWake - now));
    this.timer.unref();
  }

  private execute(job: JobDefinition, nextJob?: JobDefinition): void {
    const controller = new AbortController();
    const started = this.now();
    this.db.run(
      `UPDATE job_state SET status = 'running', last_started_at = :t, locked_until = :lease, run_count = run_count + 1
       WHERE name = :n`,
      { n: job.name, t: started, lease: started + job.timeoutMs },
    );
    const timeout = setTimeout(() => controller.abort(new Error(`timed out after ${job.timeoutMs} ms`)), job.timeoutMs);
    timeout.unref();

    let completed = false;
    const promise = (async () => {
      try {
        const result = await job.run({
          signal: controller.signal,
          log: (message, fields) => this.log.info({ source: sourceOf(job.name), ...fields }, message),
        });
        const finished = this.now();
        const next = typeof result?.againMs === 'number' ? finished + result.againMs : job.nextDue ? Math.max(finished + job.intervalMs, job.nextDue(finished)) : job.fixedCadence
          ? Math.max(finished + 1000, started + job.intervalMs)
          : finished + job.intervalMs;
        this.db.run(
          `UPDATE job_state SET status = 'idle', last_finished_at = :t, last_success_at = :t, last_error = NULL,
             last_duration_ms = :d, failure_count = 0, next_run_at = :next, locked_until = NULL WHERE name = :n`,
          { n: job.name, t: finished, d: finished - started, next },
        );
        completed = !result?.failed || job.name === 'library-sync';
        if (job.name === 'catalog-refresh' && !result?.failed) {
          summarize(this.db, job.name, {checked:Number(result?.checked ?? 0),
            deferred:Number(result?.deferred ?? 0), skipped:Number(result?.skipped ?? 0)}, finished);
        } else {
          const detail = jobMessage(job.name, result ?? {});
          if (detail) activity(this.db, job.name, detail, !!result?.failed, { ms: finished - started });
          else this.log.debug({ source: sourceOf(job.name), ms: finished - started }, `${job.name} had nothing to do`);
        }
      } catch {
        const finished = this.now();
        const row = this.db.get<{ failure_count: number }>('SELECT failure_count FROM job_state WHERE name = :n', {
          n: job.name,
        });
        // Stopping the server mid-run is not the job's failure. It runs again soon after the next start.
        const interrupted = controller.signal.aborted && this.stopped;
        const failures = (row?.failure_count ?? 0) + (interrupted ? 0 : 1);
        // Back off after repeated failures, but never wait longer than the normal interval.
        const retryIn = Math.min(job.intervalMs, 30_000 * 2 ** Math.min(Math.max(failures, 1) - 1, 10));
        const message = controller.signal.aborted ? (this.stopped ? 'interrupted by restart' : 'job timed out') : 'job failed';
        this.db.run(
          `UPDATE job_state SET status = 'failed', last_finished_at = :t, last_error = :e, last_duration_ms = :d,
             failure_count = :f, next_run_at = :next, locked_until = NULL WHERE name = :n`,
          { n: job.name, t: finished, e: message.slice(0, 500), d: finished - started, f: failures, next: finished + retryIn },
        );
        if (interrupted) this.log.debug({ source: sourceOf(job.name) }, `${job.name} was stopped with the server`);
        else activity(this.db, job.name, 'Didn’t finish. Sphynx will try again.', true,
          { job: job.name, failures, reason: message, retry: `in ${Math.round(retryIn / 1000)} s` });
      } finally {
        clearTimeout(timeout);
        this.running.delete(job.name);
        if (nextJob) {
          this.reserved.delete(nextJob.name);
          if (completed && !this.stopped && !controller.signal.aborted) this.execute(nextJob);
        }
        this.schedule();
      }
    })();
    this.running.set(job.name, { controller, promise });
  }
}
