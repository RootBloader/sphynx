import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  defineExtension, ExtensionError, HttpError, httpRequest, isVideoFile, NetworkError,
  type Context, type ExtensionDefinition, type Fetch, type Reason, type Settings, type StorageItem, type StorageLink,
} from '#sdk';
import { fileSize, parseHTML, parseJSON, type Row } from './listing.ts';

const MAX_FOLDERS = 1000;
const MAX_FILES = 10_000;
const MAX_DEPTH = 16;
const LINK_MS = 6 * 3_600_000;

const failed = (reason: Reason, detail: string = reason, status?: number) =>
  new ExtensionError(reason, `HTTP folder: ${detail}`, status === undefined ? {} : { status });
const isCancelled = (signal: AbortSignal) => signal.aborted && (signal.reason as Error)?.name !== 'TimeoutError';

type Format = 'auto' | 'html' | 'json' | 'manifest';
interface Config { start: URL; base: URL; format: Format }

function parseSettings({ root, format = 'auto' }: Settings): Config {
  const url = typeof root === 'string' && root.length <= 2048 ? URL.parse(root.trim()) : null;
  if (!url) throw failed('configuration', 'the address is not valid');
  if (url.protocol !== 'https:') throw failed('configuration', 'the address must start with https://');
  if (url.username || url.password) throw failed('configuration', 'the address must not contain a password');
  if (url.search || url.hash) throw failed('configuration', 'the address must not contain ? or #');
  if (!['auto', 'html', 'json', 'manifest'].includes(String(format))) throw failed('configuration', 'unknown list format');
  const file = format === 'manifest' || (format === 'auto' && /\.json$/i.test(url.pathname));
  if (!file && !url.pathname.endsWith('/')) url.pathname += '/';
  try { decodeURIComponent(url.pathname); } catch { throw failed('configuration', 'the address is not valid'); }
  return { start: url, base: new URL('.', url), format: file ? 'manifest' : format as Format };
}

/** Encode a path the usual way, or return null if any part could be read as something else. */
function encoded(path: string): string | null {
  const parts = path.split('/');
  if (parts.some(p => !p || p === '.' || p === '..' || !p.isWellFormed() || /[\\\x00-\x1f]/.test(p) || /%[0-9a-f]{2}/i.test(p))) return null;
  return parts.map(encodeURIComponent).join('/');
}

/**
 * Servers escape names differently, and players should get the address exactly as listed. A style
 * names the characters that differ from the usual escaping, after `l` for lowercase hex or `u`.
 */
function escape(path: string, style: string) {
  const differs = new Set(style.slice(1));
  return Array.from(path, c => {
    if (c === '/') return c;
    const usual = encodeURIComponent(c);
    const out = !differs.has(c) ? usual : usual === c ? '%' + c.charCodeAt(0).toString(16).toUpperCase() : c;
    return style.startsWith('l') && out.length > 1 ? out.toLowerCase() : out;
  }).join('');
}
function styleOf(path: string, listed: string) {
  const differs = new Set<string>();
  for (const [part] of listed.matchAll(/%[0-9a-f]{2}|[^%/]/gi)) {
    const c = part.length > 1 ? String.fromCharCode(parseInt(part.slice(1), 16)) : part;
    if (c < '\x80' && (encodeURIComponent(c) === c) === part.length > 1) differs.add(c);
  }
  const style = (/%(?:[a-f]|\d[a-f])/.test(listed) ? 'l' : 'u') + [...differs].sort().join('');
  // A path escaped in two different ways falls back to the usual form, which means the same.
  return style === 'u' || escape(path, style) !== listed ? '0' : style;
}

/** `url` is relative to the configured folder and escaped as listed. */
interface Child { path: string; url: string; folder: boolean; size: number | null }

class Folder {
  private readonly start: URL;
  private readonly base: URL;
  private readonly format: Format;
  private readonly fetch: Fetch;
  private pausedUntil = 0;
  private nextListing = 0;
  /** Index addresses too long to keep as a reference. */
  private readonly long = new Map<string, string>();

