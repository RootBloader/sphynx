import { absoluteLabel, coordinates, fileNumber, matchesEpisode } from '../catalog/episodeOrder.ts';
import type { Candidate, DiscoveryQuery, ProviderResult } from '../contracts.ts';
import { episodeMarker, isPackLabel, isSampleFile, isSupplement, nonVideoName, parseNameHints, releaseText, unsafeMediaLabel } from '../media/fileInfo.ts';
import { findSpecial } from '../catalog/specials.ts';

import { canonicalTitle, datedLabel } from './identity.ts';
export { canonicalTitle, normalize } from './identity.ts';

// A leading site address or group name is decoration. Never strip arbitrary words,
// country tags or years that may distinguish two editions of a show.
// `episode` says the caller already cut this text off at an episode or season marker.
export function withoutPrefix(text: string, year: number | null, episode = /\bs\d|\bseasons?\b|\s-\s\d/i.test(text)) {
  text = text.trim().replace(/^www?[. ]+[\w-]{2,48}[. ]+[a-z]{2,12}\s*-\s*/i, '');
  // An episode number shows that a name follows, so the group is safe to drop without knowing the year.
  if (episode) text = text.replace(/^\[(?!(?:[A-Z]{2}|USA|REC)\])[a-z][\w-]{2,24}\]\s*(?=[\p{L}\p{N}])/iu, '');
  // An unknown group is otherwise only removable when the release identifies the
  // correct premiere year. Keep region variants and bracketed years intact.
  if (year && text.includes(String(year)))
    text = text.replace(/^\[(?!USA?\]|UK\]|AU\]|CA\]|FR\]|DE\])[a-z][\w-]{2,24}\]\s*/i, '');
  return text.replace(/^\s*\[\s*(?:www[. ]+)?[\w-]{2,48}[. ]+(?:com|net|org|to|tv|io|cm|me|pl|cc)\s*\]\s*/i, '');
}

export function seriesNames(q: DiscoveryQuery) {
  const names = [canonicalTitle(q.title), ...q.aliases ?? []];
  if (/['’ʼ]/.test(q.title)) names.push(canonicalTitle(q.title.replace(/['’ʼ]/g,' ')));
  return names.filter(Boolean).sort((a,b) => b.length-a.length);
}

/** Qualified IDs retain case. IDs without a namespace fold it. */
export function validReleaseId(input: string): string | null {
  if (/^[a-z][a-z0-9._-]{0,63}:[A-Za-z0-9._-]{1,128}$/.test(input)) return input;
  const id = input.trim().toLowerCase();
  return /^[0-9a-z]{8,64}$/.test(id) && !/^0+$/.test(id) ? id : null;
}

