import { createHash } from 'node:crypto';
import { AwsV4Signer } from 'aws4fetch';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import {
  defineExtension, ExtensionError, HttpError, httpRequest, isVideoFile, NetworkError,
  type Context, type ExtensionDefinition, type Fetch, type Reason, type Settings, type StorageItem, type StorageLink,
} from '#sdk';

const MAX_FILES = 50_000;
// A bucket can hold millions of other objects. Stop instead of paging for hours.
const MAX_PAGES = 2000;
// These need a restore request, which can take hours and cost money.
const ARCHIVED = new Set(['GLACIER', 'DEEP_ARCHIVE']);

const failed = (reason: Reason, detail: string = reason, status?: number) =>
  new ExtensionError(reason, `S3: ${detail}`, status === undefined ? {} : { status });
const isCancelled = (signal: AbortSignal) => signal.aborted && (signal.reason as Error)?.name !== 'TimeoutError';

interface Config {
  origin: string;
  /** Address of the bucket, without a trailing slash. */
  bucketURL: string;
  bucket: string;
  prefix: string;
  region: string;
  linkSeconds: number;
  credentials: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
}

function parseSettings(settings: Settings): Config {
  const text = (key: string, fallback = '') => {
    const value = settings[key] ?? fallback;
    if (typeof value !== 'string' || value.length > 4096) throw failed('configuration', `${key} is invalid`);
    return value.trim() || fallback;
  };
  const url = URL.parse(text('endpoint'));
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/')
    throw failed('configuration', 'the server address must be an https:// address without a path');
  const bucket = text('bucket');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,254}$/.test(bucket)) throw failed('configuration', 'the bucket name is invalid');
  const region = text('region', 'us-east-1');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(region)) throw failed('configuration', 'the region is invalid');
  const accessKeyId = text('accessKeyId'), secretAccessKey = text('secretAccessKey'), sessionToken = text('sessionToken');
  if (![accessKeyId, secretAccessKey].every(Boolean) || [accessKeyId, secretAccessKey, sessionToken].some(v => /[^\x21-\x7e]/.test(v)))
    throw failed('configuration', 'the access key is missing or invalid');
  // Spaces can be part of a folder name, so only the slashes are tidied.
  const folder = settings.prefix ?? '';
  if (typeof folder !== 'string' || folder.length > 1024) throw failed('configuration', 'the folder is invalid');
  const prefix = folder.trim() ? folder.replace(/^\/+|\/+$/g, '') + '/' : '';
  const hours = settings.linkHours ?? 12;
  if (typeof hours !== 'number' || !(hours >= 1 && hours <= 168)) throw failed('configuration', 'the link lifetime is invalid');
  return {
    origin: url.origin, bucket, region, prefix: prefix === '/' ? '' : prefix, linkSeconds: Math.round(hours * 3600),
    bucketURL: settings.pathStyle === false ? `https://${bucket}.${url.host}` : `${url.origin}/${bucket}`,
    credentials: { accessKeyId, secretAccessKey, ...(sessionToken && { sessionToken }) },
  };
}

/** Percent-encode everything S3 does when it checks a signature, including + ! ' ( ) and *. */
const strict = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());

/** Null if no address can carry this key. URLs drop "." and ".." segments, and names need visible characters. */
function encodeKey(key: string) {
  if (!key || !key.isWellFormed() || /[\x00-\x1f\x7f]/.test(key)) return null;
  const parts = key.split('/');
  return parts.some(p => p === '.' || p === '..') ? null : parts.map(strict).join('/');
}

interface Listed { Key?: string; Size?: string; StorageClass?: string; LastModified?: string }
interface ListResult { Contents?: Listed[]; IsTruncated?: string; NextContinuationToken?: string; EncodingType?: string }

const xml = new XMLParser({
  removeNSPrefix: true,
  parseTagValue: false,
  processEntities: false,
  // Leading and trailing spaces are part of a key.
  trimValues: false,
  isArray: name => name === 'Contents',
});
const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescape = (text: string) => text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(amp|lt|gt|quot|apos));/gi, (all, decimal, hex, name) => {
  if (name) return named[name.toLowerCase()]!;
  const code = decimal ? Number(decimal) : parseInt(hex, 16);
  return code <= 0x10ffff ? String.fromCodePoint(code) : all;
});

