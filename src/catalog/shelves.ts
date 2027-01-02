import { seasonLabel } from './episodeOrder.ts';
import { lastPlayed, latestPlay, queueActivity, successor, watchingWindow } from './continuation.ts';
import { unplayableReleaseIds } from '../services/library/storage.ts';
import type { Database } from '../database/db.ts';
import { titleKey, type Row } from './tmdb.ts';
import type { Catalog, CatalogPage, ContinueTarget, HomeShelf, PlayKey, Shelf, TitleKey } from '../contracts.ts';
import { parseNameHints } from '../media/fileInfo.ts';

// A shelf with only a few titles looks unfinished.
const shelfMinimum = 5;
const shelfSize = 24;

type Listed = Row & { first_available_at?: number | null };
type History = Row & { lengths: string | null; key: PlayKey; completed: number; watched_at: number; position_seconds: number; hidden: number; active_at: number };

// Title-level membership is insufficient evidence for an episode or a 4K edition.
// Match only current verified files or authorized, still-cached provider results.
export function shelfEvidence(db: Database, c: string, now: number, providers: string[]) {
  const plays = new Set<string>(),
    ultra = new Set<string>();
  const add = (key: string, name: string) => {
    plays.add(key);
    if (!key.startsWith('movie:') || !name || ultra.has(key)) return;
    if (parseNameHints(name).resolution === '2160p') ultra.add(key);
  };
  for (const r of db.all<{ play_key: string; name: string }>(
    `SELECT p.play_key,coalesce(m.short_name,v.path,'') AS name FROM playable_checks p
     LEFT JOIN mapped_files m ON m.connection_id=p.connection_id AND m.play_key=p.play_key AND m.expires_at>:now
     LEFT JOIN verified_files v ON v.connection_id=p.connection_id AND v.play_key=p.play_key
     WHERE p.connection_id=:c AND p.expires_at>:now`,
    { c, now },
  ))
    add(r.play_key, r.name);
  if (providers.length) {
    for (const row of db.all<{play_key: string; name: string}>(
      `SELECT DISTINCT p.play_key,CASE WHEN p.play_key LIKE 'movie:%' THEN coalesce(d.uhd_name,'') ELSE '' END name
       FROM play_checks p JOIN discovery_results r ON r.connection_id=p.connection_id AND r.media_key=p.play_key
       JOIN discovery_evidence d ON d.connection_id=:c AND d.media_key=p.play_key AND d.provider=r.provider
       WHERE p.connection_id=:c AND p.state='account_access_required' AND p.expires_at>:now
         AND r.expires_at>:now AND r.provider IN (SELECT value FROM json_each(:providers))
         AND d.available_until>:now AND d.release_id NOT IN (${unplayableReleaseIds})`,
      {c, now, providers:JSON.stringify(providers)})) add(row.play_key, row.name);
  }
  return { plays, ultra };
}

const spotlightSize = 12;

// Mix what is trending, what is new and good, and what suits this profile. The order
// alternates, and each day starts one title further on, so the lead changes in kind too.
function pickSpotlight(now: number, trending: Row[], fresh: Row[], personal: Row[], popular: Row[]): Catalog['spotlight'] {
  // Catro keeps the order it is showing until this changes.
  const day = Math.floor(now / 86400000);
  const picked = new Set<TitleKey>();
  // The hero needs a backdrop. Without a logo it falls back to plain text, so those go last.
  const queue = (list: Row[]) => {
    const usable = list.filter((r) => r.backdrop_path);
    return [...usable.filter((r) => r.logo_path), ...usable.filter((r) => !r.logo_path)].map(titleKey).values();
  };
  const take = (keys: Iterator<TitleKey>) => {
    if (picked.size === spotlightSize) return false;
    for (let next = keys.next(); !next.done; next = keys.next()) {
      if (picked.has(next.value)) continue;
      picked.add(next.value);
      return true;
    }
    return false;
  };
  const t = queue(trending), n = queue(fresh), p = queue(personal), rest = queue(popular);
  for (const keys of [t, n, p, t, n, p, t, n, p, t, n, t]) take(keys);
  // A source that runs short leaves its places to the others, then to popular titles.
  while ([t, n, p].map(take).some(Boolean));
  while (take(rest));
  const keys = [...picked];
  const start = keys.length ? day % keys.length : 0;
  return { day, keys: [...keys.slice(start), ...keys.slice(0, start)] };
}

const genreIDs = (r: Row): number[] => JSON.parse(r.genres_json ?? '[]');

