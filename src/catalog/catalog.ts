import { releaseHeight } from '../media/releaseQuality.ts';
import { filterResults, orderSources } from '../extensions/hooks.ts';
import { knownEpisodes, packLayout, placeEpisodes, reorderedSeasons, titledAs } from './episodePlacement.ts';
import { broadcastLengths, broadcastNumber, episodeOrder, listedNumber, plainNumber, inventoryMatch, inventoryParams, episodeTitles, matchesEpisode, placeholderNumbers } from './episodeOrder.ts';
import { specialNumber, specialsFor } from './specials.ts';
import { isDouble, splitVersions } from './episodeParts.ts';
import type { CheckAvailability } from './availabilityBatch.ts';
import { canonicalTitle, dailyTitle, datedLabel } from '../discovery/identity.ts';
import { matchFile, validReleaseId, withoutPrefix } from '../discovery/match.ts';
import { invalidatePackMisses, listedPack } from '../discovery/packFiles.ts';
import { episodeLookbackDays, personalRenewals, renewalTitle, seriesAnchor, successor, watchingWindow } from './continuation.ts';
import { fairQueue, split } from './fairQueue.ts';
import { HomeReleases, premiereYears, releaseParams, waiting, waitingForHome } from './homeRelease.ts';
import { schedule } from '../config/schedule.ts';
import { FailureBackoff } from './failureBackoff.ts';
import { EpisodeCoverage } from './episodeCoverage.ts';
import { matchLibrary, reconcileVerified, resolveDiscoveredFiles, waitingFiles } from './libraryMetadata.ts';
import { catalogStamp, trackCatalog } from './projection.ts';
import { homeShelves, libraryPages, rankLibrary, sharedGenres, shelfEvidence } from './shelves.ts';
import { unplayableReleaseIds } from '../services/library/storage.ts';
import { parseNameHints, episodeMarker, numberedFile } from '../media/fileInfo.ts';
import { activity } from '../admin/events.ts';
import { createHash } from 'node:crypto';
import type {
  Availability,
  Catalog,
  DiscoveryEngine,
  InspectPacks,
  PlayKey,
  Source,
  Title,
  TitleKey,
  Episode,
  Candidate,
} from '../contracts.ts';
import type { AppContext } from '../app.ts';
import { ApiError, notFound } from '../api/errors.ts';
import { type Metadata, type SearchCategory, logoURL, titleKey, type Row } from './tmdb.ts';
import { Coalescer, TtlCache } from '../utils/coalesce.ts';

const HOUR = 3600000;
const MINUTE = 60000;
// Titles taken per run until each has been checked once. The source's own limit still sets the pace.
const firstChecksPerRun = 32;
const sourceId = (c: string, key: PlayKey, m: Pick<Candidate, 'releaseId' | 'libraryFileId'>, part = 0) =>
  createHash('sha256')
    .update(JSON.stringify([c, key, m.releaseId, m.libraryFileId, ...(part ? [part] : [])]))
    .digest('hex');
const fileSourceId = (c: string, key: PlayKey, file: number) =>
  createHash('sha256').update(JSON.stringify([c, key, 'file', file])).digest('hex');
/** The part of this release that a version ID stands for, or 0 for the release itself. Undefined if the ID is another version's. */
const partOf = (c: string, key: PlayKey, releaseId: string, id: string) =>
  [0, 1, 2, 3, 4].find(part => sourceId(c, key, { releaseId }, part) === id);
type Result = { imports?: { title: string; releases: Candidate[] }; runtimeMinutes?: number | null; retryAfterSeconds?: number; preparedId?: string; unplaced?: boolean; availability: Availability; sources: Source[] };

// Count provider calls and shared reads against the same interactive deadline.
async function prepareWithinDeadline(run: (signal: AbortSignal) => Promise<Result>, unmatched: () => boolean): Promise<Result> {
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(unmatched()
    ? new ApiError('FILE_UNMATCHED')
    : new ApiError('FILE_PENDING'),
  ), 10_000);
  try {
    // A coalesced library sync may belong to another request and outlive this one.
    const expired = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
    });
    return await Promise.race([run(controller.signal), expired]);
  } finally {
    clearTimeout(deadline);
  }
}

type Published = Row & { visible: number; revision: number; first_available_at: number | null;
  discovery_key: PlayKey | null; discovery_until: number };
type Snapshot = {
  stamp: string; version: number; expires: number;
  rows?: Published[]; visible?: Published[]; evidence?: ReturnType<typeof shelfEvidence>;
};

/** Playable now, from storage or a provider this account can use. */
const playable = (state: Availability) => state === 'ready' || state === 'account_access_required';

export class CatalogService {
  private readonly snapshots = new Map<string, Snapshot>();
  private readonly ctx: AppContext;
  readonly metadata: Metadata;
  private readonly engine: DiscoveryEngine;
  private readonly now: () => number;
  private readonly requests = new Coalescer<string, Result>();
  private readonly manualRetries = new TtlCache<string, boolean>(4096);
  /** When a check that failed may run again. */
  private readonly retryAfter: TtlCache<string, number>;
  private readonly backoff: FailureBackoff;

  private readonly rotation = new Map<string, number>();
  private readonly coverage: EpisodeCoverage;
  private readonly releases = new HomeReleases();
  private get timers() { return schedule(this.ctx.config.catalog); }
  private readonly checks = new Map<string, { phase?: Availability }>();

  constructor(ctx: AppContext, engine: DiscoveryEngine, now: () => number) {
    this.ctx = ctx;
    trackCatalog(ctx.db);
    this.coverage = new EpisodeCoverage(ctx.config.catalog);
    this.engine = engine;
    this.now = now;
    this.metadata = ctx.metadata;
    this.retryAfter = new TtlCache(4096, now);
    this.backoff = new FailureBackoff(now);
  }

  /** How long to leave a title alone after a failed check. */
  private failureDelay(id: string) {
    const services = new Set(['tmdb', ...this.ctx.storage.integrations.filter(i => i.manifest.acquisition).map(i => i.config.id)]);
    return this.backoff.next(id, this.timers.errorMinutes * MINUTE, since =>
      this.ctx.discovery.answeredSince(since) && !this.ctx.health.list().some(p => services.has(p.id)));
  }

  /**
   * Someone is looking for this title, so identify its files before the rest of the queue.
   * Works the same for every library. Waits briefly, then leaves the work running.
   */
  async identify(c: string, titles: string[], waitMs: number) {
    if (!this.ctx.config.catalog.token) return;
    const files = waitingFiles(this.ctx.db, c, titles).filter(id => !this.identifying.has(id));
    if (!files.length || this.identifying.size >= 30) return;
    for (const id of files) this.identifying.add(id);
    const work = matchLibrary(this.ctx, this.now, AbortSignal.timeout(30_000), { only: files })
      .then(({ matched }) => { if (matched) this.publish(c); }, () => {})
      .finally(() => { for (const id of files) this.identifying.delete(id); });
    await Promise.race([work, new Promise(resolve => setTimeout(resolve, waitMs).unref())]);
  }
  private readonly identifying = new Set<number>();

  // Resolve a page in one SQLite statement. Each branch of playable_checks
  // can use its title index, even when a viewer has a large library.
  items(c: string, rows: Row[]): Title[] {
    if (!rows.length) return [];
    const now = this.now();
    const states = this.ctx.db.all<{id: number; state: Availability}>(
      `WITH requested AS MATERIALIZED (SELECT value id FROM json_each(:ids))
       SELECT t.id,CASE
         WHEN EXISTS (SELECT 1 FROM mapped_files m
           WHERE m.connection_id=:c AND m.title_id=t.id AND m.expires_at>:now)
           OR EXISTS (SELECT 1 FROM verified_checks p
           WHERE p.connection_id=:c AND p.title_id=t.id AND p.expires_at>:now) THEN 'ready'
         WHEN ${waitingForHome} THEN 'upcoming'
         ELSE coalesce((SELECT CASE WHEN expires_at<=:now OR state='ready' THEN 'stale' ELSE state END
           FROM play_checks WHERE connection_id=:c AND title_id=t.id
           ORDER BY checked_at DESC LIMIT 1),'unknown') END state
       FROM requested r JOIN titles t ON t.id=r.id`,
      { c, ids: JSON.stringify(rows.map(r => r.id)), now, ...releaseParams(this.ctx.config.catalog, now) });
    const byID = new Map(states.map(s => [s.id, s.state]));
    const genres = this.metadata.genreLookup();
    return rows.map(row => {
      const phase = row.media_type === 'movie' ? this.checks.get(c + ':' + titleKey(row))?.phase : undefined;
      return this.formatItem(row, phase ?? byID.get(row.id) ?? 'unknown', genres);
    });
  }

  item(c: string, row: Row, availability?: Availability): Title {
    return availability ? this.formatItem(row, availability, this.metadata.genreLookup()) : this.items(c, [row])[0]!;
  }

  private formatItem(row: Row, availability: Availability, genres: (row: Row) => string[]): Title {
    return {
      key: titleKey(row),
      title: row.title,
      year: row.year,
      voteAverage: row.vote_average,
      voteCount: row.vote_count,
      contentRating: row.content_rating,
      genres: genres(row),
      overview: row.overview ?? '',
      posterPath: row.poster_path,
      backdropPath: row.backdrop_path,
      ...(row.logo_path ? { logoPath: row.logo_path, logoURL: logoURL(row)! } : {}),
      availability,
    };
  }

  /** A title from this account's catalog, which is ready or playable through a provider. */
  private formatPublished(row: Published, genres: (row: Row) => string[]): Title {
    return row.discovery_key
      ? { ...this.formatItem(row, 'account_access_required', genres), discoveryKey: row.discovery_key, discoveryExpiresAt: row.discovery_until }
      : this.formatItem(row, 'ready', genres);
  }

  /** A season loaded ahead of a visit must not push the shows someone is really on out of the check order. */
  async episodes(c: string, key: string, s: number, ahead = false) {
    const row = await this.metadata.title(key, true);
    // A cached season picker can outlive the season. Only browsing treats a
    // missing season as empty. Playback still requires a real episode.
    const episodes = await this.metadata.episodes(row, s).catch(error => {
      if (error instanceof ApiError && error.statusCode === 404) return [];
      throw error;
    });
    if (!episodes.length) return [];
    const now = this.now(), today = new Date(now).toISOString().slice(0, 10);
    if (!ahead) this.coverage.prioritize(c, row.id, s, 0, now + this.timers.recheckMinutes * MINUTE);
    const states = this.episodeStates(c, row.id);
    const order = episodeOrder(episodes, s, this.metadata.seasons(row));
    const only = this.ctx.config.catalog.librarySearchOnly;
    return episodes.flatMap((e): Episode[] => {
      const k: PlayKey = `episode:${row.tmdb_id}:${s}:${e.number}`;
      const status = states.get(k) ?? 'unknown';
      if (only && !playable(status)) return [];
      const availability = status === 'ready' ? status : e.airDate && e.airDate > today
        ? 'upcoming' : this.checks.get(c + ':' + k)?.phase ?? status;
      return [{ ...e, key: k, availability, next: order.get(e.number)! }];
    });
  }

