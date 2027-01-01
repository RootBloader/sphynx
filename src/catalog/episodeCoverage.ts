import { episodeLookbackDays, lastPlayed, latestPlay, queueActivity, renewalTitle, scheduledTitle, watchingWindow } from './continuation.ts';
import { schedule, type Schedule } from '../config/schedule.ts';
import type { Database } from '../database/db.ts';
import type { PlayKey } from '../contracts.ts';
import type { Metadata, Row } from './tmdb.ts';

type Focus = { titleId: number; season: number; after: number; until: number };
type Choice = { titleId: number; playKey: PlayKey };

// A request only records intent. The existing refresh job owns all network work,
// so opening a 2,000-episode season cannot start thousands of provider requests.
export class EpisodeCoverage {
  private readonly settings: Partial<Schedule> & {restrictPool?:boolean; continueWatchingDays?:number};
  constructor(settings: Partial<Schedule> & {restrictPool?:boolean; continueWatchingDays?:number} = {}) {
    this.settings = settings;
  }
  private get eligible() {
    return this.settings.restrictPool === false ? '(1 OR ' + scheduledTitle + ')' : scheduledTitle;
  }
  private readonly focus = new Map<string, Focus[]>();

  prioritize(c: string, titleId: number, season: number, after: number, until: number) {
    const recent = this.focus.get(c) ?? [];
    this.focus.delete(c);
    this.focus.set(
      c,
      [
        { titleId, season, after, until },
        ...recent.filter((f) => f.titleId !== titleId || f.season !== season || (after === 0 && f.after > 0)),
      ].slice(0, 8),
    );
    if (this.focus.size > 128) this.focus.delete(this.focus.keys().next().value!);
  }

  private browsing(db: Database, c: string, now: number) {
    return (this.focus.get(c) ?? []).filter(f => f.until > now && db.get(
      `SELECT 1 FROM titles t WHERE t.id=:id AND ${this.eligible}`, {id:f.titleId,c,now}));
  }

  private recentProgress(db: Database, c: string, now: number) {
    // Progress survives restarts. Use actual TMDB ordering, never arithmetic
    // on episode numbers, and keep specials out of regular autoplay.
    return db.all<Focus>(
      `SELECT e.title_id AS titleId,e.season_number AS season,e.episode_number AS "after"
       FROM (
         SELECT media_key FROM (
           SELECT *,row_number() OVER (PARTITION BY profile_id,substr(media_key,9,instr(substr(media_key,9),':')-1)
             ORDER BY ${latestPlay}) AS priority
           FROM playback_progress p WHERE connection_id=:c AND media_key LIKE 'episode:%' AND ${queueActivity}
         ) p WHERE priority=1 AND ${lastPlayed}>:since AND hidden=0 AND (completed=1 OR position_seconds>=10)
         ORDER BY watched_at DESC LIMIT 4
       ) p
       JOIN titles t ON t.media_type='tv' AND t.tmdb_id=cast(substr(p.media_key,9) AS INTEGER)
       JOIN episodes e ON e.title_id=t.id AND p.media_key='episode:'||t.tmdb_id||':'||e.season_number||':'||e.episode_number`,
      { c, since: now - Math.min(watchingWindow(this.settings.continueWatchingDays),schedule(this.settings).detailHours * 3600000) },
    );
  }

  private readonly cooldowns = new Map<number, number>();

