import type { PlayKey } from '../contracts.ts';
import type { Database } from '../database/db.ts';
import type { Row } from './tmdb.ts';
import { isPlaceholder } from './episodeOrder.ts';

// Rank actual viewing activity. A reset, or a position under the 10 seconds a
// resume needs, affects only its own episode. A finished special cannot advance
// (or displace) a regular season. Explicit removals must still win, even at
// position zero.
export const queueActivity = `(
  p.hidden=1 OR p.media_key NOT LIKE 'episode:%' OR
  (p.completed=1 AND p.media_key NOT LIKE 'episode:%:0:%') OR
  (p.completed=0 AND p.position_seconds>=10)
)`;

// A viewer's place in a show is the last episode they played. Marking others doesn't move
// it. Marks decide only where nothing was played, & don't bring back a show that was removed.
export const latestPlay = 'coalesce(p.played_at,0) DESC,p.hidden DESC,p.watched_at DESC,p.media_key';

/** What the watching window counts from. A mark doesn't extend it for a show that was played. */
export const lastPlayed = 'coalesce(p.played_at,p.watched_at)';

// Regular episodes that aired shortly before watchlisting can still fill a gap.
export const episodeLookbackDays = 30;

export const watchingWindow = (days = 90) => days * 86400000;

// General discovery is account-wide. A one-off lookup never grants eligibility.
export const scheduledTitle = `(t.in_discovery_pool=1 OR t.trending_rank IS NOT NULL OR
  EXISTS (SELECT 1 FROM pending_discovery w WHERE w.connection_id=:c AND w.title_id=t.id AND w.watch_until>:now))`;

// A watchlisted series needs discovery of gaps, not blanket renewal of positive checks.
export const renewalTitle = `(t.in_discovery_pool=1 OR t.trending_rank IS NOT NULL OR
  (t.media_type='movie' AND EXISTS (SELECT 1 FROM pending_discovery w WHERE w.connection_id=:c AND w.title_id=t.id AND w.watch_until>:now)))`;

// Outside the scheduled catalog renew only the exact resume or successor for
// each profile. A previous search on the same series grants no other renewals.
export function personalRenewals(db: Database, c: string, now: number, days = 90) {
  const recent = db.all<Row & { profile_id:string; media_key:PlayKey; completed:number }>(
    `WITH ranked AS (
       SELECT t.id,p.profile_id,p.media_key,p.completed,p.hidden,p.position_seconds,${lastPlayed} AS active_at,
         row_number() OVER (PARTITION BY t.id,p.profile_id ORDER BY ${latestPlay}) priority
       FROM playback_progress p JOIN titles t
         ON t.media_type=CASE WHEN p.media_key LIKE 'movie:%' THEN 'movie' ELSE 'tv' END
         AND t.tmdb_id=CAST(substr(p.media_key,instr(p.media_key,':')+1) AS INTEGER)
       WHERE p.connection_id=:c AND ${queueActivity} AND NOT ${renewalTitle}
     ) SELECT t.*,r.profile_id,r.media_key,r.completed FROM ranked r JOIN titles t ON t.id=r.id
       WHERE r.priority=1 AND r.active_at>:since AND r.hidden=0 AND (r.position_seconds>=10 OR r.completed=1)`,
    {c,now,since:now-watchingWindow(days)});
  const keys = new Set<PlayKey>();
  const today = new Date(now).toISOString().slice(0,10);
  for (const row of recent) {
    if (!row.completed) keys.add(row.media_key);
    else if (row.media_type === 'tv') {
      const next = successor(db,c,row.profile_id,row,row.media_key,today);
      if (next && 'playKey' in next) keys.add(next.playKey);
    }
  }
  return JSON.stringify([...keys]);
}

export function seriesAnchor(db: Database, c: string, profile: string, tmdb: number) {
  return db.get<{ media_key: string; watched_at: number; active_at: number; hidden: number; completed: number }>(
    `SELECT media_key,watched_at,${lastPlayed} AS active_at,hidden,completed FROM playback_progress p
     WHERE connection_id=:c AND profile_id=:profile AND media_key GLOB :pattern AND ${queueActivity}
     ORDER BY ${latestPlay} LIMIT 1`,
    { c, profile, pattern: 'episode:' + tmdb + ':*' },
  );
}

// Both publication and discovery walk the same metadata ordering. A missing season
// needs metadata, never a guess.
// `key` is the latest activity, so a removal further on is always older than it
// and no longer applies.
export function successor(db: Database, c: string, profile: string, row: Row, key: string, today: string):
  { playKey: PlayKey; resetAt: number | null; aired: boolean } | { loadSeason: number } | undefined {
  const parts = key.split(':');
  let season = Number(parts[2]), episode = Number(parts[3]);
  if (!season || !episode) return;
  // Go on in episode order like autoplay, also through episodes watched before. Skip what was
  // finished since, such as the rest of a combined file, and what was only marked as played.
  // Going back to an episode that was already finished goes through the marked ones too.
  const from = db.get<{ played_at: number | null; rewatch: number }>(
    `SELECT played_at,rewatch FROM playback_progress
     WHERE connection_id=:c AND profile_id=:profile AND media_key=:key`, { c, profile, key });
  for (;;) {
    const params = { id: row.id, season, episode };
    const next = db.get<{ n: number; air_date: string | null; reset_at: number | null }>(
      `SELECT e.episode_number n,e.air_date,
         CASE WHEN p.completed=0 AND p.position_seconds<10 THEN p.watched_at END AS reset_at
       FROM episodes e
       LEFT JOIN playback_progress p ON p.connection_id=:c AND p.profile_id=:profile
         AND p.media_key=:prefix||e.season_number||':'||e.episode_number
       WHERE e.title_id=:id AND e.season_number=:season AND e.episode_number>:episode
         AND (p.completed IS NOT 1 OR e.air_date>:today
           OR (p.watched_at<:played AND (p.position_seconds>=10 OR :rewatch))) AND NOT ${isPlaceholder}
       ORDER BY e.episode_number LIMIT 1`,
      { ...params, c, profile, played: from?.played_at ?? 0, rewatch: from?.rewatch ?? 0, prefix: 'episode:' + row.tmdb_id + ':', today },
    );
    if (next) {
      if (next.air_date && next.air_date > today) return;
      return { playKey: `episode:${row.tmdb_id}:${season}:${next.n}`, resetAt: next.reset_at, aired: !!next.air_date };
    }
    // Cross only a fully known season. Episode numbers need not be contiguous.
    const boundary = db.get<{ n: number }>(
      `SELECT season_number n FROM seasons WHERE title_id=:id AND season_number>:season AND episode_count>0
       AND EXISTS (SELECT 1 FROM seasons s WHERE s.title_id=:id AND s.season_number=:season
         AND s.episode_count>0 AND s.episode_count=(SELECT count(*) FROM episodes
           WHERE title_id=:id AND season_number=:season AND episode_number>0)
         AND (:episode=0 OR EXISTS (SELECT 1 FROM episodes
           WHERE title_id=:id AND season_number=:season AND episode_number=:episode)))
       ORDER BY season_number LIMIT 1`, params);
    if (!boundary) return;
    season = boundary.n;
    episode = 0;
    if (!db.get('SELECT 1 FROM episodes WHERE title_id=:id AND season_number=:season AND episode_number>0',
      { id: row.id, season })) return { loadSeason: season };
  }
}
