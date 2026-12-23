import { releaseParams, waitingForHome, type ReleaseSettings } from './homeRelease.ts';
import type { Database } from '../database/db.ts';

// Sample completed batches, independently of whether an admin has the page open.
// Rechecking an episode or renewing a result cannot increase the first-pass rate.
export class ScanProgress {
  private samples: { at: number; total: number; checked: number }[] = [];

  record(db: Database, at: number, settings: ReleaseSettings = {}) {
    const { total, checked } = db.get<{total: number; checked: number}>(
      `SELECT count(*) total, count(*) FILTER (WHERE id IN (SELECT title_id FROM play_checks)) checked
       FROM titles t WHERE in_discovery_pool=1 AND (NOT ${waitingForHome}
       OR id IN (SELECT title_id FROM published_titles WHERE visible=1))`, releaseParams(settings, at))!;
    this.sample(at, total, checked);
  }

  sample(at: number, total: number, checked: number) {
    const last = this.samples.at(-1);
    if (last && (last.total !== total || last.checked > checked || at <= last.at)) this.samples = [];
    this.samples = this.samples.filter(s => at - s.at <= 900_000);
    this.samples.push({ at, total, checked });
  }

  minutes(now: number, total: number, checked: number) {
    const first = this.samples[0], last = this.samples.at(-1);
    if (!first || !last || last.total !== total || checked < last.checked || checked >= total ||
        now - last.at > 900_000 || last.at - first.at < 30_000 || last.checked <= first.checked) return null;
    return Math.ceil((total - checked) * (last.at - first.at) / (last.checked - first.checked) / 60_000);
  }
}

// Count each title once, even with multiple accounts, files or episode checks.
export function poolSummary(db: Database, now: number, settings: ReleaseSettings = {}) {
  return db.get<{ total:number; held:number; unchecked:number; fresh:number; waiting:number; unavailable:number;
    expired:number; retry:number; pending:number }>(
    `WITH checks AS (
       SELECT title_id,
         max(CASE WHEN expires_at<=:now OR state='stale' THEN 0
                  WHEN state='temporary_error' THEN 1
                  WHEN state IN ('ready','account_access_required') THEN 3 ELSE 2 END) AS result
       FROM play_checks GROUP BY title_id
     ), pool AS (
       SELECT CASE WHEN ${waitingForHome} AND t.id NOT IN (SELECT title_id FROM published_titles WHERE visible=1)
         THEN -1 ELSE result END result, t.id NOT IN (SELECT title_id FROM published_titles WHERE visible=1) AS hidden
       FROM titles t LEFT JOIN checks ON checks.title_id=t.id WHERE t.in_discovery_pool=1
     )
     SELECT count(*) total, count(*) FILTER (WHERE result=-1) held, count(*) FILTER (WHERE result IS NULL) unchecked,
       count(*) FILTER (WHERE result>=2) fresh,
       count(*) FILTER (WHERE hidden AND result IS NULL) waiting,
       count(*) FILTER (WHERE hidden AND result=0) expired,
       count(*) FILTER (WHERE hidden AND result=1) retry,
       count(*) FILTER (WHERE hidden AND result=2) unavailable,
       count(*) FILTER (WHERE hidden AND result=3) pending
     FROM pool`, { now, ...releaseParams(settings, now) })!;
}
