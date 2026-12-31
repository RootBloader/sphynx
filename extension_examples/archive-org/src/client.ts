import { ExtensionError, HttpError, httpRequest, type Context, type Fetch } from '#sdk';
import { pickFile, type ArchiveFile, type Video } from './files.ts';
import { archiveId } from './text.ts';

const HOST = 'https://archive.org';
/** archive.org answers HTTP 400 to a query of 2,067 characters and accepts 2,007. */
const QUERY_LENGTH = 1900;

/** One search result. `week` counts views in the last seven days. */
export interface Found { identifier: string; title?: string | string[]; year?: string | number; date?: string; week?: number; downloads?: number; item_size?: number }

/** Sends one request. The caller has already waited for its turn. */
async function get(ctx: Context, request: Fetch, url: string, label: string, maxBytes: number): Promise<unknown> {
  let text: string;
  try {
    ({ text } = await httpRequest(request, url, { label, maxBytes, timeoutMs: 15_000, signal: ctx.signal, headers: { accept: 'application/json' } }));
  } catch (error) {
    if (ctx.signal.aborted) throw ctx.signal.reason;
    if (!(error instanceof HttpError)) throw new ExtensionError('unavailable', (error as Error).message);
    const { status, retryAfterMs, message } = error;
    if (status === 429) ctx.budget?.penalize(retryAfterMs ?? 60_000);
    throw new ExtensionError(status === 429 ? 'rate_limit' : status === 404 ? 'not_found' : status >= 500 ? 'unavailable' : 'request', message, { status, retryAfterMs });
  }
  try { return JSON.parse(text); } catch { throw new ExtensionError('invalid_response', `${label} sent something other than JSON`); }
}

/** Queries that ask for these items, each short enough for archive.org. */
export function idQueries(ids: string[]): { query: string; count: number }[] {
  const groups: string[][] = [[]];
  let length = 0;
  for (const id of ids) {
    // Each ID adds quotes and " OR ".
    const added = id.length + 6;
    if (length + added > QUERY_LENGTH) { groups.push([]); length = 0; }
    groups.at(-1)!.push(`"${id}"`);
    length += added;
  }
  return groups.filter(group => group.length).map(group => ({ query: `identifier:(${group.join(' OR ')})`, count: group.length }));
}

/** Search archive.org's films. Results come with the most downloaded first. */
export async function search(ctx: Context, request: Fetch, query: string, rows: number): Promise<Found[]> {
  const params = new URLSearchParams({ q: `mediatype:movies AND (${query})`, rows: String(rows), output: 'json' });
  for (const field of ['identifier', 'title', 'year', 'date', 'week', 'downloads', 'item_size']) params.append('fl[]', field);
  params.append('sort[]', 'downloads desc');
  const answer = await get(ctx, request, `${HOST}/advancedsearch.php?${params}`, 'archive.org search', 4_000_000) as { response?: { docs?: unknown } } | null;
  const docs = answer?.response?.docs;
  if (!Array.isArray(docs)) throw new ExtensionError('invalid_response', 'archive.org search sent no results list');
  return docs.filter((doc): doc is Found => archiveId(doc?.identifier));
}

/** The best video in an item, or null if nothing in it can be offered as one film. */
export async function video(ctx: Context, request: Fetch, id: string): Promise<Video | null> {
  const item = await get(ctx, request, `${HOST}/metadata/${id}`, 'archive.org item', 16_000_000).catch(error => {
    if (error instanceof ExtensionError && error.reason === 'not_found') return null;
    throw error;
  }) as { is_dark?: boolean; metadata?: Record<string, unknown>; files?: ArchiveFile[] } | null;
  // A missing item is an empty object. A dark one was taken down.
  if (!item?.metadata || item.is_dark || String(item.metadata['access-restricted-item']) === 'true' || !Array.isArray(item.files)) return null;
  return pickFile(item.files);
}

export const downloadLink = (id: string, file: string) =>
  `${HOST}/download/${id}/${file.split('/').map(encodeURIComponent).join('/')}`;
