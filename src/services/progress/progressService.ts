import type { Database } from '../../database/db.ts';
import { ApiError } from '../../api/errors.ts';

export interface ProgressInput {
  mediaKey: string;
  positionSeconds: number;
  durationSeconds?: number | null | undefined;
  /** Device clock, ms since epoch, when this position was reached. Decides conflicts. */
  watchedAt: number;
  completed?: boolean | undefined;
  stopped?: boolean | undefined;
  throughEpisode?: number | undefined;
  hidden?: boolean | undefined;
  /** A device that was offline sends one update for a mark and the viewing after it. */
  rewatch?: boolean | undefined;
  /** How much of the finish window this device keeps a paused player alive in. */
  finishWindowSeconds?: number | undefined;
}

export interface ProgressRecord {
  mediaKey: string;
  positionSeconds: number;
  durationSeconds: number | null;
  completed: boolean;
  hidden: boolean;
  watchedAt: number;
  updatedAt: number;
  version: number;
  rewatch: boolean;
}

interface ProgressRow {
  media_key: string;
  position_seconds: number;
  duration_seconds: number | null;
  completed: number;
  hidden: number;
  watched_at: number;
  updated_at: number;
  version: number;
  /** When it was last played. Marking it as played leaves this alone, and as unplayed clears it. */
  played_at: number | null;
  /** Played again after it was finished. */
  rewatch: number;
}

const MEDIA_KEY = /^(movie:\d{1,9}|episode:\d{1,9}:\d{1,4}:\d{1,5})$/;
// LibraryService.fileNumber preserves safe numeric references and maps other references to 48 bits.
const FILE_KEY = /^file:[0-9a-z]{8,64}:(\d{1,16})$/;
/** A device clock further ahead than this is stored as the update's own server time plus this. */
const MAX_CLOCK_SKEW_MS = 2 * 60_000;
// Allow three missed ten-second checkpoints before treating a lost player as closed.
const IDLE_MS = 35_000;
/**
 * Stopping this close to the end finishes a video: a share of its length, within limits.
 * Credits run longer on films, and leaving an episode minutes early more often means coming back.
 */
export const FINISH_WINDOW = {
  movie: { fraction: 0.08, minSeconds: 120, maxSeconds: 600 },
  episode: { fraction: 0.05, minSeconds: 120, maxSeconds: 600 },
} as const;
/** Reports of one ending this close together are a single viewing. */
const SAME_VIEWING_MS = 2 * 60_000;

/** Anything that isn't a film follows the rule for episodes. */
export function finishWindowSeconds(mediaKey: string, duration: number): number {
  const { fraction, minSeconds, maxSeconds } = FINISH_WINDOW[mediaKey.startsWith('movie:') ? 'movie' : 'episode'];
  return Math.min(maxSeconds, Math.max(minSeconds, duration * fraction));
}

function toRecord(r: ProgressRow): ProgressRecord {
  return {
    mediaKey: r.media_key,
    positionSeconds: r.position_seconds,
    durationSeconds: r.duration_seconds,
    completed: r.completed === 1,
    hidden: r.hidden === 1,
    watchedAt: r.watched_at,
    updatedAt: r.updated_at,
    version: r.version,
    rewatch: r.rewatch === 1,
  };
}

/** Match WatchPosition.atEnd on Apple platforms. A near-end report always counts as finished. */
export function isFinished(position: number, duration: number | null | undefined): boolean {
  if (!duration || duration <= 0 || !Number.isFinite(duration) || !Number.isFinite(position)) return false;
  return position >= duration - Math.min(10, duration * 0.08);
}

/**
 * Watch progress, private to a connection. The rule for conflicts: the update with the
 * later device timestamp wins; on a tie, the further position wins. So a device that was
 * offline cannot overwrite what another device recorded after it.
 */
export class ProgressService {
  private lastUpdatedAt = 0;

  private readonly db: Database;
  private readonly now: () => number;

  constructor(
    db: Database,
    now: () => number = Date.now,
  ) {
    this.db = db;
    // A restart during a batch or clock rollback must never move a device cursor backwards.
    this.lastUpdatedAt = db.get<{ latest: number }>(
      `SELECT max(coalesce((SELECT max(updated_at) FROM playback_progress),0),
                  coalesce((SELECT max(updated_at) FROM profile_changes),0)) AS latest`,
    )!.latest;
    this.now = now;
  }

  /** Server timestamps strictly increase, so `since` never skips an update made in the same millisecond. */
  private nextUpdatedAt(): number {
    this.lastUpdatedAt = Math.max(this.now(), this.lastUpdatedAt + 1);
    return this.lastUpdatedAt;
  }

