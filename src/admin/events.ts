import type { Database } from '../database/db.ts';
import { silentLogger, type Logger } from '../logging.ts';

const loggers = new WeakMap<Database, Logger>();
/** Everything the dashboard lists under Activity also goes to this log. */
export const logActivity = (db: Database, log: Logger) => { loggers.set(db, log); };
export const logOf = (db: Database) => loggers.get(db) ?? silentLogger;

// Names for the log. Jobs that work on the same thing share one.
const SOURCES: Record<string, string> = {
  'library-sync': 'Library', 'library-metadata': 'Titles', 'tmdb-pool': 'Titles', 'tmdb-trending': 'Titles', 'title-details': 'Titles', Metadata: 'Titles',
  'catalog-refresh': 'Search', Availability: 'Search', Discovery: 'Search', acquisitions: 'Imports', 'watchlist-alerts': 'Alerts',
  'database-maintenance': 'Database', 'session-cleanup': 'Database',
};
export const sourceOf = (kind: string) => SOURCES[kind] ?? (kind.startsWith('extension:') ? 'Extensions' : kind);

// Only internal labels and counts. Never pass exception messages, requests or provider payloads.
/** `details` only reach the log. */
export function activity(db: Database, kind: string, message: string, failed = false, details: Record<string, unknown> = {}) {
  logOf(db)[failed ? 'warn' : 'info']({ source: sourceOf(kind), ...details }, message.replace(/\.$/, ''));
  db.run('INSERT INTO activity(time,kind,message,status) VALUES(:time,:kind,:message,:status)', {
    time: Date.now(),
    kind,
    message,
    status: failed ? 'error' : 'success',
  });
}

const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const sentences: Record<string, (r: Record<string, number>) => string> = {
  'library-sync': r => [r.added && `${plural(r.added, 'new item')} found`, r.removed && `${plural(r.removed, 'item')} gone`,
    r.failed && `${plural(r.failed, 'library', 'libraries')} couldn’t be checked`].filter(Boolean).join(', '),
  'library-metadata': r => [r.matched && `Recognized ${plural(r.matched, 'video')}`, r.unmatched && `${plural(r.unmatched, 'video')} not recognized`,
    r.failed && `${plural(r.failed, 'lookup')} failed`].filter(Boolean).join(', '),
  'tmdb-pool': r => r.titles === undefined ? '' : `Refreshed ${plural(r.titles, 'title')}`,
  'tmdb-trending': r => `Updated ${plural(r.titles ?? 0, 'trending title')}`,
  'title-details': r => r.completed ? `Added artwork and details to ${plural(r.completed, 'title')}` : '',
  acquisitions: r => [r.ready && `${plural(r.ready, 'title')} ready`, r.pending && `${r.pending} still being prepared`, r.failed && `${plural(r.failed, 'title')} couldn’t be prepared`].filter(Boolean).join(', '),
  'watchlist-alerts': r => r.sent ? `Sent ${plural(r.sent, 'alert')}` : '',
  'database-maintenance': () => 'Tidied the database',
};
/** What a finished job did, in words. Nothing when there is nothing worth reading. */
export function jobMessage(name: string, result: Record<string, unknown> = {}): string {
  const counts = Object.fromEntries(Object.entries(result).filter(([, n]) => typeof n === 'number')) as Record<string, number>;
  if (sentences[name]) return sentences[name](counts);
  return Object.entries(counts).filter(([, n]) => n).map(([key, n]) => `${n} ${key}`).join(', ');
}

// Roll routine work into one row per kind per quarter hour. Failures are
// recorded immediately and independently, even when the same job succeeds.
type Totals = { bucket: number; id: number; counts: Record<string,number> };
const summaries = new WeakMap<Database, Map<string, Totals>>();
export function summarize(db: Database, kind: string, values: Record<string, number>, time = Date.now()) {
  if (!Object.values(values).some(n => n > 0)) return;
  let current = summaries.get(db);
  if (!current) summaries.set(db, current = new Map());
  const bucket = Math.floor(time / 900000);
  const previous = current.get(kind);
  const counts = previous?.bucket === bucket ? {...previous.counts} : {};
  for (const [key,n] of Object.entries(values)) if (n) counts[key] = (counts[key] ?? 0) + n;
  const message = kind === 'Availability' ? `Checked ${plural(counts.releaseIds ?? 0, 'release')}, ${counts.immediate ?? 0} can play right away`
    : `Checked ${plural(counts.checked ?? 0, 'new title')}${counts.deferred ? `, ${counts.deferred} wait for the next run` : ''}`;
  let id = previous?.bucket === bucket ? previous.id : 0;
  if (!id || !db.run(`UPDATE activity SET time=:time,message=:message
      WHERE id=:id AND kind=:kind AND status='success'`,{id,kind,time,message}).changes) {
    id = db.run(`INSERT INTO activity(time,kind,message,status) VALUES(:time,:kind,:message,'success')`,
      {time,kind,message}).lastInsertRowid;
  }
  current.set(kind,{bucket,id,counts});
  // The row above grows for 15 minutes. As a log line it would repeat every few seconds.
  logOf(db).debug({ source: sourceOf(kind) }, message);
}