  constructor(config: Config, request: Fetch) {
    this.start = config.start;
    this.base = config.base;
    this.format = config.format;
    this.fetch = request;
  }

  private limited() {
    return new ExtensionError('rate_limit', 'HTTP folder: rate_limit', { status: 429, retryAfterMs: Math.max(0, this.pausedUntil - Date.now()) });
  }
  private pause(ctx: Context, retryAfterMs = 60_000) {
    this.pausedUntil = Math.max(this.pausedUntil, Date.now() + Math.max(1000, retryAfterMs));
    ctx.busy(this.pausedUntil);
    return this.limited();
  }

  private async page(ctx: Context, url: URL, signal: AbortSignal): Promise<string> {
    // Even a local server can answer a large folder walk in a tight loop.
    while (this.nextListing > Date.now()) await delay(this.nextListing - Date.now(), undefined, { signal });
    this.nextListing = Date.now() + 100;
    if (Date.now() < this.pausedUntil) throw this.limited();
    const accept = { auto: 'application/json, text/html;q=0.9', html: 'text/html', json: 'application/json', manifest: 'application/json' };
    try {
      const { status, text } = await httpRequest(this.fetch, url.href, {
        headers: { Accept: accept[this.format] }, timeoutMs: 10_000, maxBytes: 4_000_000, signal, label: 'HTTP folder',
      });
      if (status !== 200) throw failed('invalid_response', 'unexpected status', status);
      return text;
    } catch (error) {
      if (error instanceof ExtensionError || isCancelled(signal)) throw error;
      if (error instanceof HttpError) {
        const { status } = error;
        if (status === 429) throw this.pause(ctx, error.retryAfterMs);
        throw failed(status === 401 || status === 403 ? 'auth' : status === 404 || status === 410 ? 'configuration'
          : status >= 500 ? 'unavailable' : 'invalid_response', 'listing refused', status);
      }
      if (error instanceof NetworkError && error.kind === 'redirect') throw failed('configuration', 'the folder address redirects');
      if (error instanceof NetworkError && error.kind === 'too_large') throw failed('invalid_response', 'listing too large');
      throw failed('unavailable');
    }
  }