  onChange?: (c: string, profile: string) => void;
  /** Playback stopped or a title was finished. Carries no profile or account. */
  onStop?: (update: { mediaKey: string; positionSeconds: number; completed: boolean }) => void;

  cursor(c: string, profile: string): number {
    return this.db.get<{ cursor: number }>(
      `SELECT max(coalesce((SELECT max(updated_at) FROM playback_progress WHERE connection_id=:c AND profile_id=:profile),0),
                  coalesce((SELECT updated_at FROM profile_changes WHERE connection_id=:c AND profile_id=:profile),0)) AS cursor`,
      { c, profile })!.cursor;
  }

  /** Tells the profile's devices about a change that isn't watch progress. Returns its time. */
  profileChanged(c: string, profile: string): number {
    const at = this.nextUpdatedAt();
    this.db.run(`INSERT INTO profile_changes(connection_id,profile_id,updated_at) VALUES(:c,:profile,:at)
      ON CONFLICT(connection_id,profile_id) DO UPDATE SET updated_at=excluded.updated_at`,
      { c, profile, at });
    this.onChange?.(c, profile);
    return at;
  }

  generation(c: string, profile: string): number {
    return this.db.get<{ generation: number }>(
      'SELECT generation FROM profile_resets WHERE connection_id=:c AND profile_id=:profile',
      { c, profile })?.generation ?? 0;
  }

  requireGeneration(c: string, profile: string, expected: number) {
    if (expected !== this.generation(c, profile)) {
      throw new ApiError('PROFILE_RESET');
    }
  }

  resetProfile(c: string, profile: string, expected: number) {
    return this.db.transaction(() => {
      this.requireGeneration(c, profile, expected);
      // Normally these children cascade from watchlist. Delete by profile as well
      // so an orphan left by a damaged import cannot affect a future re-add.
      for (const table of [
        'playback_progress', 'watch_history', 'watchlist_bookmarks', 'notification_watches',
        'notification_receipts', 'notification_inbox', 'watchlist', 'notification_settings', 'home_shelves',
      ]) {
        this.db.run(`DELETE FROM ${table} WHERE connection_id=:c AND profile_id=:profile`, { c, profile });
      }
      const generation = expected + 1;
      this.db.run(`INSERT INTO profile_resets(connection_id,profile_id,generation) VALUES(:c,:profile,:generation)
        ON CONFLICT(connection_id,profile_id) DO UPDATE SET generation=excluded.generation`, { c, profile, generation });
      this.profileChanged(c, profile);
      return { generation };
    });
  }

  nextIdleDelay(): number | undefined {
    const row = this.db.get<{ due: number }>(
      'SELECT finish_due_at due FROM playback_progress WHERE finish_due_at IS NOT NULL ORDER BY finish_due_at LIMIT 1');
    return row ? Math.max(0, row.due - this.now()) : undefined;
  }

  // A paused player can extend its own deadline without changing shelf order,
  // advancing sync cursors or overwriting another device's newer checkpoint.
  // The device sends its own timestamp, so repeat the clamp that apply stored.
  keepAlive(c: string, profile: string, key: string, watchedAt: number) {
    this.db.run(`UPDATE playback_progress SET finish_due_at=:due
      WHERE connection_id=:c AND profile_id=:profile AND media_key=:key
        AND watched_at=min(:watchedAt,updated_at+:skew) AND finish_due_at IS NOT NULL`,
      { c, profile, key, watchedAt, skew: MAX_CLOCK_SKEW_MS, due: this.now() + IDLE_MS });
  }

  /** Reuse the ordinary stop path without moving the original watch timestamp. */
  finishIdle() {
    return this.db.transaction(() => {
      const rows = this.db.all<ProgressRow & { connection_id: string; profile_id: string; through_episode: number | null }>(
        'SELECT * FROM playback_progress WHERE finish_due_at<=:now ORDER BY finish_due_at LIMIT 100',
        { now: this.now() });
      return rows.filter(row => this.apply(row.connection_id, {
        mediaKey: row.media_key, positionSeconds: row.position_seconds, watchedAt: row.watched_at,
        stopped: true, throughEpisode: row.through_episode ?? undefined,
      }, row.profile_id).applied);
    });
  }

