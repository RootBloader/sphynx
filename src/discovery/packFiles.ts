import { coordinates, inventoryMatch, inventoryParams } from '../catalog/episodeOrder.ts';
import { specialsFor } from '../catalog/specials.ts';
import type { Candidate, DiscoveryQuery } from '../contracts.ts';
import type { Database } from '../database/db.ts';
import { episodeMarker } from '../media/fileInfo.ts';
import { match, matchFile, merge } from './match.ts';

/** Whether a source lists this release as a pack of the wanted season under the show's own name. */
export function listedPack(db: Database, q: DiscoveryQuery, releaseId: string, now: number) {
  return !!db.get(`SELECT 1 FROM discovery_packs p JOIN discovery_results r USING(connection_id,media_key,provider)
    WHERE p.connection_id=:account AND p.media_key GLOB :season AND p.release_id=:releaseId AND r.expires_at>:now LIMIT 1`,
    { account: q.connectionId, season: q.key.slice(0, q.key.lastIndexOf(':') + 1) + '*', releaseId, now });
}

// Only reuse a release returned for this account, provider revision and series.
// A derived match must never authorize another match or extend the original TTL.
export function packFiles(db: Database, q: DiscoveryQuery, provider: string, revision: string, now: number, regular = revision) {
  const [, series, season, episode] = q.key.split(':');
  if (!episode || provider === 'library') return [];
  const prefix = `episode:${series}:${season}:`;
  const { pairs, last } = inventoryParams(q);
  const limit = q.specials ? 5000 : 200;
  const rows = db.all<{releaseId: string; name: string; bytes: number | null}>(
    `SELECT DISTINCT o.release_id releaseId,f.name,f.bytes
       FROM discovery_results r JOIN json_each(r.candidates) j
       JOIN release_availability o ON o.release_id=json_extract(j.value,'$.releaseId')
       JOIN release_episode_files f ON f.release_id=o.release_id AND ${inventoryMatch}
       WHERE r.connection_id=:account AND r.media_key GLOB :pattern AND r.media_key<>:key
         AND r.provider=:provider AND r.revision=:revision AND r.expires_at>:now
         AND json_extract(j.value,'$.authorized')=1 AND json_extract(j.value,'$.confidence')>=0.9
         AND json_extract(j.value,'$.key')=r.media_key AND json_extract(j.value,'$.packFile') IS NULL
         AND json_extract(j.value,'$.libraryFileId') IS NULL
         AND o.state='ready' AND o.expires_at>:now
       LIMIT :limit`,
    {account:q.connectionId, pattern:prefix+'*', key:q.key, provider, revision, now, pairs, last, limit});
  // A full-series pack may first be found in a different season. Only an
  // explicit playable file for this exact episode can cross that boundary.
  rows.push(...db.all<typeof rows[number]>(
    `SELECT DISTINCT f.release_id releaseId,f.name,f.bytes
       FROM discovery_packs p JOIN discovery_results r USING(connection_id,media_key,provider)
       JOIN release_availability o ON o.release_id=p.release_id
       JOIN release_episode_files f ON f.release_id=p.release_id
       WHERE p.connection_id=:account AND p.media_key GLOB :pattern AND p.provider=:provider
         AND r.revision IN (:revision,:regular) AND r.expires_at>:now AND o.state='ready' AND o.expires_at>:now
         AND ${inventoryMatch} LIMIT :limit`,
    {account:q.connectionId, pattern:'episode:'+series+':*', provider, revision, regular, now, pairs, last, limit}));
  const found: Candidate[] = [];
  const titled = q.titled ? titledFiles(db, q, provider, revision, regular, now) : [];
  const fitting = new Set(rows.filter(f => titled.length && q.titled!.fits(f.name)).map(f => f.releaseId));
  for (const file of titled) {
    if (fitting.has(file.releaseId)) continue;
    const candidate = match(q, {releaseId:file.releaseId, name:file.name, sizeBytes:file.bytes ?? undefined, authorized:true}, provider);
    if (candidate) found.push({...candidate, packFile:true, titled:true});
  }
  const moved = new Set(found.map(m => m.releaseId));
  for (const file of rows) {
    if (moved.has(file.releaseId)) continue;
    const candidate = matchFile(q, {releaseId:file.releaseId, name:file.name, sizeBytes:file.bytes ?? undefined, authorized:true}, provider,
      () => listedPack(db, q, file.releaseId, now));
    if (candidate) found.push({...candidate, packFile:true});
  }
  return merge(found);
}