// "Open Season 2006" and "Open Season 2" are movies. Once a release starts with the
// movie's title, only the text after it can be a season or pack label.
function afterMovieTitle(q: DiscoveryQuery, label: string) {
  const text = canonicalTitle(withoutPrefix(label, q.year));
  for (const title of [canonicalTitle(q.title), canonicalTitle(q.title.replace(/['’ʼ]/g, ' ')), ...q.aliases ?? []])
    if (title && (text === title || text.startsWith(title + ' '))) return text.slice(title.length);
}

export function match(q: DiscoveryQuery, r: ProviderResult, provider: string): Candidate | null {
  if (typeof r.releaseId !== 'string' || typeof r.name !== 'string') return null;
  const releaseId = validReleaseId(r.releaseId);
  const name = r.name.trim();
  if (!releaseId || !name || name.length > 512) return null;
  const clean = releaseText(name);
  if (isSampleFile(clean, r.sizeBytes) ||
      (q.specials ? nonVideoName(clean) : isSupplement(clean)) || unsafeMediaLabel(clean)) return null;
  const hints = parseNameHints(name);
  if (provider !== 'library' && r.libraryFileId == null && q.includeUnknownSources === false &&
      q.key.startsWith('movie:') && !hints.source) return null;
  const [, , season] = q.key.split(':');
  if (q.specials) return isSpecial(q, r) ? candidate(q, r, releaseId, name, hints, provider, r.key ? 1 : 0.96) : null;
  const label = provider === 'library' && r.libraryFileId != null && !season ? r.libraryLabel ?? name : name;
  const tail = season == null ? afterMovieTitle(q, label) : undefined;
  if (!hints.episodes.length && isPackLabel(tail ?? clean)) return null;
  if (r.key && r.key !== q.key) return null;
  const dated = season && season !== '0' && q.dated && !q.seasonLengths && hints.season == null
    ? datedLabel(clean) : undefined;
  if (dated && dated.date !== q.dated?.date) return null;
  const absolute = (q.seasonLengths || q.absolute) && hints.season == null ? absoluteLabel(name) : undefined;
  if (absolute && !q.seasonLengths && absolute.episode !== q.absolute) return null;
  if (q.seasonLengths && !matchesEpisode(q,name)) return null;
  if (season == null) {
    if ((tail == null ? hints : parseNameHints(tail)).season != null) return null;
  } else if (hints.season != null) {
    // Without chapter boundaries a combined file is playable only at its first episode.
    const wanted = fileNumber(q);
    if (!q.seasonLengths && (hints.season !== +season || hints.episodes[0] !== wanted ||
        hints.episodes.some((n, i) => n !== wanted + i))) return null;
  } else if (!absolute && !dated && !r.key) return null;

  const marker = season == null ? null : episodeMarker(name);
  const text = canonicalTitle(withoutPrefix(dated?.title ?? absolute?.title ?? (marker ? name.slice(0, marker.index) : label), q.year, season != null));
  let title = canonicalTitle(q.title);
  if (season) {
    const names = seriesNames(q);
    if (dated && q.dated) names.push(canonicalTitle(q.dated.title));
    title = names.find(n => text === n || text.startsWith(n+' ')) ?? title;
    if (dated && text !== title) return null;
  }
  if (text !== title && !text.startsWith(title + ' ') && /['’ʼ]/.test(q.title))
    title = canonicalTitle(q.title.replace(/['’ʼ]/g, ' '));
  if (!season && text !== title && !text.startsWith(title + ' '))
    title = q.aliases?.find(n => text === n || text.startsWith(n + ' ')) ?? title;
  const suffix = text.slice(title.length).trim();
  const year = /^(19\d{2}|20\d{2})(?: |$)/.exec(suffix)?.[1];
  if (year && q.year && Number(year) !== q.year && (season || !q.premiereYears?.includes(Number(year)))) return null;
  if (!r.key || q.seasonLengths) {
    if (!title || !(text === title || text.startsWith(title + ' '))) return null;
    if ((marker || absolute) && suffix && !/^(?:19|20)\d{2}$/.test(suffix)) return null;
    // Reject sequels and other titles sharing a prefix before scoring quality.
    if (suffix && !/^(?:19\d{2}|20\d{2}|s\d{1,2} ?e\d+|\d+x\d+|\d{3,4}[pi]|4k|uhd|web|bluray|hdr|hevc|x26[45]|mkv|mp4|avi|mov|webm)\b/.test(suffix)) return null;
  }
  const confidence = r.key ? 1 : season != null || (year && q.year) ? 0.96 : 0.8;
  return candidate(q, r, releaseId, name, hints, provider, confidence);
}

/**
 * Match a file inside a release. One without a show's name, such as "1x01 Arrival.mkv", counts when the
 * release is `listed` as a pack of this season and the file has the episode's whole title.
 */
export function matchFile(q: DiscoveryQuery, r: ProviderResult, provider: string, listed: () => boolean): Candidate | null {
  return match(q, r, provider) ?? (episodeMarker(r.name)?.index === 0 && q.titled?.same(r.name) && listed()
    ? match(q, { ...r, name: q.title + ' ' + r.name }, provider) : null);
}

/** Releases such as "Show - 1071", grouped by that number. */
export function numberedReleases(rows: ProviderResult[], q: DiscoveryQuery) {
  const names = seriesNames(q);
  const groups = new Map<string, ProviderResult[]>();
  for (const row of rows) {
    const label = absoluteLabel(row.name);
    if (!label || !names.includes(canonicalTitle(withoutPrefix(label.name ?? label.title, null, true))) ||
        (label.year ? !!q.year && label.year !== q.year : q.numbered === 'year')) continue;
    const key = String(label.episode), group = groups.get(key) ?? [];
    if (group.length < 50) group.push(row);
    groups.set(key, group);
  }
  return groups;
}

// The release must name this show and, in whichever way it labels specials, this special.
function isSpecial(q: DiscoveryQuery, r: ProviderResult) {
  if (r.key) return r.key === q.key;
  const name = (r.libraryLabel ?? r.name).trim();
  const number = Number(q.key.split(':')[3]);
  const names = seriesNames(q);
  const marker = episodeMarker(name);
  const lead = (label: string) => canonicalTitle(withoutPrefix(label.slice(0, episodeMarker(label)?.index), q.year, true));
  let text = lead(name);
  const special = findSpecial(q.specials!, names, marker ? name : text);
  // Once the special's own name agrees, any bracketed group in front is safe to drop.
  if (special?.named) text = lead(name.replace(/^\s*\[[^\]]*\]\s*/, ''));
  const title = names.find(n => text === n || text.startsWith(n + ' '));
  if (!title || special?.number !== number) return false;
  if (!marker) return true;
  // Beyond the title there may be a year, the kind of special, or the special's own name.
  const suffix = text.slice(title.length).trim().replace(/\b(?:ova|oad|ona|specials?)\b/g, ' ').trim();
  const [year, rest] = [/\b(?:19|20)\d\d\b/.exec(suffix)?.[0], suffix.replace(/\b(?:19|20)\d\d\b/, '').trim()];
  if (rest && !(marker.season === 0 && special.named)) return false;
  // Specials can predate a relaunch, so the year may be the special's own.
  const aired = q.specials!.episodes.find(e => e.number === number)?.year;
  return !year || !q.year || Number(year) === q.year || Number(year) === aired || special.named && Math.abs(Number(year) - q.year) === 1;
}

function candidate(q: DiscoveryQuery, r: ProviderResult, releaseId: string, name: string,
                   hints: ReturnType<typeof parseNameHints>, provider: string, confidence: number): Candidate {
  return {
    releaseId, name, authorized: r.authorized === true, key: q.key, providers: [provider], confidence,
    ...(r.libraryFileId != null ? { libraryFileId: r.libraryFileId } : {}),
    ...(Number.isSafeInteger(r.sizeBytes) && r.sizeBytes! > 0 ? { sizeBytes: r.sizeBytes } : {}),
    height: hints.resolution ? parseInt(hints.resolution, 10) : null,
    hdr: hints.hdr.length > 0, codec: hints.videoCodec,
  };
}

function rank(a: Candidate, b: Candidate): number {
  return Number(b.authorized) - Number(a.authorized) ||
    Number(b.confidence >= 0.9) - Number(a.confidence >= 0.9) ||
    Number(b.libraryFileId != null) - Number(a.libraryFileId != null) ||
    b.confidence - a.confidence || (b.height ?? 0) - (a.height ?? 0) ||
    (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0) || a.releaseId.localeCompare(b.releaseId);
}

export function merge(matches: Candidate[]): Candidate[] {
  const unique = new Map<string, Candidate>();
  for (const item of matches.sort(rank)) {
    const best = unique.get(item.releaseId);
    // Never transfer authorization or library access across candidates.
    if (best) best.providers = [...new Set([...best.providers, ...item.providers])];
    else unique.set(item.releaseId, { ...item });
  }
  return [...unique.values()].slice(0, 100);
}

// A pack label can authorize inspecting a file list, never playing a file.
// Require an exact series prefix, a compatible year and an explicit pack marker.
export function packReleaseId(q: DiscoveryQuery, row: ProviderResult): string | null {
  if (typeof row.releaseId !== 'string' || typeof row.name !== 'string' ||
      !q.key.startsWith('episode:') || row.authorized !== true || row.libraryFileId != null ||
      (row.key && row.key !== q.key) || row.name.length > 512) return null;
  const releaseId = validReleaseId(row.releaseId);
  const text = withoutPrefix(releaseText(row.name).normalize('NFKC'), q.year, true).replace(/[._]/g, ' ')
    .replace(/\b(\d{1,3})(?:a|ª|º|°)\s+temporada\b/gi, 'Temporada $1').trim();
  if (!releaseId || unsafeMediaLabel(text) || /[\x00-\x1f]/.test(text) ||
      isSampleFile(text) || (q.specials ? nonVideoName(row.name) : isSupplement(row.name.replace(/\+\s*extras\b/gi, ''))) ||
      episodeMarker(text)) return null;
  const names = seriesNames(q);
  const season = Number(q.key.split(':')[2]);
  const markers = /(?:第\s*\d{1,4}\s*[季期]|(?<![\p{L}\d])(?:complete\s+(?:series|show|collection)|(?:series|season)\s+pack|specials?\b|(?:s|seasons?|saisons?|staffel|temporadas?|stagione|seizoen|sezon|сезон|시즌|الموسم)\s*\d{1,4}\b))/giu;
  for (const hit of text.matchAll(markers)) {
    const label = text.slice(0,hit.index).trim();
    const before = canonicalTitle(label);
    const prefix = before.replace(/ (?:complete(?: animated)? tv series|complete|all|collection)$/, '');
    // A parenthesized translation can justify inspecting the pack only.
    // The actual filename must still identify the series and exact episode.
    const translation = !/\b(?:19|20)\d\d\b/.test(label) &&
      /\(([^()]{6,150})\)\s*[-(]*$/.exec(label)?.[1];
    if (!names.some(title => {
      if (before === title || prefix === title || (translation && canonicalTitle(translation) === title)) return true;
      if (!q.year || !prefix.startsWith(title + ' ')) return false;
      const year = /^(\d{4})(?: \d{4})?$/.exec(prefix.slice(title.length + 1));
      return year && Number(year[1]) === q.year;
    })) continue;
    // Packs often hold specials without saying so. Their file list decides.
    if (season === 0) return releaseId;
    const suffix = text.slice(hit.index);
    if (/^(?:complete|series|season pack)/i.test(suffix)) return releaseId;
    if (/^special/i.test(suffix)) return null;
    const list = suffix.slice(suffix.search(/\d/)).match(/^\d{1,4}(?:\s*(?:,\s*&?|&|\+|-|to\b|through\b)\s*(?:s(?:eason)?\s*)?\d{1,4}\b)*/i)?.[0];
    if (!list) continue;
    for (const part of list.split(/[,&+]/)) {
      if (!part.trim()) continue;
      const [first, last = first] = part.match(/\d+/g)!.map(Number);
      if (coordinates(q).some(([s]) => first! <= s && s <= last!)) return releaseId;
    }
  }
  return null;
}
