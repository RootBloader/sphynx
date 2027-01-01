import { canonicalTitle, originalName, seriesAliases } from '../discovery/identity.ts';
import { MetadataQueue, busy } from './metadataQueue.ts';
import { releaseWindows, type RegionalDates } from './homeRelease.ts';
import { placeholderNumbers, verifiedLengths, type EpisodeGroup } from './episodeOrder.ts';
import { schedule } from '../config/schedule.ts';
import { ApiError, notFound } from '../api/errors.ts';
import { httpRequest, HttpError, NetworkError } from '../utils/http.ts';
import { Coalescer, TtlCache } from '../utils/coalesce.ts';
import type { ServiceHealth } from '../services/health.ts';
import type { Database } from '../database/db.ts';
import type { TitleKey, Season, PlayKey } from '../contracts.ts';
import type { AppConfig } from '../config/config.ts';

interface Person {
  id: number;
  name: string;
  profile_path?: string;
  known_for_department?: string;
  adult?: boolean;
}
interface Profile extends Person {
  biography?: string;
  combined_credits?: { cast?: Media[]; crew?: Media[] };
}
interface Logo {
  iso_639_1: string | null;
  file_path: string;
  width: number;
  vote_average?: number;
  vote_count?: number;
}
interface Collection extends Media {
  parts: Media[];
}
interface CastMember extends Person {
  character?: string;
  total_episode_count?: number;
  roles?: { character?: string; episode_count: number }[];
}
interface Media {
  images?: { logos?: Logo[] };
  origin_country?: string[];
  alternative_titles?: { results?: {title: string}[] };
  original_title?: string;
  original_name?: string;
  /** Ours, not TMDB's. See `ownsOriginal`. */
  owns_original?: boolean;
  adult?: boolean;
  vote_average?: number;
  vote_count?: number;
  character?: string;
  job?: string;
  profile_path?: string;
  known_for_department?: string;
  created_by?: Person[];
  release_dates?: {
    results?: RegionalDates[];
  };
  content_ratings?: { results?: { iso_3166_1: string; rating: string }[] };
  media_type?: string;
  id: number;
  name?: string;
  title?: string;
  release_date?: string;
  first_air_date?: string;
  status?: string;
  overview?: string;
  poster_path?: string;
  backdrop_path?: string;
  popularity?: number;
  genre_ids?: number[];
  genres?: { id: number; name: string }[];
  runtime?: number;
  episode_run_time?: number[];
  credits?: { cast?: CastMember[]; crew?: (Person & { job?: string })[] };
  aggregate_credits?: { cast?: CastMember[]; crew?: (Person & { jobs?: { job: string; episode_count: number }[] })[] };
  videos?: { results?: { site: string; type: string; key: string; official?: boolean }[] };
  number_of_seasons?: number;
  seasons?: { season_number: number; name: string; episode_count: number }[];
}
export type SearchCategory = 'movie' | 'tv' | 'person' | 'collection';

const original = (kind: string, m: Media) => kind === 'tv' ? m.original_name : m.original_title;
const names = (kind: string, m: Media) => [m.title, m.name, original(kind, m)].filter(name => typeof name === 'string');

interface Page {
  results: Media[];
  total_pages: number;
}
interface SeasonResponse {
  season_number?: number;
  episodes: {
    id?: number;
    episode_number: number;
    season_number?: number;
    air_date?: string;
    runtime?: number;
    name: string;
    overview: string;
    still_path?: string;
  }[];
}
export interface Row {
  id: number;
  media_type: 'movie' | 'tv';
  tmdb_id: number;
  title: string;
  original_title?: string | null;
  year: number | null;
  overview: string;
  poster_path: string | null;
  backdrop_path: string | null;
  logo_path: string | null;
  detail_at: number | null;
  status?: string | null;
  release_date: string | null;
  release_windows?: string | null;
  genres_json: string | null;
  cast_json: string | null;
  crew_json: string | null;
  vote_average: number | null;
  vote_count: number | null;
  content_rating: string | null;
  trailer_key: string | null;
  runtime_minutes: number | null;
  trending_rank: number | null;
}
export function logoURL(row: Row): string | null {
  return row.logo_path ? 'https://image.tmdb.org/t/p/w500' + row.logo_path : null;
}

export function titleKey(row: Row): TitleKey {
  return `${row.media_type}:${row.tmdb_id}`;
}
const validId = (id: number) => Number.isSafeInteger(id) && id > 0 && id < 1_000_000_000;
const personSummary = (p: Person) => ({
  id: p.id,
  name: p.name,
  portrait: art(p.profile_path),
  department: p.known_for_department ?? null,
});

// Only expose US ratings. A missing certification is not the same as an unrestricted one.
function certificate(m: Media) {
  const dates = m.release_dates?.results?.find((r) => r.iso_3166_1 === 'US')?.release_dates ?? [];
  const theatrical = dates.find((r) => r.type === 3 && r.certification?.trim());
  return (
    m.content_ratings?.results?.find((r) => r.iso_3166_1 === 'US')?.rating?.trim() ||
    (theatrical ?? dates.find((r) => r.certification?.trim()))?.certification?.trim() ||
    null
  );
}

const logoLanguages = 'include_image_language=en,null';

/** Blank when the title really has no usable logo, or null when TMDB sent no logo list at all. */
function chooseLogo(images?: { logos?: Logo[] }) {
  if (!Array.isArray(images?.logos)) return null;
  return images.logos
    .filter(l => l && (l.iso_639_1 === 'en' || l.iso_639_1 === null) &&
      /^\/[a-z0-9_-]+\.png$/i.test(l.file_path) && l.width > 0)
    .sort((a, b) =>
      Number(b.iso_639_1 === 'en') - Number(a.iso_639_1 === 'en') ||
      Number(b.width >= 500) - Number(a.width >= 500) ||
      (b.vote_average ?? 0) - (a.vote_average ?? 0) ||
      (b.vote_count ?? 0) - (a.vote_count ?? 0) ||
      b.width - a.width)[0]?.file_path ?? '';
}

const art = (value?: string) => (value && /^\/[a-z0-9_.-]+$/i.test(value) ? value : null);

function titleCast(m: Media) {
  const cast = (m.aggregate_credits?.cast ?? m.credits?.cast)?.filter(p => p.name && !p.adult);
  if (m.aggregate_credits) cast?.sort((a, b) => (b.total_episode_count ?? 0) - (a.total_episode_count ?? 0));
  return cast?.slice(0, 30).map(p => {
    const roles = p.roles?.toSorted((a, b) => b.episode_count - a.episode_count)
      .map(r => r.character?.trim()).filter(Boolean);
    return {
      ...(validId(p.id) ? { id: p.id } : {}),
      name: p.name,
      role: roles?.length ? [...new Set(roles)].join(' · ') : p.character ?? '',
      portrait: art(p.profile_path),
    };
  });
}

function directors(m: Media): Person[] {
  if (!m.aggregate_credits?.crew) return (m.credits?.crew ?? []).filter(p => p.job === 'Director');
  // Catro places crew immediately after the three leads. Keep the most frequent
  // directors there, counting only episodes directed, even for people with other jobs.
  return m.aggregate_credits.crew
    .filter(p => p.name && validId(p.id) && !p.adult)
    .flatMap(p => {
      const director = p.jobs?.find(j => j.job === 'Director');
      return director ? [{ ...p, ...director }] : [];
    })
    .sort((a, b) => b.episode_count - a.episode_count)
    .slice(0, 3);
}

