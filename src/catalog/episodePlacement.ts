import type { Season } from '../contracts.ts';
import type { Database } from '../database/db.ts';
import { episodeMarker } from '../media/fileInfo.ts';
import { listedNumber, placeholderNumbers } from './episodeOrder.ts';
import { technical, words } from './specials.ts';

export interface EpisodeName { season: number; number: number; name: string; airDate?: string | null }
export interface Place { season: number; number: number }

export function knownEpisodes(db: Database, titleId: number): EpisodeName[] {
  return db.all<EpisodeName>(`SELECT season_number season,episode_number number,coalesce(name,'') name,air_date airDate FROM episodes
    WHERE title_id=:id AND season_number>0 ORDER BY season_number,episode_number`, { id: titleId });
}

const skipped = new WeakMap<readonly EpisodeName[], Map<number, number[]>>();
/** The TMDB number a file's own number stands for. */
function listed(episodes: readonly EpisodeName[], { season, number }: Place): Place {
  let seasons = skipped.get(episodes);
  if (!seasons) {
    skipped.set(episodes, seasons = new Map());
    for (const [season, rows] of Map.groupBy(episodes, e => e.season)) seasons.set(season, placeholderNumbers(rows));
  }
  return { season, number: listedNumber(seasons.get(season) ?? [], number) };
}

// These say nothing about which episode it is, or also occur as release tags.
const vague = /^(?:(?:episode|part|chapter|episodio|capitulo|folge|epizod|week|day|night|round|season|series)(?: \d+)*|[\d ]+|pilot|finale|(?:season|series) (?:finale|premiere)|premiere|final|extended|uncut|limited|complete|specials?|recap|reunion|english|french|german|italian|spanish|castellano|latino|japanese|korean|russian|polish|hindi|tamil|telugu|turkish|dutch|danish|swedish|norwegian|finnish|nordic|portuguese|chinese|mandarin|cantonese|arabic|hebrew|greek|czech|hungarian|ukrainian|thai|vietnamese|multi|dual)$/;

type Prepared = { place: Place; name: string; loose: string; base: string; parts: string[] }[];
const prepared = new WeakMap<readonly EpisodeName[], Prepared>();
// File names write "It's" as "It_s", so spaces can't be relied on.
const joined = (title: string) => title.replaceAll(' ', '');
// "Thomas' Party" and "The Milk Run" are "Thomas's Party" and "Milk Run" elsewhere.
const loosely = (list: string[]) => list.filter(w => !/^(?:the|an?|and)$/.test(w)).map(w => w.replace(/(?<=..)s+$/, '')).join('');
const withoutPart = (list: string[]) => list.length > 1 && /^\d$/.test(list.at(-1)!) ? list.slice(0, -1) : list;
// Release tags that `technical` leaves out because a title could hold them too.
const trailing = /^(?:sd|hd|r|(?:19|20)\d\d|[\da-f]{8}|(?:bd|br|dvd|web|hd|tv)rip\d*p?|hd\d{3,4}p?|pl|ru|rus|ukr?|ita?|eng?|ger|deu|fre?|fra|esp?|spa|lat|cze?|hun?|tur?|swe|nor|dan|fin|nld|kor|hin)$/;