// Rank by taste first, then by how good, popular and recent a title is. `visible` is in popularity order.
function recommend<R extends Row>(
  visible: R[],
  leaveOut: ReadonlySet<TitleKey>,
  genres: (r: R) => number[],
  weight: (genre: number) => number,
  now: number,
) {
  // TMDB's popularity scales differ across media types, so compare places within each.
  const places = new Map<number, number>();
  const counts = { movie: 0, tv: 0 };
  for (const r of visible) places.set(r.id, counts[r.media_type]++);
  // Divide by the number of genres, or titles tagged with everything would always win.
  const taste = (list: number[]) => list.length ? list.reduce((sum, g) => sum + weight(g), 0) / Math.sqrt(list.length) : 0;
  const candidates = visible
    .filter((r) => !leaveOut.has(titleKey(r)))
    .map((r) => ({ r, taste: taste(genres(r)) }))
    .filter((x) => x.taste > 0);
  const strongest = candidates.reduce((most, x) => Math.max(most, x.taste), 0);
  const score = ({ r, taste }: (typeof candidates)[number]) => {
    // A handful of votes says little, so pull those ratings towards an average one.
    const votes = r.vote_count ?? 0;
    const rating = ((r.vote_average ?? 0) * votes + 6.5 * 100) / (votes + 100);
    const quality = Math.min(1, Math.max(0, (rating - 5) / 3.5));
    const popularity = 1 - places.get(r.id)! / counts[r.media_type];
    const years = r.release_date ? Math.max(0, now - Date.parse(r.release_date)) / (365 * 86400000) : Infinity;
    return 0.5 * (taste / strongest) + 0.25 * quality + 0.15 * popularity + 0.1 * 0.5 ** (years / 5);
  };
  return candidates
    .map((x) => ({ r: x.r, score: score(x) }))
    .sort((a, b) => b.score - a.score)
    .map((x) => x.r);
}

/** Titles with the same genres as this one, best first. `visible` is in popularity order. */
export function sharedGenres<R extends Row>(visible: R[], title: Row, leaveOut: ReadonlySet<TitleKey>, now: number) {
  const own = new Set(genreIDs(title));
  return recommend(visible, leaveOut, genreIDs, (g) => (own.has(g) ? 1 : 0), now);
}

/** What to go on with, latest first. `recent` has the last play of each title. */
function continueTargets(db: Database, c: string, profile: string, recent: History[], plays: Set<string>, today: string) {
  const targets: ContinueTarget[] = [];
  const resetTimes = new Map<PlayKey, number>();
  for (const r of recent) {
    const key = titleKey(r);
    const display = (playKey:PlayKey) => {
      if (!r.lengths || playKey.split(':')[2] !== '1') return {};
      return {displayLabel:seasonLabel(JSON.parse(r.lengths), Number(playKey.split(':')[3]))};
    };
    if (!r.completed) {
      targets.push({ ...display(r.key), key, playKey: r.key, watchedAt: r.watched_at, next: false });
      continue;
    }
    if (r.media_type !== 'tv') continue;
    const next = successor(db, c, profile, r, r.key, today);
    // An aired episode stays Up Next without a source. Selecting it opens the title, which checks again.
    if (!next || !('playKey' in next) || !(next.aired || plays.has(next.playKey))) continue;
    const { playKey } = next;
    if (next.resetAt != null && next.resetAt > r.watched_at) resetTimes.set(playKey, next.resetAt);
    targets.push({ ...display(playKey), key, playKey, watchedAt: r.watched_at, next: true });
  }
  // A reset is recent activity for ordering only. Keep watchedAt pointing
  // to the completion so clients can still hide the correct record.
  if (resetTimes.size) {
    const rank = (target: ContinueTarget) => resetTimes.get(target.playKey) ?? target.watchedAt;
    targets.sort((a, b) => rank(b) - rank(a));
  }
  return targets;
}

type Library = ReturnType<typeof rankLibrary>;

/**
 * Everything the pages pick from, for one profile. Each list is ranked once, over the whole
 * library even if the app only asked for changes. A page then keeps its own titles of it.
 * `visible` is in popularity order.
 */