  /** A show's seasons. With the library-only setting, only those with episodes this account can play, counting those. */
  seasons(c: string, row: Row) {
    const seasons = this.metadata.seasons(row);
    if (!this.ctx.config.catalog.librarySearchOnly) return seasons;
    const counts = new Map<number, number>();
    for (const [key, state] of this.episodeStates(c, row.id)) {
      const [, , season] = key.split(':');
      if (playable(state)) counts.set(Number(season), (counts.get(Number(season)) ?? 0) + 1);
    }
    return seasons.filter(s => counts.has(s.number)).map(s => ({ ...s, episodeCount: counts.get(s.number)! }));
  }

  private episodeStates(c: string, id: number) {
    const now = this.now();
    return new Map(this.ctx.db.all<{ play_key: PlayKey; state: Availability }>(
      `SELECT play_key,CASE WHEN expires_at<=:now OR state='ready' OR
         (state='account_access_required' AND NOT EXISTS (
           SELECT 1 FROM discovery_results r JOIN discovery_evidence d USING(connection_id,media_key,provider)
           WHERE r.connection_id=:c AND r.media_key=play_checks.play_key AND r.expires_at>:now
           AND r.provider IN (SELECT value FROM json_each(:providers))
           AND d.available_until>:now AND d.release_id NOT IN (${unplayableReleaseIds})
         )) THEN 'stale' ELSE state END AS state
       FROM play_checks WHERE connection_id=:c AND title_id=:id
       UNION ALL SELECT play_key,'ready' FROM playable_checks WHERE connection_id=:c AND title_id=:id AND expires_at>:now`,
      { c, id, now, providers: JSON.stringify(this.externalProviders(c)) }).map(r => [r.play_key, r.state]));
  }

  watchlist(c: string, profile = 'default') {
    const rows = this.ctx.db.all<Row>(
      `SELECT t.* FROM watchlist w JOIN titles t ON t.id=w.title_id
       WHERE connection_id=:c AND profile_id=:profile ORDER BY added_at DESC,t.id`,
      { c, profile },
    );
    return { items: this.items(c, rows) };
  }
  /** Search only the titles currently published to this account's catalog. Every word must match. */
  searchLibrary(c: string, text: string, page: number, category?: SearchCategory) {
    if (category === 'person' || category === 'collection') return { items: [], people: [], page, totalPages: 0 };
    const pageSize = 20;
    // SQLite folds neither case nor accents outside ASCII. Compare names the way
    // matching does, over the titles of this one account.
    const words = text.split(/\s+/).map(canonicalTitle).filter(Boolean).slice(0, 8);
    const from = `FROM published_titles p JOIN titles t ON t.id=p.title_id
      WHERE p.connection_id=:c AND p.visible=1 AND (:category IS NULL OR t.media_type=:category)`;
    const ids = !words.length ? [] : this.ctx.db.all<{ id: number; title: string; original_title: string | null }>(
      `SELECT t.id,t.title,t.original_title ${from} ORDER BY t.popularity DESC,t.id`, { c, category })
      .filter(t => {
        const names = [t.title, t.original_title ?? ''].map(canonicalTitle);
        return words.every(word => names.some(name => name.includes(word)));
      }).map(t => t.id);
    const rows = this.ctx.db.all<Published>(
      `SELECT t.*,p.discovery_key,p.discovery_until ${from} AND t.id IN (SELECT value FROM json_each(:ids))
       ORDER BY t.popularity DESC,t.id`,
      { c, category, ids: JSON.stringify(ids.slice((page - 1) * pageSize, page * pageSize)) },
    );
    const genres = this.metadata.genreLookup();
    return {
      items: rows.map(r => this.formatPublished(r, genres)),
      people: [],
      page,
      totalPages: Math.min(500, Math.ceil(ids.length / pageSize)),
    };
  }

  /** Title IDs currently published to this account's catalog. */
  libraryTitleIds(c: string, ids: number[]) {
    if (!ids.length) return new Set<number>();
    return new Set(this.ctx.db.all<{ id: number }>(
      `SELECT title_id AS id FROM published_titles WHERE connection_id=:c AND visible=1
       AND title_id IN (SELECT value FROM json_each(:ids))`,
      { c, ids: JSON.stringify(ids) },
    ).map(r => r.id));
  }

  async save(c: string, key: string, saved: boolean, profile = 'default', generation = 0) {
    this.ctx.services.progress.requireGeneration(c, profile, generation);
    if (!saved) {
      // Removing a title must work even when TMDB is down.
      const [kind, id] = key.split(':');
      const removed = this.ctx.db.run(`DELETE FROM watchlist WHERE connection_id=:c AND profile_id=:profile
        AND title_id=(SELECT id FROM titles WHERE media_type=:kind AND tmdb_id=:id)`, { c, profile, kind, id: Number(id) });
      if (removed.changes) this.ctx.services.progress.profileChanged(c, profile);
      return this.watchlist(c, profile);
    }
    const row = await this.metadata.title(key);
    // Metadata may have been in flight while the profile was reset.
    this.ctx.services.progress.requireGeneration(c, profile, generation);
    const added = this.ctx.db.run('INSERT OR IGNORE INTO watchlist(connection_id,profile_id,title_id,added_at) VALUES(:c,:profile,:id,:now)', {
      c, profile,
      id: row.id,
      now: this.now(),
    });
    if (added.changes) {
      this.ctx.services.progress.profileChanged(c, profile);
      const policy = this.ctx.config.catalog;
      // An available movie saved for later has no pending release. Honor
      // explicit upgrade preferences, and never suppress a missing movie.
      const bookmark = row.media_type === 'movie' && !policy.notifyUpgrades &&
        this.ctx.alerts?.meetsMinimum(c,profile,row) &&
        (this.hasPlayable(c, key as PlayKey) || (!waiting(this.ctx.db,row.id,policy,this.now()) &&
          this.ctx.db.get(`SELECT 1 FROM play_checks p JOIN discovery_results r
            ON r.connection_id=p.connection_id AND r.media_key=p.play_key
            JOIN discovery_evidence d ON d.connection_id=r.connection_id AND d.media_key=r.media_key AND d.provider=r.provider
            WHERE p.connection_id=:c AND p.play_key=:key AND p.state='account_access_required'
              AND p.expires_at>:now AND r.expires_at>:now AND d.available_until>:now
              AND r.provider IN (SELECT value FROM json_each(:providers)) AND d.release_id NOT IN (${unplayableReleaseIds}) LIMIT 1`,
            {c,key,now:this.now(),providers:JSON.stringify(this.externalProviders(c))})));
      if (bookmark) this.ctx.db.run('INSERT INTO watchlist_bookmarks VALUES(:c,:profile,:id)',{c,profile,id:row.id});
      else this.ctx.alerts?.baseline(c,profile,row.id);
    }
    return this.watchlist(c, profile);
  }

  private externalProviders(c: string) {
    if (!this.ctx.services.library.canCheck(c)) return [];
    return this.ctx.discovery.health().filter(p => p.id !== 'library').map(p => p.id);
  }

  // A probe of a later episode must never move the default starting point.
  private eligible(c: string, providers: string[], now: number) {
    // Read each available version once. The longest proof publishes the title,
    // while the shortest proof invalidates the snapshot (including the 4K shelf).
    const evidence = shelfEvidence(this.ctx.db, c, now, []);
    const rows = this.ctx.db.all<{ id:number; target:PlayKey|null; expiry:number|null;
      firstExpiry:number; primaryRow:number; ultra:number }>(
      `WITH ready AS MATERIALIZED (
        SELECT title_id,min(expires_at) firstExpiry FROM playable_checks
        WHERE connection_id=:c AND expires_at>:now GROUP BY title_id
      ), verified AS MATERIALIZED (
        SELECT media_key,provider,max(available_until) longest,min(available_until) shortest,
          max(uhd_name IS NOT NULL) ultra
        FROM discovery_evidence
        WHERE connection_id=:c AND available_until>:now AND provider IN (SELECT value FROM json_each(:providers))
          AND release_id NOT IN (${unplayableReleaseIds})
        GROUP BY media_key,provider
      ), eligible AS (
        SELECT p.title_id,p.play_key,e.season_number,e.episode_number,
          min(p.expires_at,r.expires_at,d.longest) AS until,
          min(p.expires_at,r.expires_at,d.shortest) AS firstExpiry,d.ultra
        FROM verified d JOIN discovery_results r ON r.connection_id=:c AND r.media_key=d.media_key AND r.provider=d.provider
        JOIN play_checks p ON p.connection_id=:c AND p.play_key=d.media_key
        JOIN connections c ON c.id=p.connection_id AND c.credential_status='valid'
        JOIN titles t ON t.id=p.title_id
        LEFT JOIN episodes e ON t.media_type='tv' AND e.title_id=t.id
          AND e.season_number=CAST(substr(p.play_key,10+length(t.tmdb_id)) AS INTEGER)
          AND e.episode_number=CAST(substr(p.play_key,11+length(t.tmdb_id)+length(e.season_number)) AS INTEGER)
          AND p.play_key='episode:'||t.tmdb_id||':'||e.season_number||':'||e.episode_number
        WHERE p.connection_id=:c AND p.state='account_access_required' AND p.expires_at>:now
          AND r.expires_at>:now AND r.provider IN (SELECT value FROM json_each(:providers))
          AND NOT ${waitingForHome}
          AND (t.release_date IS NULL OR t.release_date<=date(:now/1000,'unixepoch'))
          AND (t.media_type='movie' OR (e.id IS NOT NULL AND (e.air_date IS NULL OR e.air_date<=date(:now/1000,'unixepoch'))))

      ), ranked AS (
        SELECT *,row_number() OVER(PARTITION BY title_id ORDER BY season_number=0,season_number,episode_number,until DESC) AS choice
        FROM eligible WHERE until>:now
      )
      SELECT title_id AS id,NULL AS target,NULL AS expiry,firstExpiry,1 primaryRow,0 ultra FROM ready
      UNION ALL SELECT title_id,play_key,until,firstExpiry,
        choice=1 AND title_id NOT IN (SELECT title_id FROM ready),ultra FROM ranked`,
      { c, providers: JSON.stringify(providers), now, ...releaseParams(this.ctx.config.catalog,now) },
    );
    let expires = (Math.floor(now / 86400000) + 1) * 86400000;
    const eligible = [];
    for (const { id,target,expiry,firstExpiry,primaryRow,ultra } of rows) {
      expires = Math.min(expires,firstExpiry);
      if (primaryRow) eligible.push({ id,target,expiry });
      if (target) {
        evidence.plays.add(target);
        if (ultra && target.startsWith('movie:')) evidence.ultra.add(target);
      }
    }
    return {eligible,expires,evidence};
  }

