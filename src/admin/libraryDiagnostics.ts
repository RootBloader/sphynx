import { createHmac } from 'node:crypto';
import type { AppContext } from '../app.ts';
import { inExtrasFolder, libraryHint, matchingScope } from '../catalog/libraryMetadata.ts';
import type { Database } from '../database/db.ts';
import { isSampleFile, isSupplement } from '../media/fileInfo.ts';
import { invalid } from './integrations.ts';

/** The server's account. */
export const household = (ctx: AppContext) => ctx.services.connections.server();

// Mirror the parser's scope and mapped_files freshness test.
function files(details = false) {
  return `FROM library_files f JOIN library_items i ON i.id=f.library_item_id ${matchingScope}
    JOIN connections c ON c.id=i.connection_id AND c.credential_status='valid'
    LEFT JOIN library_metadata m ON m.file_id=f.id
    ${details ? `LEFT JOIN titles t ON t.id=m.title_id AND m.outcome='matched'
      LEFT JOIN published_titles p ON p.title_id=t.id AND p.connection_id=i.connection_id` : ''}
    WHERE f.is_video=1 AND c.id=:owner`;
}
const state = `CASE
  WHEN m.file_id IS NULL THEN 'pending'
  WHEN m.outcome='retry' THEN 'failed'
  WHEN m.outcome='unmatched' THEN 'unmatched'
  WHEN i.download_present!=1 THEN 'missing'
  WHEN max(i.synced_at,coalesce(s.confirmed_at,0))+s.fresh_ms<=:now THEN 'stale'
  WHEN m.next_at<=0 OR m.retry_step>0 THEN 'refreshFailed'
  ELSE 'ready' END`;

export function parserCounts(db: Database, now: number, owner: string) {
  const counts = { pending: 0, failed: 0, unmatched: 0, missing: 0, stale: 0, refreshFailed: 0, ready: 0 };
  const sources = new Map<string, { videos: number; reviewed: number; matched: number }>();
  let nextRetry: number | null = null;
  for (const row of db.all<{ instance: string; reason: keyof typeof counts; n: number; retry: number | null }>(
    `SELECT i.instance_id instance, ${state} reason, count(*) n,
      min(m.next_at) FILTER (WHERE m.retry_step>0 AND m.next_at>0) retry
      ${files()} GROUP BY i.instance_id, reason`, { now, owner },
  )) {
    counts[row.reason] += row.n;
    const source = sources.get(row.instance) ?? { videos: 0, reviewed: 0, matched: 0 };
    source.videos += row.n;
    if (row.reason !== 'pending' && row.reason !== 'failed') {
      source.reviewed += row.n;
      if (row.reason !== 'unmatched') source.matched += row.n;
    }
    sources.set(row.instance, source);
    if (row.retry !== null && (nextRetry === null || row.retry < nextRetry)) nextRetry = row.retry;
  }
  const libraryUnavailable = counts.missing + counts.stale;
  const libraryMatched = counts.ready + counts.refreshFailed + libraryUnavailable;
  // The dashboard counts retries as pending.
  const libraryPending = counts.pending + counts.failed;
  return {
    nextRetry, byInstance: Object.fromEntries(sources),
    videos: libraryMatched + counts.unmatched + libraryPending,
    libraryMatched, libraryPending, libraryUnavailable,
    libraryUnmatched: counts.unmatched, libraryFailed: counts.failed, libraryRefreshFailed: counts.refreshFailed,
  };
}

type FileIssue = {
  id: number; instance: string; account: string; path: string; name: string; parent: string;
  size: number | null; next: number | null; step: number | null; reason: string; present: number;
  title: string | null; visible: number | null; episodeKey: string | null;
};
const columns = `f.id,i.instance_id instance,i.connection_id account,f.path,f.short_name name,i.name parent,
  f.size_bytes size,m.next_at next,m.retry_step step,i.download_present present,
  t.title,p.visible,m.play_key episodeKey,${state} reason`;