// Stop waiting when this caller gives up. The shared work continues for the others.
function within<T>(work: Promise<T>, signal?: AbortSignal, error = (reason: { name?: string } | undefined): unknown => reason) {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(error(signal.reason));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export class Metadata {
  readonly db: Database;
  private readonly config: AppConfig['catalog'];
  private readonly request: typeof fetch;
  private readonly now: () => number;
  private readonly health?: ServiceHealth;
  /** Lets an extension improve a refreshed title. */
  enrich?: (title: { key: string; title: string; year: number | null; overview: string | null }, signal?: AbortSignal) => Promise<{ overview: string | null }>;
  private readonly inflight = new Coalescer<string, unknown>();
  private readonly orders = new Coalescer<number, void>();
  private readonly pages = new TtlCache<string, Page>(100);
  private readonly collections = new TtlCache<number, Collection>(24);
  private readonly profiles = new TtlCache<number, Profile>(24);
  private readonly missingSeasons = new TtlCache<string, boolean>(512, () => this.now());
  private readonly queue: MetadataQueue;
  private readonly searchWaiters = new Map<string, Set<() => boolean>>();
  private readonly callers = new Map<string, Set<() => boolean>>();
  private readonly incomplete = new Map<number, number>();
  private readonly orderRetries = new TtlCache<string, boolean>(512, () => this.now());
  private readonly names = new TtlCache<string, string[]>(512, () => this.now());

  constructor(db: Database, config: AppConfig['catalog'], now: () => number, request = fetch, health?: ServiceHealth) {
    this.db = db;
    this.config = config;
    this.now = now;
    this.request = request;
    this.health = health;
    this.queue = new MetadataQueue(schedule(config).tmdbRpm);
  }

  private get detailTTL() {
    return schedule(this.config).detailHours * 3600000;
  }
  private get searchTTL() {
    return schedule(this.config).searchMinutes * 60000;
  }

  genreLookup() {
    const names = this.db.all<{genre_id: number; name: string}>('SELECT genre_id,name FROM genre_names ORDER BY genre_id');
    return (row: Row) => {
      const ids: number[] = JSON.parse(row.genres_json ?? '[]');
      return names.filter(g => ids.includes(g.genre_id)).map(g => g.name);
    };
  }

  async test() {
    const result = await this.get<{ images?: { secure_base_url?: string } }>('configuration');
    if (!result.images?.secure_base_url) throw busy();
  }

  async imdb(key: PlayKey, signal?: AbortSignal): Promise<string | null> {
    const [type, id] = key.split(':');
    const kind = type === 'movie' ? 'movie' : 'tv';
    const row = await this.title(kind + ':' + id, false, signal);
    const saved = this.db.get<{ value: string }>(
      "SELECT value FROM title_external_ids WHERE title_id=:id AND source='imdb'",
      { id: row.id },
    );
    if (saved) return saved.value || null;
    const data = await this.get<{ imdb_id?: string }>(kind + '/' + id + '/external_ids', signal);
    const value = data.imdb_id && /^tt[0-9]{5,12}$/.test(data.imdb_id) ? data.imdb_id : '';
    this.db.run("INSERT OR REPLACE INTO title_external_ids(title_id,source,value) VALUES(:id,'imdb',:value)", {
      id: row.id,
      value,
    });
    return value || null;
  }

  private async get<T>(path: string, signal?: AbortSignal,
                       options: { smallerPaths?: string[]; priority?: 'viewer' | 'scan' | 'logo' } = {}): Promise<T> {
    const token = this.config.token;
    if (!token) throw new ApiError('TMDB_DISABLED');
    const priority = options.priority ?? (signal ? 'scan' : 'viewer');
    // Every caller of a path shares one request, which ends on its own timeout.
    // A caller that leaves only ends its own wait. The queue drops what nobody awaits.
    const wanted = () => !signal?.aborted;
    const callers = this.callers.get(path) ?? new Set<() => boolean>();
    this.callers.set(path, callers.add(wanted));
    const shared = this.inflight.run(path, async () => {
      await this.queue.acquire(priority, () =>
        [...this.searchWaiters.get(path) ?? this.callers.get(path) ?? []].some(wanted => wanted()));
      try {
        const result = await httpRequest(this.request, 'https://api.themoviedb.org/3/' + path, {
          headers: { authorization: 'Bearer ' + token },
          timeoutMs: 8000,
          maxBytes: 4_000_000,
          label: 'TMDB',
        });
        const value = JSON.parse(result.text);
        this.health?.ok('tmdb');
        return value;
      } catch (error) {
        if (error instanceof NetworkError && error.kind === 'too_large' && options.smallerPaths?.length)
          return this.get<T>(options.smallerPaths[0]!, undefined, { priority, smallerPaths: options.smallerPaths.slice(1) });
        if (error instanceof HttpError) {
          if (error.status === 404) throw notFound('This title or season');
          if (error.status === 429) {
            this.queue.pause(Math.max(1000, error.retryAfterMs ?? 60000));
            throw busy();
          }
          if (error.status === 401) {
            this.health?.fail('tmdb', { kind: 'action', title: 'TMDB rejected the server’s token.',
              fix: 'Enter a valid TMDB read token in Sources.' });
            throw new ApiError('TMDB_AUTH');
          }
        }
        const retryable = error instanceof HttpError ? error.status === 408 || error.status >= 500
          : error instanceof NetworkError ? error.kind === 'network' || error.kind === 'timeout'
          : error instanceof TypeError || (error instanceof Error && error.name === 'TimeoutError');
        if (retryable) this.health?.fail('tmdb', { kind: 'temporary', title: 'TMDB couldn’t be reached.',
          fix: 'Sphynx will try again automatically.' });
        throw new ApiError('TMDB_UNAVAILABLE', { retryable });
      }
    }) as Promise<T>;
    try {
      return await within(shared, signal, reason => new ApiError('TMDB_UNAVAILABLE', { retryable: reason?.name === 'TimeoutError' }));
    } finally {
      callers.delete(wanted);
      if (!callers.size && this.callers.get(path) === callers) this.callers.delete(path);
    }
  }

  private save(m: Media, kind: string, detail = false): Row {
    const title = m.title || m.name;
    if (!title || !Number.isSafeInteger(m.id) || m.id <= 0)
      throw new ApiError('TMDB_DATA', { detail: 'Invalid metadata.' });
    const date = m.release_date || m.first_air_date;
    const genres = m.genre_ids ?? m.genres?.map((g) => g.id);
    const trailer = m.videos?.results
      ?.filter((v) => v.site === 'YouTube' && v.type === 'Trailer' && /^[a-zA-Z0-9_-]{11}$/.test(v.key))
      .sort((a, b) => Number(!!b.official) - Number(!!a.official))[0];
    const cast = titleCast(m);
    const crew = [
      ...(m.created_by ?? []).map((p) => ({ ...p, role: 'Creator' })),
      ...directors(m).map((p) => ({ ...p, role: 'Director' })),
    ]
      .filter((p) => p.name && validId(p.id) && !p.adult)
      .slice(0, 12)
      .map((p) => ({ id: p.id, name: p.name, role: p.role, portrait: art(p.profile_path) }));
    for (const g of m.genres ?? [])
      this.db.run('INSERT INTO genre_names VALUES(:id,:name) ON CONFLICT(genre_id) DO UPDATE SET name=excluded.name WHERE name IS NOT excluded.name', { id: g.id, name: g.name });
    const changed = `title IS NOT excluded.title OR year IS NOT excluded.year OR overview IS NOT excluded.overview
      OR poster_path IS NOT excluded.poster_path OR backdrop_path IS NOT excluded.backdrop_path
      OR release_date IS NOT coalesce(excluded.release_date,release_date)
      OR genres_json IS NOT coalesce(excluded.genres_json,genres_json)
      OR vote_average IS NOT coalesce(:score,vote_average) OR vote_count IS NOT coalesce(:votes,vote_count)
      OR content_rating IS NOT coalesce(:rating,content_rating)
      OR coalesce(logo_path,'') IS NOT coalesce(:logo,logo_path,'')`;
    return this.db.get<Row>(
      `INSERT INTO titles(media_type,tmdb_id,title,original_title,year,overview,poster_path,backdrop_path,popularity,metadata_fetched_at,detail_at,release_date,genres_json,runtime_minutes,cast_json,trailer_key,crew_json,vote_average,vote_count,content_rating,status,logo_path)
      VALUES(:kind,:id,:title,:original,:year,:overview,:poster,:backdrop,:pop,:now,:detail,:release,:genres,:runtime,:cast,:trailer,:crew,:score,:votes,:rating,:status,:logo)
      ON CONFLICT(media_type,tmdb_id) DO UPDATE SET title=excluded.title,original_title=COALESCE(:original,titles.original_title),year=excluded.year,
      metadata_expires_at=NULL,overview=excluded.overview,poster_path=excluded.poster_path,backdrop_path=excluded.backdrop_path,
      status=COALESCE(:status,titles.status),
      release_date=COALESCE(:release,titles.release_date), genres_json=COALESCE(:genres,titles.genres_json),
      runtime_minutes=COALESCE(:runtime,titles.runtime_minutes),cast_json=COALESCE(:cast,titles.cast_json),
      crew_json=COALESCE(:crew,titles.crew_json),vote_average=COALESCE(:score,titles.vote_average),
      vote_count=COALESCE(:votes,titles.vote_count),content_rating=COALESCE(:rating,titles.content_rating),
      logo_path=CASE WHEN :logo IS NOT NULL THEN :logo WHEN title IS NOT excluded.title OR (:detail IS NOT NULL AND titles.logo_path='')
        THEN NULL ELSE titles.logo_path END,
      trailer_key=CASE WHEN :detail IS NULL THEN titles.trailer_key ELSE :trailer END,
      popularity=excluded.popularity,
      metadata_fetched_at=CASE WHEN ${changed} THEN max(:now,coalesce(metadata_fetched_at,0)+1) ELSE metadata_fetched_at END,
      detail_at=COALESCE(:detail,titles.detail_at)
      WHERE :detail IS NOT NULL OR popularity IS NOT excluded.popularity OR ${changed}
      RETURNING *`,
      {
        kind,
        id: m.id,
        title,
        // Only full details also settle whether releases can be told apart by it.
        original: detail ? original(kind, m) || title : null,
        year: Number(date?.slice(0, 4)) || null,
        overview: m.overview ?? '',
        poster: art(m.poster_path),
        backdrop: art(m.backdrop_path),
        release: date || null,
        genres: genres ? JSON.stringify(genres) : null,
        runtime: m.runtime || m.episode_run_time?.[0] || null,
        cast: cast ? JSON.stringify(cast) : null,
        trailer: trailer?.key,
        crew: detail ? JSON.stringify(crew) : null,
        score: m.vote_average != null && m.vote_average >= 0 && m.vote_average <= 10 ? m.vote_average : null,
        votes: Number.isSafeInteger(m.vote_count) && m.vote_count! >= 0 ? m.vote_count : null,
        rating: certificate(m),
        logo: chooseLogo(m.images),
        status: detail && kind === 'tv' ? m.status || 'Unknown' : null,
        pop: m.popularity ?? 0,
        now: this.now(),
        detail: detail ? this.now() : null,
      },
    ) ?? this.db.get<Row>('SELECT * FROM titles WHERE media_type=:kind AND tmdb_id=:id', {kind,id:m.id})!;
  }

  private async page(path: string, signal?: AbortSignal) {
    const cached = this.pages.get(path);
    if (cached) return cached;
    const data = await this.get<Page>(path, signal);
    this.pages.set(path, data, this.searchTTL);
    return data;
  }

  /**
   * Search results for one title. A common title fills several pages, so later pages only
   * contribute results that `same` accepts. `partial` says that TMDB had more than were read.
   */
  async lookupLibrary(kind: 'movie' | 'tv', title: string, year: number | undefined, signal: AbortSignal, refresh = false, same?: (title: string) => boolean) {
    const { found, partial } = await this.lookup(kind, title, year, signal, refresh, same);
    const rows = this.db.transaction(() => found.map((m) => ({
      ...this.save(m, kind), original: original(kind, m), countries: m.origin_country ?? [],
    })));
    return { rows, partial };
  }

  private async lookup(kind: string, title: string, year: number | undefined, signal?: AbortSignal, refresh = false, same?: (title: string) => boolean) {
    const params = new URLSearchParams({ query: title, include_adult: 'false' });
    if (year) params.set(kind === 'movie' ? 'year' : 'first_air_date_year', String(year));
    const path = 'search/' + kind + '?' + params;
    const read = async (path: string) => {
      if (refresh) this.pages.delete(path);
      return this.page(path, signal);
    };
    const first = await read(path), found = [...first.results];
    const pages = Math.min(first.total_pages, 3);
    for (let n = 2; n <= pages; n++) {
      const { results } = await read(path + '&page=' + n);
      found.push(...results.filter(m => names(kind, m).some(name => same?.(name))));
    }
    return { found: [...new Map(found.map(m => [m.id, m])).values()], partial: first.total_pages > pages };
  }

  /**
   * Whether a release under this title's original name can only mean this title. A movie also has
   * its year for that. Undefined when TMDB didn't answer, which leaves the earlier answer in place.
   */
  private async ownsOriginal(kind: string, m: Media, signal?: AbortSignal): Promise<boolean | undefined> {
    const title = (m.title || m.name)!, listed = original(kind, m), name = originalName(title, listed);
    // "Batman" for "Batman: The Animated Series" names more than this show.
    if (!listed || !name || kind === 'tv' && canonicalTitle(title).startsWith(name + ' ')) return false;
    const year = (m: Media) => (m.release_date || m.first_air_date)?.slice(0, 4);
    const same = (other: string) => canonicalTitle(other) === name;
    try {
      const { found, partial } = await this.lookup(kind, listed, kind === 'movie' ? Number(year(m)) || undefined : undefined, signal, false, same);
      return !partial && !found.some(other => other.id !== m.id && names(kind, other).some(same) && (kind === 'tv' || year(other) === year(m)));
    } catch {
      signal?.throwIfAborted();
      return undefined;
    }
  }

  /** Every name TMDB lists for a title, such as its French, German or romanized one. */
  async otherNames(kind: 'movie' | 'tv', id: number, signal: AbortSignal): Promise<string[]> {
    const key = kind + '/' + id, known = this.names.get(key);
    if (known) return known;
    type Listed = { title?: unknown }[];
    const { alternative_titles: more, translations } = await this.get<{
      alternative_titles?: { titles?: Listed; results?: Listed };
      translations?: { translations?: { data?: { title?: unknown; name?: unknown } }[] };
    }>(key + '?append_to_response=alternative_titles,translations', signal);
    const listed = more?.titles ?? more?.results, translated = translations?.translations;
    const names = [...(Array.isArray(listed) ? listed : []).map(t => t?.title),
      ...(Array.isArray(translated) ? translated : []).map(t => t?.data?.title || t?.data?.name)]
      .filter((name): name is string => typeof name === 'string' && !!name);
    this.names.set(key, names, 3600000);
    return names;
  }

  /** Other names that releases of this title carry, in canonical form. */
  aliases(id: number) {
    return this.db.all<{normalized:string}>(
      "SELECT normalized FROM title_aliases WHERE title_id=:id AND kind IN ('alternative','original') ORDER BY normalized", {id},
    ).map(a => a.normalized);
  }

  /** The title in its own language, when a release under that name can only mean this title. */
  original(id: number) {
    return this.db.get<{display:string}>("SELECT display FROM title_aliases WHERE title_id=:id AND kind='original'", {id})?.display;
  }

  async firstEpisode(row: Row, signal: AbortSignal, dates?: ReadonlySet<string>): Promise<PlayKey | null> {
    const series = await this.title('tv:' + row.tmdb_id, true, signal);
    const seasons = this.seasons(series)
      .sort((a, b) => Number(a.number === 0) - Number(b.number === 0) || a.number - b.number);
    const today = new Date(this.now()).toISOString().slice(0, 10);
    // A daily show's premiere can be decades old. Only choose a recent
    // alternative when the local index supplies an exact matching air date.
    if (dates?.size) {
      for (const s of seasons.filter(s => s.number > 0 && s.episodeCount).slice(-3).reverse()) {
        const episodes = await this.episodes(series,s.number,signal).catch(error => {
          if (error instanceof ApiError && error.statusCode === 404) return [];
          throw error;
        });
        const hit = episodes.findLast(e => e.airDate && e.airDate <= today && dates.has(e.airDate));
        if (hit) return `episode:${row.tmdb_id}:${s.number}:${hit.number}`;
      }
    }
    for (const season of seasons) {
      signal.throwIfAborted();
      try {
        const first = (await this.episodes(series, season.number, signal)).find(
          (e) => e.number > 0 && (!e.airDate || e.airDate <= today),
        );
        if (first) return `episode:${row.tmdb_id}:${season.number}:${first.number}`;
      } catch (error) {
        if (!(error instanceof ApiError && error.statusCode === 404)) throw error;
      }
    }
    return null;
  }

  private async searchPage(kind: 'multi' | SearchCategory, text: string, page: number, connected: () => boolean) {
    const path = (n: number) => 'search/' + kind + '?' +
      new URLSearchParams({ query: text, page: String(n), include_adult: 'false' });
    // The two searches share a page control but can end on different pages.
    const first = page > 1 && this.pages.get(path(1));
    if (first && page > first.total_pages) return { results: [], total_pages: first.total_pages };
    const key = path(page);
    const viewers = this.searchWaiters.get(key) ?? new Set<() => boolean>();
    this.searchWaiters.set(key, viewers);
    const wanted = () => connected();
    viewers.add(wanted);
    let data: Page;
    try {
      data = await this.page(key);
    } finally {
      viewers.delete(wanted);
      if (!viewers.size) this.searchWaiters.delete(key);
    }
    if (!Array.isArray(data.results) || !Number.isSafeInteger(data.total_pages)) {
      throw new ApiError('TMDB_DATA', { detail: 'Invalid search results.' });
    }
    return data;
  }

  async search(text: string, page: number, category?: SearchCategory, connected = () => true) {
    if (category) {
      const data = await this.searchPage(category, text, page, connected);
      // Category endpoints omit media_type. Keep the cached response untouched.
      if (category === 'collection') return this.searchResults(page, { results: [], total_pages: 0 }, data);
      return this.searchResults(page, {
        results: data.results.map(m => ({ ...m, media_type: category })),
        total_pages: data.total_pages,
      }, null);
    }
    const [data, sets] = await Promise.all([
      this.searchPage('multi', text, page, connected),
      // A failed collection lookup must not hide title and people results.
      this.searchPage('collection', text, page, connected).catch(() => null),
    ]);
    return this.searchResults(page, data, sets);
  }

  private searchResults(page: number, data: Page, sets: Page | null) {
    const seen = new Set<number>();
    return {
      collections: (sets?.results ?? []).flatMap(m => {
        if (!validId(m.id) || m.adult || !m.name || seen.has(m.id)) return [];
        seen.add(m.id);
        return [{ id: String(m.id), name: m.name, posterPath: art(m.poster_path), overview: m.overview ?? '' }];
      }),
      people: data.results.flatMap((m) =>
        m.media_type === 'person' && !m.adult && m.name && validId(m.id)
          ? [personSummary({ ...m, name: m.name })]
          : [],
      ),
      rows: this.db.transaction(() =>
        data.results
          .filter((m) => !m.adult && (m.media_type === 'movie' || m.media_type === 'tv'))
          .map((m) => this.save(m, m.media_type!)),
      ),
      page,
      totalPages: Math.min(500, Math.max(data.total_pages, sets?.total_pages ?? 0)),
    };
  }

  async collection(id: number) {
    const cached = this.collections.get(id);
    const set = cached ?? await this.get<Collection>('collection/' + id);
    if (set.id !== id || set.adult || !Array.isArray(set.parts)) throw notFound('This collection');
    if (!cached) this.collections.set(id, set, this.searchTTL);
    const seen = new Set<number>();
    return this.db.transaction(() => {
      const rows: Row[] = [];
      for (const part of set.parts) {
        if (!validId(part.id) || part.adult || !part.title || seen.has(part.id) ||
            (part.media_type && part.media_type !== 'movie')) continue;
        seen.add(part.id);
        // Keep detailed metadata if the title is already known, unless maintenance emptied it.
        rows.push(this.db.get<Row>("SELECT * FROM titles WHERE media_type='movie' AND tmdb_id=:id AND metadata_expires_at IS NOT 0", { id: part.id })
          ?? this.save(part, 'movie'));
      }
      return rows;
    });
  }

  /** TMDB's recommendations for people who liked this title, best first. */
  async recommendations(row: Row): Promise<TitleKey[]> {
    const { results } = await this.page(`${row.media_type}/${row.tmdb_id}/recommendations`);
    if (!Array.isArray(results)) throw new ApiError('TMDB_DATA', { detail: 'Invalid recommendations.' });
    return results.map((m): TitleKey => `${m.media_type === 'movie' || m.media_type === 'tv' ? m.media_type : row.media_type}:${m.id}`);
  }

  async person(id: number, page: number) {
    const cached = this.profiles.get(id);
    const profile = cached ?? (await this.get<Profile>('person/' + id + '?append_to_response=combined_credits'));
    if (profile.id !== id || !profile.name || profile.adult) throw notFound('This person');
    if (!cached) this.profiles.set(id, profile, this.searchTTL);
    // One result per canonical title, even for an actor who also directed the film.
    // Cache public credits only. Availability is resolved for the requesting account in the route.
    const grouped = new Map<string, { media: Media; roles: Set<string> }>();
    const add = (m: Media, role: string) => {
      if (!validId(m.id) || m.adult || !(m.title || m.name) || (m.media_type !== 'tv' && m.media_type !== 'movie'))
        return;
      const key = m.media_type + ':' + m.id;
      const entry = grouped.get(key) ?? { media: m, roles: new Set<string>() };
      entry.roles.add(role);
      grouped.set(key, entry);
    };
    for (const m of profile.combined_credits?.cast ?? []) add(m, m.character ? 'Actor · ' + m.character : 'Actor');
    for (const m of profile.combined_credits?.crew ?? []) if (m.job) add(m, m.job);
    const sorted = [...grouped.values()].sort((a, b) => (b.media.popularity ?? 0) - (a.media.popularity ?? 0));
    const credits = this.db.transaction(() =>
      sorted.slice((page - 1) * 40, page * 40).map(({ media, roles }) => ({
        row:
          this.db.get<Row>('SELECT * FROM titles WHERE tmdb_id=:id AND media_type=:kind AND metadata_expires_at IS NOT 0', {
            id: media.id,
            kind: media.media_type,
          }) ?? this.save(media, media.media_type!),
        roles: [...roles],
      })),
    );
    return {
      ...personSummary(profile),
      biography: profile.biography ?? '',
      credits,
      page,
      totalPages: Math.min(500, Math.max(1, Math.ceil(sorted.length / 40))),
    };
  }

  // Expose page progress without publishing a partial replacement catalog.
  loadingTitles: number | null = null;

  /** Without `titles` only the genre names are refreshed, which libraries use too. */
  async pool(signal: AbortSignal, titles = true) {
    if (!titles) return this.saveGenres(await this.genres(signal));
    this.loadingTitles = 0;
    try {
      return await this.loadPool(signal);
    } finally {
      this.loadingTitles = null;
    }
  }

  private async genres(signal: AbortSignal) {
    const names: { id: number; name: string }[] = [];
    for (const type of ['movie', 'tv']) {
      const list = await this.get<{ genres?: { id: number; name: string }[] }>(
        'genre/' + type + '/list',
        signal,
      ).catch(() => null);
      if (list?.genres) names.push(...list.genres);
    }
    signal.throwIfAborted();
    return names;
  }

  private saveGenres(names: { id: number; name: string }[]): { titles?: number } {
    this.db.transaction(() => {
      for (const genre of names)
        this.db.run('INSERT INTO genre_names VALUES(:id,:name) ON CONFLICT(genre_id) DO UPDATE SET name=excluded.name WHERE name IS NOT excluded.name', { id: genre.id, name: genre.name });
    });
    return {};
  }

  private async loadPool(signal: AbortSignal) {
    const rows = new Map<string, Media>();
    for (const kind of ['movie', 'tv'] as const) {
      const count = kind === 'movie' ? this.config.movies : this.config.series;
      const today = new Date(this.now()).toISOString().slice(0, 10);
      const release = kind === 'movie' ? 'primary_release_date' : 'first_air_date';
      let n = 0;
      // Keep a stable popularity core and reserve room for acclaimed titles and new releases.
      // Duplicates and sparse feeds are filled by the last (popularity) pass.
      const quota = count >= 100 ? Math.floor(count / 5) : 0;
      const feeds: [string, number][] = [
        ['vote_average.desc&vote_count.gte=500', quota],
        [release + '.desc&vote_count.gte=20', quota],
        ['popularity.desc', count],
      ];
      for (const [sort, budget] of feeds) {
        const target = Math.min(count, n + budget);
        for (let page = 1; n < target && page <= Math.min(500, Math.ceil(budget / 20) + 2); page++) {
          const path =
            'discover/' +
            kind +
            '?sort_by=' +
            sort +
            '&include_adult=false&page=' +
            page +
            '&' +
            release +
            '.lte=' +
            today;
          const data = await this.get<Page>(path, signal);
          for (const m of data.results) {
            const key = kind + ':' + m.id;
            const date = m.release_date || m.first_air_date;
            if (!rows.has(key) && !m.adult && (!date || date <= today)) {
              rows.set(key, { ...m, media_type: kind });
              n++;
            }
            if (n === target) break;
          }
          this.loadingTitles = rows.size;
          if (page >= data.total_pages) break;
        }
      }
    }
    // Supplemental feeds can fail independently of the primary discovery pool.
    this.saveGenres(await this.genres(signal));
    this.db.transaction(() => {
      const pool = JSON.stringify([...rows.values()].map(m => this.save(m, m.media_type!).id));
      this.db.run(`UPDATE titles SET in_discovery_pool=0 WHERE in_discovery_pool=1
        AND id NOT IN (SELECT value FROM json_each(:pool))`, {pool});
      this.db.run(`UPDATE titles SET in_discovery_pool=1 WHERE in_discovery_pool=0
        AND id IN (SELECT value FROM json_each(:pool))`, {pool});
    });
    return { titles: rows.size };
  }

  // A failure on a later page must not replace the last good rankings with a partial list.
  async trending(signal: AbortSignal) {
    const { trendingPages, trendingRetryMinutes } = schedule(this.config);
    if (!this.config.movies && !this.config.series) {
      this.db.exec('UPDATE titles SET trending_rank=NULL WHERE trending_rank IS NOT NULL');
      return { ranked: 0 };
    }
    const ranked = new Map<string, Media>();
    const today = new Date(this.now()).toISOString().slice(0, 10);
    for (let page = 1; page <= trendingPages; page++) {
      const result = await this.get<Page>('trending/all/week?page=' + page, signal);
      if (!result.results?.length) throw new Error('Empty trending response');
      for (const t of result.results) {
        const kind = t.media_type;
        if (!Number.isSafeInteger(t.id) || t.id <= 0 || t.adult || !(t.title || t.name) ||
            (kind !== 'movie' && kind !== 'tv') || !(kind === 'movie' ? this.config.movies : this.config.series) ||
            (t.release_date || t.first_air_date || '') > today) continue;
        ranked.set(kind + ':' + t.id, t);
      }
      if (page >= (result.total_pages ?? 1)) break;
    }
    signal.throwIfAborted();
    if (!ranked.size) return { ranked: 0 };
    return this.db.transaction(() => {
      const ranks: number[] = [];
      let rank = 0;
      for (const t of ranked.values()) {
        // Keep the configured pool intact. New weekly entries can be searched and
        // checked separately without displacing the existing movie/series mix.
        const params = { type:t.media_type, id:t.id };
        const row = this.db.get<{id:number}>('SELECT id FROM titles WHERE tmdb_id=:id AND media_type=:type',params)
          ?? this.save(t,t.media_type!);
        ranks.push(row.id);
        this.db.run('UPDATE titles SET trending_rank=:rank WHERE id=:id AND trending_rank IS NOT :rank',
          {id:row.id, rank:rank++});
      }
      this.db.run(`UPDATE titles SET trending_rank=NULL WHERE trending_rank IS NOT NULL
        AND id NOT IN (SELECT value FROM json_each(:ids))`, {ids:JSON.stringify(ranks)});
      this.db.run(`UPDATE pool_visits AS v SET next_at=min(next_at,:now)
        WHERE title_id IN (SELECT id FROM titles WHERE trending_rank IS NOT NULL)
        AND EXISTS (SELECT 1 FROM play_checks p WHERE p.connection_id=v.connection_id AND p.title_id=v.title_id
          GROUP BY p.title_id HAVING max(p.checked_at)<=:cutoff AND min(p.state='unavailable')=1)`,
        {now:this.now(), cutoff:this.now()-trendingRetryMinutes*60000});
      return { ranked:rank };
    });
  }

  async title(key: string, details = false, signal?: AbortSignal, refresh = false): Promise<Row> {
    const [kind, id] = key.split(':');
    const cached = this.db.get<Row>('SELECT * FROM titles WHERE media_type=:kind AND tmdb_id=:id AND metadata_expires_at IS NOT 0', { kind, id });
    // Backfill old saved shows on the next detail request without invalidating the whole pool.
    const needsStatus = details && kind === 'tv' && cached && !cached.status &&
      this.db.get('SELECT 1 FROM watchlist WHERE title_id=:id LIMIT 1', { id: cached.id });
    const needsDates = kind === 'movie' && cached?.release_windows == null && this.config.waitForHomeRelease !== false;
    const current = !refresh && cached && (!details || (!needsStatus && !needsDates && cached.detail_at && cached.detail_at > this.now() - this.detailTTL));
    if (current && (!details || cached.original_title != null)) return cached;
    try {
      return this.storeDetails(kind!, await this.fetchDetails(kind!, id!, signal));
    } catch (error) {
      // Titles saved before original titles were kept still open while TMDB can't be reached.
      if (current && !signal?.aborted) return cached;
      throw error;
    }
  }

  /**
   * Someone may be waiting for a page here, so images stay out unless the background job asks:
   * popular titles list hundreds, and the page looks up a missing logo separately.
   */
  private async fetchDetails(kind: string, id: string, signal?: AbortSignal, images = false): Promise<Media> {
    // TV's ordinary credits cover only the latest season. Keep them as a fallback
    // for long-running shows whose full credits exceed the response size limit.
    const prefix = `${kind}/${id}?append_to_response=`;
    const extras = kind === 'tv'
      ? ['aggregate_credits,videos,content_ratings,alternative_titles', 'credits,videos,content_ratings,alternative_titles']
      : ['credits,videos,release_dates'];
    const paths = extras.map(list => prefix + list);
    if (images) paths.unshift(`${paths[0]},images&${logoLanguages}`);
    const m = await this.get<Media>(paths[0]!, signal, { smallerPaths: paths.slice(1) });
    if (m.id !== Number(id)) throw new ApiError('TMDB_DATA', { detail: 'Unexpected title.' });
    if (this.enrich && (m.title || m.name)) {
      const year = Number((m.release_date || m.first_air_date)?.slice(0, 4)) || null;
      const { overview } = await this.enrich({ key: `${kind}:${id}` as TitleKey, title: (m.title || m.name)!, year, overview: m.overview ?? null }, signal);
      m.overview = overview ?? m.overview;
    }
    if (m.title || m.name) m.owns_original = await this.ownsOriginal(kind, m, signal);
    return m;
  }

  private storeDetails(kind: string, m: Media): Row {
    return this.db.transaction(() => {
      const row = this.save(m, kind, true);
      if (kind === 'movie') {
        const dates = m.release_dates?.results;
        // A partial TMDB response must not erase an already announced release.
        if (Array.isArray(dates) || row.release_windows == null) {
          const windows = releaseWindows(dates ?? []);
          if (windows !== row.release_windows) {
            this.db.run('UPDATE titles SET release_windows=:windows WHERE id=:id', { windows, id: row.id });
            row.release_windows = windows;
          }
        }
      }
      if (m.owns_original !== undefined)
        this.db.run("DELETE FROM title_aliases WHERE title_id=:id AND kind='original'", {id:row.id});
      if (kind === 'tv') {
        this.syncSeasons(row, m);
        if (Array.isArray(m.alternative_titles?.results)) {
          const aliases = seriesAliases(row.title, m.origin_country ?? [], m.alternative_titles.results.map(a => a?.title));
          this.db.run("DELETE FROM title_aliases WHERE title_id=:id AND kind='alternative'", {id:row.id});
          for (const alias of aliases)
            this.db.run(`INSERT OR IGNORE INTO title_aliases(title_id,normalized,display,kind)
              VALUES(:id,:alias,:alias,'alternative')`, {id:row.id,alias});
        }
      }
      // The alternative titles may already have it.
      if (m.owns_original) this.db.run(`INSERT OR REPLACE INTO title_aliases(title_id,normalized,display,kind)
        VALUES(:id,:name,:original,'original')`, {id:row.id, name:originalName(row.title, row.original_title), original:row.original_title});
      return row;
    });
  }

  private syncSeasons(row: Row, m: Media) {
    const seasons = m.seasons;
    if (!Array.isArray(seasons) || !seasons.length || !seasons.every(s =>
      Number.isSafeInteger(s?.season_number) && s.season_number >= 0 &&
      Number.isSafeInteger(s.episode_count) && s.episode_count >= 0)) return;
    const numbers = new Set(seasons.map(s => s.season_number));
    if (numbers.size !== seasons.length) return;

    // Only a complete summary can retire seasons. Without a declared total,
    // remove obsolete placeholders but keep seasons with actual episode rows.
    const regular = numbers.size - Number(numbers.has(0));
    if (m.number_of_seasons === undefined || m.number_of_seasons === regular) {
      this.db.run(
        `DELETE FROM seasons WHERE title_id=:id AND season_number NOT IN (SELECT value FROM json_each(:numbers))
          AND (:confirmed OR NOT EXISTS (SELECT 1 FROM episodes e
            WHERE e.title_id=seasons.title_id AND e.season_number=seasons.season_number))`,
        { id: row.id, numbers: JSON.stringify([...numbers]), confirmed: m.number_of_seasons === regular },
      );
    }
    for (const season of seasons) {
      this.db.run(
        `INSERT INTO seasons(title_id,season_number,name,episode_count) VALUES(:id,:s,:name,:n)
        ON CONFLICT(title_id,season_number) DO UPDATE SET name=:name,episode_count=:n,
          episodes_at=CASE WHEN episode_count IS :n THEN episodes_at END
        WHERE name IS NOT :name OR episode_count IS NOT :n`,
        { id: row.id, s: season.season_number, name: season.name, n: season.episode_count },
      );
    }
    // A longer episode list keeps the boundaries verified for its earlier episodes,
    // but they are no longer shown. Only another regular season retires them.
    const active = this.listedSeasons(row).filter(s => s.number > 0);
    if (active.length !== 1 || active[0]?.number !== 1)
      this.db.run('DELETE FROM episode_orders WHERE title_id=:id', { id: row.id });
    else this.db.run('UPDATE episode_orders SET expires_at=0 WHERE title_id=:id AND episode_count<>:count AND expires_at<>0',
      { id: row.id, count: active[0].episodeCount });
  }

  // Viewport prefetch is limited to titles already known from search or the catalog.
  // This loads only the artwork, because it runs while someone scrolls.
  async titleArt(key: string) {
    const [kind, id] = key.split(':');
    const row = this.db.get<Row>('SELECT * FROM titles WHERE media_type=:kind AND tmdb_id=:id AND metadata_expires_at IS NOT 0', { kind, id });
    if (!row) throw notFound('This title');
    const art = await this.withLogo(row);
    if (art.logo_path == null) throw busy();
    return { url: logoURL(art) };
  }

  async withLogo(row: Row): Promise<Row> {
    // Image service errors must never prevent playback or cache a permanent miss.
    return this.lookUpLogo(row).catch(() => row);
  }

  private async lookUpLogo(row: Row, signal?: AbortSignal): Promise<Row> {
    if (row.logo_path != null) return row;
    return this.storeLogo(row, await this.fetchLogo(row, signal));
  }

  private async fetchLogo(row: Row, signal?: AbortSignal) {
    const logo = chooseLogo(await this.get<{ logos?: Logo[] }>(
      `${row.media_type}/${row.tmdb_id}/images?${logoLanguages}`, signal, { priority: 'logo' }));
    if (logo == null) throw busy();
    return logo;
  }

  // A blank path caches a successful lookup with no usable logo until the next detail refresh.
  private storeLogo(row: Row, logo: string): Row {
    this.db.run('UPDATE titles SET logo_path=:logo,metadata_fetched_at=max(:now,coalesce(metadata_fetched_at,0)+1) WHERE id=:id AND logo_path IS NOT :logo', {
      logo,
      id: row.id,
      now: this.now(),
    });
    return { ...row, logo_path: logo };
  }

  /**
   * Complete titles that lack details, their original title or a logo, those shown in Catro first. One request at a time
   * at background priority, and only a small share of the TMDB limit each minute.
   */
  async complete(signal: AbortSignal) {
    const batch = Math.min(60, Math.max(2, Math.floor(schedule(this.config).tmdbRpm / 10)));
    for (const [id, until] of this.incomplete) if (until <= this.now()) this.incomplete.delete(id);
    const due = this.db.all<Row>(
      `SELECT * FROM titles t WHERE (detail_at IS NULL OR logo_path IS NULL OR original_title IS NULL) AND metadata_expires_at IS NOT 0
         AND id NOT IN (SELECT value FROM json_each(:held))
         AND (in_discovery_pool=1 OR trending_rank IS NOT NULL OR id IN (SELECT title_id FROM watchlist)
           OR id IN (SELECT title_id FROM published_titles WHERE visible=1))
       ORDER BY id IN (SELECT title_id FROM published_titles WHERE visible=1) DESC,
         trending_rank IS NULL, trending_rank, popularity DESC, id LIMIT :batch`,
      { held: JSON.stringify([...this.incomplete.keys()]), batch });
    // Every saved title makes a new catalog version that all apps fetch. Save the whole batch
    // together at the end, so apps see one update instead of one every few seconds.
    const ready: (() => void)[] = [];
    let completed = 0;
    try {
      for (const row of due) {
        signal.throwIfAborted();
        // Whatever happens, leave this title alone for a while instead of asking on every run.
        this.incomplete.set(row.id, this.now() + 6 * 3600000);
        try {
          const media = row.detail_at && row.original_title != null ? undefined : await this.fetchDetails(row.media_type, String(row.tmdb_id), signal, true);
          const logo = media ? chooseLogo(media.images) : undefined;
          // Only the chosen logo is needed from a long list of images.
          if (media) delete media.images;
          if (media) ready.push(() => { this.storeDetails(row.media_type, media); });
          const found = row.logo_path ?? logo ?? await this.fetchLogo(row, signal);
          completed++;
          ready.push(() => {
            this.storeLogo(row, found);
            this.incomplete.delete(row.id);
          });
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof ApiError && error.statusCode === 404) continue;
          // TMDB is busy or unreachable. This title wasn't at fault, so it can go again soon.
          this.incomplete.set(row.id, this.now() + 15 * 60000);
          break;
        }
      }
    } finally {
      for (const save of ready) {
        save();
        // Requests waiting in line go between two saves.
        await new Promise(resolve => setImmediate(resolve));
      }
    }
    return { completed };
  }

  private listedSeasons(row: Row) {
    // TMDB sometimes lists future seasons with no episodes, or reports zero
    // for a season whose individual episodes have already been fetched.
    return this.db.all<Season>(
      `SELECT season_number AS number, COALESCE(name,'') AS name,
      CASE WHEN episode_count>0 THEN episode_count ELSE
        (SELECT count(*) FROM episodes e WHERE e.title_id=s.title_id AND e.season_number=s.season_number)
      END AS episodeCount FROM seasons s WHERE title_id=:id ORDER BY season_number`,
      { id: row.id },
    ).filter(s => s.episodeCount > 0);
  }

  seasons(row: Row) {
    return this.listedSeasons(row).filter(s => !this.missingSeasons.get(`${row.tmdb_id}:${s.number}`));
  }

  // Keep ordinary catalog scans on their existing request budget. Resolve
  // alternate numbering when a viewer opens a show or storage needs a match.
  // The split shown to viewers always describes the current episode list. A check
  // of one episode can also use boundaries verified before later episodes were
  // listed, and gets null when nothing verified places that episode.
  seasonLengths(row: Row, signal?: AbortSignal): Promise<number[] | undefined>;
  seasonLengths(row: Row, signal: AbortSignal | undefined, episode: number, background?: boolean): Promise<number[] | null | undefined>;
  async seasonLengths(row: Row, signal?: AbortSignal, episode?: number, background = false): Promise<number[] | null | undefined> {
    if (row.media_type !== 'tv' || !JSON.parse(row.genres_json ?? '[]').includes(16)) return;
    const regular = this.listedSeasons(row).filter(s => s.number > 0);
    const count = regular[0]?.episodeCount ?? 0;
    if (regular.length !== 1 || regular[0]?.number !== 1 || count < 2 || count > 500) return;
    const saved = () => this.db.get<{ count: number; lengths: string | null; expires_at: number }>(
      'SELECT episode_count count,lengths,expires_at FROM episode_orders WHERE title_id=:id', {id:row.id});
    const answer = (order = saved()) => {
      const lengths: number[] | undefined = order?.lengths ? JSON.parse(order.lengths) : undefined;
      if (order?.count === count) return lengths;
      // The first episode has the same number in every split.
      return !episode ? undefined : episode <= (order && order.count < count ? order.count : 1) ? lengths : null;
    };
    const prior = saved();
    if (prior?.count === count && prior.expires_at > this.now()) return answer(prior);
    // A scheduled check only asks when no earlier answer places its episode.
    const retry = row.id + ':' + count;
    if ((background && answer(prior) !== null) || this.orderRetries.get(retry)) return answer(prior);
    await within(this.orders.run(row.id, async () => {
      // Keep the first caller's priority, but not its lifetime: others may be waiting.
      const own = signal && AbortSignal.timeout(30_000);
      let lengths: number[] | undefined;
      let unsure = false;
      try {
        const index = await this.get<{results:{id:string;name:string;type:number}[]}>(
          'tv/'+row.tmdb_id+'/episode_groups', own);
        let groups = index.results.filter(g => g.type === 6 && /^seasons$/i.test(g.name.trim()));
        // Placeholders move every later number, so a split by air date is worth using there too.
        const aired = index.results.filter(g => g.type === 1 && /^seasons?(?: order)?$/i.test(g.name.trim()));
        if (!groups.length && aired.length && placeholderNumbers(await this.episodes(row,1,own)).length) groups = aired;
        if (groups.length && groups.length <= 3 && groups.every(g => /^[a-f0-9]{24}$/.test(g.id))) {
          const missing = this.db.get('SELECT 1 FROM episodes WHERE title_id=:id AND season_number=1 AND tmdb_episode_id IS NULL LIMIT 1', {id:row.id});
          await this.episodes(row,1,own,!!missing);
          const alternatives: EpisodeGroup[] = [];
          for (const g of groups) {
            const group = await this.get<EpisodeGroup>('tv/episode_group/'+g.id, own);
            if (group.id !== g.id) throw Error('Unexpected episode group');
            alternatives.push(group);
          }
          const episodes = this.db.all<{n:number;id:number}>(
            'SELECT episode_number n,tmdb_episode_id id FROM episodes WHERE title_id=:id AND season_number=1 ORDER BY episode_number',
            {id:row.id});
          if (episodes.length === count && episodes.every((e,i) => e.n === i+1))
            lengths = verifiedLengths(episodes.map(e => e.id), alternatives);
        }
        // TMDB often lists a new episode before adding it to the split.
        unsure = !lengths && groups.length > 0 &&
          !!this.db.get('SELECT 1 FROM episode_orders WHERE title_id=:id AND lengths IS NOT NULL', {id:row.id});
      } catch {
        unsure = true;
      }
      // Never replace verified boundaries with a guess. Keep them and ask again sooner.
      if (unsure) return this.orderRetries.set(retry, true, 15 * 60000);
      const json = lengths ? JSON.stringify(lengths) : null;
      this.db.transaction(() => {
        this.db.run('INSERT OR REPLACE INTO episode_orders(title_id,episode_count,lengths,expires_at) VALUES(:id,:count,:json,:expires)',
          {id:row.id,count,json,expires:this.now()+7*86400000});
        if (lengths && json !== prior?.lengths) {
          this.db.run(`DELETE FROM play_checks WHERE title_id=:id AND state='unavailable'
            AND play_key GLOB :prefix||'*' AND CAST(substr(play_key,length(:prefix)+1) AS INTEGER)>:first`,
            {id:row.id,prefix:'episode:'+row.tmdb_id+':1:',first:lengths[0]});
        }
      });
    }), signal);
    return answer();
  }

  async episodes(row: Row, s: number, signal?: AbortSignal, refreshIds = false) {
    const key = `${row.tmdb_id}:${s}`;
    const season = this.db.get<{ id: number; episodes_at: number | null; episode_count: number | null }>(
      'SELECT * FROM seasons WHERE title_id=:id AND season_number=:s',
      { id: row.id, s },
    );
    if (!season || this.missingSeasons.get(key)) throw notFound('This season');
    if (season.episode_count !== 0 && (refreshIds || !season.episodes_at || season.episodes_at < this.now() - this.detailTTL)) {
      let episodes: SeasonResponse['episodes'];
      try {
        const data = await this.get<SeasonResponse>(`tv/${row.tmdb_id}/season/${s}`, signal);
        if (data.season_number !== undefined && data.season_number !== s) throw busy();
        if (!Array.isArray(data.episodes) || data.episodes.some(e =>
          (e?.episode_number !== 0 && !validId(e?.episode_number)) || (e.season_number !== undefined && e.season_number !== s)) ||
          new Set(data.episodes.map(e => e.episode_number)).size !== data.episodes.length) throw busy();
        // TMDB sometimes includes episode zero. Play keys require positive episode
        // numbers, including for specials in season zero. Keep the original numbering.
        episodes = data.episodes.filter(e => e.episode_number > 0);
        if (!episodes.length) throw notFound('This season');
      } catch (error) {
        // A season can disappear before the series summary catches up.
        if (error instanceof ApiError && error.statusCode === 404)
          this.missingSeasons.set(key, true, schedule(this.config).errorMinutes * 60000);
        throw error;
      }
      this.db.transaction(() => {
        // A concurrent title refresh may have removed or replaced this season.
        if (!this.db.get('SELECT 1 FROM seasons WHERE id=:id AND title_id=:title AND season_number=:s AND episode_count IS :count',
          { id: season.id, title: row.id, s, count: season.episode_count })) throw notFound('This season');
        // Preserve stable episode IDs and dependent file mappings on metadata refresh.
        this.db.run(
          `DELETE FROM episodes WHERE season_id=:id
          AND episode_number NOT IN (SELECT value FROM json_each(:numbers))`,
          { id: season.id, numbers: JSON.stringify(episodes.map((e) => e.episode_number)) },
        );
        for (const e of episodes) {
          this.db.run(
            `INSERT INTO episodes(title_id,season_id,season_number,episode_number,tmdb_episode_id,name,overview,still_path,runtime_minutes,air_date)
            VALUES(:id,:sid,:s,:n,:eid,:name,:overview,:art,:runtime,:air)
            ON CONFLICT(title_id,season_number,episode_number) DO UPDATE SET
              tmdb_episode_id=excluded.tmdb_episode_id,name=excluded.name,overview=excluded.overview,still_path=excluded.still_path,
              runtime_minutes=excluded.runtime_minutes,air_date=excluded.air_date
              WHERE tmdb_episode_id IS NOT excluded.tmdb_episode_id OR name IS NOT excluded.name OR overview IS NOT excluded.overview OR still_path IS NOT excluded.still_path
                OR runtime_minutes IS NOT excluded.runtime_minutes OR air_date IS NOT excluded.air_date`,
            {
              id: row.id,
              sid: season.id,
              s,
              n: e.episode_number,
              eid: e.id ?? null,
              runtime: e.runtime || null,
              air: e.air_date || null,
              name: e.name ?? '',
              overview: e.overview ?? '',
              art: art(e.still_path),
            },
          );
        }
        this.db.run('UPDATE seasons SET episodes_at=:now WHERE id=:id', { id: season.id, now: this.now() });
      });
    }
    return this.db.all<{
      number: number;
      name: string;
      overview: string;
      runtime: number | null;
      airDate: string | null;
      stillPath: string | null;
    }>(
      'SELECT episode_number AS number,name,overview,runtime_minutes AS runtime,air_date AS airDate,still_path AS stillPath FROM episodes WHERE season_id=:id AND episode_number>0 ORDER BY episode_number',
      { id: season.id },
    );
  }
}