  // Reconcile preverified memberships with removals and expiry. No external calls or matching at read time.
  onPublish?: (c: string) => void;

  publish(c: string): number {
    const db = this.ctx.db;
    const providers = this.externalProviders(c);
    const snapshot = this.snapshots.get(c);
    const now = this.now();
    if (snapshot && now < snapshot.expires && snapshot.stamp === catalogStamp(db, providers)) return snapshot.version;
    const {eligible,expires,evidence} = this.eligible(c,providers,now);
    const version = db.transaction(() => {
      const current = db.get<{ v: number }>(
        'SELECT COALESCE(MAX(revision),0) AS v FROM published_titles WHERE connection_id=:c',
        { c },
      )!.v;
      const next = current + 1;
      const changes = { c, next, eligible: JSON.stringify(eligible) };
      const hidden = db.run(
        `UPDATE published_titles SET visible=0,revision=:next WHERE connection_id=:c AND visible=1
        AND title_id NOT IN (SELECT json_extract(value,'$.id') FROM json_each(:eligible))`,
        changes,
      );
      const added = db.run(
        `INSERT INTO published_titles(connection_id,title_id,revision,visible,metadata_at,discovery_key,discovery_until,first_available_at)
        SELECT :c,t.id,:next,1,t.metadata_fetched_at,json_extract(e.value,'$.target'),json_extract(e.value,'$.expiry'),:now
        FROM json_each(:eligible) e JOIN titles t ON t.id=json_extract(e.value,'$.id') WHERE true
        ON CONFLICT(connection_id,title_id) DO UPDATE SET visible=1,revision=:next,metadata_at=excluded.metadata_at,
          discovery_key=excluded.discovery_key,discovery_until=excluded.discovery_until
        WHERE visible=0 OR metadata_at IS NOT excluded.metadata_at OR discovery_key IS NOT excluded.discovery_key
          OR discovery_until IS NOT excluded.discovery_until`,
        { ...changes, now },
      );
      if (hidden.changes || added.changes)
        activity(db, 'Catalog', [added.changes && `${added.changes} ${added.changes === 1 ? 'title' : 'titles'} added or updated in Catro`, hidden.changes && `${hidden.changes} no longer available`].filter(Boolean).join(', '));
      return hidden.changes || added.changes ? next : current;
    });
    if (!snapshot && this.snapshots.size >= 8) this.snapshots.delete(this.snapshots.keys().next().value!);
    this.snapshots.set(c, {version, stamp: catalogStamp(db, providers), expires,evidence});
    if (snapshot?.version !== version) this.onPublish?.(c);
    return version;
  }

  /** Every title this account has been offered, most popular first, and the ones it can play now. */
  private published(c: string) {
    const version = this.publish(c);
    const snapshot = this.snapshots.get(c)!;
    const rows = snapshot.rows ??= this.ctx.db.all<Published>(
      `SELECT t.id,t.title,t.tmdb_id,t.media_type,t.overview,t.year,t.release_date,t.poster_path,
         t.backdrop_path,t.logo_path,t.vote_average,t.vote_count,t.content_rating,t.genres_json,t.trending_rank,
         p.visible,p.revision,p.discovery_key,p.discovery_until,p.first_available_at
       FROM published_titles p JOIN titles t ON t.id=p.title_id
       WHERE p.connection_id=:c ORDER BY t.popularity DESC,t.id`, { c });
    const visible = snapshot.visible ??= rows.filter(r => r.visible);
    return { version, rows, visible, evidence: snapshot.evidence };
  }

  catalog(c: string, since = 0, profile = 'default'): Catalog {
    const { version, rows, visible, evidence } = this.published(c);
    const changed = since === version ? [] : rows.filter(r => r.revision > since || since > version);
    const genres = this.metadata.genreLookup();
    // Shared evidence only. Continue Watching and recommendations always use this profile's latest progress.
    const library = rankLibrary(this.ctx.db, c, visible, this.now(), this.externalProviders(c), profile, evidence,
      this.ctx.config.catalog.continueWatchingDays);
    const home = homeShelves(this.ctx.db, c, profile);
    return {
      version,
      ...(home.version !== undefined && { homeVersion: home.version }),
      spotlight: library.spotlight,
      refresh: { continueWatchingDays: this.ctx.config.catalog.continueWatchingDays ?? 90 },
      items: changed.filter((r) => r.visible).map((r) => this.formatPublished(r, genres)),
      removed: since ? changed.filter((r) => !r.visible).map(titleKey) : [],
      continueWatching: library.continueWatching,
      pages: libraryPages(library, home.shelves),
    };
  }

  /** The shelves this profile can have on Home, in its order. */
  home(c: string, profile: string) {
    const { version: _, ...home } = homeShelves(this.ctx.db, c, profile);
    return home;
  }

  /** Changes Home for one profile & leaves out what stays the same. Null goes back to the standard shelves. */
  arrangeHome(c: string, profile: string, generation: number,
    { shelves, hideWatched }: { shelves?: { id: string; shown: boolean }[] | null; hideWatched?: boolean }) {
    const { db, services: { progress } } = this.ctx;
    db.transaction(() => {
      progress.requireGeneration(c, profile, generation);
      const at = progress.profileChanged(c, profile);
      db.run(`INSERT INTO home_shelves(connection_id,profile_id,updated_at) VALUES(:c,:profile,:at)
        ON CONFLICT(connection_id,profile_id) DO UPDATE SET updated_at=excluded.updated_at`, { c, profile, at });
      if (shelves !== undefined)
        db.run('UPDATE home_shelves SET shelves=:shelves WHERE connection_id=:c AND profile_id=:profile',
          { c, profile, shelves: shelves && JSON.stringify(shelves.map(({ id, shown }) => ({ id, shown }))) });
      if (hideWatched !== undefined)
        db.run('UPDATE home_shelves SET hide_watched=:hide WHERE connection_id=:c AND profile_id=:profile',
          { c, profile, hide: Number(hideWatched) });
    });
    return this.home(c, profile);
  }

  /** Up to 12 titles like this one that this account can play. TMDB's own recommendations lead. */
  similar(c: string, row: Row, recommended: TitleKey[]): Title[] {
    const { visible } = this.published(c);
    const byKey = new Map(visible.map(r => [titleKey(r), r]));
    byKey.delete(titleKey(row));
    const first = [...new Set(recommended)].flatMap(key => byKey.get(key) ?? []);
    const leaveOut = new Set([titleKey(row), ...first.map(titleKey)]);
    const genres = this.metadata.genreLookup();
    return [...first, ...sharedGenres(visible, row, leaveOut, this.now())].slice(0, 12).map(r => this.formatPublished(r, genres));
  }

  private hasPlayable(c: string, key: PlayKey) {
    return !!this.ctx.db.get(
      'SELECT 1 FROM playable_checks WHERE connection_id=:c AND play_key=:key AND expires_at>:now',
      { c, key, now: this.now() },
    );
  }

  /** On a watchlist that Sphynx is still looking for, whether or not something was found before. */
  private watched(c: string, id: number) {
    return !!this.ctx.db.get(
      `SELECT 1 FROM discovery_watchlist w LEFT JOIN notification_watches a USING(connection_id,profile_id,title_id)
       LEFT JOIN notification_settings s USING(connection_id,profile_id)
       WHERE w.connection_id=:c AND w.title_id=:id AND unixepoch(max(w.added_at,coalesce(a.active_at,0))/1000.0,'unixepoch',
         '+'||coalesce(s.months,6)||' months','floor','subsec')*1000>:now LIMIT 1`, { c, id, now: this.now() });
  }

  private missPolicy(row: Row, c: string, airDate?: string | null) {
    const timers = this.timers;
    const now = this.now();
    const released = Date.parse(airDate ?? row.release_date ?? '');
    const watching = row.media_type === 'tv' && this.ctx.db.get(
      `SELECT 1 FROM playback_progress WHERE connection_id=:c AND hidden=0
       AND (completed=1 OR position_seconds>=10) AND media_key GLOB :series AND updated_at>:since LIMIT 1`,
      { c, series: 'episode:' + row.tmdb_id + ':*', since: now - timers.detailHours * HOUR });
    if (row.trending_rank != null || (released <= now && released > now - 14 * 24 * HOUR))
      return { minutes: Math.min(timers.trendingRetryMinutes, timers.unavailableMinutes), priority: true };
    if (watching) return { minutes: Math.min(timers.unavailableMinutes, 60), priority: true };
    return { minutes: timers.unavailableMinutes, priority: false };
  }

  // Spread the normal renewal wave without reducing the safety margin below
  // three quarters of the interval between renewal and hard expiry.
  private get spread() {
    const { recheckMinutes, availabilityMinutes } = this.timers;
    return recheckMinutes < 60 ? 0 : Math.floor(Math.min(recheckMinutes, availabilityMinutes - recheckMinutes) / 4);
  }

  private renewalDelay(id: number) {
    return (this.timers.recheckMinutes + (id * 7919 % (this.spread + 1))) * MINUTE;
  }

