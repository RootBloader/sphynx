import type { Candidate, PlayKey, Source } from '../contracts.ts';
import type { ExtensionHost } from './host.ts';

const object = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const strings = (v: unknown) => Array.isArray(v) ? new Set(v.filter((s): s is string => typeof s === 'string')) : undefined;

/** Keep only what the answer names, in its order. Invented or repeated IDs are ignored. */
function pick<T>(rows: readonly T[], id: (row: T) => string, wanted: Set<string>) {
  const known = new Map(rows.map(row => [id(row), row]));
  return [...wanted].flatMap(key => known.get(key) ?? []);
}

/** Files already in the library are never filtered out. */
export async function filterResults(host: ExtensionHost, key: PlayKey, title: string, found: Candidate[], signal: AbortSignal) {
  if (!host.hasHook('discovery.results') || !found.some(m => !m.libraryFileId)) return found;
  const owned = found.filter(m => m.libraryFileId);
  const releases = found.filter(m => !m.libraryFileId);
  const { releases: kept } = await host.hook('discovery.results', {
    key, title, releases: releases.map(m => ({ releaseId: m.releaseId, name: m.name, height: m.height, sizeBytes: m.sizeBytes ?? null })),
  }, (payload, answer) => {
    const wanted = object(answer) ? strings(answer.releaseIds) : undefined;
    return wanted && { ...payload, releases: pick(payload.releases, r => r.releaseId, wanted) };
  }, signal);
  return [...owned, ...pick(releases, m => m.releaseId, new Set(kept.map(r => r.releaseId)))];
}

/** Versions in the library stay first and can be reordered, but not hidden. */
export async function orderSources(host: ExtensionHost, key: PlayKey, sources: Source[], signal: AbortSignal) {
  if (sources.length < 2 || !host.hasHook('sources.order')) return sources;
  const { sources: kept } = await host.hook('sources.order', {
    key, sources: sources.map(s => ({ id: s.id, name: s.name, height: s.height, hdr: s.hdr, codec: s.codec, sizeBytes: s.sizeBytes, ready: s.libraryFileId != null })),
  }, (payload, answer) => {
    const wanted = object(answer) ? strings(answer.ids) : undefined;
    return wanted && { ...payload, sources: pick(payload.sources, s => s.id, wanted) };
  }, signal);
  const ordered = pick(sources, s => s.id, new Set(kept.map(s => s.id)));
  const missing = sources.filter(s => s.libraryFileId != null && !ordered.includes(s));
  return [...ordered.filter(s => s.libraryFileId != null), ...missing, ...ordered.filter(s => s.libraryFileId == null)];
}

/** A suggestion only. The caller still has to find the title and episode on TMDB. */
export async function identifyFile(host: ExtensionHost, file: { path: string; name: string; sizeBytes: number | null }, signal: AbortSignal) {
  if (!host.hasHook('library.identify')) return null;
  let hint: { title: string; year?: number; season?: number; episode?: number } | null = null;
  const whole = (v: unknown, max: number): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= max;
  await host.hook('library.identify', file, (payload, answer) => {
    // The first useful answer wins.
    if (hint || !object(answer)) return payload;
    const { title, year, season, episode } = answer;
    if (typeof title !== 'string' || !title.trim() || title.length > 150 || (season === undefined) !== (episode === undefined) ||
        (year !== undefined && !whole(year, 2200)) || (season !== undefined && (!whole(season, 9999) || !whole(episode, 99_999)))) return payload;
    hint = { title: title.trim(), ...(year !== undefined && { year: year as number }), ...(season !== undefined && { season: season as number, episode: episode as number }) };
    return payload;
  }, signal);
  return hint as { title: string; year?: number; season?: number; episode?: number } | null;
}

export async function enrichTitle(host: ExtensionHost, title: { key: string; title: string; year: number | null; overview: string | null }, signal?: AbortSignal) {
  if (!host.hasHook('metadata.title')) return title;
  return host.hook('metadata.title', title, (payload, answer) =>
    object(answer) && typeof answer.overview === 'string' && answer.overview.length <= 5000 ? { ...payload, overview: answer.overview } : payload, signal);
}
