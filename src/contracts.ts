import type { Database } from './database/db.ts';

export const states = ['unknown','upcoming','discovering','checking','instant','account_access_required','ready','stale','unavailable','temporary_error'] as const;
export type Availability = typeof states[number];
/** A background import can coexist with an already playable version. */
export const preparationStates = ['queued', 'preparing', 'transferring', 'processing'] as const;
export interface Preparation {
  state: typeof preparationStates[number];
  progress?: number;
}
export type TitleKey = `movie:${number}` | `tv:${number}`;
export type PlayKey = `movie:${number}` | `episode:${number}:${number}:${number}`;
export interface Title {
  voteAverage?: number|null; voteCount?: number|null; contentRating?: string|null; genres?: string[];
  discoveryKey?:PlayKey; discoveryExpiresAt?:number;
  key: TitleKey; title: string; year: number|null; overview: string;
  posterPath: string|null; logoPath?: string; logoURL?: string; backdropPath: string|null; availability: Availability;
}
export interface Season { number: number; name: string; episodeCount: number }
export interface Episode {
  next?: { episode?: number; season?: number };
  key: PlayKey; number: number; name: string; overview: string;
  airDate?: string|null; runtime?: number|null; stillPath: string|null; availability: Availability;
}
export interface ContinueTarget {
  key: TitleKey;
  playKey: PlayKey;
  watchedAt: number;
  next: boolean;
  displayLabel?: string;
}
export interface Shelf {
  /** Stable, and unique within its page. */
  id: string;
  name: string;
  style: 'posters' | 'wide' | 'ranked';
  /** Anything but titles is a slot that the app fills, and hides while it's empty. */
  content: 'titles' | 'continue' | 'watchlist' | 'downloads';
  keys?: TitleKey[];
  /** The "hide watched" setting applies. */
  hidesWatched?: boolean;
  /** Built from watch history, so a history reset drops it. */
  personal?: boolean;
}
/** A shelf that a profile can have on Home. */
export interface HomeShelf {
  id: string;
  name: string;
  /** What the name doesn't say. */
  note?: string;
  shown: boolean;
}
export interface CatalogPage {
  id: string;
  name: string;
  /** The page title, if it isn't the name. */
  heading?: string;
  /** An SF Symbol. */
  icon?: string;
  group: 'main' | 'genres';
  /** Every title on the page, in display order. */
  grid?: TitleKey[];
  shelves: Shelf[];
}
export interface Catalog {
  spotlight: { day: number; keys: TitleKey[] };
  refresh?: { continueWatchingDays?: number };
  version: number; items: Title[]; removed: TitleKey[];
  /** Changes when this profile changes Home. Missing until the first change. */
  homeVersion?: number;
  /** These two are always complete, even when the items are only what changed. */
  continueWatching: ContinueTarget[];
  pages: CatalogPage[];
}
export interface Source {
  id: string; name: string; libraryFileId: number|null; availability: Availability;
  episodes?:number[];formats?:string[];audio?:string[];edition?:string|null;
  height: number|null; hdr: boolean; codec: string|null; sizeBytes: number|null;
  /** Set when this file holds only one part of the episode. */
  part?: number;
  /** The version with the part that follows, from the same release. */
  nextPart?: string;
}
export interface DiscoveryQuery {
  seasonLengths?: number[];
  episodeTitles?: ReadonlyMap<string,number[]>;
  lookup?: [number,number];
  /** Other names a release may carry, in canonical form. */
  aliases?: string[];
  /** The title in its own language, which is also one of the aliases. Searched when `title` finds nothing. */
  original?: string;
  episodeName?: string;
  dated?: { title: string; date: string };
  /** The number this episode has in a name without a season. See `plainNumber`. */
  absolute?: number;
  /** TMDB entries in this season that no file is numbered for. See `placeholderNumbers`. */
  placeholders?: number[];
  /**
   * Set when releases of this show may carry a plain number, which a search by season leaves out.
   * 'year' when another show has the same name, so a release must also carry the year.
   */
  numbered?: 'any' | 'year';
  premiereYears?: number[];
  loadPremieres?: () => Promise<number[]>;
  connectionId: string; key: PlayKey; title: string; year: number|null;
  notification?: boolean;
  includeUnknownSources?: boolean;
  libraryOnly?: boolean;
  /** Apply the caller's eligibility rule before ranking results from different sources together. */
  acceptsRelease?: (id: string) => boolean;
  /** Answer from saved results. Never contact a source. */
  known?: boolean;
  /** How many backup sources may be asked, in order. Background work only
   *  asks the ones that may search for watchlist titles. */
  backups?: number;
  /** A backup whose turn it was gave no answer, so finding nothing is not a miss. */
  onUnanswered?: () => void;
  refresh?: boolean;
  missMinutes?: number;
  /** Finds this episode in a pack that files it under another number, by its title. */
  titled?: {
    /** A word every such file name has. */
    word: string;
    /** Whether a file has exactly this episode's title but another number. */
    holds: (name: string) => boolean;
    /** Whether a file with this episode's number can be this episode. */
    fits: (name: string) => boolean;
    /** Whether a file has exactly this episode's title and its number. */
    same: (name: string) => boolean;
  };
  /** Set only for a special, which is identified by name. See catalog/specials.ts. */
  specials?: import('./catalog/specials.ts').Specials;
  /** Free text to search for instead of the title and episode number. */
  text?: string;
  signal?: AbortSignal; priority: 'interactive'|'background';
  /** Another try for a search that already had its turn. */
  followUp?: boolean;
  /** Told how long a search waited for room, which isn't time the source took. */
  onWaited?: (ms: number) => void;
}
export interface ProviderResult {
  releaseId: string; name: string; authorized: boolean; libraryFileId?: number;
  /** Corroborated movie label for matching only. Keep name identical to the stored file. */
  libraryLabel?: string;
  sizeBytes?: number; key?: PlayKey;
}
export interface Candidate extends ProviderResult {
  packFile?: boolean;
  /** The pack files it under another number. `name` has this episode's instead. */
  titled?: boolean;
  providers: string[]; confidence: number; height: number|null; hdr: boolean; codec: string|null;
}
export interface ContentSourceProvider {
  name?: string;
  id: string; capabilities: readonly string[];
  test?(signal?: AbortSignal): Promise<void>;
  titleSearch?: (term: string, limit: number, priority: DiscoveryQuery['priority'], signal?: AbortSignal) => Promise<ProviderResult[]>;
  search(query: DiscoveryQuery): Promise<ProviderResult[]>;
}
export type InspectPacks = (releaseIds: string[], direct: Candidate[]) => Promise<void>;
export interface DiscoveryEngine {
  retryAfterSeconds?(): number | undefined;
  /** Sources asked only when the others found nothing to play. */
  backups?(): number;
  /** Those of them that background checks may ask about a title on a watchlist. */
  watchlistBackups?(): number;
  /** Whether the backup whose turn it is has room for a background search. */
  watchlistBackupReady?(turn: number): boolean;
  /** Whether a backup still has a ready release on record for this title. */
  backupFound?(account: string, key: PlayKey): boolean;
  discover(query: DiscoveryQuery, inspect?: InspectPacks): Promise<Candidate[]>;
}
export interface DiscoveryOptions {
  sources?: import('./extensions/discovery.ts').DiscoverySource[];
  resolveImdb?: (key: PlayKey, signal?: AbortSignal) => Promise<string|null>;
  db: Database;
  now?: () => number;
}