  private record(c: string, row: Row, key: PlayKey, result: Result, matches: Candidate[],
                 policy?: { minutes: number; priority: boolean }) {
    const db = this.ctx.db;
    if (result.availability !== 'temporary_error') this.backoff.clear(c + key);
    // Keep a previous positive check through transient outages, without extending its expiry.
    if (
      result.availability === 'temporary_error' &&
      db.get(
        "SELECT 1 FROM play_checks WHERE connection_id=:c AND play_key=:key AND state='account_access_required' AND expires_at>:now",
        { c, key, now: this.now() },
      )
    )
      return;
    db.transaction(() => {
      const now = this.now();
      const state = result.availability;
      let minutes = state === 'temporary_error' ? this.timers.errorMinutes : this.timers.availabilityMinutes;
      if (state === 'unavailable') {
        this.ctx.alerts?.observed(c, row, key, null);
        // Reopening a detail page must not count as another scheduled failure.
        const prior = db.get<{expires_at:number; attempts:number}>(
          `SELECT expires_at,coalesce(attempts,1) attempts FROM play_checks p
           LEFT JOIN discovery_misses USING(connection_id,play_key)
           WHERE p.connection_id=:c AND p.play_key=:key AND state='unavailable'`, {c,key});
        const { minutes: retryMinutes, priority } = policy ?? this.missPolicy(row,c);
        if (prior && prior.expires_at > now && (!priority || prior.expires_at <= now + retryMinutes * MINUTE)) return;
        const attempts = priority ? 1 : Math.min(4, (prior?.attempts ?? 0) + 1);
        minutes = Math.min(3 * 24 * 60, retryMinutes * [1,3,6,18][attempts-1]!);
        db.run(`INSERT INTO discovery_misses VALUES(:c,:key,:attempts)
          ON CONFLICT(connection_id,play_key) DO UPDATE SET attempts=excluded.attempts`, {c,key,attempts});
      } else {
        db.run('DELETE FROM discovery_misses WHERE connection_id=:c AND play_key=:key', {c,key});
      }
      const missed = db.get<{ at: number }>(
        "SELECT checked_at at FROM play_checks WHERE connection_id=:c AND play_key=:key AND state='unavailable'", { c, key })?.at;
      // A mapped file can be returned directly on renewal. Keep its existing
      // exact-file proof even if discovery didn't need to resolve it again.
      db.run(`DELETE FROM verified_files WHERE connection_id=:c AND play_key=:key
        AND file_id NOT IN (SELECT value FROM json_each(:files))`,
        {c,key,files:JSON.stringify(result.sources.flatMap(s => s.libraryFileId == null ? [] : [s.libraryFileId]))});
      db.run(
        `INSERT INTO play_checks(connection_id,title_id,play_key,checked_at,expires_at,state)
        VALUES(:c,:id,:key,:now,:expiry,:state)
        ON CONFLICT(connection_id,play_key) DO UPDATE SET title_id=excluded.title_id,
        checked_at=excluded.checked_at,expires_at=excluded.expires_at,state=excluded.state`,
        { c, id: row.id, key, now, expiry: now + minutes * MINUTE, state },
      );
      if (state === 'ready' || state === 'account_access_required') this.ctx.alerts?.observed(c, row, key, result.sources, missed);
      if (row.media_type === 'movie' && result.sources.length && !this.ctx.config.catalog.notifyUpgrades &&
          db.get('SELECT 1 FROM discovery_watchlist WHERE connection_id=:c AND title_id=:id',{c,id:row.id})) {
        const height = Math.max(...result.sources.map(s =>
          releaseHeight(row.media_type,s.name,s.height,this.ctx.config.catalog.requireNotificationSource !== false)));
        if (height >= 0) db.run(`INSERT INTO notification_watches(connection_id,profile_id,title_id,active_at,found_height)
          SELECT connection_id,profile_id,title_id,added_at,:height FROM discovery_watchlist
          WHERE connection_id=:c AND title_id=:id
          ON CONFLICT DO UPDATE SET found_height=max(found_height,excluded.found_height)`,{c,id:row.id,height});
      }
      for (const s of result.sources) {
        if (s.availability !== 'ready') continue;
        const m = matches.find((x) => sourceId(c, key, x) === s.id);
        if (!m) continue; // mapped_files already proves ownership independently of a release ID.
        db.run(
          `INSERT OR IGNORE INTO verified_files(connection_id,play_key,file_id,release_id,path)
          SELECT :c,:key,id,:releaseId,path FROM library_files WHERE id=:file`,
          { c, key, releaseId: m.releaseId, file: s.libraryFileId },
        );
        if (s.libraryFileId != null) reconcileVerified(this.ctx, now, s.libraryFileId);
      }
    });
  }

  /** Whether another known animated show has this name, apart from spaces and punctuation. */
  private namesake(row: Row) {
    const letters = (title: string) => canonicalTitle(title).replaceAll(' ', '');
    const names = new Set([row.title, ...this.metadata.aliases(row.id)].map(letters));
    return this.ctx.db.all<{ title: string }>("SELECT title FROM titles WHERE media_type='tv' AND id<>:id AND genres_json LIKE '%16%'", { id: row.id })
      .some(other => names.has(letters(other.title)));
  }

  /** Whether a season pack's own season sizes allow its S02E01 to be TMDB's S02E01. */
  private packNumbers(row: Row, releaseId: string, listed: ReturnType<typeof knownEpisodes>): (season: number, number: number) => boolean {
    const files = this.ctx.db.all<{ season: number; episode: number; name: string }>(
      'SELECT season,episode,name FROM release_episode_files WHERE release_id=:releaseId AND season>0', { releaseId });
    const names = [row.title, ...this.metadata.aliases(row.id)].map(canonicalTitle);
    const own = files.filter(f => {
      const marker = episodeMarker(f.name), lead = marker && canonicalTitle(withoutPrefix(f.name.slice(0, marker.index), row.year, true));
      return marker?.episodes.length && (!lead || names.some(name => lead === name || lead.startsWith(name + ' ')));
    });
    const pack = new Map<number, Set<number>>();
    for (const f of own) pack.set(f.season, (pack.get(f.season) ?? new Set()).add(f.episode));
    for (const f of own) for (const n of episodeMarker(f.name)!.episodes) pack.get(f.season)!.add(n);
    const layout = packLayout(pack, this.metadata.seasons(row), reorderedSeasons(own.map(f => f.name), listed));
    if (!layout) return () => true;
    // A file whose title names this episode is safe whatever its neighbours do.
    return (season, number) => {
      const claimed = broadcastNumber(placeholderNumbers(listed.filter(e => e.season === season)), number);
      return own.filter(f => f.season === season && f.episode === claimed).some(f => {
        const [place] = placeEpisodes(f.name, season, [f.episode], listed, layout) ?? [];
        return place?.season === season && place.number === number;
      });
    };
  }

  private readonly downloadChecks = new Set<string>();

  // Stream in canonical request order so the client can consume combined episodes once.
  // Partial batches flush regularly, even for a season with only a few unique releases.
  async *downloadSources(c: string, keys: PlayKey[], disconnected: AbortSignal) {
    if (this.downloadChecks.has(c) || this.downloadChecks.size >= 4) {
      yield { key: keys[0], result: { availability: 'temporary_error' as const, retryAfterSeconds: 3, sources: [] } };
      return;
    }
    this.downloadChecks.add(c);
    try {
      for (let start = 0; start < keys.length; start += 8) {
        if (disconnected.aborted) return;
        const window = keys.slice(start, start + 8);
        const signal = AbortSignal.any([disconnected, AbortSignal.timeout(16_000)]);
        const batch = this.ctx.services.library.acquisition(c)?.batch(signal);
        const results: Result[] = [];
        let next = 0;
        const worker = async () => {
          while (next < window.length && !signal.aborted) {
            const index = next++;
            const check = async (lookup?: CheckAvailability) => {
              try {
                results[index] = await this.sources(c, window[index]!, { bulk: true, lookup, bulkSignal: signal });
              } catch {
                results[index] = { availability: 'temporary_error', sources: [] };
              }
            };
            if (batch) await batch.stage(check);
            else await check();
          }
        };
        try {
          await Promise.all([worker(), worker(), worker()]);
        } finally {
          await batch?.finish();
        }
        for (const [index, key] of window.entries()) {
          if (disconnected.aborted) return;
          const result = results[index] ?? { availability: 'temporary_error', sources: [] };
          yield { key, result };
          if (result.availability === 'temporary_error') return;
        }
      }
    } finally {
      this.downloadChecks.delete(c);
    }
  }