  // Sync the restored completion without recording a second viewing.
  restoreContinuation(c: string, profile: string, key: string, watchedAt: number) {
    const changed = this.db.run(`UPDATE playback_progress SET hidden=0,version=version+1,updated_at=:at
      WHERE connection_id=:c AND profile_id=:profile AND media_key=:key
        AND watched_at=:watchedAt AND completed=1 AND hidden=1`,
      { at: this.nextUpdatedAt(), c, profile, key, watchedAt }).changes > 0;
    if (changed) this.onChange?.(c, profile);
    return changed;
  }

  // Re-deliver the unchanged completion to devices that polled during
  // discovery. Never advance watched_at, create history, or revive a reset.
  notifyContinuation(c: string, profile: string, key: string, watchedAt: number) {
    const result = this.db.run(`UPDATE playback_progress SET updated_at=:at
      WHERE connection_id=:c AND profile_id=:profile AND media_key=:key
        AND watched_at=:watchedAt AND completed=1 AND hidden=0`,
      { at: this.nextUpdatedAt(), c, profile, key, watchedAt });
    if (result.changes) this.onChange?.(c, profile);
  }

  apply(connectionId: string, input: ProgressInput, profile = 'default'): { applied: boolean; record: ProgressRecord } {
    if (!MEDIA_KEY.test(input.mediaKey)) {
      const file = FILE_KEY.exec(input.mediaKey);
      if (!file || !Number.isSafeInteger(Number(file[1]))) {
        throw new ApiError('INVALID_MEDIA_KEY', { detail: 'mediaKey is not in a known format' });
      }
    }
    if (!Number.isFinite(input.positionSeconds) || input.positionSeconds < 0) {
      throw new ApiError('INVALID_REQUEST', { detail: 'positionSeconds must be zero or more' });
    }
    const duration = input.durationSeconds && input.durationSeconds > 0 ? input.durationSeconds : null;

    return this.db.transaction(() => {
      // Clamp against this update's own server stamp. keepAlive can then recognize the
      // checkpoint, and a batch from a fast clock applies in order instead of tying.
      const updatedAt = Math.max(this.now(), this.lastUpdatedAt + 1);
      const watchedAt = Math.min(input.watchedAt, updatedAt + MAX_CLOCK_SKEW_MS);
      const existing = this.db.get<ProgressRow>(
        'SELECT * FROM playback_progress WHERE connection_id = :c AND profile_id=:profile AND media_key = :k',
        { profile, c: connectionId, k: input.mediaKey },
      );
      const knownDuration = duration ?? existing?.duration_seconds;
      const position = knownDuration ? Math.min(input.positionSeconds, knownDuration) : input.positionSeconds;
      const window = knownDuration ? finishWindowSeconds(input.mediaKey, knownDuration) : 0;
      const closing = knownDuration != null && knownDuration > window && position >= 10 &&
        position >= knownDuration - window;
      // Silence only means a lost player where the device keeps a paused one alive.
      const kept = Math.min(window, input.finishWindowSeconds ?? 0);
      const watched = closing && position >= knownDuration - kept;
      const completed = input.completed === true || isFinished(position, knownDuration) ||
        (closing && (input.stopped === true || existing?.completed === 1));
      const sameStop = input.stopped && completed && existing?.completed === 0 &&
        existing.position_seconds === position && !existing.hidden;
      if (
        existing &&
        (existing.watched_at > watchedAt || (existing.watched_at === watchedAt && existing.position_seconds >= position && !sameStop))
      ) {
        return { applied: false, record: toRecord(existing) };
      }
      this.lastUpdatedAt = updatedAt;
      // Marking an episode sends position zero. Playing it always gets past the first 10 seconds.
      const played = position >= 10;
      // Only playing something brings it back after a removal.
      const hidden = input.hidden === true ||
        (existing?.hidden === 1 && (!played || (input.hidden === undefined && !completed)));
      // An offline rewatch arrives as one stop on top of the last. Credits that play on don't.
      const again = played && !hidden && (input.completed === true || input.stopped === true) &&
        watchedAt - (existing?.watched_at ?? 0) > SAME_VIEWING_MS;
      const unmarked = position === 0 && !completed;
      const rewatch = unmarked ? 0 : played && input.rewatch ? 1
        : existing?.completed !== 1 ? existing?.rewatch ?? 0 : !completed || again ? 1 : existing.rewatch;
      const due = watched && !completed && !hidden ? this.now() + IDLE_MS : null;
      const row = this.db.get<ProgressRow>(
        `INSERT INTO playback_progress (connection_id, profile_id, media_key, position_seconds, duration_seconds, completed,
            hidden, watched_at, updated_at, version, finish_due_at, through_episode, played_at, rewatch)
         VALUES (:c, :profile, :k, :p, :d, :done, :hidden, :w, :u, 1, :due, :through, :played, :rewatch)
         ON CONFLICT (connection_id, profile_id, media_key) DO UPDATE SET
           position_seconds = excluded.position_seconds,
           duration_seconds = COALESCE(excluded.duration_seconds, playback_progress.duration_seconds),
           completed = excluded.completed, hidden = excluded.hidden,
           finish_due_at = excluded.finish_due_at, through_episode = excluded.through_episode,
           watched_at = excluded.watched_at, updated_at = excluded.updated_at,
           played_at = CASE WHEN excluded.played_at IS NULL AND (excluded.completed=1 OR excluded.hidden=1)
             THEN playback_progress.played_at ELSE excluded.played_at END,
           rewatch = excluded.rewatch,
           version = playback_progress.version + 1
         RETURNING *`,
        { profile, c: connectionId, k: input.mediaKey, p: position, d: duration, done: completed, hidden, w: watchedAt,
          u: updatedAt, due, through: input.throughEpisode, played: played ? watchedAt : null, rewatch },
      )!;
      if (completed && (existing?.completed !== 1 || again)) {
        this.removeFinishedTitle(profile, connectionId, input.mediaKey, watchedAt);
        // Another device partway through the same item can undo a completion between two
        // reports of one ending. That is still a single viewing. A mark adds one only to an
        // episode that was played since it was last finished, or never finished.
        this.db.run(
          `INSERT INTO watch_history (connection_id, profile_id, media_key, watched_at, completed)
           SELECT :c, :profile, :k, :w, 1 WHERE NOT EXISTS (SELECT 1 FROM watch_history
             WHERE connection_id=:c AND profile_id=:profile AND media_key=:k AND watched_at>:since)`,
          { profile, c: connectionId, k: input.mediaKey, w: watchedAt, since: (played ? watchedAt : existing?.played_at ?? 0) - SAME_VIEWING_MS },
        );
      }
      // The rest of a combined file follows every report, or a rewatch would offer it next.
      if (completed && input.throughEpisode) this.completeSpan(connectionId, profile, input.mediaKey, watchedAt, input.throughEpisode);
      // During a hiatus there may be no aired episode for the alert worker to inspect.
      // Extend the watch on meaningful activity, without writing every ten-second checkpoint.
      const day = 86_400_000;
      if (!hidden && watchedAt > this.now() - 21 * day && input.mediaKey.startsWith('episode:') &&
          (completed ? !input.mediaKey.includes(':0:') : position >= 10) &&
          (completed || input.stopped || !existing || existing.hidden || existing.position_seconds < 10 ||
            Math.floor(existing.watched_at / day) !== Math.floor(watchedAt / day))) {
        this.db.run(`INSERT INTO notification_watches(connection_id,profile_id,title_id,active_at)
          SELECT w.connection_id,w.profile_id,w.title_id,:at FROM watchlist w JOIN titles t ON t.id=w.title_id
          WHERE w.connection_id=:c AND w.profile_id=:profile AND w.added_at<:at AND t.media_type='tv' AND t.tmdb_id=:id
          ON CONFLICT DO UPDATE SET active_at=max(active_at,excluded.active_at)`,
          { c: connectionId, profile, at: watchedAt, id: Number(input.mediaKey.split(':')[1]) });
      }
      if (input.stopped || (completed && existing?.completed !== 1))
        this.onStop?.({ mediaKey: input.mediaKey, positionSeconds: position, completed });
      this.onChange?.(connectionId, profile);
      return { applied: true, record: toRecord(row) };
    });
  }

