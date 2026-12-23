import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import {
  defineExtension, ExtensionError, isVideoFile, NetworkError, parseRetryAfter, readLimited,
  type Context, type ExtensionDefinition, type Fetch, type Reason, type Settings, type StorageItem, type StorageLink,
} from '#sdk';

const MAX_FOLDERS = 1000;
const MAX_FILES = 10_000;
const MAX_DEPTH = 16;

const failed = (reason: Reason, status?: number) => new ExtensionError(reason, `WebDAV: ${reason}`, status === undefined ? {} : { status });
const invalid = () => failed('configuration');
const unsupported = () => failed('link');
function rejected(status: number) {
  return failed(status === 401 || status === 403 ? 'auth' : status === 404 ? 'configuration'
    : status === 429 ? 'rate_limit' : status >= 500 ? 'unavailable' : 'invalid_response', status);
}
// A 403 or 404 here can concern one file rather than the account.
const linkRejected = (status: number) =>
  status === 401 || status === 429 || status >= 500 ? rejected(status) : unsupported();

interface Config { root: URL; mode: 'nextcloud' | 'redirect'; headers: Record<string, string> }

function parseSettings({ root, username, password, mode }: Settings): Config {
  if ([username, password].some(x => x != null && typeof x !== 'string') || !!username !== !!password || String(username ?? '').includes(':'))
    throw invalid();
  const url = typeof root === 'string' && root.length <= 2048 ? URL.parse(root) : null;
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw invalid();
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  if (mode !== 'nextcloud' && mode !== 'redirect') throw invalid();
  if (mode === 'nextcloud' && (!username || !url.pathname.includes('/remote.php/dav/files/'))) throw invalid();
  try { decodeURIComponent(url.pathname); } catch { throw invalid(); }
  const headers: Record<string, string> = username
    ? { Authorization: 'Basic ' + Buffer.from(username + ':' + password).toString('base64') } : {};
  return { root: url, mode, headers };
}

interface Properties {
  resourcetype?: { collection?: unknown };
  getcontentlength?: string;
  getcontenttype?: string;
  fileid?: string;
  getetag?: string;
}
interface Entry { href: string; propstat?: { status: string; prop: Properties }[] }
type Child = { path: string; folder: true; etag?: string } | { path: string; folder: false; size: number | null; fileId?: string; mime?: string };

const xml = new XMLParser({
  removeNSPrefix: true,
  parseTagValue: false,
  processEntities: false,
  isArray: name => name === 'response' || name === 'propstat',
});
const PROPFIND =
  '<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:prop><d:resourcetype/><d:getcontentlength/><d:getcontenttype/><oc:fileid/><d:getetag/></d:prop></d:propfind>';

/** Encode a path, or refuse it if any part could be read as something else. */
function encoded(path: string) {
  return path.split('/').map(segment => {
    if (!segment || segment === '.' || segment === '..' || /[\\\x00-\x1f]/.test(segment) || /%[0-9a-f]{2}/i.test(segment)) throw invalid();
    return encodeURIComponent(segment);
  }).join('/');
}

/** One configured folder. Pauses and pacing last as long as the configuration does. */
class Folder {
  private readonly root: URL;
  private readonly mode: Config['mode'];
  private readonly headers: Record<string, string>;
  private readonly fetch: Fetch;
  private pausedUntil = 0;
  private nextListing = 0;
  /**
   * Nextcloud gives a folder a new ETag whenever anything below it changes, so an unchanged
   * subfolder needs no request. Other servers don't promise that and are always read in full.
   */
  private known = new Map<string, { etag: string; children: Child[] }>();

  constructor(config: Config, request: Fetch) {
    this.root = config.root;
    this.mode = config.mode;
    this.headers = config.headers;
    this.fetch = request;
  }

  private limited() {
    return new ExtensionError('rate_limit', 'WebDAV: rate_limit', { status: 429, retryAfterMs: Math.max(0, this.pausedUntil - Date.now()) });
  }

  private async request(ctx: Context, url: URL, init: RequestInit & { signal: AbortSignal }) {
    if (Date.now() < this.pausedUntil) throw this.limited();
    const response = await this.fetch(url, init).catch(error => {
      // A cancelled job isn't an outage, but a timeout is.
      if (init.signal.aborted && (init.signal.reason as Error)?.name !== 'TimeoutError') throw error;
      throw failed('unavailable');
    });
    if (response.status === 429) {
      const pause = parseRetryAfter(response.headers.get('retry-after')) ?? 60_000;
      this.pausedUntil = Math.max(this.pausedUntil, Date.now() + Math.max(1000, pause));
      ctx.busy(this.pausedUntil);
      await response.body?.cancel();
      throw this.limited();
    }
    return response;
  }