/** The words between the episode number and the release tags, when they could be a title. */
export function titleAfterNumber(name: string): string | undefined {
  const base = name.split(/[\\/]/).at(-1)!, marker = episodeMarker(base);
  if (!marker) return;
  // "(1080-A12)" and a final "[R]" are never part of a title.
  const label = words(base.slice(marker.end).replace(/[[(](?:2160|1080|720|576|480)\b.*$|(?:\s*\[[^\]]*\])+(?=\.\w{2,4}$|$)/, '')), end = label.findIndex(word => technical.test(word));
  const title = (end < 0 ? label : label.slice(0, end)).join(' ');
  return title.length < 4 || vague.test(title) ? undefined : title;
}

/**
 * The episodes whose complete titles follow the number in a file name, in order. Undefined
 * when the name has no title, or one TMDB doesn't list, such as a translation.
 *
 * Only a whole title counts, so "Home Again 1080p" is never the episode "Home". Several
 * titles in a row describe one file that holds those episodes, in the file's own order.
 *
 * The list is empty when the title belongs to another episode that this file can't stand
 * for, such as half of a double episode. `exact` leaves out titles that TMDB words differently.
 */
export function placesByTitle(name: string, episodes: readonly EpisodeName[], exact = false): Place[][] | undefined {
  const title = titleAfterNumber(name);
  if (!title) return;
  let known = prepared.get(episodes);
  if (!known) prepared.set(episodes, known = episodes.map(e => {
    const list = words(e.name), name = list.join(' '), parts = e.name.split('/').map(part => loosely(words(part)));
    return { place: { season: e.season, number: e.number }, name: vague.test(name) ? '' : joined(name),
      loose: loosely(list), base: loosely(withoutPart(list)), parts: parts.length > 1 ? parts : [] };
  }).filter(e => e.name.length > 1));
  const found: Place[][] = [];
  const read = (rest: string, span: Place[]) => {
    if (!rest) { found.push(span); return; }
    if (span.length < 4 && found.length < 10) for (const { place, name } of known)
      if (rest.startsWith(name) && (!span.length || place.season === span[0]!.season && !span.includes(place))) read(rest.slice(name.length), [...span, place]);
  };
  read(joined(title), []);
  // "Mom's Birthday Episode" is how some releases write "Mom's Birthday".
  if (!found.length && /\bepisode\b/.test(title)) read(joined(title.replace(/\bepisode\b/g, '')), []);
  if (found.length) {
    // One episode's whole title beats the same words read as two shorter ones.
    const fewest = Math.min(...found.map(span => span.length));
    return found.filter(span => span.length === fewest);
  }
  // Anything looser needs the claimed season's own titles to compare with. "Halloween II" is
  // only half of "Halloween" until the season that lists it is known.
  const marker = episodeMarker(name.split(/[\\/]/).at(-1)!)!;
  const claimed = listed(episodes, { season: marker.season, number: marker.episodes[0]! });
  if (!marker.episodes.length || !episodes.some(e => e.season === claimed.season)) return;
  let list = title.split(' ');
  // "024 - Off the Rails" repeats the number.
  if (/^\d{1,4}$/.test(list[0]!) && list.length > 1) read(joined((list = list.slice(1)).join(' ')), []);
  while (!found.length && list.length > 1 && trailing.test(list.at(-1)!)) read(joined((list = list.slice(0, -1)).join(' ')), []);
  return found.length ? found : exact ? undefined : placesByWording(list, known, claimed);
}

/** The same for a title that TMDB words a little differently. It places a file only within its own season. */
function placesByWording(list: string[], known: Prepared, claimed: Place): Place[][] | undefined {
  const loose = loosely(list), base = loosely(withoutPart(list));
  // "The Responsible - The DVD" loses its last word to the release tags.
  if (loose.length < 5 || vague.test(list.join(' ')) || /^(?:the|an?|and)$/.test(list.at(-1)!)) return;
  const own = (place: Place) => place.season === claimed.season && place.number === claimed.number;
  let same = known.filter(e => e.loose === loose);
  // TMDB can number the parts of a story when the file doesn't.
  if (!same.length && base === loose) same = known.filter(e => e.base === loose);
  if (same.length) return same.filter(e => e.place.season === claimed.season).map(e => [e.place]);
  // The other way round, the file holds one part of a single entry.
  const partly = known.filter(e => e.parts.includes(loose) || base !== loose && base.length > 4 && e.loose === base);
  return partly.length ? partly.filter(e => own(e.place)).map(e => [e.place]) : undefined;
}

/** Where a pack's own numbering puts an episode on TMDB, or null when that can't be known. */
export type Layout = (season: number, number: number) => Place | null;

/**
 * Compare a pack's seasons with TMDB's. Undefined when they agree.
 *
 * Some shows are split into seasons differently. American Dad's first 23 episodes are one
 * season on disc and two on TMDB, so every later season has another number. When a pack has
 * episodes its TMDB season lacks, its numbers are only translated if at least three season
 * ends fall on the same episode in both orders and none disagrees.
 *
 * `reordered` holds seasons whose titled files mostly carry another episode's number. The
 * rest of such a season can't be trusted either.
 */
export function packLayout(pack: ReadonlyMap<number, ReadonlySet<number>>, listed: readonly Season[], reordered?: ReadonlySet<number>): Layout | undefined {
  const seasons = listed.filter(s => s.number > 0 && s.episodeCount > 0).sort((a, b) => a.number - b.number);
  const count = new Map(seasons.map(s => [s.number, s.episodeCount]));
  const mine = [...pack].filter(([season, files]) => season > 0 && files.size).sort(([a], [b]) => a - b)
    .map(([number, files]) => ({ number, last: Math.max(...files), whole: files.size === Math.max(...files) }));
  if (!mine.some(s => s.last > (count.get(s.number) ?? 0)))
    return reordered?.size ? (season, number) => reordered.has(season) ? null : { season, number } : undefined;

  const consecutive = (numbers: number[]) => numbers.every((n, i) => n === i + 1);
  if (mine.every(s => s.whole) && consecutive(mine.map(s => s.number)) && consecutive(seasons.map(s => s.number))) {
    let total = 0;
    const ends = new Set(seasons.map(s => total += s.episodeCount));
    let offset = 0;
    const starts = mine.map(s => { const start = offset; offset += s.last; return start; });
    // The last season of a pack can still be running.
    const agreeing = [...starts.slice(1), offset].filter(end => ends.has(end)).length;
    if (starts.slice(1).every(start => ends.has(start)) && offset <= total && agreeing >= 3)
      return (season, number) => {
        const index = mine.findIndex(s => s.number === season);
        if (index < 0 || number > mine[index]!.last) return null;
        let left = starts[index]! + number;
        for (const s of seasons) {
          if (left <= s.episodeCount) return { season: s.number, number: left };
          left -= s.episodeCount;
        }
        return null;
      };
  }
  // A double-length episode counted as two makes one season longer without moving the others.
  // TMDB can also be behind on the newest season.
  const sameSize = mine.filter(s => s.last === count.get(s.number)).length;
  const aligned = mine.length === 1 || sameSize * 2 >= mine.length;
  const newest = seasons.at(-1)?.number;
  return (season, number) => {
    const last = mine.find(s => s.number === season)?.last ?? 0;
    const extra = last - (count.get(season) ?? 0);
    return aligned && !reordered?.has(season) && (extra <= 2 || season === newest) ? { season, number } : null;
  };
}

/**
 * Where a file belongs, given the consecutive episodes its name claims. A complete episode
 * title outranks the number, because releases often follow another order than TMDB.
 */
export function placeEpisodes(name: string, season: number, numbers: readonly number[], episodes: readonly EpisodeName[], layout?: Layout): Place[] | null {
  const claimed = numbers.map(number => listed(episodes, { season, number }));
  const titled = placesByTitle(name, episodes);
  if (titled) {
    const own = titled.find(([first]) => first!.season === season && first!.number === claimed[0]?.number);
    if (own) return own.length > numbers.length ? own : claimed;
    // The same title twice in one show proves neither.
    return titled.length === 1 ? titled[0]! : null;
  }
  if (!layout) return claimed;
  const places = numbers.map(number => layout(season, number));
  const [first] = places;
  return first && places.every((p, i) => p?.season === first.season && p.number === first.number + i) ? places.map(p => listed(episodes, p!)) : null;
}

/** Whether a file has exactly this episode's title, and either its number or, when `moved`, another one. */
export function titledAs(name: string, place: Place, episodes: readonly EpisodeName[], moved = true): boolean {
  const marker = episodeMarker(name.split(/[\\/]/).at(-1)!);
  if (marker?.episodes.length !== 1) return false;
  const claimed = listed(episodes, { season: marker.season, number: marker.episodes[0]! });
  const titled = placesByTitle(name, episodes, true), first = titled?.length === 1 ? titled[0]![0]! : undefined;
  return first?.season === place.season && first.number === place.number &&
    (claimed.season !== place.season || claimed.number !== place.number) === moved;
}

/** Seasons of a pack in which titles contradict the numbers more often than they confirm them. */
export function reorderedSeasons(names: readonly string[], episodes: readonly EpisodeName[]): Set<number> {
  // A pack can list one file under two names. Count its episode once.
  const score = new Map<number, { moved: Set<number>; kept: Set<number> }>();
  for (const name of names) {
    const marker = episodeMarker(name.split(/[\\/]/).at(-1)!), titled = marker?.episodes.length && placesByTitle(name, episodes);
    if (!titled) continue;
    const season = score.get(marker.season) ?? { moved: new Set(), kept: new Set() };
    score.set(marker.season, season);
    const own = listed(episodes, { season: marker.season, number: marker.episodes[0]! });
    if (titled.some(([first]) => first!.season === own.season && first!.number === own.number)) season.kept.add(own.number);
    else season.moved.add(own.number);
  }
  return new Set([...score].filter(([, s]) => s.moved.size > 1 && s.moved.size > s.kept.size).map(([season]) => season));
}
