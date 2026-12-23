import { ApiError, notFound } from '../../api/errors.ts';
import { Coalescer, TtlCache } from '../../utils/coalesce.ts';
import { extensionOf } from '../../media/fileInfo.ts';

export interface ResolvedPlayback {
  /** Short-lived HTTPS bearer URL. Never log or persist it. */
  url: string;
  /** When the client should stop trusting the link and resolve again. */
  expiresAt: number;
  mediaKey: string | null;
  file: {
    id: number;
    name: string;
    sizeBytes: number | null;
    mimeType: string | null;
    container: string | null;
  };
}

type PlaybackLink = Pick<ResolvedPlayback, 'url' | 'expiresAt'>;

export interface PlaybackProvider {
  // Authorize the server-assigned ID on every lookup, including cache hits.
  // Identity must change on replacement, permission changes or credential rotation.
  lookup(
    connectionId: string,
    fileId: number,
    clientIp?: string,
  ): {
    identity: string;
    singleUse?: boolean;
    mediaKey: string | null;
    name: string;
    sizeBytes: number | null;
    mimeType: string | null;
    issue(): Promise<PlaybackLink>;
  } | null;
}

export class PlaybackResolver {
  private readonly coalescer = new Coalescer<string, PlaybackLink>();
  private readonly recent: TtlCache<string, PlaybackLink>;
  private readonly provider: PlaybackProvider;
  private readonly now: () => number;

  constructor(provider: PlaybackProvider, now: () => number = Date.now) {
    this.provider = provider;
    this.now = now;
    this.recent = new TtlCache(500, now);
  }

  async resolveLibraryFile(
    connectionId: string,
    fileId: number,
    opts: { clientIp?: string | undefined; refresh?: boolean | undefined },
  ): Promise<ResolvedPlayback> {
    const lookup = () => this.provider.lookup(connectionId, fileId, opts.clientIp);
    const file = lookup();
    if (!file) throw notFound('This file');
    const cacheKey = connectionId + ':' + JSON.stringify([fileId, file.identity]);
    if (opts.refresh) this.recent.delete(cacheKey);
    const issue = async () => {
      const issued = await file.issue();
      if (lookup()?.identity !== file.identity) throw notFound('This file');
      const url = URL.parse(issued.url);
      const remaining = issued.expiresAt - this.now();
      if (
        !url ||
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        !Number.isSafeInteger(issued.expiresAt) ||
        remaining <= 0
      )
        throw new ApiError('INVALID_PLAYBACK_LINK');
      // Preserve signed bytes. Decoding escaped paths or reordering query parameters can invalidate signatures.
      const value = { url: issued.url, expiresAt: issued.expiresAt };
      const reusable = Math.min(20 * 60000, remaining - 30000);
      if (!file.singleUse && reusable > 0) this.recent.set(cacheKey, value, reusable);
      return value;
    };
    const link = file.singleUse
      ? await issue()
      : (this.recent.get(cacheKey) ?? (await this.coalescer.run(cacheKey, issue)));
    return {
      url: link.url,
      expiresAt: link.expiresAt,
      mediaKey: file.mediaKey,
      file: {
        id: fileId,
        name: file.name,
        sizeBytes: file.sizeBytes,
        mimeType: file.mimeType,
        container: extensionOf(file.name),
      },
    };
  }
}
