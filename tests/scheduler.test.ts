import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Scheduler } from '../src/jobs/scheduler.ts';
import { logActivity } from '../src/admin/events.ts';
import { LogCapture, memoryDb } from './helpers.ts';

test('a job woken before the scheduler starts runs soon instead of keeping its saved due time', async t => {
  const db = memoryDb();
  const at = 1_000_000, day = 86_400_000;
  const log = { debug() {}, info() {}, warn() {}, error() {} };
  const scheduler = new Scheduler(db, log, 2, () => at);
  t.after(async () => { await scheduler.stop(); db.close(); });
  const due = (name: string) => db.get<{ next_run_at: number }>('SELECT next_run_at FROM job_state WHERE name=:name', { name })!.next_run_at;
  for (const name of ['woken', 'waiting']) {
    scheduler.register({ name, intervalMs: day, timeoutMs: 1000, run: async () => {} });
    db.run('INSERT INTO job_state(name,next_run_at) VALUES(:name,:next)', { name, next: at + day });
  }

  // Startup asks for work before the jobs are running.
  scheduler.wake('woken');
  scheduler.wake('unknown');
  scheduler.start();
  assert.deepEqual([due('woken'), due('waiting')], [at + 1000, at + day]);

  // The request counts once. A later start keeps the saved time.
  await scheduler.stop();
  db.run('UPDATE job_state SET next_run_at=:next', { next: at + day });
  scheduler.start();
  assert.equal(due('woken'), at + day);
});

test('stopping the server mid-run is not recorded as a failed job', async t => {
  const db = memoryDb();
  const logs = new LogCapture(), log = logs.logger;
  logActivity(db, log);
  const scheduler = new Scheduler(db, log, 2);
  t.after(() => db.close());
  const state = (name: string) => db.get<{ status: string; last_error: string; failure_count: number; next_run_at: number }>(
    'SELECT status,last_error,failure_count,next_run_at FROM job_state WHERE name=:name', { name })!;
  const failed = () => db.all<{ kind: string }>("SELECT kind FROM activity WHERE status='error'").map(row => row.kind);
  const hour = 3_600_000;
  let started!: () => void;
  const running = new Promise<void>(resolve => { started = resolve; });
  scheduler.register({ name: 'long', intervalMs: hour, initialDelayMs: 0, timeoutMs: hour,
    run: ({ signal }) => new Promise((_, reject) => { started(); signal.addEventListener('abort', () => reject(signal.reason)); }) });
  scheduler.register({ name: 'broken', intervalMs: hour, initialDelayMs: 0, timeoutMs: hour, run: async () => { throw Error('no'); } });
  scheduler.start();
  await running;
  await scheduler.stop();

  assert.deepEqual(failed(), ['broken'], 'only the job that broke by itself is reported');
  const warnings = logs.lines.map(line => JSON.parse(line)).filter(line => line.level === 'warn');
  assert.deepEqual(warnings.map(w => [w.job, w.reason, w.failures]), [['broken', 'job failed', 1]]);
  const long = state('long');
  assert.deepEqual([long.status, long.last_error, long.failure_count], ['failed', 'interrupted by restart', 0]);
  assert.ok(long.next_run_at <= Date.now() + 30_000, 'and it runs again soon after the next start');
  assert.equal(state('broken').failure_count, 1);
});