  sources(c: string, key: PlayKey, options: {
    /** Explicit dashboard search. Return matched imports without publishing playable versions. */
    imports?: boolean;
    notification?: boolean; register?: string; renewal?: Row; job?: AbortSignal; lookup?: CheckAvailability; refresh?: boolean; bulk?: boolean; bulkSignal?: AbortSignal;
    /** Only what is already known. Contacts no source or storage service and records nothing. */
    known?: boolean;
    /** Work nobody is waiting for leaves the backup sources alone. */
    automatic?: boolean;
  } = {}): Promise<Result> {
    const { register, job, refresh: retry = false, known = false } = options;
    const lookup: CheckAvailability | undefined = known
      ? async releaseIds => Object.assign(new Set<string>(), { unknown: new Set(releaseIds) }) : options.lookup;
    let unmatched = false;
    // Season download checks use the shared background budget. Only the
    // scheduled renewal job needs to refresh positive observations early.
    const background = !!job || !!options.bulk;
    const requestKey = c + ':' + key;
    if (this.requests.size >= 32) throw new ApiError('BUSY');
    // Retry, registration, browse and bulk requests have separate coalescing
    // keys, but publish to the same availability row. Only the newest request
    // may update that row or clear the visible phase.
    const check: { phase?: Availability } = {};
    const current = () => this.checks.get(requestKey) === check;
    // Each round may ask one more backup source. Earlier answers are reused.
    const resolve = async (signal: AbortSignal, round?: { backups: number; refresh: boolean; began: number }): Promise<Result> => {
      const { backups, began } = round ?? { backups: 0, began: Date.now() };
      const [, id, season, episode] = key.split(':');
      let row = await this.metadata.title(season ? 'tv:' + id : key, !!season, signal);
      const settings = this.ctx.config.catalog;
      if (!season && this.externalProviders(c).length)
        row = await this.releases.lookup(this.metadata, settings, row, this.now(), signal);
      if (!background && !known && !round) await this.identify(c, [row.title, ...this.metadata.aliases(row.id)], 4000);
      const libraryOnly = !season && waiting(this.ctx.db, row.id, settings, this.now());
      if (libraryOnly && register) throw new ApiError('NOT_RELEASED');
      const split = season === '1' ? await this.metadata.seasonLengths(row,signal,Number(episode),!!job) : undefined;
      // Without verified boundaries this episode may be filed under a later season.
      // A scheduled check waits for them instead of recording a miss.
      if (split === null && job) return { availability: 'temporary_error', sources: [], unplaced: true };
      const seasonRows = season ? await this.metadata.episodes(row, Number(season), signal) : [];
      const placeholders = season && season !== '0' ? placeholderNumbers(seasonRows) : [];
      const seasonLengths = split ? broadcastLengths(split, placeholders) : undefined;
      const order = {key,seasonLengths,episodeTitles:seasonLengths ? episodeTitles(seasonRows) : undefined,
        ...(placeholders.length && { placeholders })};
      const target = seasonRows.find(e => e.number === Number(episode));
      if (season && !target) throw notFound('This episode');
      const today = new Date(this.now()).toISOString().slice(0, 10);
      const date = target?.airDate ?? row.release_date;
      const specials = season === '0' ? specialsFor(this.ctx.db, row.id) : undefined;
      const names = specials ? [row.title, ...this.metadata.aliases(row.id)] : [];
      const listed = target && !specials ? knownEpisodes(this.ctx.db, row.id) : [];
      const packs = new Map<string, ReturnType<CatalogService['packNumbers']>>();
      const packAgrees = (releaseId: string, season: number, number: number) => {
        let agrees = packs.get(releaseId);
        if (!agrees) packs.set(releaseId, agrees = this.packNumbers(row, releaseId, listed));
        return agrees(season, number);
      };
      const validSpan = (name: string) => {
        if (!target) return true;
        if (specials) return specialNumber(specials, names, name) === target.number;
        if (seasonLengths) return matchesEpisode(order,name);
        const marker = episodeMarker(name);
        if (!marker) return true;
        // A title that belongs to another episode outranks a matching number.
        const [place] = placeEpisodes(name, marker.season, marker.episodes, listed) ?? [];
        if (marker.episodes.length && (place?.season !== Number(season) || place.number !== target.number)) return false;
        return marker.season === Number(season) && marker.episodes.length > 0 &&
          marker.episodes.every((n, i) => n === broadcastNumber(placeholders, target.number)! + i &&
            (i === 0 || seasonRows.some(e => e.number === listedNumber(placeholders, n) && (!e.airDate || e.airDate <= today))));
      };
      if (date && date > today && !this.hasPlayable(c, key))
        return { availability: 'upcoming', sources: [] };
      if (!background && !known && target)
        this.coverage.prioritize(c, row.id, Number(season), target.number, this.now() + this.timers.recheckMinutes * MINUTE);
      const { services } = this.ctx;
      const refresh = round?.refresh ?? (options.notification || retry && !background && !register && !this.manualRetries.get(requestKey));
      if (refresh && !options.notification) this.manualRetries.set(requestKey, true, 15_000);
      const policy = this.missPolicy(row, c, target?.airDate);
      const missMinutes = policy.minutes;
      const daily = target && season !== '0' && !seasonLengths && dailyTitle(row);
      const dated = daily && target?.airDate && !this.ctx.db.get(
        `SELECT 1 FROM episodes WHERE title_id=:id AND air_date=:date
         AND (season_number<>:season OR episode_number<>:episode)`,
        {id:row.id,date:target.airDate,season:Number(season),episode:target.number})
        ? { title:daily, date:target.airDate } : undefined;
      // A placeholder has no file of its own, so there is nothing to look for.
      if (target && placeholders.includes(target.number)) {
        if (register) throw new ApiError('RELEASE_UNAVAILABLE');
        const result: Result = { availability: 'unavailable', sources: [] };
        if (current()) this.record(c, row, key, result, [], policy);
        return result;
      }
      const absolute = target && !specials && !seasonLengths
        ? plainNumber(this.metadata.seasons(row), Number(season), target.number, seasonRows[0]?.number) : undefined;
      // Packs often follow another order than TMDB. The longest plain word narrows down their files.
      const word = target && !specials && !seasonLengths
        ? target.name?.toLowerCase().match(/[a-z\d]{4,}/g)?.sort((a, b) => b.length - a.length)[0] : undefined;
      const titled = word ? {
        word, fits: validSpan,
        same: (name: string) => titledAs(name, { season: Number(season), number: target!.number }, listed, false),
        holds: (name: string) => {
          // Two seasons can share a title, so the season the file claims must be known as well.
          const claimed = episodeMarker(name)?.season;
          return titledAs(name, { season: Number(season), number: target!.number }, listed) &&
            (listed.some(e => e.season === claimed) || !this.metadata.seasons(row).some(s => s.number === claimed && s.episodeCount > 0));
        },
      } : undefined;
      let updatedMovie: Row | undefined;
      let unanswered = false;
      const imports = this.ctx.storage.imports;
      const query = {
        ...(imports && { acceptsRelease: (id: string) => imports.eligible(id, !!options.imports) }),
        aliases: this.metadata.aliases(row.id), original: this.metadata.original(row.id),
        episodeName: target?.name, dated, titled,
        absolute: absolute && absolute - placeholders.filter(n => n < target!.number).length,
        ...((absolute || seasonLengths) && (JSON.parse(row.genres_json ?? '[]') as number[]).includes(16) &&
          { numbered: this.namesake(row) ? 'year' as const : 'any' as const }),
        premiereYears: !season ? premiereYears(row) : undefined,
        loadPremieres: !season && settings.token && !libraryOnly ? async () => {
          updatedMovie = await this.metadata.title(key,true,signal).catch(() => undefined);
          return premiereYears(updatedMovie ?? row);
        } : undefined,
        ...order, refresh, missMinutes, known, backups, onUnanswered: () => { unanswered = true; }, libraryOnly, notification:options.notification,
        includeUnknownSources: settings.includeUnknownSources,
        connectionId: c,
        title: row.title,
        year: row.year,
        specials,
        signal,
        priority: background ? ('background' as const) : ('interactive' as const),
      };
      try {
        const storage = services.library.acquisition(c);
        let checkFailed = false;
        let inspected: Set<string> | undefined;
        const inspect: InspectPacks | undefined = target && storage && !options.imports ? async (packs, direct) => {
          const eligible = direct.filter(m => m.authorized && m.confidence >= 0.9 && validSpan(m.name)).slice(0, 50);
          const chosen = register ? [...packs, ...eligible.map(m => m.releaseId)]
            .find(releaseId => partOf(c, key, releaseId, register) !== undefined) : undefined;
          check.phase = 'checking';
          inspected = await storage.verify(eligible, signal, background, chosen, lookup, refresh, packs, missMinutes, !!job).catch(() => {
            checkFailed = true;
            return new Set<string>();
          });
        } : undefined;
        check.phase = 'discovering';
        let discoveryFailed = false;
        // Without a way to prepare a release, only the library's own files can be offered.
        const discovered = await filterResults(this.ctx.host, key, row.title, (
          await this.engine.discover(storage ? query : { ...query, libraryOnly: true }, inspect).catch(() => {
            signal.throwIfAborted();
            discoveryFailed = !!storage;
            return [];
          })
        )
          .filter(
            (m) =>
              (!libraryOnly || m.libraryFileId != null) && m.authorized && m.confidence >= 0.9 && (!m.key || m.key === key) && validReleaseId(m.releaseId) &&
              validSpan(m.name) && (!inspected || m.libraryFileId != null || inspected.has(m.releaseId)),
          )
          .slice(0, 50), signal);
        if (options.imports) {
          const services = this.ctx.storage.imports?.importers ?? [];
          const releases = resolveDiscoveredFiles(this.ctx, query, discovered, validSpan, this.now())
            .filter(m => !m.libraryFileId && services.some(a => a.accepts(m.releaseId)));
          if (!releases.length && !libraryOnly && backups < (this.engine.backups?.() ?? 0))
            return await resolve(signal, { backups: backups + 1, refresh, began });
          if (discoveryFailed && !releases.length) throw new ApiError('BUSY');
          return { availability: 'unknown', sources: [], imports: { title: row.title, releases } };
        }
        check.phase = 'checking';
        const selected = register ? discovered.find(m => !m.libraryFileId && partOf(c, key, m.releaseId, register) !== undefined) : undefined;
        const part = selected && partOf(c, key, selected.releaseId, register!);
        // A version chosen before its files were known starts at the first part.
        const preparedFrom = (list: Source[], releaseId: string) => {
          const held = list.filter(s => s.libraryFileId && services.library.file(c, s.libraryFileId)?.releases.includes(releaseId));
          return part ? held.find(s => s.part === part) : held.find(s => s.part === 1) ?? held[0];
        };
        // A targeted registration can be newer than the last complete listing.
        // Check the individual file's freshness without extending any sibling.
        // A premiere lookup during discovery may have filled in release dates.
        if (updatedMovie) {
          query.premiereYears = premiereYears(updatedMovie);
          if (!libraryOnly && waiting(this.ctx.db,row.id,settings,this.now()))
            return { availability:'upcoming', sources:[] };
        }
        const matches = resolveDiscoveredFiles(this.ctx, query, discovered, validSpan, this.now());
        const existing = selected && matches.find(m => m.releaseId === selected.releaseId && m.libraryFileId);
        const immediate = libraryOnly ? new Set<string>() : inspected ?? await storage?.verify(matches, signal, background, selected?.releaseId, lookup, refresh, [], missMinutes, !!job).catch(() => {
          checkFailed = true;
          return new Set<string>();
        }) ?? new Set<string>();
        signal.throwIfAborted();
        // A source can label a different episode with the requested key.
        // When storage supplies an episode inventory, require the same file
        // evidence for direct hits as for packs, including before registration.
        if (target && immediate.size) {
          // Only retire a miss this pack would answer. Otherwise two episodes whose numbers the
          // pack disputes keep clearing each other's miss, and both are checked again every pass.
          invalidatePackMisses(this.ctx.db, query, row.id, immediate, this.now(), (releaseId, name, s, n) => {
            if (!listed.length) return true;
            const marker = episodeMarker(name);
            if (!marker?.episodes.length) return true;
            const [place] = placeEpisodes(name, marker.season, marker.episodes, listed) ?? [];
            return place?.season === s && place.number === n && packAgrees(releaseId, s, n);
          });
          const inventory = this.ctx.db.all<{releaseId: string; name: string | null}>(
            `SELECT DISTINCT h.value releaseId, f.name FROM json_each(:releaseIds) h
             LEFT JOIN release_episode_files f ON f.release_id=h.value AND ${inventoryMatch}
             WHERE :strict=1 OR h.value IN (SELECT value FROM json_each(:dated))
               OR EXISTS (SELECT 1 FROM release_episode_files x WHERE x.release_id=h.value)`,
            { releaseIds: JSON.stringify([...immediate]), ...inventoryParams(query), strict: !!seasonLengths,
              dated: JSON.stringify(dated ? matches.filter(m => datedLabel(m.name)).map(m => m.releaseId) : []) });
          // These were matched by their title, whatever the pack has under this number.
          const byTitle = new Set(matches.filter(m => m.titled).map(m => m.releaseId));
          const contradicted = new Set(inventory.map(f => f.releaseId).filter(id => !byTitle.has(id)));
          for (const {releaseId, name} of inventory) {
            if (name && validSpan(name) && matchFile(query, { releaseId, name, authorized: true }, 'storage',
              () => listedPack(this.ctx.db, query, releaseId, this.now()))) contradicted.delete(releaseId);
          }
          for (const releaseId of contradicted) immediate.delete(releaseId);
          // A pack that numbers its seasons differently would play another episode.
          if (!specials && !seasonLengths) for (const releaseId of immediate) if (!byTitle.has(releaseId) && !packAgrees(releaseId, Number(season), target.number)) immediate.delete(releaseId);
        }
        const mappedName = (name: string) => season
          ? numberedFile(name.split(/[\\/]/).at(-1)!, Number(season)) : name;
        // The scan can place a file under another number than its name says. Trust it here.
        const placedElsewhere = (name: string) => {
          const marker = target && !specials && !seasonLengths ? episodeMarker(name) : null;
          return !!marker?.episodes.length && (marker.season !== Number(season) || marker.episodes[0] !== target!.number);
        };
        const local = this.ctx.db.all<{
          file_id: number;
          short_name: string;
          size_bytes: number | null;
          release_id: string | null;
        }>(
          'SELECT file_id,short_name,size_bytes,release_id FROM mapped_files WHERE connection_id=:c AND play_key=:key AND expires_at>:now ORDER BY size_bytes DESC LIMIT 50',
          { c, key, now: this.now() },
        ).filter(f => validSpan(mappedName(f.short_name)) || placedElsewhere(mappedName(f.short_name)) ||
          // The folder gave this special its place, so its own name has no number to check.
          !!specials && !episodeMarker(f.short_name));
        const owned = new Set([...local.map(f => f.release_id), ...this.ctx.db.all<{ releaseId: string }>(
          'SELECT release_id releaseId FROM file_releases WHERE file_id IN (SELECT value FROM json_each(:files))',
          { files: JSON.stringify(local.map(f => f.file_id)) }).map(r => r.releaseId)]);
        if (register && !existing) {
          const m = selected;
          if (checkFailed || discoveryFailed) throw new ApiError('BUSY', { text: 'The server couldn’t check this version. Try again shortly.' });
          if (!storage || !m || owned.has(m.releaseId) || !immediate.has(m.releaseId))
            throw new ApiError('RELEASE_UNAVAILABLE', { detail: 'Source is no longer eligible.' });
          let misses = 0;
          return await storage.prepare({ releaseId: m.releaseId, key, name: m.name, signal, find: async complete => {
            const updated = await this.sources(c, key, { automatic: true });
            const prepared = preparedFrom(updated.sources, m.releaseId);
            // A partial listing may still grow. Keep polling until the usual
            // deadline, but distinguish an unmatched video from an empty listing.
            unmatched = !prepared && updated.sources.some(s => s.id === register && !s.libraryFileId);
            // The first read may have joined one that began before this file was listed.
            if (unmatched && complete && ++misses > 1) throw new ApiError('FILE_UNMATCHED');
            return prepared ? { ...updated, preparedId: prepared.id } : undefined;
          } });
        }
        services.connections.requireValid(c);
        let sources: Source[] = local.map((f) => {
          const hints = parseNameHints(mappedName(f.short_name));
          const episodes = target && !specials && !seasonLengths && hints.season !== null
            ? placeEpisodes(mappedName(f.short_name), hints.season, hints.episodes, listed)?.map(p => p.number) ?? [] : hints.episodes;
          // Autoplay skips what this file already holds, which only works for episodes in order.
          const inOrder = !target || episodes.every((n, i) => n === target.number + i);
          return {
            ...(episodes.length > 1 && inOrder && !specials ? { episodes } : {}),
            formats: hints.hdr,
            audio: hints.audio,
            edition: hints.source,
            id: fileSourceId(c, key, f.file_id),
            libraryFileId: f.file_id,
            name: f.short_name,
            sizeBytes: f.size_bytes,
            height: hints.resolution ? parseInt(hints.resolution, 10) : null,
            codec: hints.videoCodec,
            hdr: !!hints.hdr.length,
            availability: 'ready',
          };
        });
        let stale = false;
        const releaseIds = new Map<string, string>();
        for (const m of matches) {
          if (local.some((f) => f.file_id === m.libraryFileId) || owned.has(m.releaseId)) continue;
          const f = m.libraryFileId ? services.library.file(c, m.libraryFileId) : undefined;
          if (m.libraryFileId && (!f || f.name.trim() !== m.name || !f.releases.includes(m.releaseId) || !f.downloadPresent))
            continue;
          if (!f && !immediate.has(m.releaseId)) continue;
          if (f && f.syncedAt + f.freshMs <= this.now()) {
            stale = true;
            continue;
          }
          const hints = parseNameHints(f ? mappedName(f.name) : m.name);
          releaseIds.set(sourceId(c, key, m), m.releaseId);
          sources.push({
            ...(hints.episodes.length > 1 && !specials ? { episodes: hints.episodes } : {}),
            formats: hints.hdr,
            audio: hints.audio,
            edition: hints.source,
            id: sourceId(c, key, m),
            libraryFileId: f?.fileId ?? null,
            name: f?.name ?? m.name,
            sizeBytes: f?.sizeBytes ?? m.sizeBytes ?? null,
            height: m.height,
            codec: m.codec,
            hdr: m.hdr,
            availability: f ? 'ready' : 'instant',
          });
        }
        if (target && !specials && !seasonLengths && isDouble(target, seasonRows)) sources = splitVersions(this.ctx.db, sources, Number(season), {
          releaseId: s => releaseIds.get(s.id),
          playable: id => {
            const f = services.library.file(c, id);
            return !!f?.downloadPresent && f.syncedAt + f.freshMs > this.now();
          },
          id: (s, part, file) => file == null ? sourceId(c, key, { releaseId: releaseIds.get(s.id)! }, part) : fileSourceId(c, key, file),
        });
        sources.sort((a, b) => Number(!!b.libraryFileId) - Number(!!a.libraryFileId));
        sources = await orderSources(this.ctx.host, key, sources, signal);
        if (libraryOnly && !sources.length) return { availability:'upcoming', sources:[] };
        const availability: Availability = sources[0]?.libraryFileId
          ? 'ready'
          : sources.length
            ? 'account_access_required'
            : checkFailed || discoveryFailed
              ? 'temporary_error'
              : stale
                ? 'stale'
                : 'unavailable';
        const result: Result = { availability, sources, runtimeMinutes: target?.runtime ?? row.runtime_minutes };
        // Nothing to play yet, and another source can still be asked. A storage failure would
        // only repeat. Background work asks just the backups allowed to look for watchlist titles.
        const turns = known || options.automatic ? 0 : !background ? this.engine.backups?.() ?? 0
            : job && season !== '0' && (options.notification || this.watched(c, row.id)) ? this.engine.watchlistBackups?.() ?? 0 : 0;
        if (!sources.length && storage && !checkFailed && backups < turns) {
          if (background) {
            // Its limit is used up for now. That is neither a miss nor a failure, so look again shortly.
            if (!this.engine.watchlistBackupReady?.(backups + 1)) return { availability: 'temporary_error', sources: [], unplaced: true };
            return await resolve(signal, { backups: backups + 1, refresh, began });
          }
          if (Date.now() - began < 10_000) return await resolve(signal, { backups: backups + 1, refresh, began });
          // Not a miss. The next try continues with the sources that are left.
          return { availability: 'temporary_error', retryAfterSeconds: 1, sources: [] };
        }
        // Two titles can see the same last search. The one that misses out is tried again.
        if (background && unanswered && !sources.length) return { availability: 'temporary_error', sources: [], unplaced: true };
        // An alert check that may not ask a backup can't say its release is gone.
        if (options.notification && availability === 'unavailable' && this.engine.backupFound?.(c, key))
          return { availability: 'temporary_error', sources: [] };
        if (availability === 'temporary_error' && discoveryFailed) {
          const wait = this.engine.retryAfterSeconds?.();
          if (wait) result.retryAfterSeconds = wait;
        }
        if (existing) {
          const same = sources.find(s => s.libraryFileId === existing.libraryFileId);
          const prepared = part || same?.part ? preparedFrom(sources, existing.releaseId) : same;
          if (prepared) result.preparedId = prepared.id;
        }
        // Browsing a previously confirmed result is not a new verification.
        // The original deadline keeps background renewal on schedule.
        const reused = !job && !refresh && availability === 'account_access_required' &&
          this.ctx.db.get(`SELECT 1 FROM play_checks WHERE connection_id=:c AND play_key=:key
            AND state='account_access_required' AND expires_at>:now`, {c,key,now:this.now()});
        if (current() && !reused && (availability !== 'temporary_error' || !this.hasPlayable(c, key)))
          this.record(c, row, key, result, matches, policy);
        return result;
      } catch (error) {
        if (current() && !register && !signal.aborted && !this.hasPlayable(c, key))
          this.record(c, row, key, { availability: 'temporary_error', sources: [] }, []);
        throw error;
      }
    };
    const run = async (signal: AbortSignal) => {
      signal.throwIfAborted();
      if (!known && !options.imports) this.checks.set(requestKey, check);
      try {
        return await resolve(signal);
      } catch (error) {
        // Scheduled renewal can fail before metadata is available.
        if (options.renewal && !check.phase && current() && !signal.aborted && !this.hasPlayable(c, key))
          this.record(c, options.renewal, key, { availability: 'temporary_error', sources: [] }, []);
        throw error;
      } finally {
        if (current()) this.checks.delete(requestKey);
      }
    };
    // A player must never join a background request waiting for the next title.
    if (options.notification && job) return run(job);
    if (options.bulkSignal) return run(options.bulkSignal);
    if (lookup && job) return run(job);
    return this.requests.run(requestKey + ':' + (register ?? (options.imports ? 'imports' : options.bulk ? 'bulk' : known ? 'known' : options.automatic ? 'automatic' : '')), () =>
      register ? prepareWithinDeadline(run, () => unmatched) : run(job ?? AbortSignal.timeout(20_000)),
      retry && !register && !options.bulk,
    );
  }

