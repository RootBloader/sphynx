import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { Database } from '../database/db.ts';
import { activity } from './events.ts';

// Called with the scheduler and client API stopped. Keep title and file IDs stable
// for watchlists, playback history and devices that still have an older catalog.
export function resetLibrary(db: Database, dataDir: string, now = Date.now()) {
  const folder = path.join(dataDir, 'backups');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  db.run('VACUUM INTO :file', { file: path.join(folder, 'before-library-reset-' + now + '.db') });
  db.transaction(() => {
    db.exec(`
      DELETE FROM library_metadata;
      DELETE FROM play_checks;
      DELETE FROM discovery_results;
      DELETE FROM release_availability;
      DELETE FROM pool_visits;
      UPDATE titles SET in_discovery_pool=0 WHERE in_discovery_pool=1;
      UPDATE connections SET library_synced_at=NULL, catalog_checked_at=NULL;
      UPDATE storage_instances SET checked_at=NULL, revision=NULL, full_at=NULL;
      WITH revisions AS MATERIALIZED (
        SELECT connection_id, MAX(revision)+1 AS next FROM published_titles GROUP BY connection_id
      )
      UPDATE published_titles SET visible=0, discovery_key=NULL, discovery_until=NULL,
        revision=(SELECT next FROM revisions WHERE connection_id=published_titles.connection_id)
        WHERE visible=1;
    `);
    db.run(`UPDATE job_state SET next_run_at=:now, last_success_at=NULL, last_error=NULL,
            failure_count=0, status='idle'
            WHERE name IN ('library-sync','library-metadata','tmdb-pool','tmdb-trending','catalog-refresh')`, { now });
    activity(db, 'Library', 'Catalog rebuild started. A backup was saved.');
  });
}