export function rankLibrary(
  db: Database,
  c: string,
  visible: Listed[],
  now: number,
  providers: string[] = [],
  profile = 'default',
  prepared?: ReturnType<typeof shelfEvidence>,
  continuingDays = 90,
) {
  const recent = db.all<History>(
    `WITH recent AS (
       SELECT t.*,o.lengths,p.media_key AS key,p.completed,p.watched_at,${lastPlayed} AS active_at,p.position_seconds,p.hidden,
          row_number() OVER(PARTITION BY t.id ORDER BY ${latestPlay}) AS priority
       FROM playback_progress p JOIN titles t ON
        t.media_type=CASE WHEN p.media_key LIKE 'movie:%' THEN 'movie' ELSE 'tv' END
        AND t.tmdb_id=CAST(substr(p.media_key,instr(p.media_key,':')+1) AS INTEGER)
        AND ((t.media_type='movie' AND p.media_key='movie:'||t.tmdb_id)
          OR (t.media_type='tv' AND p.media_key LIKE 'episode:'||t.tmdb_id||':%'))
       LEFT JOIN episode_orders o ON o.title_id=t.id AND o.expires_at>:now
       WHERE p.connection_id=:c AND p.profile_id=:profile AND ${queueActivity}
     ) SELECT * FROM recent WHERE priority=1 AND hidden=0 AND (position_seconds>=10 OR completed=1) ORDER BY watched_at DESC,id`,
    { c, profile, now },
  );
  const history = recent.filter(r => r.position_seconds >= 60 || r.completed).slice(0, 40);
  const genres = new Map([...history, ...visible].map((r) => [r.id, genreIDs(r)]));
  const date = (time: number) => new Date(time).toISOString().slice(0, 10);
  const today = date(now),
    since = date(now - 180 * 86400000);
  const { plays, ultra } = prepared ?? shelfEvidence(db, c, now, providers);
  const listed = new Set(visible.map((r) => r.id));
  const continueWatching = continueTargets(db, c, profile,
    recent.filter(r => r.active_at > now - watchingWindow(continuingDays) && listed.has(r.id)), plays, today);

  const released = visible
    .filter((r) => r.release_date && r.release_date >= since && r.release_date <= today)
    .sort((a, b) => b.release_date!.localeCompare(a.release_date!));
  const trending = visible
    .filter((r) => r.trending_rank != null)
    .sort((a, b) => a.trending_rank! - b.trending_rank!);
  const weights = new Map<number, number>();
  history.forEach((r, i) => genres.get(r.id)!.forEach((g) => weights.set(g, (weights.get(g) ?? 0) + 1 / (1 + i))));
  // Unlike `history`, this has no limit and includes titles removed from Continue Watching.
  const started = new Set(
    db.all<{ key: TitleKey }>(
      `SELECT DISTINCT CASE WHEN media_key LIKE 'episode:%'
         THEN 'tv:'||CAST(substr(media_key,9) AS INTEGER) ELSE media_key END AS key
       FROM playback_progress WHERE connection_id=:c AND profile_id=:profile AND (completed=1 OR position_seconds>=60)`,
      { c, profile },
    ).map((r) => r.key),
  );
  const unwatched = (r: Row) => !started.has(titleKey(r));
  const unseen = visible.filter(unwatched);
  const personal = recommend(visible, started, (r) => genres.get(r.id)!, (g) => weights.get(g) ?? 0, now);
  const rated = visible
    .filter((r) => (r.vote_count ?? 0) >= 100 && (r.vote_average ?? 0) > 0)
    .sort((a, b) => b.vote_average! - a.vote_average! || b.vote_count! - a.vote_count!);
  const liked = (r: Row) => (r.vote_average ?? 0) >= 6.5 && (r.vote_count ?? 0) >= 50;
  return {
    continueWatching,
    spotlight: pickSpotlight(now, trending.filter(unwatched), released.filter((r) => unwatched(r) && liked(r)), personal, unseen),
    popular: visible,
    recent: visible
      .filter((r) => r.first_available_at != null)
      .sort((a, b) => b.first_available_at! - a.first_available_at! || b.id - a.id),
    released,
    trending,
    personal,
    topMovies: rated.filter((r) => r.media_type === 'movie'),
    topSeries: rated.filter((r) => r.media_type === 'tv'),
    acclaimed: rated.filter((r) => r.vote_average! >= 7 && unwatched(r)),
    ultra: visible.filter((r) => ultra.has(titleKey(r))),
    /** The last few titles watched, each with the unseen ones that share its genres. */
    because: history.slice(0, 5).map((watched) => {
      const own = new Set(genres.get(watched.id));
      return { title: watched.title, similar: () => unseen
        .map((r) => ({ r, score: genres.get(r.id)!.filter((g) => own.has(g)).length }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .map((x) => x.r) };
    }),
    genres: db.all<{ genre_id: number; name: string }>('SELECT * FROM genre_names')
      .map((g) => ({ id: `genre:${g.genre_id}` as const, name: g.name, titles: visible.filter((r) => genres.get(r.id)!.includes(g.genre_id)) })),
  };
}

/** The titles a page is about, most popular first. */
function scope(titles: Row[]) {
  const own = new Set(titles);
  return { titles, keep: (list: Row[]) => list.filter((r) => own.has(r)) };
}
type Scope = ReturnType<typeof scope>;

type ShelfID = 'downloads' | 'continue' | 'watchlist' | 'recent' | 'new' | 'trending' | 'for-you' | 'because' | 'top-10'
  | 'top-movies' | 'top-series' | '4k' | 'hidden-gems' | 'popular' | 'genres' | 'available';

interface Definition extends Pick<Shelf, 'hidesWatched' | 'personal'> {
  /** `shelves` can find a better one. */
  name: string;
  /** What the name doesn't say, for someone choosing shelves. */
  note?: string;
  style?: Shelf['style'];
  /** A place for what only the app has. The server says where it goes. */
  slot?: Exclude<Shelf['content'], 'titles'>;
  least?: number;
  most?: number;
  titles?: (library: Library, page: Scope) => Row[];
  /** In place of `titles`, for a shelf named after what it finds, or for several shelves. */
  shelves?: (library: Library, page: Scope) => { id?: string; name?: string; titles: Row[] }[];
}

// Any of these works on any page. It gets the page's own titles out of the whole library's.
const definitions: Record<ShelfID, Definition> = {
  downloads: { name: 'Downloads', note: 'When off, find them on title pages', slot: 'downloads' },
  continue: { name: 'Continue Watching', slot: 'continue', style: 'wide' },
  watchlist: { name: 'My Watchlist', slot: 'watchlist' },
  recent: { name: 'Recently added', hidesWatched: true, titles: (library) => library.recent },
  new: { name: 'New releases', titles: (library) => library.released },
  trending: { name: 'Trending this week', titles: (library) => library.trending },
  'for-you': { name: 'For you', personal: true, titles: (library) => library.personal },
  because: {
    name: 'Because you watched', personal: true,
    shelves: (library, page) => {
      for (const { title, similar } of library.because) {
        const titles = page.keep(similar());
        if (titles.length >= shelfMinimum) return [{ name: 'Because you watched ' + title, titles }];
      }
      return [];
    },
  },
  'top-10': {
    name: 'Top 10 by popularity', style: 'ranked', least: 10, most: 10,
    shelves: (_, { titles }) => {
      const kinds = new Set(titles.map((r) => r.media_type));
      return [{ titles, ...(kinds.size === 1 && { name: `Top 10 ${kinds.has('tv') ? 'series' : 'movies'} by popularity` }) }];
    },
  },
  'top-movies': { name: 'Top rated movies', titles: (library) => library.topMovies },
  'top-series': { name: 'Top rated series', titles: (library) => library.topSeries },
  '4k': { name: '4K movies', titles: (library) => library.ultra },
  'hidden-gems': {
    name: 'Hidden gems', personal: true,
    titles: (library, page) => {
      const quieter = new Set(page.titles.slice(Math.floor(page.titles.length / 2)));
      return library.acclaimed.filter((r) => quieter.has(r));
    },
  },
  popular: { name: 'Popular now', titles: (library) => library.popular },
  genres: {
    name: 'Genres', note: 'A shelf each for the 12 largest',
    shelves: (library, page) => library.genres
      .map((genre) => ({ ...genre, titles: page.keep(genre.titles) }))
      .sort((a, b) => b.titles.length - a.titles.length)
      .slice(0, 12),
  },
  available: { name: 'Available now', least: 1, titles: (library) => library.popular },
};

const lineups = {
  home: ['downloads', 'continue', 'watchlist', 'new', 'trending', 'for-you', 'top-movies', 'top-series', 'because', '4k',
    'hidden-gems', 'genres', 'popular'],
  movies: ['top-10', 'new', 'trending', 'for-you', 'top-movies', '4k', 'hidden-gems'],
  tv: ['top-10', 'new', 'trending', 'for-you', 'top-series', 'hidden-gems'],
  genre: ['trending', 'new', 'top-movies', 'top-series', 'for-you'],
} satisfies Record<string, ShelfID[]>;

/** Everything a profile can have on Home. What isn't in the lineup above starts turned off. */
export const homeChoices: ShelfID[] = [...lineups.home, 'recent', 'top-10'];

type Choice = { id: ShelfID; shown: boolean };

type Home = { version?: number; custom: boolean; hideWatched?: boolean; shelves: (Choice & HomeShelf)[] };

/** What a profile has on Home, then what it could add. `version` is missing until it changes something. */
export function homeShelves(db: Database, c: string, profile: string): Home {
  const saved = db.get<{ shelves: string | null; hide_watched: number | null; updated_at: number }>(
    'SELECT shelves,hide_watched,updated_at FROM home_shelves WHERE connection_id=:c AND profile_id=:profile', { c, profile });
  const own: Choice[] = saved?.shelves ? JSON.parse(saved.shelves) : lineups.home.map((id) => ({ id, shown: true }));
  // Another version of Sphynx can have saved a shelf this one doesn't have, or not know a newer one.
  const known = own.filter(({ id }) => homeChoices.includes(id));
  const added = homeChoices.filter((id) => !known.some((shelf) => shelf.id === id)).map((id) => ({ id, shown: false }));
  return {
    ...(saved && { version: saved.updated_at }),
    custom: !!saved?.shelves,
    ...(saved?.hide_watched != null && { hideWatched: !!saved.hide_watched }),
    shelves: [...known, ...added].map(({ id, shown }) => {
      const { name, note } = definitions[id];
      return { id, name, ...(note && { note }), shown };
    }),
  };
}

/**
 * The shelves with these IDs for a page with these titles. Those with too few titles are left out.
 * Each leads with titles that no other shelf has. Repeats only fill what's left of it, so avoiding
 * them never costs a shelf or makes one shorter.
 */
export function buildShelves(library: Library, pageTitles: Row[], ids: ShelfID[]): Shelf[] {
  const page = scope(pageTitles);
  const shown = new Set<Row>();
  const build = (id: ShelfID): Shelf[] => {
    const { name, style = 'posters', slot, least = shelfMinimum, most = shelfSize, titles, shelves, hidesWatched, personal } = definitions[id];
    if (slot) return [{ id, name, style, content: slot }];
    const found = shelves?.(library, page) ?? [{ titles: page.keep(titles!(library, page)) }];
    return found.flatMap((shelf) => {
      const ordered = style === 'ranked' ? shelf.titles
        : [...shelf.titles.filter((r) => !shown.has(r)), ...shelf.titles.filter((r) => shown.has(r))];
      const selected = ordered.slice(0, most);
      if (selected.length < least) return [];
      for (const r of selected) shown.add(r);
      return [{ id: shelf.id ?? id, name: shelf.name ?? name, style, content: 'titles', keys: selected.map(titleKey),
        ...(hidesWatched && { hidesWatched }), ...(personal && { personal }) }];
    });
  };
  // A numbered list can't change its order, so it takes its titles before the shelves above it do.
  const ranked = ids.filter((id) => definitions[id].style === 'ranked');
  const built = new Map([...ranked, ...ids.filter((id) => !ranked.includes(id))].map((id) => [id, build(id)]));
  return ids.flatMap((id) => built.get(id)!);
}

/** Every page of the app in order: Home with the shelves this profile chose, the other tabs, then a page per genre. */
export function libraryPages(library: Library, choices: Choice[]): CatalogPage[] {
  const build = (kind: keyof typeof lineups, titles: Row[], about: Pick<CatalogPage, 'id' | 'name' | 'heading' | 'icon'>): CatalogPage[] =>
    titles.length ? [{ ...about, group: kind === 'genre' ? 'genres' : 'main', grid: titles.map(titleKey),
      shelves: buildShelves(library, titles, lineups[kind]) }] : [];
  const chosen = choices.filter(({ shown }) => shown).map(({ id }) => id);
  const home = buildShelves(library, library.popular, chosen);
  // A library too small for any of them still gets one, unless the profile turned them all off.
  if (chosen.some((id) => !definitions[id].slot) && !home.some((shelf) => shelf.content === 'titles')) home.push(...buildShelves(library, library.popular, ['available']));
  return [
    { id: 'home', name: 'Home', group: 'main', shelves: home },
    ...build('movies', library.popular.filter((r) => r.media_type === 'movie'), { id: 'movies', name: 'Movies', icon: 'film' }),
    ...build('tv', library.popular.filter((r) => r.media_type === 'tv'), { id: 'tv', name: 'TV', heading: 'Television', icon: 'tv' }),
    ...library.genres.toSorted((a, b) => a.name.localeCompare(b.name, 'en'))
      .flatMap(({ id, name, titles }) => build('genre', titles, { id, name })),
  ];
}