class Bucket {
  private readonly config: Config;
  private readonly fetch: Fetch;
  private pausedUntil = 0;

  constructor(config: Config, request: Fetch) {
    this.config = config;
    this.fetch = request;
  }

  private limited(status?: number) {
    return new ExtensionError('rate_limit', 'S3: rate_limit', { retryAfterMs: Math.max(0, this.pausedUntil - Date.now()), ...(status && { status }) });
  }

  private rejected(ctx: Context, status: number, body = '', retryAfterMs = 60_000) {
    const code = /<Code>\s*([A-Za-z0-9]{1,64})\s*<\/Code>/.exec(body)?.[1] ?? '';
    if (status === 429 || code === 'SlowDown') {
      this.pausedUntil = Math.max(this.pausedUntil, Date.now() + Math.max(1000, retryAfterMs));
      ctx.busy(this.pausedUntil);
      return this.limited(status);
    }
    const reason: Reason = ['NoSuchBucket', 'InvalidBucketName', 'PermanentRedirect', 'AuthorizationHeaderMalformed'].includes(code) ? 'configuration'
      : status === 401 || status === 403 || code === 'ExpiredToken' || code === 'InvalidToken' ? 'auth'
      : status === 404 ? 'configuration' : status >= 500 ? 'unavailable' : 'request';
    return failed(reason, code || 'refused', status);
  }

  private async page(ctx: Context, token: string | undefined, signal: AbortSignal): Promise<ListResult> {
    if (Date.now() < this.pausedUntil) throw this.limited();
    const { prefix, region, credentials, bucketURL } = this.config;
    const query = [
      ...(token === undefined ? [] : ['continuation-token=' + strict(token)]),
      'encoding-type=url', 'list-type=2', 'max-keys=1000',
      ...(prefix ? ['prefix=' + strict(prefix)] : []),
    ].join('&');
    const signed = await new AwsV4Signer({ url: `${bucketURL}?${query}`, service: 's3', region, ...credentials }).sign();
    let text: string;
    try {
      ({ text } = await httpRequest(this.fetch, signed.url.href, {
        headers: Object.fromEntries(signed.headers), timeoutMs: 20_000, maxBytes: 8_000_000, signal, label: 'S3',
      }));
    } catch (error) {
      if (isCancelled(signal)) throw error;
      if (error instanceof HttpError) throw this.rejected(ctx, error.status, error.body, error.retryAfterMs);
      // S3 redirects when the bucket is in another region.
      if (error instanceof NetworkError && error.kind === 'redirect') throw failed('configuration', 'the bucket is at another address');
      if (error instanceof NetworkError && error.kind === 'too_large') throw failed('invalid_response', 'listing too large');
      throw failed('unavailable');
    }
    if (/<!DOCTYPE|<!ENTITY/i.test(text) || XMLValidator.validate(text) !== true) throw failed('invalid_response', 'unreadable listing');
    const result = xml.parse(text)?.ListBucketResult as ListResult | undefined;
    if (!result || typeof result !== 'object' || !['true', 'false'].includes(result.IsTruncated ?? ''))
      throw failed('invalid_response', 'unreadable listing');
    return result;
  }