  // Fill at most one unhydrated season per pass. Give a viewer at the
  // season boundary first priority, then fill latest seasons and specials.
  async warm(db: Database, c: string, now: number, ahead: number, metadata: Metadata, signal: AbortSignal) {
    const timing = schedule(this.settings);
    for (const [id, expires] of this.cooldowns) if (expires <= now) this.cooldowns.delete(id);
    const focus = [
      ...this.recentProgress(db, c, now),
      ...this.browsing(db,c,now),
    ].filter(f => f.after && f.season > 0);
    const next = db.get<{ id: number; title_id: number; season_number: number }>(
      `WITH boundaries AS (
        SELECT s.id FROM json_each(:focus) f JOIN seasons s
          ON s.title_id=json_extract(f.value,'$.titleId')
          AND s.season_number=(SELECT min(season_number) FROM seasons WHERE title_id=s.title_id
            AND season_number>json_extract(f.value,'$.season') AND episode_count>0)
        WHERE (SELECT count(*) FROM episodes WHERE title_id=s.title_id
          AND season_number=json_extract(f.value,'$.season') AND episode_number>json_extract(f.value,'$.after'))<:ahead
      )
      SELECT s.id,s.title_id,s.season_number
      FROM seasons s JOIN titles t ON t.id=s.title_id
      LEFT JOIN published_titles p ON p.title_id=t.id AND p.connection_id=:c
      LEFT JOIN (SELECT title_id,max(added_at) added_at FROM pending_discovery WHERE connection_id=:c AND watch_until>:now GROUP BY title_id) w ON w.title_id=t.id
      WHERE s.episode_count>0 AND (s.episodes_at IS NULL OR s.episodes_at<:stale)
        AND s.id NOT IN (SELECT value FROM json_each(:cooldowns))
        AND (s.id IN boundaries OR ((p.visible=1 OR (w.added_at IS NOT NULL AND coalesce(t.status,'') NOT IN ('Ended','Canceled')))
          AND (t.in_discovery_pool=1 OR t.trending_rank IS NOT NULL OR coalesce(t.status,'') NOT IN ('Ended','Canceled')) AND ${this.eligible} AND (s.season_number=0 OR
             s.season_number=(SELECT max(season_number) FROM seasons WHERE title_id=t.id AND episode_count>0))))
      ORDER BY s.id IN boundaries DESC,w.added_at DESC,s.episodes_at,t.popularity DESC,s.season_number DESC LIMIT 1`,
      {
        c,
        now, focus: JSON.stringify(focus),
        ahead,
        stale: now - timing.detailHours * 3600000,
        cooldowns: JSON.stringify([...this.cooldowns.keys()]),
      },
    );
    if (!next) return;
    const row = db.get<Row>('SELECT * FROM titles WHERE id=:id', { id: next.title_id });
    if (!row) return;
    try {
      await metadata.episodes(row, next.season_number, signal);
    } catch {
      signal.throwIfAborted();
      this.cooldowns.set(next.id, now + timing.errorMinutes * 60000);
    }
  }

