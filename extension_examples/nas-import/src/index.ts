import { createHash, randomUUID } from 'node:crypto';
import {
  defineExtension, ExtensionError, httpRequest, isVideoFile,
  type AcquisitionStatus, type Context, type ExtensionDefinition, type Fetch, type Receipt,
} from '#sdk';

interface Entry { releaseId: string; key: string; name: string; sizeBytes: number; url: string }
interface Job { instance: string; abort: AbortController; status: AcquisitionStatus; done: Promise<void> }

function address(value: unknown) {
  const url = typeof value === 'string' && URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    throw new ExtensionError('configuration', 'Enter an HTTPS address without a login or query string.');
  return url;
}

async function catalog(request: Fetch, ctx: Context, signal = ctx.signal) {
  const source = address(ctx.settings.catalog);
  const { text } = await httpRequest(request, source.href, { label: 'Catalog', signal, timeoutMs: 15_000, maxBytes: 2_000_000 });
  const invalid = new ExtensionError('invalid_response', 'Check the catalog, file names, sizes and video addresses.');
  let rows: unknown;
  try { rows = JSON.parse(text); } catch { throw invalid; }
  if (!Array.isArray(rows) || rows.length > 5000) throw invalid;
  // A short catalog identity prevents a different catalog's "42" from importing this one's "42".
  const prefix = createHash('sha256').update(source.href).digest('hex').slice(0, 16) + '.';
  const entries = new Map<string, Entry>(), names = new Set<string>();
  for (const row of rows) {
    const url = typeof row?.url === 'string' && URL.parse(row.url, source);
    if (!url || url.protocol !== 'https:' || url.origin !== source.origin || url.username || url.password || url.hash ||
      typeof row.releaseId !== 'string' || !/^[a-zA-Z0-9._-]{1,100}$/.test(row.releaseId) ||
      typeof row.key !== 'string' || !/^(?:movie:\d+|episode:\d+:\d+:\d+)$/.test(row.key) ||
      typeof row.name !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{N} ._()'\[\]-]+$/u.test(row.name) ||
      Buffer.byteLength(row.name) > 255 || !isVideoFile(row.name) ||
      !Number.isSafeInteger(row.sizeBytes) || row.sizeBytes <= 0) throw invalid;
    const releaseId = prefix + row.releaseId, file = row.name.normalize().toLowerCase();
    if (entries.has(releaseId) || names.has(file)) throw invalid;
    names.add(file);
    entries.set(releaseId, { releaseId, key: row.key, name: row.name, sizeBytes: row.sizeBytes, url: url.href });
  }
  return entries;
}

function webdav(request: Fetch, { settings }: Context) {
  const root = address(settings.root);
  if (!root.pathname.endsWith('/')) root.pathname += '/';
  const { username, password } = settings;
  if (typeof username !== 'string' || !username || username.includes(':') || !password) throw new ExtensionError('configuration');
  const authorization = 'Basic ' + Buffer.from(username + ':' + password).toString('base64');
  const file = (name: string) => new URL(encodeURIComponent(name), root).href;
  async function send(method: string, name: string, signal: AbortSignal, headers: Record<string, string> = {}, body?: ReadableStream<Uint8Array>) {
    const res = await request(file(name), {
      method, headers: { ...headers, authorization }, redirect: 'error', signal,
      ...(body && { body, duplex: 'half' as const }),
    });
    await res.body?.cancel();
    if (method === 'HEAD' && res.status === 404) return null;
    if (!res.ok || res.status === 207 && method !== 'PROPFIND')
      throw new ExtensionError([401, 403].includes(res.status) ? 'auth' : 'unavailable', 'WebDAV refused ' + method);
    return res.headers;
  }
  return { file, send };
}

function jobId(receipt: Receipt) {
  if (!receipt.id || !/^[a-f0-9-]{36}$/.test(receipt.id)) throw new ExtensionError('request');
  return receipt.id;
}

