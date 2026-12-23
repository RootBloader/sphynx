import { parseNameHints } from './fileInfo.ts';

export function releaseHeight(
  kind: 'movie' | 'tv',
  name: string,
  height: number | null,
  requireSource: boolean,
) {
  // A movie with no resolution must not end discovery or consume its first alert.
  if (kind === 'movie' && (height ?? 0) <= 0) return -1;
  if (requireSource && !parseNameHints(name).source) return -1;
  return height ?? 0;
}

// Keep valid cached versions when unknown sources are turned off. Updating a provider row rebuilds its
// discovery_evidence via the same triggers as a normal lookup.
export function removeUnknownMovieSources(db: import('../database/db.ts').Database) {
  let cursor = 0;
  for (;;) {
    const rows = db.all<{
      row: number;
      c: string;
      key: string;
      provider: string;
      id: number;
      json: string;
    }>(
      `
    SELECT r.rowid row,r.connection_id c,r.media_key key,r.provider,t.id,r.candidates json
    FROM discovery_results r JOIN titles t ON t.media_type='movie' AND t.tmdb_id=CAST(substr(r.media_key,7) AS INTEGER)
    WHERE r.rowid>:cursor AND r.media_key LIKE 'movie:%' AND r.provider!='library' AND r.candidates!='[]'
    ORDER BY r.rowid LIMIT 128`,
      { cursor },
    );
    if (!rows.length) return;
    cursor = rows.at(-1)!.row;
    for (const { c, key, provider, id, json } of rows) {
      const source = JSON.parse(json) as { name: string }[];
      const remaining = source.filter(r => typeof r.name === 'string' && parseNameHints(r.name).source);
      if (source.length === remaining.length) continue;
      db.run(
        `UPDATE discovery_results SET candidates=:remaining,revision='refiltered'
      WHERE connection_id=:c AND media_key=:key AND provider=:provider`,
        { c, key, provider, remaining: JSON.stringify(remaining) },
      );
      db.run(
        `DELETE FROM play_checks WHERE connection_id=:c AND play_key=:key AND state='account_access_required'
      AND NOT EXISTS(SELECT 1 FROM discovery_evidence WHERE connection_id=:c AND media_key=:key AND available_until IS NOT NULL)`,
        { c, key },
      );
      db.run('DELETE FROM pool_visits WHERE connection_id=:c AND title_id=:id', { c, id });
    }
  }
}
