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
    if (alternative.type !== 6 || !Array.isArray(alternative.groups)) return;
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

export function coordinates(q: Pick<DiscoveryQuery, 'key'|'seasonLengths'|'dated'|'absolute'>): Pair[] {
  const [, , s, e] = q.key.split(':');
  const result: Pair[] = [[Number(s), Number(e)]];
  // -2 indexes date-only files without inventing an episode number.
  if (q.dated) result.push([-2,Number(q.dated.date.replaceAll('-',''))]);
  if (q.absolute) result.push([-1,q.absolute]);
  const lengths = q.seasonLengths;
  if (!lengths || s !== '1') return result;
  const absolute = Number(e);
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
export function inventoryParams(q: Pick<DiscoveryQuery, 'key'|'seasonLengths'|'dated'|'specials'|'absolute'>) {
  return { pairs: JSON.stringify(coordinates(q)), last: q.specials ? JSON.stringify(q.specials.last) : null };
}

// Only a full series title and a standalone episode number, with optional
// technical tags. Reject decimals, ranges, sequels, parts and ambiguous labels.
export function absoluteLabel(input: string) {
  const name = releaseText(input).trim().replace(/^\[[\w -]+\]\s*(?=\S)/, '').replace(/_/g, ' ');
  if (episodeMarker(input) || isPackLabel(name) ||
      /\b(?:ova|oad|specials?|movies?|film|recap|part|cour|trailer|teaser|preview)\b/i.test(name)) return;
  const tags = /^(?:\s*[[(][^\]()\[]+[\])]+|\s+-\s*(?=\d{3,4}p\b))*\s*(?:\b(?:\d{3,4}p|web|webrip|web-dl|bluray|bdrip|x26[45]|hevc)\b.*)?(?:\.(?:mkv|mp4|m4v|webm|avi|ts))?$/i;
  const dash = /^(.+?)\s+-\s+(\d{1,4})(?:v\d)?(?:\s+end)?(?![\w.]*\d)(.*)$/i.exec(name.replace(/(?<=\d)(?=\.(?:mkv|mp4|m4v|webm|avi|ts)$)/i, ' '));
  const spelled = /^(.+?)[\s.]+(?:-[\s.]+)?(?:e|ep|episode[\s.]?)(\d{1,4})(?:v\d)?(?![\w~-])(?!\s*[-~&+]\s*(?:ep?)?\d)(.*)$/i.exec(name);
  // "Apollo - 13 (1995)" and "Star Wars Episode 4 1977" are movies.
  if (/\b(?:19|20)\d\d\b/.test((dash ?? spelled)?.[3] ?? '') || /\bstar wars\b/i.test(name)) return;
  const hit = dash && tags.test(dash[3]!.replace(/^\s+(?=\.)/, '')) ? dash : spelled;
  if (!hit || !Number(hit[2]) || Number(hit[2]) >= 1900 || /\s-\s*\d/.test(hit[1]!) || /[\[(]\s*\d{1,3}\s*[\])]/.test(name) ||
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

export function episodeTitles(rows: {number:number; name:string}[]) {
  const names = new Map<string,number[]>();
  for (const row of rows) {
    const title = words(row.name);
    if (title) names.set(title,[...(names.get(title) ?? []),row.number]);
  }
  return names;
}

// A title can veto a number, never establish one. Prefer the longest known
// prefix so sequels such as "Fluctuations (2)" remain distinguishable.
export function matchesEpisode(q: Pick<DiscoveryQuery,'key'|'seasonLengths'|'episodeTitles'>, name: string) {
  const marker = episodeMarker(name);
  const [, , s, e] = q.key.split(':');
  if (!marker) {
    const absolute = q.seasonLengths && absoluteLabel(name);
    return !!absolute && s === '1' && absolute.episode === Number(e);
  }
  if (marker.episodes.length !== 1) return false;
  const spelled = episodeText(name);
  const tail = spelled.slice(marker.index).replace(
    /^(?:s(?:eason)?[ ._-]*\d+[ ._-]*e(?:p(?:isode)?)?[ ._-]*\d+(?:v\d)?|\d+x\d+)/i,'');
  if (/\b(?:e|ep|episode|s|season)[ ._-]*\d/i.test(tail)) return false;
  let label = spelled;
  if (q.episodeTitles) {
    const suffix = words(tail.slice(0,180)).split(' ');
    for (let n=suffix.length; n>0; n--) {
      const found = q.episodeTitles.get(suffix.slice(0,n).join(' '));
      if (found) {
        if (!found.includes(Number(e))) return false;
        // A number inside the episode's own title, as in "Fluctuations (2)", is not a second claim.
        label = label.slice(0, marker.end) + tail.replace(new RegExp(suffix.slice(0,n).join('[^\\p{L}\\p{N}]+') + '(?:\\s*[)\\]])?', 'iu'), '');
        break;
      }
    }
  }
  if (q.seasonLengths && /\b(?:ova|oad|specials?|recap|cour|part)\s*\d*\b|\d[.]\d+\b|[\[(]\s*\d{1,3}\s*[\])]/i.test(
      label.replace(/\b(?:[257]\.1|[hx]\.26[45])\b/ig,''))) return false;
  if (marker.season === Number(s)) return marker.episodes[0] === Number(e);
  return !!q.seasonLengths && s === '1' &&
    absoluteNumber(q.seasonLengths,marker.season,marker.episodes[0]!) === Number(e);
}

// The player looks up the last episode covered by its file. An empty next
// object explicitly ends the queue, including at the end of specials.
export function episodeOrder(episodes: readonly { number: number }[], season: number, seasons: Season[]) {
  const numbers = episodes.map(e => e.number).sort((a, b) => a - b);
  const following = season > 0
    ? seasons.filter(s => s.number > season && s.episodeCount > 0).sort((a, b) => a.number - b.number)[0]
    : undefined;
  return new Map(numbers.map((number, index) => {
    const episode = numbers[index + 1];
    return [number, episode !== undefined ? { episode } : following ? { season: following.number } : {}];
  }));
}
