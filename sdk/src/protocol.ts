/**
 * The wire contract between Sphynx and an extension: newline-delimited JSON-RPC 2.0.
 * Both sides may send requests. Everything here must survive JSON.stringify, so there
 * are no functions, dates, maps or database handles.
 */
export const PROTOCOL = 2;

/** One JSON line. Listings are split into pages well below this. */
export const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
export const PAGE_ITEMS = 500;
export const PAGE_BYTES = 1024 * 1024;

export type Priority = 'interactive' | 'background';

/** Why a service failed. Sphynx turns this into safe wording for viewers and administrators. */
export const reasons = [
  'auth', 'plan', 'bandwidth', 'rate_limit', 'not_found', 'unavailable',
  'invalid_response', 'configuration', 'link', 'request', 'cancelled',
  // Our own limit is used up, so nothing was sent. Says nothing about the service.
  'busy',
] as const;
export type Reason = typeof reasons[number];

export interface WireError {
  code: number;
  message: string;
  data?: { reason?: Reason; retryAfterMs?: number; status?: number };
}
export interface WireRequest { jsonrpc: '2.0'; id: number; method: string; params?: unknown }
export interface WireNotification { jsonrpc: '2.0'; method: string; params?: unknown }
export interface WireResponse { jsonrpc: '2.0'; id: number; result?: unknown; error?: WireError }
export type WireMessage = WireRequest | WireNotification | WireResponse;

// ---- Storage

export interface StorageFile {
  /** Opaque and stable within its item. */
  ref: string;
  /** Path inside the library, with forward slashes. Sphynx reads titles and episodes from it. */
  path: string;
  /** File name to show. Defaults to the last part of the path. */
  name?: string | null;
  size?: number | null;
  mime?: string | null;
  /** The service flagged this file as unsafe. It will never be offered. */
  infected?: boolean | null;
}
export interface StorageItem {
  /** Opaque and stable within this configured library and kind. */
  ref: string;
  /** One of the kinds declared in the manifest. */
  kind: string;
  name: string;
  /**
   * Stable identity within the storage namespace. Follows the same rules as releaseId. If this extension
   * adds releases to this library, items of the first kind in the manifest use the release ID.
   */
  contentId?: string | null;
  size?: number | null;
  createdAt?: string | null;
  /** Service-specific progress text. */
  state?: string | null;
  /** Every listed file can be played now. */
  ready: boolean;
  /** Null or missing while the contents are unknown. An empty array means there are no files. */
  files?: StorageFile[] | null;
}
export interface StorageListParams { instance: string; priority: Priority; cursor?: string   /** Read everything again instead of reusing what an earlier listing remembered. */
  full?: boolean;
}
export interface StorageListPage {
  items: StorageItem[];
  /** Missing on the last page. */
  cursor?: string;
  /** Kinds the service could not list this time. Their stored files are left alone. */
  skipped?: string[];
}
export interface StorageGetParams { instance: string; kind: string; ref?: string; contentId?: string }
export interface StorageLinkParams {
  instance: string;
  kind: string;
  item: string;
  file: string;
  path: string;
  contentId?: string | null;
  /** Only sent when the manifest asks for it. */
  clientIp?: string;
}
/** A direct HTTPS address the player opens itself. Sphynx never fetches it. */
export interface StorageLink { url: string; expiresInMs: number }

// ---- Discovery

export interface DiscoveryQuery {
  /** `search` looks for one movie or episode. `title` lists releases by series or movie name only. */
  mode: 'search' | 'title';
  type: 'movie' | 'episode';
  /** `movie:123` or `episode:123:1:2`, using TMDB IDs. */
  key: string;
  title: string;
  year: number | null;
  season?: number;
  episode?: number;
  episodeName?: string;
  /** Specials are numbered inconsistently. List the season and let Sphynx match by name. */
  special?: boolean;
  /** Search for this text instead of the title and episode number. */
  text?: string;
  /** Present when the manifest lists `imdb` in `discovery.ids` and TMDB knows one. */
  imdbId?: string;
  limit: number;
}
export interface DiscoveredRelease {
  /**
   * Stable ID understood by the corresponding acquisition integration. With a namespace, use
   * 1 to 128 ASCII letters, digits, dots, underscores or hyphens. Case matters. Without
   * a namespace, use 8 to 64 letters and digits. Case is ignored.
   */
  releaseId: string;
  name: string;
  sizeBytes?: number | null;
  /** Set only when the source itself names the exact TMDB movie or episode. */
  key?: string;
  /**
   * Loose text such as an add-on description. When present, Sphynx reads technical hints
   * from it, keeps a normalized name only and discards the rest.
   */
  labels?: string[];
}

// ---- Acquisition

export interface ReleaseFile { path: string; size?: number | null }
export interface AvailableRelease {
  releaseId: string;
  name?: string | null;
  /** Files inside, when known. Used to find the right episode in a season pack. */
  files?: ReleaseFile[] | null;
}
/** Proof that a release was requested. Stored by Sphynx and passed back unchanged. */
export interface Receipt {
  /** Set if the destination library will list the release under this exact ref. */
  item?: { kind: string; ref: string };
  /** Anything else this extension needs later. Never put a credential here. */
  id?: string;
  name?: string | null;
  files?: ReleaseFile[] | null;
}
export interface AcquisitionStatus {
  state: 'queued' | 'preparing' | 'transferring' | 'processing' | 'ready' | 'failed' | 'cancelled';
  /** Fraction completed, from 0 to 1. Omit if unknown. */
  progress?: number;
  /** Better hints than the receipt, if known by now. */
  name?: string | null;
  files?: ReleaseFile[] | null;
  item?: { kind: string; ref: string };
}

