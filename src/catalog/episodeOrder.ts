import type { DiscoveryQuery, Season } from '../contracts.ts';
import { episodeMarker, episodeText, isPackLabel, releaseText } from '../media/fileInfo.ts';

interface Group {
  order: number;
  episodes: { order: number; id: number; season_number: number; episode_number: number }[];
}
export interface EpisodeGroup { id: string; type: number; groups: Group[] }

// Only splits a single continuous TMDB season that an alternative order confirms.
// Guessing an offset from dates or file names could play the wrong episode.
export function verifiedLengths(ids: number[], alternatives: EpisodeGroup[]): number[] | undefined {
  if (!alternatives.length || ids.some(id => !Number.isSafeInteger(id) || id <= 0) ||
      new Set(ids).size !== ids.length) return;
  let accepted: number[] | undefined;
  for (const alternative of alternatives) {
    if (![1, 6].includes(alternative.type) || !Array.isArray(alternative.groups)) return;
    const groups = alternative.groups.slice().sort((a,b) => a.order-b.order);
    const lengths: number[] = [];
    let absolute = 0;
    for (const group of groups) {
      if (!Array.isArray(group.episodes)) return;
      if (group.order === 0 && group.episodes.every(e => e.season_number === 0)) continue;
      if (group.order !== lengths.length + 1 || !group.episodes.length) return;
      const episodes = group.episodes.slice().sort((a,b) => a.order-b.order);
      for (const [i, e] of episodes.entries()) {
        if (e.order !== i || e.season_number !== 1 || e.episode_number !== absolute + 1 ||
            e.id !== ids[absolute]) return;
        absolute++;
      }
      lengths.push(episodes.length);
    }
    if (lengths.length < 2 || absolute !== ids.length ||
        (accepted && JSON.stringify(accepted) !== JSON.stringify(lengths))) return;
    accepted = lengths;
  }
  return accepted;
}

/**
 * The number a file without a season ("Frieren - 05") would carry for this episode.
 *
 * Only known when the show has a single season, or when TMDB itself keeps counting across
 * seasons as it does for One Piece. Adding up season sizes is a guess: a recap or a special
 * that one side counts and the other doesn't moves every later episode.
 */
export function plainNumber(seasons: readonly Season[], season: number, number: number, first: number | undefined): number | undefined {
  const regular = seasons.filter(s => s.number > 0 && s.episodeCount > 0).sort((a, b) => a.number - b.number);
  const index = regular.findIndex(s => s.number === season);
  if (index < 0 || regular.some((s, i) => s.number !== i + 1)) return;
  if (regular.length === 1) return number;
  const before = regular.slice(0, index).reduce((sum, s) => sum + s.episodeCount, 0);
  return index > 0 && first === before + 1 && number > before ? number : undefined;
}

/**
 * TMDB lists some double broadcasts as two entries and names the second one "duplicate".
 * Files count broadcasts, so these entries shift every later number. The matching air date
 * keeps an episode that is really called "Duplicate".
 */
export function placeholderNumbers(rows: readonly { number: number; name: string; airDate?: string | null }[]): number[] {
  const sorted = rows.toSorted((a, b) => a.number - b.number);
  return sorted.filter((row, i) => i && /^duplicate$/i.test(row.name.trim()) && row.airDate && row.airDate === sorted[i - 1]!.airDate)
    .map(row => row.number);
}

/** The same rule in SQL, for a row of `episodes` called `e`. */
export const isPlaceholder = `(lower(trim(e.name)) IS 'duplicate' AND e.air_date IS NOT NULL AND e.air_date IS (
  SELECT d.air_date FROM episodes d WHERE d.title_id=e.title_id AND d.season_number=e.season_number
    AND d.episode_number<e.episode_number ORDER BY d.episode_number DESC LIMIT 1))`;

/** The number a file carries for a TMDB episode. Undefined for a placeholder, which has no file. */
export function broadcastNumber(placeholders: readonly number[], episode: number): number | undefined {
  return placeholders.includes(episode) ? undefined : episode - placeholders.filter(n => n < episode).length;
}

/** The TMDB episode a file's number stands for. Expects the placeholders in order. */
export function listedNumber(placeholders: readonly number[], broadcast: number): number {
  return placeholders.reduce((number, n) => n <= number ? number + 1 : number, broadcast);
}

/** Season sizes as files count them, without the placeholders in each. */
export function broadcastLengths(lengths: readonly number[], placeholders: readonly number[]): number[] {
  let end = 0;
  return lengths.map(length => {
    const start = end;
    end += length;
    return length - placeholders.filter(n => n > start && n <= end).length;
  });
}

/** The episode number to look for in a file name. No file is numbered -1. */
export function fileNumber(q: Pick<DiscoveryQuery, 'key'|'placeholders'>): number {
  const episode = Number(q.key.split(':')[3]);
  return q.placeholders?.length ? broadcastNumber(q.placeholders, episode) ?? -1 : episode;
}