  /** For pages that load ahead of a tap. Undefined means nobody knows yet, which is not a miss. */
  async known(c: string, key: PlayKey): Promise<Result | undefined> {
    const result = await this.sources(c, key, { known: true });
    return ['temporary_error', 'stale'].includes(result.availability) ? undefined : result;
  }

  // Revalidate the exact selection in this account. A second device may already
  // have turned the selected release into a file since the version list was read.
  async resolveVersion(c: string, key: PlayKey, id: string) {
    const result = await this.sources(c, key);
    const selected = result.sources.find(s => s.id === id);
    if (selected?.libraryFileId != null) return selected.libraryFileId;
    if (!selected) {
      for (const source of result.sources) {
        if (source.libraryFileId == null) continue;
        const releases = this.ctx.services.library.file(c, source.libraryFileId)?.releases ?? [];
        if (releases.some(releaseId => {
          const part = partOf(c, key, releaseId, id);
          return part === (source.part ?? 0) || part === 0 && source.part === 1 ||
            sourceId(c, key, { releaseId, libraryFileId: source.libraryFileId! }) === id;
        })) return source.libraryFileId;
      }
      if (result.availability === 'temporary_error')
        throw new ApiError('BUSY');
      throw new ApiError('RELEASE_UNAVAILABLE');
    }
    const prepared = await this.sources(c, key, { register: id });
    const file = prepared.sources.find(s => s.id === prepared.preparedId)?.libraryFileId;
    if (file == null) throw new ApiError('RELEASE_UNAVAILABLE');
    return file;
  }