  // The body can stall or reset after the headers arrive. Treat that like the request failing.
  private async text(res: Response, maxBytes: number, signal: AbortSignal) {
    try {
      return await readLimited(res, maxBytes, 'WebDAV');
    } catch (error) {
      if (error instanceof NetworkError) throw failed('invalid_response');
      if (signal.aborted && (signal.reason as Error)?.name !== 'TimeoutError') throw error;
      throw failed('unavailable');
    }
  }

  /** The root folder's ETag, or nothing when this server's ETags can't be relied on. */
  async revision(ctx: Context, signal: AbortSignal): Promise<string> {
    if (this.mode !== 'nextcloud') return '';
    const res = await this.request(ctx, this.root, {
      method: 'PROPFIND', redirect: 'error', signal, body: PROPFIND,
      headers: { ...this.headers, Depth: '0', 'Content-Type': 'application/xml' },
    });
    if (res.status !== 207) {
      await res.body?.cancel();
      throw rejected(res.status);
    }
    const text = await this.text(res, 100_000, signal);
    if (/<!DOCTYPE|<!ENTITY/i.test(text) || XMLValidator.validate(text) !== true) throw failed('invalid_response');
    const rows = xml.parse(text)?.multistatus?.response as Entry[] | undefined;
    const etag = rows?.[0]?.propstat?.find(p => /\s200\b/.test(p.status))?.prop.getetag;
    return typeof etag === 'string' && etag ? createHash('sha256').update(etag).digest('hex') : '';
  }

  private async children(ctx: Context, dir: string, signal: AbortSignal): Promise<Child[]> {
    const url = new URL(dir ? encoded(dir) + '/' : '', this.root);
    // Even a local DAV server can answer a large folder walk in a tight loop.
    while (this.nextListing > Date.now()) await delay(this.nextListing - Date.now(), undefined, { signal });
    this.nextListing = Date.now() + 100;
    const limit = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    const res = await this.request(ctx, url, {
      method: 'PROPFIND',
      redirect: 'error',
      signal: limit,
      headers: { ...this.headers, Depth: '1', 'Content-Type': 'application/xml' },
      body: PROPFIND,
    });
    if (res.status !== 207) {
      await res.body?.cancel();
      throw rejected(res.status);
    }
    const text = await this.text(res, 4_000_000, limit);
    if (/<!DOCTYPE|<!ENTITY/i.test(text) || XMLValidator.validate(text) !== true) throw failed('invalid_response');
    const rows = xml.parse(text)?.multistatus?.response as Entry[];
    if (!Array.isArray(rows) || !rows.length) throw failed('invalid_response');
    const children: Child[] = [];
    const prefix = decodeURIComponent(url.pathname);
    const base = decodeURIComponent(this.root.pathname).length;
    for (const row of rows) {
      const child = typeof row.href === 'string' ? URL.parse(row.href.replaceAll('&amp;', '&'), url) : null;
      if (!child || child.origin !== url.origin || child.username || child.password || child.hash || child.search) throw invalid();
      // A name that can't be decoded and encoded again unchanged is never listed, served
      // or entered. Leave that one entry out instead of failing the folder beside it.
      let pathname: string;
      try {
        pathname = decodeURIComponent(child.pathname).replace(/\/$/, '');
      } catch {
        continue;
      }
      if (pathname === prefix.slice(0, -1)) continue;
      if (!pathname.startsWith(prefix)) throw invalid();
      if (/%2f|%5c/i.test(row.href)) continue;
      if (pathname.slice(prefix.length).includes('/')) throw invalid();
      const path = pathname.slice(base);
      try {
        encoded(path);
      } catch {
        continue;
      }
      // A DAV server can split successful properties across multiple propstat
      // elements and return a separate 404 for unsupported optional properties.
      const prop: Properties = {};
      for (const group of row.propstat ?? []) if (/\s200\b/.test(group.status)) Object.assign(prop, group.prop);
      if (prop.resourcetype === undefined) throw invalid();
      if (prop.resourcetype?.collection !== undefined) children.push({ path, folder: true, etag: prop.getetag });
      else if (isVideoFile(path, prop.getcontenttype)) {
        const size = Number(prop.getcontentlength);
        children.push({
          path, folder: false, fileId: prop.fileid, mime: prop.getcontenttype?.split(';')[0],
          size: Number.isSafeInteger(size) && size > 0 ? size : null,
        });
      }
    }
    return children;
  }