type Pair = [number, number];
// A token can be seasonal (S2E13) or hybrid (S2E37). Reject collisions
// even when one interpretation happens to match the requested episode.
export function absoluteNumber(lengths: number[], season: number, episode: number) {
  if (!Number.isSafeInteger(episode) || episode < 1) return;
  if (season === 1) return episode <= lengths.reduce((a,b) => a+b,0) ? episode : undefined;
  const count = lengths[season-1];
  if (!count) return;
  const offset = lengths.slice(0,season-1).reduce((a,b) => a+b,0);
  const local = episode <= count;
  const hybrid = episode > offset && episode <= offset + count;
  if (local !== hybrid) return local ? offset + episode : episode;
}

export function coordinates(q: Pick<DiscoveryQuery, 'key'|'seasonLengths'|'dated'|'absolute'|'placeholders'>): Pair[] {
  const s = q.key.split(':')[2]!;
  const result: Pair[] = [[Number(s), fileNumber(q)]];
  // -2 indexes date-only files without inventing an episode number.
  if (q.dated) result.push([-2,Number(q.dated.date.replaceAll('-',''))]);
  if (q.absolute) result.push([-1,q.absolute]);
  const lengths = q.seasonLengths;
  if (!lengths || s !== '1') return result;
  const absolute = fileNumber(q);
  // -1 is only a storage inventory marker for explicit absolute filenames.
  result.push([-1,absolute]);
  let offset = 0;
  for (const [i,count] of lengths.entries()) {
    if (absolute <= offset+count) {
      if (i) for (const n of [absolute-offset,absolute]) {
        if (absoluteNumber(lengths,i+1,n) === absolute) result.push([i+1,n]);
      }
      break;
    }
    offset += count;
  }
  return result;
}

// Files in a cached release that could hold the requested episode. A special can be filed
// under another number, so offer all of them and let its name decide.
export const inventoryMatch = `((f.season,f.episode) IN
  (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(:pairs))
  OR (:last IS NOT NULL AND (f.season IN (0,-3)
    OR f.episode>(SELECT value FROM json_each(:last) WHERE key=CAST(f.season AS TEXT)))))`;
export function inventoryParams(q: Pick<DiscoveryQuery, 'key'|'seasonLengths'|'dated'|'specials'|'absolute'|'placeholders'>) {
  return { pairs: JSON.stringify(coordinates(q)), last: q.specials ? JSON.stringify(q.specials.last) : null };
}

// Only a full series title and a standalone episode number, with optional
// technical tags. Reject decimals, ranges, sequels, parts and ambiguous labels.
export function absoluteLabel(input: string) {
  // Some indexes replace every dot, so an extension can follow a space.
  const name = releaseText(input).trim().replace(/^\[[\w -]+\]\s*(?=\S)/, '').replace(/_/g, ' ')
    .replace(/ (mkv|mp4|m4v|webm|avi)$/i, '.$1');
  if (episodeMarker(input) || isPackLabel(name) ||
      /\b(?:ova|oad|specials?|movies?|film|recap|part|cour|trailer|teaser|preview)\b/i.test(name)) return;
  const tags = /^(?:\s*[[(][^\]()\[]+[\])]+|\s+-\s*(?=\d{3,4}p\b))*\s*(?:\b(?:\d{3,4}p|web|webrip|web-dl|bluray|bdrip|x26[45]|hevc)\b.*)?(?:\.(?:mkv|mp4|m4v|webm|avi|ts))?$/i;
  const dash = /^(.+?)\s+-\s+(\d{1,4})(?:v\d)?(?:\s+end)?(?![\w.]*\d)(.*)$/i.exec(name.replace(/(?<=\d)(?=\.(?:mkv|mp4|m4v|webm|avi|ts)$)/i, ' '));
  const spelled = /^(.+?)[\s.]+(?:-[\s.]+)?(?:e|ep|episode[\s.]?)(\d{1,4})(?:v\d)?(?![\w~-])(?!\s*[-~&+]\s*(?:ep?)?\d)(.*)$/i.exec(name);
  // "Apollo - 13 (1995)" and "Star Wars Episode 4 1977" are movies.
  if (/\b(?:19|20)\d\d\b/.test((dash ?? spelled)?.[3] ?? '') || /\bstar wars\b/i.test(name)) return;
  const hit = dash && tags.test(dash[3]!.replace(/^\s+(?=\.)/, '')) ? dash : spelled;
  if (!hit || !Number(hit[2]) || Number(hit[2]) >= 1900 || /\s-\s*\d/.test(hit[1]!) || /[\[(]\s*\d{1,3}\s*[\])]/.test(name) ||
      // A number after the release tags belongs to the release, as in "Harbor (2003) BrRip 1080p - 1046".
      hit === dash && /\b(?:\d{3,4}p|b[dr]rip)\b/i.test(hit[1]!) ||
      /\b(?:e|ep|episode)[\s.]*\d/i.test(hit[1]! + ' ' + hit[3]!)) return;
  // "Digimon Adventure (2020) - 14" names its premiere.
  const title = hit[1]!.replaceAll('.', ' ').trim(), year = /^(.+?)\s+\(?((?:19|20)\d\d)\)?$/.exec(title);
  return { title, episode: Number(hit[2]), ...(year && { name: year[1]!, year: Number(year[2]) }) };
}