  plan(
    db: Database,
    c: string,
    now: number,
    ahead: number,
    budget: number,
    skip: (key: PlayKey) => boolean,
  ): Map<PlayKey, Row> {
    const work = new Map<PlayKey, Row>();
    if (!budget || !ahead) return work;
    const today = new Date(now).toISOString().slice(0, 10);
    const add = ({ titleId, playKey }: Choice) => {
      if (work.size >= budget || skip(playKey) || work.has(playKey)) return;
      const row = db.get<Row>('SELECT * FROM titles WHERE id=:titleId', { titleId });
      if (row) work.set(playKey, row);
    };
    const watching = this.recentProgress(db, c, now);
    for (const f of [...watching, ...this.browsing(db,c,now)]) {
      const picks = db.all<Choice>(
        `WITH targets AS (
          SELECT t.id AS titleId,'episode:'||t.tmdb_id||':'||e.season_number||':'||e.episode_number AS playKey
          FROM episodes e JOIN titles t ON e.title_id=t.id
          WHERE t.id=:id AND e.episode_number>0 AND (
            (e.season_number=:season AND e.episode_number>:after) OR
            (:season>0 AND :after>0 AND e.season_number=(SELECT min(season_number) FROM seasons
              WHERE title_id=:id AND season_number>:season AND episode_count>0)))
          AND (e.air_date IS NULL OR e.air_date<=:today)
          ORDER BY e.season_number,e.episode_number LIMIT :ahead
        ) SELECT * FROM targets x WHERE NOT EXISTS(
          SELECT 1 FROM play_checks p WHERE p.connection_id=:c AND p.play_key=x.playKey AND p.expires_at>:now
            AND (p.state!='unavailable' OR p.checked_at>:cutoff))`,
        { c, id: f.titleId, season: f.season, after: f.after, ahead, today, now,
          cutoff: watching.includes(f) ? now - 3600000 : 0 },
      );
      picks.forEach(add);
      if (work.size >= budget) return work;
    }

    // Keep separate queues so a long watchlist cannot crowd out the general
    // catalog, and retries for popular shows cannot bury unchecked episodes.
    const recent = db.all<Choice & { onWatchlist: 0 | 1 }>(
      `WITH watches AS MATERIALIZED (
         SELECT DISTINCT title_id FROM pending_discovery WHERE connection_id=:c AND watch_until>:now
       ), due AS (
         SELECT t.id titleId, 'episode:'||t.tmdb_id||':'||e.season_number||':'||e.episode_number AS playKey,
           w.title_id IS NOT NULL AND e.season_number>0 AS onWatchlist,
           e.air_date,t.popularity,p.expires_at
         FROM episodes e JOIN titles t ON t.id=e.title_id
         JOIN published_titles pub ON pub.title_id=t.id AND pub.connection_id=:c AND pub.visible=1
         LEFT JOIN watches w ON w.title_id=t.id
         LEFT JOIN play_checks p ON p.connection_id=:c
           AND p.play_key='episode:'||t.tmdb_id||':'||e.season_number||':'||e.episode_number
         WHERE ${this.settings.restrictPool === false ? this.eligible : renewalTitle}
           AND e.air_date BETWEEN date(:today, '-${episodeLookbackDays} days') AND :today AND e.episode_number>0
           AND (e.air_date>=date(:today,'-14 days') OR (e.season_number>0 AND w.title_id IS NOT NULL))
           AND (p.expires_at IS NULL OR p.expires_at<=:now)
       ), ranked AS (
         SELECT *,row_number() OVER (
           PARTITION BY onWatchlist ORDER BY expires_at,air_date DESC,popularity DESC,playKey
         ) AS position FROM due
       )
       SELECT titleId,playKey,onWatchlist FROM ranked WHERE position<=:limit ORDER BY position,onWatchlist DESC`,
      { today, now, c, limit: budget * 2 },
    );
    // Viewing stays first. Give each recent queue a quarter of the remaining
    // slots before opening episodes, with one watch slot in small batches.
    const remaining = budget - work.size;
    const recentShare = Math.floor(remaining / 4);
    const quota: [number, number] = [recentShare, remaining >= 2 ? Math.max(1, recentShare) : 0];
    for (const item of recent) {
      if (!quota[item.onWatchlist]) continue;
      const before = work.size;
      add(item);
      if (work.size > before) quota[item.onWatchlist]--;
    }

    // A missing premiere does not rule out the series. Try one other aired
    // episode per show, sharing the existing budget with published shows.
    const alternatives = db.all<Choice>(
      `WITH hidden AS MATERIALIZED (
        SELECT t.id,t.tmdb_id,t.popularity FROM titles t
        WHERE t.in_discovery_pool=1 AND t.media_type='tv'
          AND t.id NOT IN (SELECT title_id FROM published_titles WHERE connection_id=:c AND visible=1)
          AND t.id IN (SELECT title_id FROM play_checks WHERE connection_id=:c
            AND state='unavailable' AND expires_at>:now)
          AND t.id NOT IN (SELECT title_id FROM play_checks WHERE connection_id=:c
            AND state IN ('ready','account_access_required') AND expires_at>:now)
      ), candidates AS (
        SELECT t.id AS titleId,t.popularity,e.season_number,e.episode_number,
          'episode:'||t.tmdb_id||':'||e.season_number||':'||e.episode_number AS playKey
        FROM hidden t JOIN episodes e ON e.id IN (
          SELECT id FROM episodes WHERE title_id=t.id AND season_number>0 AND episode_number>0
            AND (air_date IS NULL OR air_date<=:today)
          ORDER BY season_number,episode_number LIMIT :limit)
      ), ranked AS (
        SELECT x.*,p.expires_at,row_number() OVER (
          PARTITION BY titleId ORDER BY p.expires_at,season_number,episode_number) AS position
        FROM candidates x LEFT JOIN play_checks p ON p.connection_id=:c AND p.play_key=x.playKey
        WHERE p.expires_at IS NULL OR p.expires_at<=:now
      )
      SELECT * FROM ranked WHERE position=1 ORDER BY expires_at,popularity DESC,titleId LIMIT :batch`,
      { c, now, today, limit: Math.min(ahead, 3) + 1, batch: budget * 2 },
    );
    const share = Math.ceil((budget - work.size) / 2);
    alternatives.slice(0, share).forEach(add);
    if (work.size >= budget) return work;

    // Fill unverified launch episodes before refreshing older probes. Limit each
    // season via its composite index, even for very long daily series.
    const starter = db.all<Choice>(
      `WITH series AS MATERIALIZED (
        SELECT t.id,t.tmdb_id,t.popularity,
          (SELECT min(season_number) FROM episodes WHERE title_id=t.id AND season_number>0) AS first
        FROM published_titles pub JOIN titles t ON t.id=pub.title_id
        WHERE pub.visible=1 AND pub.connection_id=:c AND t.media_type='tv' AND ${this.settings.restrictPool === false ? this.eligible : renewalTitle}
      ), targets AS (
        SELECT t.id AS titleId,t.popularity,e.episode_number,
          'episode:'||t.tmdb_id||':'||e.season_number||':'||e.episode_number AS playKey
        FROM series t JOIN episodes e ON e.id IN (
          SELECT id FROM episodes WHERE title_id=t.id AND season_number=t.first
            AND episode_number>0 AND (air_date IS NULL OR air_date<=:today)
          ORDER BY episode_number LIMIT :ahead)
      )
      SELECT x.* FROM targets x LEFT JOIN play_checks p ON p.connection_id=:c AND p.play_key=x.playKey
      WHERE p.expires_at IS NULL OR p.expires_at<=:now
      -- Keep opening runs together as new shows enter the pool. Sorting by
      -- episode first starves E3 while there is a continuous supply of E2s.
      ORDER BY p.expires_at,x.popularity DESC,x.titleId,x.episode_number LIMIT :limit`,
      { now, today, ahead, c, limit: budget * 3 },
    );
    starter.forEach(add);
    alternatives.slice(share).forEach(add);
    // Idle slots can be borrowed in either direction.
    recent.forEach(add);
    return work;
  }
}
