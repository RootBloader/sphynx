import { existsSync, lstatSync, readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import type { Database } from './db.ts';

// Only prune recognized automatic files. Preserve manual exports, pre-reset
// snapshots, open SQLite files and backups managed by the operator.
export function pruneBackups(dir: string, keep: number, migrations = true) {
  if (!Number.isInteger(keep) || keep < 1 || !existsSync(dir)) return 0;
  let removed = 0;
  const prune = (folder: string, pattern: RegExp) => {
    if (!existsSync(folder) || !lstatSync(folder).isDirectory()) return;
    const copies = readdirSync(folder, {withFileTypes:true})
      .filter(entry => entry.isFile() && pattern.test(entry.name))
      .map(entry => path.join(folder,entry.name))
      .map(file => ({file, date:lstatSync(file).mtimeMs}))
      .sort((a,b) => b.date - a.date);
    for (const {file} of copies.slice(keep)) {
      if (['-journal','-shm','-wal'].some(ext => existsSync(file+ext))) continue;
      unlinkSync(file);
      removed++;
    }
  };
  if (migrations) prune(dir, /^app\.db\.pre-v[1-9]\d*\.bak$/);
  prune(path.join(dir,'backups'), /^app-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z\.db$/);
  prune(path.join(dir,'backups'), /^before-restore-\d+\.db$/);
  return removed;
}

// Leave a day for on-demand playback and pool turnover. Never remove profile
// history or storage mappings, even when their title is no longer scheduled.
function prunePool(db: Database, now: number) {
  return db.transaction(() => {
    const cold = db.all<{id:number}>(`SELECT id FROM titles
      WHERE in_discovery_pool=0 AND trending_rank IS NULL
        AND max(coalesce(metadata_fetched_at,0),coalesce(detail_at,0)) < :cutoff
        AND (metadata_expires_at IS NOT 0 OR id IN (SELECT title_id FROM play_checks))
        AND id NOT IN (SELECT title_id FROM play_checks WHERE checked_at>=:cutoff OR expires_at>:now)
        AND id NOT IN (SELECT title_id FROM published_titles WHERE visible=1)
        AND id NOT IN (SELECT title_id FROM watchlist)
        AND id NOT IN (SELECT title_id FROM library_metadata WHERE title_id IS NOT NULL)
        AND id NOT IN (SELECT title_id FROM watch_history WHERE title_id IS NOT NULL)
        AND id NOT IN (SELECT t.id FROM playback_progress p JOIN titles t
          ON t.media_type=CASE WHEN p.media_key LIKE 'movie:%' THEN 'movie' ELSE 'tv' END
          AND t.tmdb_id=CAST(substr(p.media_key,instr(p.media_key,':')+1) AS INTEGER))
      ORDER BY metadata_fetched_at,id LIMIT 100`, {cutoff:now-86400000,now});
    if (!cold.length) return 0;
    const params = {ids:JSON.stringify(cold.map(row=>row.id))};
    const ids = '(SELECT value FROM json_each(:ids))';
    // Results are keyed by media, not by the local title ID. Deleting them
    // also removes pack and evidence rows via the existing FK and triggers.
    db.run(`DELETE FROM discovery_results WHERE (connection_id,media_key) IN
      (SELECT connection_id,play_key FROM play_checks WHERE title_id IN ${ids}) AND expires_at<=:now`, {...params,now});
    db.run(`DELETE FROM titles WHERE id IN ${ids} AND id NOT IN (SELECT title_id FROM published_titles)`,params);
    // Offline clients need the original revision and TMDB key for removals.
    // Keep a lightweight tombstone until a future metadata save restores it.
    for (const table of ['play_checks','pool_visits','episode_orders','seasons','title_aliases','title_external_ids'])
      db.run(`DELETE FROM ${table} WHERE title_id IN ${ids}`,params);
    db.run(`UPDATE titles SET metadata_expires_at=0,detail_at=NULL,cast_json=NULL,crew_json=NULL,
      overview=NULL,genres_json=NULL,release_windows=NULL,poster_path=NULL,backdrop_path=NULL,logo_path=NULL
      WHERE id IN ${ids}`,params);
    return cold.length;
  });
}

export function pruneCatalog(db: Database, now: number, restrictPool = true) {
  const retired = restrictPool ? prunePool(db,now) : 0;
  const cutoff = now - 7 * 86400000;
  // Limit each batch. The job repeats while there is more. SQLite reuses freed pages without a blocking VACUUM.
  const observations = db.run(`DELETE FROM release_availability WHERE (release_id,acquirer) IN (
    SELECT release_id,acquirer FROM release_availability WHERE expires_at<:cutoff ORDER BY expires_at LIMIT 1000
  )`,{cutoff}).changes;
  const releaseIds = db.run(`DELETE FROM releases WHERE release_id IN (
    SELECT h.release_id FROM releases h WHERE h.last_seen_at<:cutoff
      AND NOT EXISTS(SELECT 1 FROM release_availability WHERE release_id=h.release_id)
      AND NOT EXISTS(SELECT 1 FROM discovery_evidence WHERE release_id=h.release_id)
      AND NOT EXISTS(SELECT 1 FROM discovery_packs WHERE release_id=h.release_id)
      AND h.release_id NOT IN (SELECT release_id FROM library_items WHERE release_id IS NOT NULL)
      AND h.release_id NOT IN (SELECT release_id FROM verified_files)
    LIMIT 10000
  )`,{cutoff}).changes;
  db.run("DELETE FROM acquisitions WHERE state!='pending' AND started_at<:cutoff",{cutoff});
  return {observations,releaseIds,retired,more: retired===100 || observations===1000 || releaseIds===10000};
}
