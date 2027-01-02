import type { Source } from '../contracts.ts';

export interface VersionPreferences {
  automatic?: boolean;
  audioLanguage?: string;
  maxHeight?: number;
  preferHDR?: boolean;
  supportsHDR?: boolean;
}

// Use explicit audio labels only. A title, subtitle tag or country is not audio evidence.
const languages = new Map<string, string>();
for (const group of [
  'en eng english', 'es spa spanish', 'fr fra fre french', 'de deu ger german',
  'it ita italian', 'pt por portuguese', 'ja jpn japanese', 'ko kor korean',
  'zh zho chi chinese', 'hi hin hindi', 'ar ara arabic',
]) {
  const tags = group.split(' ');
  for (const tag of tags) languages.set(tag, tags[0]!);
}

function languageScore(name: string, preference?: string) {
  if (!preference) return 0;
  const primary = preference.toLowerCase().split('-')[0]!;
  const desired = languages.get(primary) ?? primary;
  const file = name.split(/[\\/]/).at(-1)!.toLowerCase();
  const labels = file.matchAll(/\baudio[ ._:=\-]+([a-z]{2,8}(?:[-_][a-z]{2,4})?(?:\s*[,/+&]\s*[a-z]{2,8}(?:[-_][a-z]{2,4})?)*)\b/g);
  let known = false;
  for (const label of labels) {
    for (const tag of label[1]!.split(/\s*[,/+&]\s*/)) {
      const code = tag.split(/[-_]/)[0]!;
      if ((languages.get(code) ?? code) === desired) return 2;
      if (languages.has(code)) known = true;
    }
  }
  return known ? 0 : 1;
}

// Rank a response copy. Catalog and discovery caches are shared by devices with
// different displays. Ordering must never register a file or change availability.
export function orderVersions<T extends { sources: Source[]; runtimeMinutes?: number | null }>(result: T, prefs: VersionPreferences): T {
  if (!result.sources.some(s => s.part)) return rank(result, prefs);
  // Any file with the whole episode comes before one with half of it, whatever the quality.
  // The later parts go last, so a player that gives up on one version never lands on the second half.
  const pick = (fits: (s: Source) => boolean) => rank({ ...result, sources: result.sources.filter(fits) }, prefs).sources;
  const first = [...pick(s => s.part === 1 && !!s.nextPart), ...pick(s => s.part === 1 && !s.nextPart)];
  const byId = new Map(result.sources.map(s => [s.id, s])), later: Source[] = [];
  for (const start of first) for (let s = byId.get(start.nextPart ?? ''); s; s = byId.get(s.nextPart ?? '')) later.push(s);
  const linked = new Set(result.sources.map(s => s.nextPart));
  return { ...result, sources: [...pick(s => !s.part), ...first, ...later, ...pick(s => s.part! > 1 && !linked.has(s.id))] };
}

function rank<T extends { sources: Source[]; runtimeMinutes?: number | null }>(result: T, prefs: VersionPreferences): T {
  if (!prefs.automatic) return result;
  const range = prefs.preferHDR ?? (prefs.supportsHDR === false ? false : undefined);
  const playable = result.sources.filter(s =>
    (s.availability === 'ready' && s.libraryFileId != null) ||
    (s.availability === 'instant' && s.libraryFileId == null));
  // The quality limit is a preference. With nothing at or below it, the closest tier
  // above comes first (the smallest known height; unknown heights only when no height
  // is known), the other versions follow in the usual order so the picker stays
  // complete, and the client tells the viewer.
  const limited = prefs.maxHeight === undefined ? playable
    : playable.filter(s => s.height != null && s.height <= prefs.maxHeight!);
  const closest = Math.min(...playable.flatMap(s => s.height == null ? [] : [s.height]));
  const inTier = (s: Source) => s.height == (Number.isFinite(closest) ? closest : null);
  const candidates = limited.length ? limited
    : [...playable.filter(inTier), ...playable.filter(s => !inTier(s))];
  const tierSize = limited.length ? limited.length : playable.filter(inTier).length;
  // On an HDR screen the bitrate decides between HDR formats, & Dolby Vision only settles close calls.
  const hdrScreen = prefs.supportsHDR !== false;
  const scored = candidates.map(source => {
    const format = ['DV', 'HDR10+', 'HDR10', 'HLG', 'HDR'].findIndex(f => source.formats?.includes(f));
    const lossless = source.audio?.some(a => ['truehd', 'dts-hd-ma', 'flac', 'dts-x'].includes(a));
    // A season bundle's byte count cannot estimate the bitrate of one episode.
    const single = (source.episodes?.length ?? 0) <= 1;
    const bitrate = single && source.sizeBytes && result.runtimeMinutes && result.runtimeMinutes > 0
      ? source.sizeBytes * 8 / (60 * result.runtimeMinutes) : 0;
    const score = [
      languageScore(source.name, prefs.audioLanguage), source.height ?? 0,
      Number(range === source.hdr), format >= 0 && !hdrScreen ? 5 - format : Number(source.hdr), bitrate,
      Number(source.edition === 'remux'), Number(!!lossless), Number(!!source.audio?.includes('atmos')),
      Number(source.availability === 'ready'), Number((source.episodes?.length ?? 0) <= 1), source.sizeBytes ?? 0,
    ];
    return { source, score };
  });
  const byScore = (a: { score: number[] }, b: { score: number[] }) => {
    for (const [i, value] of a.score.entries()) {
      const delta = b.score[i]! - value;
      if (delta) return delta;
    }
    return 0;
  };
  const sorted = [...scored.slice(0, tierSize).sort(byScore), ...scored.slice(tierSize).sort(byScore)].map(item => item.source);
  return { ...result, sources: hdrScreen ? preferCloseDolbyVision(sorted, prefs.audioLanguage) : sorted };
}

// Among HDR versions with the same language match and height, Dolby Vision goes first if its
// file is at least 80% as large as the leader's. They share a runtime, so size stands for bitrate.
function preferCloseDolbyVision(sorted: Source[], language?: string): Source[] {
  const size = (s: Source) => (s.episodes?.length ?? 0) <= 1 ? s.sizeBytes ?? 0 : 0;
  const alike = (a: Source, b: Source) => a.hdr && b.hdr && a.height === b.height
    && languageScore(a.name, language) === languageScore(b.name, language);
  const result: Source[] = [];
  for (let start = 0, end = 0; start < sorted.length; start = end) {
    const leader = sorted[start]!;
    for (end = start + 1; end < sorted.length && alike(leader, sorted[end]!);) end++;
    const group = sorted.slice(start, end);
    const close = group.findIndex(s => s.formats?.includes('DV') && size(s) >= size(leader) * 0.8);
    if (close > 0) group.unshift(...group.splice(close, 1));
    result.push(...group);
  }
  return result;
}