  async *walk(ctx: Context, signal: AbortSignal): AsyncGenerator<StorageItem[]> {
    const { prefix, bucket, origin } = this.config;
    const tokens = new Set<string>();
    let token: string | undefined;
    let files = 0;
    for (let page = 1; ; page++) {
      signal.throwIfAborted();
      if (page > MAX_PAGES) throw failed('configuration', 'too many objects');
      const result = await this.page(ctx, token, signal);
      ctx.progress(page);
      const items: StorageItem[] = [];
      for (const { Key, Size, StorageClass, LastModified } of result.Contents ?? []) {
        if (typeof Key !== 'string' || typeof Size !== 'string' || !/^\s*\d{1,16}\s*$/.test(Size)) throw failed('invalid_response', 'unreadable object');
        let key = unescape(Key);
        // S3 writes a space as + here, and a real + as %2B.
        if (result.EncodingType?.trim() === 'url') {
          try { key = decodeURIComponent(key.replaceAll('+', ' ')); } catch { continue; }
        }
        if (!key.startsWith(prefix)) throw failed('invalid_response', 'the listing left the folder');
        const path = key.slice(prefix.length);
        const size = Number(Size);
        if (!size || !path || path.endsWith('/') || encodeKey(key) === null || !isVideoFile(path)) continue;
        if (++files > MAX_FILES) throw failed('configuration', 'too many videos');
        const archived = ARCHIVED.has(StorageClass?.trim() ?? '');
        const created = Date.parse(LastModified ?? '');
        items.push({
          ref: createHash('sha256').update(bucket + '\n' + key).digest('hex').slice(0, 32),
          contentId: createHash('sha256').update(`${origin}/${bucket}/${key}`).digest('hex'),
          kind: 's3', name: path.split('/').at(-1)!, size, ready: !archived, state: archived ? 'archived' : 'ready',
          createdAt: Number.isNaN(created) ? null : new Date(created).toISOString(),
          files: [{ ref: '0', path, size }],
        });
      }
      if (items.length) yield items;
      if (result.IsTruncated === 'false') return;
      token = unescape(result.NextContinuationToken ?? '');
      if (!token || tokens.has(token)) throw failed('invalid_response', 'the listing stopped early');
      tokens.add(token);
    }
  }

  private async presign(path: string, method: 'GET' | 'HEAD') {
    const { prefix, bucketURL, region, credentials, linkSeconds } = this.config;
    const key = encodeKey(prefix + path);
    if (key === null) throw failed('link');
    const { url } = await new AwsV4Signer({
      method, url: `${bucketURL}/${key}?X-Amz-Expires=${linkSeconds}`, service: 's3', region, ...credentials, signQuery: true,
    }).sign();
    return url.href;
  }

  async link(path: string): Promise<StorageLink> {
    return { url: await this.presign(path, 'GET'), expiresInMs: this.config.linkSeconds * 1000 };
  }

  /** A signed HEAD needs the same permission as playing the file, and returns no video. */
  async probe(ctx: Context, path: string, signal: AbortSignal) {
    const res = await this.fetch(await this.presign(path, 'HEAD'), {
      method: 'HEAD', redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    }).catch(error => { throw isCancelled(signal) ? error : failed('unavailable'); });
    await res.body?.cancel().catch(() => {});
    if (res.status === 404) throw failed('link', 'the sample file can’t be opened', 404);
    if (!res.ok) throw this.rejected(ctx, res.status);
  }
}

export function createS3({ fetch: request = fetch }: { fetch?: Fetch } = {}): ExtensionDefinition {
  const buckets = new Map<string, Bucket>();
  const bucket = (ctx: Context) => {
    let found = buckets.get(ctx.instance);
    if (!found) buckets.set(ctx.instance, found = new Bucket(parseSettings(ctx.settings), request));
    return found;
  };
  return {
    integrations: {
      bucket: {
        configure(ctx) { buckets.set(ctx.instance, new Bucket(parseSettings(ctx.settings), request)); },
        dispose(instance) { buckets.delete(instance); },
        async test(ctx) {
          const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(25_000)]);
          let archived = false;
          for await (const items of bucket(ctx).walk(ctx, signal)) {
            const ready = items.find(item => item.ready);
            if (ready) {
              const { path } = ready.files![0]!;
              await bucket(ctx).probe(ctx, path, signal);
              await bucket(ctx).link(path);
              return;
            }
            archived = true;
          }
          throw failed('configuration', archived ? 'every video is archived' : 'no videos found');
        },
        storage: {
          list: ctx => bucket(ctx).walk(ctx, ctx.signal),
          link: (ctx, { path }) => bucket(ctx).link(path),
        },
      },
    },
  };
}

export default defineExtension(createS3());