export function seasonLabel(lengths: number[], absolute: number) {
  for (const [i,count] of lengths.entries()) {
    if (absolute > 0 && absolute <= count) return 'S'+(i+1)+' E'+absolute;
    absolute -= count;
  }
}

function words(text: string) {
  return text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
}

// Releases join two titles with "and" where TMDB has a dash.
const titleWords = (text: string) => words(text).split(' ').filter(word => word !== 'and');

export function episodeTitles(rows: {number:number; name:string}[]) {
  const names = new Map<string,number[]>();
  for (const row of rows) {
    const title = titleWords(row.name).join(' ');
    if (title) names.set(title,[...(names.get(title) ?? []),row.number]);
  }
  return names;
}

// "DDP5.1", "AAC2.0" and "H.264" hold a decimal that isn't an episode number.
const technicalDecimals = /\b(?:[257]\.1|[hx]\.26[45])\b|(?<=\b(?:aac|ddpa?|dd\+?|e?-?ac-?3|dts(?:[ ._-]?(?:hd|x|es))?(?:[ ._-]?(?:ma|hra?))?|(?:hd)?ma|true-?hd|flac|opus|l?pcm)[ ._-]?)[1-9]\.[0-4](?:\.[24])?(?!\d)/ig;

// A title can veto a number, never establish one. Prefer the longest known
// prefix so sequels such as "Fluctuations (2)" remain distinguishable.
export function matchesEpisode(q: Pick<DiscoveryQuery,'key'|'seasonLengths'|'episodeTitles'|'placeholders'>, name: string) {
  const marker = episodeMarker(name);
  const [, , s, e] = q.key.split(':'), wanted = fileNumber(q);
  if (!marker) {
    const absolute = q.seasonLengths && absoluteLabel(name);
    return !!absolute && s === '1' && absolute.episode === wanted;
  }
  if (marker.episodes.length !== 1) return false;
  const spelled = episodeText(name);
  const tail = spelled.slice(marker.index).replace(
    /^(?:s(?:eason)?[ ._-]*\d+[ ._-]*e(?:p(?:isode)?)?[ ._-]*\d+(?:v\d)?|\d+x\d+)/i,'');
  if (/\b(?:e|ep|episode|s|season)[ ._-]*\d/i.test(tail)) return false;
  let label = spelled;
  if (q.episodeTitles) {
    const suffix = titleWords(tail.slice(0,180));
    for (let n=suffix.length; n>0; n--) {
      const found = q.episodeTitles.get(suffix.slice(0,n).join(' '));
      if (found) {
        if (!found.includes(Number(e))) return false;
        // A number inside the episode's own title, as in "Fluctuations (2)", is not a second claim.
        label = label.slice(0, marker.end) + tail.replace(new RegExp(suffix.slice(0,n).join('[^\\p{L}\\p{N}]+(?:and[^\\p{L}\\p{N}]+)?') + '(?:\\s*[)\\]])?', 'iu'), '');
        break;
      }
    }
  }
  if (q.seasonLengths) {
    // "Farewell Special" can be what TMDB calls this very episode, in a translation of its own.
    const own = new Set([...q.episodeTitles ?? []].flatMap(([title, numbers]) => numbers.includes(Number(e)) ? title.split(' ') : []));
    if (/\b(?:ova|oad|specials?|recap|cour|part(?![- ]time))\s*\d*\b|\d[.]\d+\b|[\[(]\s*\d{1,3}\s*[\])]/i.test(
        label.replace(technicalDecimals,'').replace(/\b(?:special|recap)\b(?!\s*\d)/ig, word => own.has(word.toLowerCase()) ? '' : word))) return false;
  }
  if (marker.season === Number(s)) return marker.episodes[0] === wanted;
  return !!q.seasonLengths && s === '1' &&
    absoluteNumber(q.seasonLengths,marker.season,marker.episodes[0]!) === wanted;
}

// The player looks up the last episode covered by its file. An empty next
// object explicitly ends the queue, including at the end of specials.
export function episodeOrder(episodes: readonly { number: number; name: string; airDate?: string | null }[], season: number, seasons: Season[]) {
  const numbers = episodes.map(e => e.number).sort((a, b) => a - b), placeholders = placeholderNumbers(episodes);
  const following = season > 0
    ? seasons.filter(s => s.number > season && s.episodeCount > 0).sort((a, b) => a.number - b.number)[0]
    : undefined;
  return new Map(numbers.map(number => {
    const episode = numbers.find(n => n > number && !placeholders.includes(n));
    return [number, episode !== undefined ? { episode } : following ? { season: following.number } : {}];
  }));
}
