import type { Database } from '../database/db.ts';

// Keep change tracking on the SQLite connection, including cascades and rollbacks.
// The counter lives in memory. Progress, activity, failed searches and scheduler
// bookkeeping do not invalidate the shared catalog.
export function trackCatalog(db: Database) {
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS catalog_clock (generation INTEGER NOT NULL);
    INSERT INTO catalog_clock SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM catalog_clock)`);
  const tables = [
    'titles', 'seasons', 'episodes', 'genre_names', 'play_checks', 'verified_files',
    'library_metadata', 'library_items', 'library_files', 'release_files', 'storage_instances', 'discovery_evidence', 'discovery_results',
    'published_titles',
  ];
  for (const table of tables) {
    for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
      const sides = event === 'INSERT' ? ['NEW'] : event === 'DELETE' ? ['OLD'] : ['OLD','NEW'];
      let condition = '';
      if (event === 'UPDATE' && table === 'titles') {
        // Refreshing credits, episode runtime, pool membership or a detail timestamp
        // alone cannot change the published rows, ranking or release eligibility.
        condition = ['id','media_type','tmdb_id','title','year','overview','poster_path','backdrop_path',
          'logo_path','release_date','release_windows','genres_json','vote_average','vote_count',
          'content_rating','metadata_fetched_at','popularity','trending_rank']
          .map(field => `OLD.${field} IS NOT NEW.${field}`).join(' OR ');
      } else if (event === 'UPDATE' && table === 'library_metadata') {
        condition = ['file_id','title_id','play_key','outcome']
          .map(field => `OLD.${field} IS NOT NEW.${field}`).join(' OR ');
      } else if (event === 'UPDATE' && table === 'storage_instances') {
        condition = 'OLD.active IS NOT NEW.active OR OLD.relist IS NOT NEW.relist OR OLD.fresh_ms IS NOT NEW.fresh_ms';
      } else if (table === 'play_checks') {
        condition = sides.map(s => s + ".state IN ('ready','account_access_required')").join(' OR ');
      } else if (table === 'discovery_results' || table === 'discovery_evidence') {
        condition = sides.map(s => `EXISTS (SELECT 1 FROM play_checks
          WHERE connection_id=${s}.connection_id AND play_key=${s}.media_key AND state='account_access_required')`).join(' OR ');
      }
      db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS track_${table}_${event} AFTER ${event} ON main.${table}
        ${condition ? 'WHEN '+condition : ''} BEGIN UPDATE catalog_clock SET generation=generation+1; END`);
    }
  }
  db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS track_credentials AFTER UPDATE OF credential_status ON main.connections
    WHEN OLD.credential_status IS NOT NEW.credential_status BEGIN UPDATE catalog_clock SET generation=generation+1; END`);
}

export function catalogStamp(db: Database, providers: string[]) {
  return JSON.stringify([db.get<{generation:number}>('SELECT generation FROM catalog_clock')!.generation,
    db.get<{data_version:number}>('PRAGMA data_version')!.data_version, providers]);
}