// Only the signed-in administrator gets these names. Never return storage identifiers or raw failures.
// Bind retry to the exact reviewed file and outcome even if SQLite reuses an ID.
function describe(ctx: AppContext, row: FileIssue) {
  const { id, size, next } = row;
  const source = ctx.storage.integrations.find(i => i.config.id === row.instance)?.config.name ?? 'Another account';
  let reason = row.reason;
  if (reason === 'unmatched' && !libraryHint(row.name, row.parent, row.path))
    reason = isSampleFile(row.path, row.size) || isSupplement(row.name) || inExtrasFolder(row.path) ? 'skipped' : 'filename';
  const queued = next === 0;
  const retry = ['failed','refreshFailed','unmatched','filename'].includes(reason) && !queued &&
    row.present && ctx.config.catalog.token
    ? createHmac('sha256', ctx.config.masterKey).update('parser-retry-v1:' + JSON.stringify(row)).digest('hex')
    : undefined;
  const automatic = row.step && next && next > 0 ? { attempt: row.step, at: next } : undefined;
  // Publication is title-wide. An individual episode may still be missing.
  const episode = row.episodeKey?.match(/^episode:\d+:(\d+):(\d+)$/);
  // A file on its own can be listed without a folder. Then what it belongs to says more.
  const folder = row.path.split(/[\\/]/).slice(0, -1).join('/') || (row.parent !== row.name ? row.parent : '');
  return { id, name: row.name, folder: folder || undefined, source, size, reason, queued, retry, automatic,
    title: row.title ?? undefined, visible: row.title ? !!row.visible : undefined,
    episode: episode ? 'S' + episode[1] + ' E' + episode[2] : undefined };
}

const pageSize = 25;

export function reviewLibrary(ctx: AppContext, body: Record<string, unknown>, now: number) {
  const { query = '', after = 0, filter = 'issues' } = body;
  if (typeof query !== 'string' || query.length > 100 || /[\x00-\x1f]/.test(query) ||
      typeof after !== 'number' || !Number.isSafeInteger(after) || after < 0 ||
      typeof filter !== 'string' || !['issues','pending','unmatched','failed','unavailable','all'].includes(filter))
    invalid('Choose a status and enter up to 100 characters of a title, file or folder name.');
  const rows = ctx.db.all<FileIssue>(`SELECT ${columns} ${files(true)}
    AND f.id>:after AND (:query='' OR instr(lower(f.short_name),lower(:query))>0
      OR instr(lower(f.path),lower(:query))>0 OR instr(lower(i.name),lower(:query))>0
      OR instr(lower(t.title),lower(:query))>0)
    AND (:filter='all' OR (:filter='issues' AND reason!='ready') OR reason=:filter
      OR (:filter='failed' AND reason='refreshFailed')
      OR (:filter='unavailable' AND reason IN ('missing','stale')))
    ORDER BY f.id LIMIT :limit`, { owner: household(ctx), query: query.trim(), after, filter, now, limit: pageSize + 1 });
  const items = rows.slice(0, pageSize).map(row => describe(ctx, row));
  return { items, more: rows.length > pageSize };
}

export function retryLibraryFile(ctx: AppContext, body: Record<string, unknown>, now: number) {
  const { id, retry } = body;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || typeof retry !== 'string')
    invalid('Choose a file to retry.');
  const row = ctx.db.get<FileIssue>(`SELECT ${columns} ${files(true)}
    AND f.id=:id`, { id, now, owner: household(ctx) });
  if (!row || describe(ctx, row).retry !== retry)
    invalid('File changed or already queued. Refresh the file list.');
  ctx.db.run('UPDATE library_metadata SET next_at=0 WHERE file_id=:id', { id });
  ctx.services.scheduler.wake('library-metadata');
  return { message: 'Queued for the next check.' };
}