// ---- Accounts and diagnostics

export interface AccountInfo {
  /** Stable account ID at the service. Never a credential. */
  id?: string;
  plan?: number | null;
  planName?: string | null;
  subscribed?: boolean | null;
  expiresAt?: string | null;
}
export interface ActionResult { message: string }

// ---- Hooks. Each receives a payload and returns a change or nothing.

export interface HookPayloads {
  /** Filter or reorder matched releases before availability is checked. */
  'discovery.results': {
    in: { key: string; title: string; releases: { releaseId: string; name: string; height: number | null; sizeBytes: number | null }[] };
    out: { releaseIds: string[] } | null;
  };
  /** Filter or reorder the versions a viewer can choose from. Unknown IDs are ignored. */
  'sources.order': {
    in: { key: string; sources: { id: string; name: string; height: number | null; hdr: boolean; codec: string | null; sizeBytes: number | null; ready: boolean }[] };
    out: { ids: string[] } | null;
  };
  /** Name a library file the built-in parser could not read. Sphynx still checks the title with TMDB. */
  'library.identify': {
    in: { path: string; name: string; sizeBytes: number | null };
    out: { title: string; year?: number; season?: number; episode?: number } | null;
  };
  /** Improve descriptive metadata when a title is refreshed. */
  'metadata.title': {
    in: { key: string; title: string; year: number | null; overview: string | null };
    out: { overview?: string } | null;
  };
}
export type HookName = keyof HookPayloads;

export interface EventPayloads {
  'server.started': { version: string };
  'library.synced': { instance: string; items: number; removed: number };
  'acquisition.completed': { instance: string; key: string };
  'progress.updated': { mediaKey: string; positionSeconds: number; completed: boolean };
}
export type EventName = keyof EventPayloads;

/** Requests Sphynx sends. */
export interface HostRequests {
  initialize: { in: { protocol: number; server: string; extension: { id: string; version: string } }; out: { protocol: number;
    /** Built with an SDK that keeps the request limits. Sphynx keeps them for older packages. */
    limits?: boolean } };
  'instance.configure': { in: { instance: string; integration: string; settings: Settings }; out: null };
  'instance.remove': { in: { instance: string }; out: null };
  'instance.test': { in: { instance: string }; out: null };
  'instance.describe': { in: { instance: string }; out: AccountInfo };
  'instance.diagnostics': { in: { instance: string }; out: Record<string, unknown> };
  'instance.action': { in: { instance: string; action: string }; out: ActionResult };
  'storage.list': { in: StorageListParams; out: StorageListPage };
  'storage.revision': { in: { instance: string }; out: { revision: string } };
  'storage.close': { in: { instance: string; cursor: string }; out: null };
  'storage.get': { in: StorageGetParams; out: StorageItem | null };
  'storage.link': { in: StorageLinkParams; out: StorageLink };
  'discovery.search': {
    in: { instance: string; query: DiscoveryQuery;
      /** Missing from older servers, which hold background searches back themselves. */
      priority?: Priority;
      /** Another try for a search that was just let through. It counts, but it doesn't wait for a turn. */
      followUp?: boolean };
    out: { releases: DiscoveredRelease[];
      /** Time spent waiting for room, which isn't the service being slow. */
      waitedMs?: number };
  };
  'discovery.revision': { in: { instance: string }; out: { revision: string } };
  'acquisition.check': { in: { instance: string; releaseIds: string[]; priority: Priority }; out: { available: AvailableRelease[] } };
  'acquisition.add': { in: { instance: string; releaseId: string; name?: string; mode: 'playback' | 'import' }; out: Receipt };
  'acquisition.status': { in: { instance: string; releaseId: string; receipt: Receipt }; out: AcquisitionStatus };
  'acquisition.cancel': { in: { instance: string; releaseId: string; receipt: Receipt }; out: null };
  'hook.run': { in: { instance: string; hook: string; payload: unknown }; out: unknown };
  'event.emit': { in: { instance: string; event: string; payload: unknown }; out: null };
  'task.run': { in: { instance: string; task: string }; out: null };
  shutdown: { in: Record<string, never>; out: null };
}
/** Requests an extension sends. */
export interface ExtensionRequests {
  'state.get': { in: { instance: string; key: string }; out: { value: unknown } };
  'state.set': { in: { instance: string; key: string; value: unknown }; out: null };
  'state.delete': { in: { instance: string; key: string }; out: null };
  'state.keys': { in: { instance: string }; out: { keys: string[] } };
}
/** Notifications: `$/cancel` {id} either way. The rest come from the extension. */
export interface ExtensionNotifications {
  log: { level: 'info' | 'warn' | 'error'; message: string };
  /** Background work should wait until this time (Unix ms). Viewer requests are still sent. `slots` is 1 if only one request fits after that. */
  'instance.busy': { instance: string; until: number; slots?: number };
  /** Folders or pages visited during a listing. */
  'instance.progress': { instance: string; count: number };
  /** Something changed in this library. Sphynx checks it within seconds. */
  'instance.changed': { instance: string };
}

export type SettingValue = string | number | boolean;
export type Settings = Record<string, SettingValue>;