  /** Children of one folder. Anything that leads elsewhere, such as sort and parent links, is left out. */
  private children(text: string, url: URL): Child[] {
    const json = this.format === 'json' || (this.format === 'auto' && /^\s*[[{]/.test(text));
    let rows: Row[];
    if (json) {
      try { rows = parseJSON(JSON.parse(text)); }
      catch { throw failed('invalid_response', 'unreadable listing'); }
    } else rows = parseHTML(text);
    const prefix = decodeURIComponent(url.pathname);
    const base = decodeURIComponent(this.base.pathname).length;
    const depth = this.base.pathname.split('/').length - 1;
    const parent = new URL('..', url).pathname;
    const found = new Map<string, Child>();
    // A maintenance or sign-in page answers with 200 too. Reading it as an empty folder would empty the library.
    let listing = json || /\bindex of\b|directory listing|<pre[\s>]/i.test(text);
    for (const row of rows) {
      const child = URL.parse(row.href, url);
      if (!child || child.origin !== url.origin || child.username || child.password || child.search || child.hash) continue;
      if (url.pathname !== '/' && child.pathname === parent) listing = true;
      // An encoded slash or a name that isn't UTF-8 has no safe path. Leave out that entry only.
      if (/%2f|%5c/i.test(child.pathname)) continue;
      let pathname: string;
      try { pathname = decodeURIComponent(child.pathname); } catch { continue; }
      if (!pathname.startsWith(prefix)) continue;
      const folder = row.folder ?? pathname.endsWith('/');
      const name = pathname.slice(prefix.length).replace(/\/$/, '');
      if (!name || name.includes('/')) continue;
      listing = true;
      const path = pathname.slice(base).replace(/\/$/, '');
      if (encoded(path) === null || path.length > 4096) continue;
      const listed = child.pathname.split('/').slice(depth).join('/').replace(/\/$/, '');
      // Icons often repeat the link beside them.
      const same = found.get(path);
      if (same) same.size ??= row.size;
      else found.set(path, { path, url: listed, folder, size: row.size });
    }
    if (!listing) throw failed('invalid_response', 'this page is not a folder listing');
    return [...found.values()];
  }

  private item(path: string, ref: string, size: number | null): StorageItem {
    const contentId = createHash('sha256').update(this.start.href + '\n' + path).digest('hex');
    return {
      ref: contentId.slice(0, 32), kind: 'http', name: path.split('/').at(-1)!, contentId, size, ready: true,
      files: [{ ref, path, size }],
    };
  }

  walk(ctx: Context, signal: AbortSignal) {
    return this.format === 'manifest' ? this.walkIndex(ctx, signal) : this.walkFolders(ctx, signal);
  }

  private async *walkFolders(ctx: Context, signal: AbortSignal): AsyncGenerator<StorageItem[]> {
    const queue = [this.start];
    let files = 0;
    for (let i = 0; i < queue.length; i++) {
      signal.throwIfAborted();
      const url = queue[i]!;
      const items: StorageItem[] = [];
      const children = this.children(await this.page(ctx, url, signal), url);
      ctx.progress(i + 1);
      for (const child of children) {
        if (child.folder) {
          // Links between folders can loop forever. The depth limit ends that.
          if (queue.length >= MAX_FOLDERS || child.path.split('/').length > MAX_DEPTH)
            throw failed('configuration', 'too many folders');
          queue.push(new URL(this.base.href + child.url + '/'));
        } else if (isVideoFile(child.path)) {
          if (++files > MAX_FILES) throw failed('configuration', 'too many videos');
          items.push(this.item(child.path, styleOf(child.path, child.url), child.size));
        }
      }
      if (items.length) yield items;
    }
  }

  /** `{"files":[{"path","size"?,"url"?}],"next"?}`, where `next` is the address of another page. */
  private async *walkIndex(ctx: Context, signal: AbortSignal): AsyncGenerator<StorageItem[]> {
    const seen = new Set<string>();
    const pages = new Set<string>();
    for (let url: URL | null = this.start; url;) {
      signal.throwIfAborted();
      if (pages.has(url.href)) throw failed('invalid_response', 'the index repeats a page');
      if (pages.size >= MAX_FOLDERS) throw failed('configuration', 'too many index pages');
      pages.add(url.href);
      let index: { files?: unknown; next?: unknown } | null;
      try { index = JSON.parse(await this.page(ctx, url, signal)); }
      catch (error) { throw error instanceof SyntaxError ? failed('invalid_response', 'the index is not valid JSON') : error; }
      if (!Array.isArray(index?.files)) throw failed('invalid_response', 'the index has no file list');
      ctx.progress(pages.size);
      const items: StorageItem[] = [];
      for (const entry of index.files as ({ path?: unknown; size?: unknown; url?: unknown } | null)[]) {
        const path = entry?.path;
        if (typeof path !== 'string' || (entry!.url != null && typeof entry!.url !== 'string'))
          throw failed('invalid_response', 'the index has an invalid entry');
        const usual = encoded(path);
        if (usual === null || path.length > 4096 || seen.has(path) || !isVideoFile(path)) continue;
        if (seen.size >= MAX_FILES) throw failed('configuration', 'too many videos');
        seen.add(path);
        let ref = '0';
        if (entry!.url) {
          const raw = entry!.url as string;
          const link = /[\x00-\x20]/.test(raw) || raw.length > 4096 ? null : URL.parse(raw, url);
          if (!link || link.protocol !== 'https:' || link.username || link.password || link.hash)
            throw failed('invalid_response', 'the index has an address players can’t open');
          const address = raw.startsWith('https://') ? raw : link.href;
          if (address.length > 500) { this.long.set(path, address); ref = 'index'; }
          else if (address !== this.base.href + usual) ref = address;
        }
        items.push(this.item(path, ref, fileSize(entry!.size)));
      }
      if (items.length) yield items;
      const { next } = index;
      if (next == null || next === '') return;
      const following: URL | null = typeof next === 'string' ? URL.parse(next, url) : null;
      if (!following || following.origin !== this.start.origin || following.username || following.password || following.hash)
        throw failed('invalid_response', 'the index has an invalid next page');
      url = following;
    }
  }

  /** Only an index with very long addresses needs a request here, and only after a restart. */
  async link(ctx: Context, { file, path }: { file: string; path: string }, signal: AbortSignal): Promise<StorageLink> {
    const usual = encoded(path);
    if (usual === null) throw failed('link');
    let url: string | undefined;
    if (file === '0') url = this.base.href + usual;
    else if (this.format !== 'manifest') { if (/^[lu]/.test(file)) url = this.base.href + escape(path, file); }
    else if (file.startsWith('https://')) url = file;
    else if (file === 'index') {
      if (!this.long.has(path)) for await (const _ of this.walkIndex(ctx, signal)) if (this.long.has(path)) break;
      url = this.long.get(path);
    }
    const parsed = url && URL.parse(url);
    if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash || (parsed.search && this.format !== 'manifest'))
      throw failed('link');
    return { url: url!, expiresInMs: LINK_MS };
  }

  /** Ask for a file the way a player would, without reading any of it. */
  async probe(ctx: Context, address: string, signal: AbortSignal) {
    let url = new URL(address);
    let method = 'HEAD';
    for (let hops = 0; hops < 6; hops++) {
      const res = await this.fetch(url, {
        method, redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        headers: method === 'GET' ? { Range: 'bytes=0-0' } : {},
      }).catch(error => { throw isCancelled(signal) ? error : failed('unavailable'); });
      await res.body?.cancel().catch(() => {});
      const { status } = res;
      if (status >= 300 && status < 400) {
        const next = URL.parse(res.headers.get('location') ?? '', url);
        if (next?.protocol !== 'https:' || next.username || next.password) throw failed('link', 'files redirect to an address players can’t open', status);
        // Another server's answer is between it and the player.
        if (next.origin !== url.origin) return;
        url = next;
        continue;
      }
      if (status === 429) throw this.pause(ctx);
      // Some servers answer HEAD differently, so let GET decide.
      if (method === 'HEAD' && [400, 403, 404, 405, 501].includes(status)) { method = 'GET'; continue; }
      if (status === 401 || status === 403) throw failed('auth', 'files need a password', status);
      if (status >= 500) throw failed('unavailable', 'file refused', status);
      if (!res.ok || /^text\/html\b/i.test(res.headers.get('content-type') ?? '')) throw failed('link', 'the sample file can’t be opened', status);
      if (status !== 206 && res.headers.get('accept-ranges')?.toLowerCase() !== 'bytes')
        ctx.log('warn', 'This server doesn’t announce range requests. Skipping through a video may fail.');
      return;
    }
    throw failed('link', 'files redirect too many times');
  }
}

export function createHTTP({ fetch: request = fetch }: { fetch?: Fetch } = {}): ExtensionDefinition {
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
            const { ref, path } = item!.files![0]!;
            await folder(ctx).probe(ctx, (await folder(ctx).link(ctx, { file: ref, path }, signal)).url, signal);
            return;
          }
          throw failed('configuration', 'no videos found');
        },
        storage: {
          list: ctx => folder(ctx).walk(ctx, ctx.signal),
          link: (ctx, file) => folder(ctx).link(ctx, file, AbortSignal.any([ctx.signal, AbortSignal.timeout(10_000)])),
        },
      },
    },
  };
}

export default defineExtension(createHTTP());