  private readonly successorCooldown = new TtlCache<string, number>(4096, () => this.now());

  // Resolve from persisted progress, not the order or subset sent by one device.
  // A return value is the minimum delay in seconds before a transient retry.
  async checkSuccessor(c: string, tmdb: number, profile: string): Promise<number | undefined> {
    const db = this.ctx.db;
    const anchor = seriesAnchor(db, c, profile, tmdb);
    if (!anchor?.completed || anchor.active_at <= this.now() - watchingWindow(this.ctx.config.catalog.continueWatchingDays)) return;
    const row = db.get<Row>("SELECT * FROM titles WHERE media_type='tv' AND tmdb_id=:tmdb", { tmdb });
    if (!row) return;
    const now = this.now();
    const today = new Date(now).toISOString().slice(0, 10);
    const [, , season, episode] = anchor.media_key.split(':').map(Number);
    if (!season || !episode) return;
    let loadedMetadata = false;
    // Offline progress can arrive before this server has loaded the anchor season.
    if (db.get(`SELECT 1 FROM seasons WHERE title_id=:id AND season_number=:season AND episodes_at IS NULL`,
      { id: row.id, season })) {
      await this.metadata.episodes(row, season, AbortSignal.timeout(10000));
      this.ctx.services.progress.reconcileSeason(c, profile, anchor.media_key, anchor.watched_at);
      loadedMetadata = true;
    }
    if (!anchor.hidden) this.coverage.prioritize(c, row.id, season, episode, now + this.timers.recheckMinutes * MINUTE);
    let next = successor(db, c, profile, row, anchor.media_key, today);
    const requested = new Set<number>();
    while (next && 'loadSeason' in next && !requested.has(next.loadSeason)) {
      requested.add(next.loadSeason);
      await this.metadata.episodes(row, next.loadSeason, AbortSignal.timeout(10000));
      loadedMetadata = true;
      next = successor(db, c, profile, row, anchor.media_key, today);
    }
    if (!next || !('playKey' in next)) return;
    // Dismissing a suggestion hides the preceding completion. Only a newer
    // reset of the exact successor can undo that dismissal.
    if (anchor.hidden) {
      if (next.resetAt == null || next.resetAt <= anchor.watched_at) return;
      if (loadedMetadata) {
        const current = seriesAnchor(db, c, profile, tmdb);
        if (current?.media_key !== anchor.media_key || current.watched_at !== anchor.watched_at) return;
      }
      if (!this.ctx.services.progress.restoreContinuation(c, profile, anchor.media_key, anchor.watched_at)) return;
    }
    const { playKey } = next;
    if (this.hasPlayable(c, playKey)) {
      if (loadedMetadata) this.ctx.services.progress.notifyContinuation(c, profile, anchor.media_key, anchor.watched_at);
      return;
    }
    const id = c + ':' + playKey;
    const cooldown = this.successorCooldown.get(id);
    if (cooldown !== undefined) return cooldown || undefined;
    const miss = db.get(`SELECT 1 FROM play_checks WHERE connection_id=:c AND play_key=:playKey
      AND state IN ('unavailable','temporary_error','stale')`, { c, playKey });
    const result = await this.sources(c, playKey, { refresh: !!miss, automatic: true });
    const retry = result.availability === 'temporary_error' ? Math.max(15, result.retryAfterSeconds ?? 0) : 0;
    this.successorCooldown.set(id, retry, 15000);
    if (retry) return retry;
    if (result.sources.length)
      this.ctx.services.progress.notifyContinuation(c, profile, anchor.media_key, anchor.watched_at);
  }

