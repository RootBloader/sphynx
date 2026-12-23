import { defineExtension, ExtensionError, HttpError, httpRequest, isVideoFile, type Context } from '@sphynx/extension-sdk';

interface Video { path: string; url: string; size?: number }

async function request(ctx: Context, method: 'GET' | 'HEAD') {
  const token = ctx.settings.token;
  try {
    return await httpRequest(fetch, String(ctx.settings.list), {
      method, signal: ctx.signal, timeoutMs: 15_000, maxBytes: 5_000_000, label: 'Video list',
      headers: { accept: 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    });
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    // The reason decides what people read and how soon Sphynx tries again.
    const reason = error.status === 401 || error.status === 403 ? 'auth' : error.status === 404 ? 'not_found'
      : error.status === 429 ? 'rate_limit' : 'unavailable';
    throw new ExtensionError(reason, error.message, { status: error.status, retryAfterMs: error.retryAfterMs });
  }
}

async function read(ctx: Context): Promise<Video[]> {
  const { text } = await request(ctx, 'GET');
  let videos: unknown;
  try { videos = JSON.parse(text); } catch { /* Handled below. */ }
  // Throw instead of returning a short list. Sphynx then keeps the last good copy.
  if (!Array.isArray(videos) || videos.some(v => typeof v?.path !== 'string' || URL.parse(v.url)?.protocol !== 'https:'))
    throw new ExtensionError('invalid_response', 'The list is not an array of videos with HTTPS addresses');
  return (videos as Video[]).filter(v => isVideoFile(v.path));
}

defineExtension({
  integrations: {
    list: {
      async test(ctx) { await read(ctx); },
      storage: {
        async *list(ctx) {
          yield (await read(ctx)).map(v => ({
            ref: v.path, kind: 'video', name: v.path.split('/').at(-1)!, size: v.size ?? null, ready: true,
            files: [{ ref: v.path, path: v.path, size: v.size ?? null }],
          }));
        },
        // One small request per check. Nothing is listed again until the answer changes.
        async revision(ctx) {
          const { headers } = await request(ctx, 'HEAD');
          // An empty answer means “can’t tell”, so Sphynx reads the list instead.
          return headers.get('etag') ?? headers.get('last-modified') ?? '';
        },
        // Addresses may expire, so read them when someone presses Play. Pass them on unchanged.
        async link(ctx, { item }) {
          const video = (await read(ctx)).find(v => v.path === item);
          if (!video) throw new ExtensionError('not_found', 'This video is no longer in the list');
          return { url: video.url, expiresInMs: 15 * 60_000 };
        },
      },
    },
  },
});