  // A confirmed combined file has one timeline. Require the entire span in the
  // season before completing its additional episodes, including on a lost exit.
  private completeSpan(c: string, profile: string, key: string, watchedAt: number, through: number) {
    if (!key.startsWith('episode:')) return;
    const [, id, season, number] = key.split(':').map(Number);
    if (!id || season == null || !number || through <= number || through - number >= 100) return;
    const count = this.db.get<{ n: number }>(`SELECT count(*) n FROM episodes e JOIN titles t ON t.id=e.title_id
      WHERE t.media_type='tv' AND t.tmdb_id=:id AND e.season_number=:season AND e.episode_number BETWEEN :number AND :through`,
      { id, season, number, through })!.n;
    if (count !== through - number + 1) return;
    for (let n = number + 1; n <= through; n++) {
      this.apply(c, { mediaKey: `episode:${id}:${season}:${n}`, positionSeconds: 0,
        watchedAt, completed: true }, profile);
    }
  }

  // The client may have finished a download before the season was present.
  // A later replay, reset or hide supersedes the original completion.
  reconcileSeason(c: string, profile: string, key: string, watchedAt: number) {
    this.db.transaction(() => {
      const row = this.db.get<{ through_episode: number | null }>(
        `SELECT through_episode FROM playback_progress WHERE connection_id=:c AND profile_id=:profile
          AND media_key=:key AND watched_at=:watchedAt AND completed=1 AND hidden=0`, { c, profile, key, watchedAt });
      if (!row) return;
      this.removeFinishedTitle(profile, c, key, watchedAt);
      if (row.through_episode) this.completeSpan(c, profile, key, watchedAt, row.through_episode);
    });
  }