/** Files of the same packs that have this episode's title and another's number, renamed to this number. */
function titledFiles(db: Database, q: DiscoveryQuery, provider: string, revision: string, regular: string, now: number) {
  const [, series, season] = q.key.split(':');
  const [[s, n]] = coordinates(q) as [[number, number]];
  return db.all<{releaseId: string; name: string; bytes: number | null}>(
    `SELECT f.release_id releaseId,f.name,f.bytes FROM release_episode_files f
       JOIN release_availability o ON o.release_id=f.release_id AND o.state='ready' AND o.expires_at>:now
       WHERE f.season>0 AND instr(lower(f.name),:word) AND f.release_id IN (
         SELECT json_extract(j.value,'$.releaseId') FROM discovery_results r JOIN json_each(r.candidates) j
           WHERE r.connection_id=:account AND r.media_key GLOB :season AND r.provider=:provider AND r.revision=:revision AND r.expires_at>:now
             AND json_extract(j.value,'$.authorized')=1 AND json_extract(j.value,'$.confidence')>=0.9
             AND json_extract(j.value,'$.key')=r.media_key AND json_extract(j.value,'$.packFile') IS NULL
             AND json_extract(j.value,'$.libraryFileId') IS NULL
         UNION SELECT p.release_id FROM discovery_packs p JOIN discovery_results r USING(connection_id,media_key,provider)
           WHERE p.connection_id=:account AND p.media_key GLOB :series AND p.provider=:provider
             AND r.revision IN (:revision,:regular) AND r.expires_at>:now)
       GROUP BY f.release_id,f.name LIMIT 500`,
    { account: q.connectionId, provider, revision, regular, now, word: q.titled!.word,
      season: `episode:${series}:${season}:*`, series: `episode:${series}:*` })
    .filter(f => q.titled!.holds(f.name)).map(f => {
      const marker = episodeMarker(f.name)!, pad = (part: number) => String(part).padStart(2, '0');
      return { ...f, name: f.name.slice(0, marker.index) + `S${pad(s)}E${pad(n)}` + f.name.slice(marker.end) };
    });
}

// Placeholders belong to one season's numbering.
const sameSeason = (q: DiscoveryQuery, key: string) => key.split(':')[2] === q.key.split(':')[2] ? q.placeholders : undefined;

// A cached pack can contradict a long-lived miss before the viewer ever opens the
// show. Retire only the misses backed by exact files. Normal discovery still owns
// provider authorization, release lifetimes, availability and playback.
export function invalidatePackMisses(
  db: Database, q: DiscoveryQuery, titleId: number, verified: Set<string>, now: number,
  /** Whether the pack would be accepted for this regular episode when it's checked again. */
  agrees: (releaseId: string, name: string, season: number, episode: number) => boolean = () => true,
) {
  if (!verified.size || !q.key.startsWith('episode:')) return;
  const params = { c: q.connectionId, titleId, key: q.key, now };
  const misses = db.all<{ play_key: DiscoveryQuery['key'] }>(
    `SELECT play_key FROM play_checks WHERE connection_id=:c AND title_id=:titleId
       AND state='unavailable' AND expires_at>:now AND play_key<>:key`, params);
  if (!misses.length) return;

  const specials = misses.some(m => m.play_key.split(':')[2] === '0') ? specialsFor(db, titleId) : undefined;
  const last = specials ? JSON.stringify(specials.last) : null;
  const targets = misses.flatMap(({play_key}) =>
    coordinates({...q,key:play_key,dated:undefined,absolute:undefined,placeholders:sameSeason(q,play_key)}).map(([season,episode]) => ({key:play_key,season,episode})));
  const files = db.all<{ key: DiscoveryQuery['key']; releaseId: string; name: string; bytes: number | null }>(
    `SELECT json_extract(j.value,'$.key') AS key,f.release_id AS releaseId,f.name,f.bytes
       FROM json_each(:misses) j CROSS JOIN json_each(:releaseIds) h
       JOIN release_episode_files f ON f.release_id=h.value
         AND ((f.season=json_extract(j.value,'$.season') AND f.episode=json_extract(j.value,'$.episode'))
           OR (json_extract(j.value,'$.season')=0 AND (f.season IN (0,-3)
             OR f.episode>(SELECT value FROM json_each(:last) WHERE key=CAST(f.season AS TEXT)))))
       JOIN release_availability o ON o.release_id=f.release_id AND o.state='ready' AND o.expires_at>:now`,
    { now, last, misses: JSON.stringify(targets), releaseIds: JSON.stringify([...verified]) });
  const reset = new Set<string>();
  for (const { key, releaseId, name, bytes } of files) {
    if (reset.has(key)) continue;
    const sibling = { ...q, key, specials: key.split(':')[2] === '0' ? specials : undefined, dated: undefined, absolute: undefined, episodeName: undefined, placeholders: sameSeason(q, key), seasonLengths: key.split(':')[2] === '1' ? q.seasonLengths : undefined };
    if (!match(sibling, {releaseId, name, sizeBytes:bytes ?? undefined, authorized:true}, 'storage')) continue;
    const [, , season, episode] = key.split(':');
    if (season === '0' || sibling.seasonLengths || agrees(releaseId, name, Number(season), Number(episode))) reset.add(key);
  }
  if (reset.size) db.run(
    `DELETE FROM play_checks WHERE connection_id=:c AND title_id=:titleId AND state='unavailable'
       AND play_key IN (SELECT value FROM json_each(:keys))`,
    { c:q.connectionId, titleId, keys:JSON.stringify([...reset]) });
}