  async *walk(ctx: Context, signal: AbortSignal): AsyncGenerator<StorageItem[]> {
    const queue: { path: string; etag?: string | undefined }[] = [{ path: '' }];
    const seen = new Map<string, { etag: string; children: Child[] }>();
    // Only a finished walk is worth reusing. After a failure the next one reads every folder again.
    const known = ctx.full ? undefined : this.known;
    this.known = new Map();
    const ids = new Set<number>();
    for (let i = 0; i < queue.length; i++) {
      signal.throwIfAborted();
      const items: StorageItem[] = [];
      const { path: dir, etag } = queue[i]!;
      const before = known?.get(dir);
      const children = etag && before?.etag === etag ? before.children : await this.children(ctx, dir, signal);
      if (etag && this.mode === 'nextcloud') seen.set(dir, { etag, children });
      ctx.progress(i + 1);
      for (const child of children) {
        const { path } = child;
        if (child.folder) {
          if (queue.length >= MAX_FOLDERS || path.split('/').length > MAX_DEPTH) throw invalid();
          queue.push(child);
          continue;
        }
        if (ids.size >= MAX_FILES) throw invalid();
        // Saved libraries refer to these exact item and content IDs. Changing either orphans them.
        const contentId = createHash('sha256').update(this.root.href + '\n' + path).digest('hex');
        const id = this.mode === 'nextcloud' ? Number(child.fileId) : parseInt(contentId.slice(0, 12), 16);
        if (!Number.isSafeInteger(id) || id <= 0 || ids.has(id)) throw invalid();
        ids.add(id);
        items.push({
          ref: String(id), kind: 'webdav', name: path.split('/').at(-1)!, contentId, size: child.size, state: 'ready', ready: true,
          files: [{ ref: '0', path, size: child.size, mime: child.mime ?? null }],
        });
      }
      if (items.length) yield items;
    }
    this.known = seen;
  }

  // Only contact the configured issuer. The player owns the first request to the returned URL.
  async link(ctx: Context, { item, path }: { item: string; path: string }, signal: AbortSignal): Promise<StorageLink> {
    const target = new URL(encoded(path), this.root);
    let raw: unknown;
    let expiresInMs = 60_000;
    if (this.mode === 'nextcloud') {
      if (!/^[1-9]\d{0,15}$/.test(item)) throw unsupported();
      const endpoint = new URL(this.root);
      endpoint.pathname = this.root.pathname.split('/remote.php/dav/files/')[0]! + '/ocs/v2.php/apps/dav/api/v1/direct';
      endpoint.search = '?format=json';
      const res = await this.request(ctx, endpoint, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: { ...this.headers, 'OCS-APIRequest': 'true', Accept: 'application/json' },
        body: new URLSearchParams({ fileId: item }),
      });
      if (!res.ok) {
        await res.body?.cancel();
        throw linkRejected(res.status);
      }
      const text = await this.text(res, 65_536, signal);
      try { raw = JSON.parse(text)?.ocs?.data?.url; } catch { throw failed('invalid_response'); }
      expiresInMs = 8 * 3_600_000;
    } else {
      const res = await this.request(ctx, target, { method: 'HEAD', redirect: 'manual', signal, headers: this.headers });
      if (![302, 303, 307].includes(res.status)) throw linkRejected(res.status);
      raw = res.headers.get('location');
    }
    if (typeof raw !== 'string' || !raw || /[\x00-\x20]/.test(raw)) throw unsupported();
    const link = URL.parse(raw, target);
    if (!link || link.protocol !== 'https:' || link.username || link.password || link.hash || link.href === target.href) throw unsupported();
    // Signed addresses must reach the player exactly as issued.
    return { url: raw.startsWith('https://') ? raw : link.href, expiresInMs };
  }
}

export function createWebDAV({ fetch: request = fetch }: { fetch?: Fetch } = {}): ExtensionDefinition {
  const folders = new Map<string, Folder>();
  const folder = (ctx: Context) => {
    let found = folders.get(ctx.instance);
    if (!found) folders.set(ctx.instance, found = new Folder(parseSettings(ctx.settings), request));
    return found;
  };
  return {
    integrations: {
      folder: {
        configure(ctx) { folders.set(ctx.instance, new Folder(parseSettings(ctx.settings), request)); },
        dispose(instance) { folders.delete(instance); },
        async test(ctx) {
          const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(25_000)]);
          for await (const [item] of folder(ctx).walk(ctx, signal)) {
            await folder(ctx).link(ctx, { item: item!.ref, path: item!.files![0]!.path }, signal);
            return;
          }
          throw invalid();
        },
        storage: {
          revision: ctx => folder(ctx).revision(ctx, AbortSignal.any([ctx.signal, AbortSignal.timeout(10_000)])),
          // Someone is waiting for an interactive listing, so it gives up sooner than a scheduled one.
          list: ctx => folder(ctx).walk(ctx, ctx.priority === 'interactive'
            ? AbortSignal.any([ctx.signal, AbortSignal.timeout(120_000)]) : ctx.signal),
          link: (ctx, file) => folder(ctx).link(ctx, file, AbortSignal.any([ctx.signal, AbortSignal.timeout(10_000)])),
        },
      },
    },
  };
}

export default defineExtension(createWebDAV());