  async refresh(signal: AbortSignal) {
    const { db } = this.ctx;
    const timers = this.timers;
    // Fair, bounded rounds across accounts, including installations with more than eight connections.
    const accounts = db.all<{ id: string }>(`SELECT c.id FROM connections c WHERE credential_status='valid'
      AND EXISTS (SELECT 1 FROM account_acquirers a WHERE a.connection_id=c.id) AND (library_synced_at IS NOT NULL OR library_sync_error IS NOT NULL)
      ORDER BY catalog_checked_at,c.id LIMIT 4`, {});
    let checked = 0,
      skipped = 0,
      deferred = 0,
      failed = 0;
    // Yield before the hard job timeout. Each account gets part of the remaining
    // wall clock budget, even if another connection is waiting on a slow provider.
    const deadline = Date.now() + 75_000;
    let waiting = false;
    if (accounts.some(a => this.externalProviders(a.id).length))
      await this.releases.warm(this.metadata, this.ctx.config.catalog, this.now(), signal);
    for (const [index, { id: c }] of accounts.entries()) {
      const until = Date.now() + (deadline - Date.now()) / (accounts.length - index);
      if (Date.now() >= until) break;
      if (!this.ctx.discovery.backgroundSlots()) {
        deferred++;
        waiting ||= this.firstChecksWaiting(c, releaseParams(this.ctx.config.catalog, this.now()));
        break;
      }
      const acquisition = this.ctx.services.library.acquisition(c);
      if (!acquisition || acquisition.canCheckInBackground?.() === false) { deferred++; continue; }
      signal.throwIfAborted();
      db.run('UPDATE connections SET catalog_checked_at=:now WHERE id=:c', { now: this.now(), c });
      // Unrelated on-demand results age out without further provider requests.
      // Reserve a separate small budget so a large library never starves pool discovery.
      const home = releaseParams(this.ctx.config.catalog, this.now());
      const renew = db
        .all<Row & { play_key: PlayKey; expires_at: number }>(
          `SELECT t.*,p.play_key,p.expires_at FROM play_checks p JOIN titles t ON p.title_id=t.id
         WHERE p.connection_id=:c AND p.state IN ('ready','account_access_required')
           AND (:unrestricted OR ${renewalTitle} OR p.play_key IN (SELECT value FROM json_each(:personal)))
           AND (p.state='ready' OR NOT ${waitingForHome})
           AND (p.checked_at + ((t.id*7919)%:spread)*60000<=:cutoff OR p.expires_at<=:soon
             OR (p.state='account_access_required' AND NOT EXISTS (
             SELECT 1 FROM discovery_results r WHERE r.connection_id=:c AND r.media_key=p.play_key
              AND r.provider!='library' AND r.expires_at>:soon AND r.candidates!='[]'
              AND EXISTS (SELECT 1 FROM discovery_evidence d WHERE d.connection_id=:c
                AND d.media_key=p.play_key AND d.provider=r.provider AND d.available_until>:soon))))
         ORDER BY (p.expires_at>:now) DESC, p.expires_at, p.play_key LIMIT 100`,
          { c, ...home, unrestricted: Number(this.ctx.config.catalog.restrictPool === false),
            personal:personalRenewals(db,c,this.now(),this.ctx.config.catalog.continueWatchingDays), spread:this.spread+1, now: this.now(), cutoff: this.now() - timers.recheckMinutes * MINUTE, soon: this.now() + Math.min(5, timers.recheckMinutes / 2) * MINUTE },
        )
        .filter((r) => !this.retryAfter.get(c + r.play_key))
        .slice(0, timers.renewalBatch + Math.floor(timers.poolBatch / 2));
      const urgent = renew.filter(r => r.expires_at < this.now() + timers.errorMinutes * MINUTE);
      const extra = Math.max(0, urgent.length - timers.renewalBatch);
      renew.splice(timers.renewalBatch + extra);
      // Titles nobody has checked yet can't show up in Catro, so they go before extra episodes.
      const catchingUp = this.firstChecksWaiting(c, home);
      // Borrow pool capacity when known positive checks are close to expiration.
      // Keep some capacity for new titles so renewals cannot lock the pool forever.
      const rows = db.all<Row & { unchecked: number; in_discovery_pool: number }>(
        // TMDB's popularity scales differ across media types. Alternate their
        // queues so a fresh pool starts producing movies and series together.
        `WITH due AS (
           SELECT t.id,t.media_type,t.popularity,v.next_at,w.added_at,t.trending_rank,
             t.id NOT IN (SELECT title_id FROM play_checks WHERE connection_id=:c) AS unchecked
           FROM titles t LEFT JOIN pool_visits v ON v.connection_id=:c AND v.title_id=t.id
           LEFT JOIN (SELECT title_id,max(added_at) added_at FROM pending_discovery WHERE connection_id=:c AND watch_until>:now GROUP BY title_id) w ON w.title_id=t.id
           WHERE (t.in_discovery_pool=1 OR t.trending_rank IS NOT NULL OR w.title_id IS NOT NULL) AND (v.next_at IS NULL OR v.next_at<=:now)
             AND NOT ${waitingForHome}
         ), ranked AS (
           SELECT id,added_at,media_type,unchecked,trending_rank,
             row_number() OVER (PARTITION BY trending_rank IS NULL ORDER BY next_at,trending_rank,id) trend_position,
             row_number() OVER (PARTITION BY added_at IS NULL ORDER BY unchecked DESC,next_at,added_at DESC,id) watch_position,
             row_number() OVER (
             PARTITION BY added_at IS NULL,unchecked,media_type ORDER BY next_at,popularity DESC,id
           ) AS position FROM due
         )
         SELECT t.*,r.unchecked FROM ranked r JOIN titles t ON t.id=r.id
         ORDER BY (r.trending_rank IS NOT NULL AND r.trend_position<=max(1,:batch/2)) DESC,
           -- Boost a bounded share of watches, then serve the ordinary pool before borrowing idle slots.
           CASE WHEN r.added_at IS NULL THEN 1 WHEN r.watch_position<=max(1,:batch/4) THEN 0 ELSE 2 END,
           r.unchecked DESC,r.position,r.media_type LIMIT :batch`,
        { c, ...home, now: this.now(), batch: (catchingUp ? Math.max(timers.poolBatch, firstChecksPerRun) : timers.poolBatch) - extra },
      );
      if (timers.episodeBatch) await this.coverage.warm(db, c, this.now(), timers.episodeAhead, this.metadata, signal);
      const episodes = this.coverage.plan(db, c, this.now(), timers.episodeAhead, timers.episodeBatch,
        key => !!this.retryAfter.get(c + key));
      const renewals = new Map<PlayKey, Row>(renew.map(row => [row.play_key, row]));
      const anchors = new Map<PlayKey, Row & { unchecked: number }>();
      const dailyProbes = new Set<PlayKey>();
      const visit = (id: number, delay: number) =>
        db.run('INSERT OR REPLACE INTO pool_visits(connection_id,title_id,next_at) VALUES(:c,:id,:next)', {
          c,
          id,
          next: this.now() + delay,
        });
      const metadataDeadline = Date.now() + (until - Date.now()) / 2;
      for (const row of rows) {
        signal.throwIfAborted();
        if (Date.now() > metadataDeadline) { deferred++; break; }
        try {
          const watchOnly = row.media_type === 'tv' && !row.in_discovery_pool && row.trending_rank == null;
          let key: PlayKey | null;
          if (watchOnly && db.get(`SELECT 1 FROM play_checks WHERE connection_id=:c AND title_id=:id
              AND state IN ('ready','account_access_required') LIMIT 1`,{c,id:row.id})) {
            // Keep metadata current for ongoing shows, but do not replay discovery
            // for a known premiere or renew every previously found episode.
            if (!['Ended','Canceled'].includes(row.status ?? ''))
              await this.metadata.title('tv:'+row.tmdb_id,true,signal);
            const missing = db.get<{key:PlayKey}>(`SELECT 'episode:'||t.tmdb_id||':'||e.season_number||':'||e.episode_number AS key
              FROM episodes e JOIN titles t ON t.id=e.title_id
              LEFT JOIN play_checks p ON p.connection_id=:c AND p.play_key='episode:'||t.tmdb_id||':'||e.season_number||':'||e.episode_number
              WHERE t.id=:id AND e.season_number>0 AND e.episode_number>0 AND e.air_date<=:today
                AND ((p.state IN ('unavailable','temporary_error','stale') AND p.expires_at<=:now)
                  OR (p.state IS NULL AND e.air_date>=date(:today,'-${episodeLookbackDays} days')))
              ORDER BY e.air_date DESC LIMIT 1`,{id:row.id,c,now:this.now(),today:home.todayHome});
            if (!missing) {
              visit(row.id, ['Ended','Canceled'].includes(row.status ?? '') ? timers.detailHours*HOUR : timers.releaseRetryMinutes*MINUTE);
              continue;
            }
            key=missing.key;
          } else if (row.media_type === 'movie') {
            key = `movie:${row.tmdb_id}`;
          } else {
            const daily = dailyTitle(row);
            const dates = daily ? await this.ctx.discovery.indexedDates(c,daily,signal) : undefined;
            if (dates?.size) {
              // The newest listing may still be unavailable. On the next pass, spend
              // the same single slot on another date instead of retrying it.
              for (const miss of db.all<{date:string}>(
                `SELECT e.air_date date FROM episodes e JOIN play_checks p ON p.title_id=e.title_id
                 AND p.play_key='episode:'||CAST(:tmdb AS INTEGER)||':'||e.season_number||':'||e.episode_number
                 WHERE e.title_id=:id AND p.connection_id=:c AND p.state='unavailable' AND p.expires_at>:now`,
                {tmdb:row.tmdb_id,id:row.id,c,now:this.now()})) dates.delete(miss.date);
            }
            key = await this.metadata.firstEpisode(row,signal,dates);
            if (key && dates?.size) dailyProbes.add(key);
          }
          if (!key) {
            skipped++;
            visit(row.id, timers.emptySeasonHours * HOUR);
            continue;
          }
          if (row.media_type === 'tv' && key !== `episode:${row.tmdb_id}:1:1`) {
            db.run(
              "DELETE FROM play_checks WHERE connection_id=:c AND title_id=:id AND play_key=:old AND state='temporary_error'",
              { c, id: row.id, old: `episode:${row.tmdb_id}:1:1` },
            );
          }
          // A separate renewal may already have refreshed this exact anchor.
          // Never advance a series visit based on an unrelated later episode.
          const recent = db.get<{checked_at: number}>(
            `SELECT checked_at FROM play_checks WHERE connection_id=:c AND play_key=:key
             AND state IN ('ready','account_access_required') AND expires_at>:now AND checked_at>:cutoff`,
            { c, key, now: this.now(), cutoff: this.now() - this.renewalDelay(row.id) });
          if (recent && !renewals.has(key)) {
            visit(row.id, recent.checked_at + this.renewalDelay(row.id) - this.now());
            continue;
          }
          const knownMiss = db.get<{expires_at:number; checked_at:number}>(
            `SELECT expires_at,checked_at FROM play_checks WHERE connection_id=:c AND play_key=:key
               AND state='unavailable' AND expires_at>:now`, {c,key,now:this.now()});
          if (knownMiss) {
            const policy = this.missPolicy(row,c);
            const due = policy.priority ? Math.min(knownMiss.expires_at,knownMiss.checked_at + policy.minutes * MINUTE)
              : knownMiss.expires_at;
            if (due > this.now()) {
              visit(row.id, due - this.now());
              continue;
            }
          }
          this.backoff.clear(c + 'start:' + titleKey(row));
          const held = this.retryAfter.get(c + key);
          if (held) visit(row.id, held - this.now());
          else anchors.set(key, row);
        } catch {
          signal.throwIfAborted();
          failed++;
          visit(row.id, this.failureDelay(c + 'start:' + titleKey(row)));
          activity(db, 'Metadata', 'Couldn’t find a starting episode for ' + titleKey(row), true);
        }
      }
      // Give a new title the first slot when there is room for other work.
      // With one slot rotate all lanes, including renewals and episode checks.
      const slots = this.ctx.discovery.backgroundSlots();
      const first = anchors.entries().next().value;
      const priority = slots > 1 && first?.[1].unchecked ? first : undefined;
      const lanes = (catchingUp ? [...split(anchors, 3), renewals, episodes] : [renewals, episodes, anchors]).filter(lane => lane.size);
      const turn = this.rotation.get(c) ?? 0;
      const queue = new Map<PlayKey, Row>(priority ? [priority] : []);
      for (const [key, row] of fairQueue(lanes, turn)) queue.set(key, row);
      if (lanes.length && slots > 0) this.rotation.set(c, (turn + 1) % lanes.length);
      const batch = acquisition.batch(signal);
      try {
        for (const [key, row] of queue) {
          if (Date.now() >= until) { deferred++; break; }
          signal.throwIfAborted();
          // A single outage should not consume the rest of the pool batch.
          // Leave unattempted titles due for the next run. Local matching has its own job.
          if (!this.ctx.discovery.backgroundSlots() || acquisition.canCheckInBackground?.() === false) {
            deferred++;
            continue;
          }
          await batch.stage(async lookup => {
            try {
              const result = await this.sources(c, key, { job: signal, lookup, renewal: row });
              if (result.unplaced) {
                skipped++;
                const wait = timers.errorMinutes * MINUTE;
                if (anchors.has(key)) visit(row.id, wait);
                this.retryAfter.set(c + key, this.now() + wait, wait);
                return;
              }
              if (result.availability === 'temporary_error') throw Error('Temporary failure');
              if (result.availability === 'upcoming' && row.media_type === 'movie' && home.waitHome) {
                // A detail lookup can uncover a later home date mid-batch.
                skipped++;
                return;
              }
              checked++;
              if (anchors.has(key)) {
                const miss = result.availability === 'unavailable' && db.get<{expires_at:number}>(
                  'SELECT expires_at FROM play_checks WHERE connection_id=:c AND play_key=:key', {c,key});
                const delay = miss ? miss.expires_at - this.now() : 0;
                visit(row.id, miss ? (dailyProbes.has(key) ? Math.min(delay,timers.errorMinutes * MINUTE) : delay) : result.availability === 'upcoming'
                  ? this.missPolicy(row,c).minutes * MINUTE : this.renewalDelay(row.id));
              }
            } catch {
              signal.throwIfAborted();
              failed++;
              const wait = this.failureDelay(c + key);
              if (anchors.has(key)) visit(row.id, wait);
              this.retryAfter.set(c + key, this.now() + wait, wait);
              activity(db, 'Discovery', 'A check failed for now: ' + key, true);
            }
          });
        }
      } finally {
        await batch.finish();
      }
      this.publish(c);
      waiting ||= acquisition.canCheckInBackground?.() !== false && this.firstChecksWaiting(c, home);
    }
    // Keep going while first checks are waiting. A failure or a pause a service asked for gets the usual break.
    const again = waiting && !failed && !this.ctx.discovery.backgroundPaused();
    return { checked, failed, ...(skipped ? { skipped } : {}), ...(again ? { againMs: checked ? 1000 : 5000 } : deferred ? { deferred } : {}) };
  }

  private firstChecksWaiting(c: string, home: ReturnType<typeof releaseParams>) {
    return !!this.ctx.db.get(`SELECT 1 FROM titles t LEFT JOIN pool_visits v ON v.connection_id=:c AND v.title_id=t.id
      WHERE (t.in_discovery_pool=1 OR t.trending_rank IS NOT NULL) AND (v.next_at IS NULL OR v.next_at<=:now)
        AND t.id NOT IN (SELECT title_id FROM play_checks WHERE connection_id=:c) AND NOT ${waitingForHome} LIMIT 1`,
      { c, ...home, now: this.now() });
  }
}