  // Run in the progress transaction. A delayed offline completion must not
  // remove a title the viewer added back to their list more recently.
  private removeFinishedTitle(profile: string, c: string, key: string, watchedAt: number) {
    const [kind, id, season, episode] = key.split(':');
    let removed;
    if (kind === 'movie') {
      removed = this.db.run(`DELETE FROM watchlist WHERE connection_id=:c AND profile_id=:profile AND added_at<=:watchedAt
        AND title_id=(SELECT id FROM titles WHERE media_type='movie' AND tmdb_id=:id)`,
        { profile, c, watchedAt, id: Number(id) });
    } else if (kind === 'episode' && Number(season) > 0 && Number(episode) > 0) {
      // The newest episode of a returning show is not a series finale.
      // Require complete metadata for the last regular season, including gaps.
      removed = this.db.run(`DELETE FROM watchlist WHERE connection_id=:c AND profile_id=:profile AND added_at<=:watchedAt
        AND title_id=(
          SELECT t.id FROM titles t JOIN seasons s ON s.title_id=t.id AND s.season_number=:season
          WHERE t.media_type='tv' AND t.tmdb_id=:id AND t.status IN ('Ended','Canceled')
            AND NOT EXISTS (SELECT 1 FROM seasons later WHERE later.title_id=t.id AND later.season_number>:season
              AND (later.episode_count IS NOT 0 OR EXISTS (SELECT 1 FROM episodes e
                WHERE e.title_id=t.id AND e.season_number=later.season_number)))
            AND s.episode_count>0 AND s.episode_count=(SELECT count(*) FROM episodes
              WHERE title_id=t.id AND season_number=:season AND episode_number>0)
            AND :episode=(SELECT max(episode_number) FROM episodes WHERE title_id=t.id AND season_number=:season)
        )`, { profile, c, watchedAt, id: Number(id), season: Number(season), episode: Number(episode) });
    }
    if (removed?.changes) this.profileChanged(c, profile);
  }

  /** Never advance past unseen records when a profile change follows a full page. */
  list(connectionId: string, opts: { since?: number | undefined; mediaKeys?: string[] | undefined; limit: number }, profile = 'default'): {
    records: ProgressRecord[];
    cursor: number;
  } {
    let rows: ProgressRow[];
    if (opts.mediaKeys && opts.mediaKeys.length > 0) {
      rows = this.db.all<ProgressRow>(
        `SELECT * FROM playback_progress WHERE connection_id = :c AND profile_id=:profile
         AND media_key IN (SELECT value FROM json_each(:keys)) ORDER BY updated_at`,
        { profile, c: connectionId, keys: JSON.stringify(opts.mediaKeys.slice(0, 500)) },
      );
    } else {
      rows = this.db.all<ProgressRow>(
        `SELECT * FROM playback_progress WHERE connection_id = :c AND profile_id=:profile AND updated_at > :since
         ORDER BY updated_at LIMIT :limit`,
        { profile, c: connectionId, since: opts.since ?? 0, limit: opts.limit },
      );
    }
    const records = rows.map(toRecord);
    const cursor = !opts.mediaKeys && records.length < opts.limit
      ? this.cursor(connectionId, profile)
      : records.at(-1)?.updatedAt ?? opts.since ?? 0;
    return { records, cursor };
  }

  history(connectionId: string, limit: number, profile = 'default') {
    return this.db
      .all<{ media_key: string; watched_at: number; completed: number }>(
        `SELECT media_key, watched_at, completed FROM watch_history WHERE connection_id = :c AND profile_id=:profile
         ORDER BY watched_at DESC LIMIT :limit`,
        { profile, c: connectionId, limit },
      )
      .map((r) => ({ mediaKey: r.media_key, watchedAt: r.watched_at, completed: r.completed === 1 }));
  }
}