async function copy(request: Fetch, ctx: Context, job: Job, releaseId: string, receipt: Receipt) {
  const signal = AbortSignal.any([job.abort.signal, AbortSignal.timeout(12 * 60 * 60_000)]);
  const dav = webdav(request, ctx), target = receipt.files?.[0];
  if (!target?.size || target.size > Number(ctx.settings.maxGiB ?? 20) * 2 ** 30) throw new ExtensionError('request');
  const existing = await dav.send('HEAD', target.path, signal);
  if (existing) {
    // A previous process may have completed the MOVE before reporting success.
    if (Number(existing.get('content-length')) !== target.size) throw new ExtensionError('request');
    return;
  }
  const entry = (await catalog(request, ctx, signal)).get(releaseId);
  if (entry?.name !== target.path || entry.sizeBytes !== target.size) throw new ExtensionError('request');
  const temp = 'sphynx-' + jobId(receipt) + '.part';
  const source = await request(entry.url, { redirect: 'error', headers: { 'accept-encoding': 'identity' }, signal });
  if (source.status !== 200 || !source.body || source.headers.has('content-encoding') ||
    (source.headers.has('content-length') && Number(source.headers.get('content-length')) !== entry.sizeBytes)) {
    await source.body?.cancel();
    throw new ExtensionError('invalid_response');
  }
  let bytes = 0;
  const stream = source.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > entry.sizeBytes) throw new ExtensionError('invalid_response');
      job.status = { state: 'transferring', progress: bytes / entry.sizeBytes };
      controller.enqueue(chunk);
    },
  }), { signal });
  try {
    await dav.send('PUT', temp, signal, { 'content-length': String(entry.sizeBytes) }, stream);
    signal.throwIfAborted();
    if (bytes !== entry.sizeBytes) throw new ExtensionError('invalid_response');
    job.status = { state: 'processing' };
    // Never expose a partial video or overwrite an existing file.
    await dav.send('MOVE', temp, signal, { destination: dav.file(entry.name), overwrite: 'F' });
  } catch (error) {
    await dav.send('DELETE', temp, AbortSignal.timeout(10_000)).catch(() => {});
    throw error;
  }
}

export function nasImport(request: Fetch = fetch): ExtensionDefinition {
  const jobs = new Map<string, Job>();
  function forgetLater(id: string, job: Job) {
    setTimeout(() => { if (jobs.get(id) === job) jobs.delete(id); }, 60 * 60_000).unref();
  }
  return { integrations: {
    catalog: {
      async test(ctx) { await catalog(request, ctx); },
      discovery: {
        async search(ctx, query) {
          const rows = await catalog(request, ctx);
          return [...rows.values()].filter(r => r.key === query.key).slice(0, query.limit)
            .map(({ releaseId, key, name, sizeBytes }) => ({ releaseId, key, name, sizeBytes }));
        },
      },
    },
    import: {
      async test(ctx) {
        await catalog(request, ctx);
        await webdav(request, ctx).send('PROPFIND', '', ctx.signal, { depth: '0' });
      },
      dispose(instance) {
        for (const [id, job] of jobs) if (job.instance === instance) {
          job.abort.abort();
          jobs.delete(id);
        }
      },
      acquisition: {
        async add(ctx, { releaseId, name, mode }) {
          if (mode !== 'import') throw new ExtensionError('request');
          const row = (await catalog(request, ctx)).get(releaseId);
          if (!row || (name && name !== row.name)) throw new ExtensionError('not_found');
          if (row.sizeBytes > Number(ctx.settings.maxGiB ?? 20) * 2 ** 30)
            throw new ExtensionError('request', 'The video exceeds the configured size limit.');
          if (await webdav(request, ctx).send('HEAD', row.name, ctx.signal))
            throw new ExtensionError('request', 'The destination already has a file with this name.');
          return { id: randomUUID(), name: row.name, files: [{ path: row.name, size: row.sizeBytes }] };
        },
        status(ctx, { releaseId, receipt }) {
          // Start after the server has saved the receipt. A restart can replay this same job.
          const id = ctx.instance + ':' + jobId(receipt);
          const running = jobs.get(id);
          if (running) return running.status;
          const job: Job = { instance: ctx.instance, status: { state: 'preparing' }, abort: new AbortController(), done: Promise.resolve() };
          jobs.set(id, job);
          job.done = copy(request, ctx, job, releaseId, receipt).then(
            () => { job.status = { state: 'ready', progress: 1 }; },
            () => { job.status = { state: job.abort.signal.aborted ? 'cancelled' : 'failed' }; },
          ).finally(() => forgetLater(id, job));
          return job.status;
        },
        async cancel(ctx, { receipt }) {
          const id = ctx.instance + ':' + jobId(receipt);
          if (!jobs.has(id)) {
            const file = receipt.files?.[0];
            if (file && await webdav(request, ctx).send('HEAD', file.path, ctx.signal)) throw new ExtensionError('request');
          }
          const job = jobs.get(id);
          if (!job) {
            // A status call queued just before cancellation must not start a transfer.
            const stopped: Job = { instance: ctx.instance, status: { state: 'cancelled' }, abort: new AbortController(), done: Promise.resolve() };
            jobs.set(id, stopped);
            forgetLater(id, stopped);
            return;
          }
          if (job.status.state === 'processing' || job.status.state === 'ready') throw new ExtensionError('request', 'The transfer already finished.');
          job.abort.abort();
          await job.done;
        },
      },
    },
  } };
}

export default defineExtension(nasImport());
