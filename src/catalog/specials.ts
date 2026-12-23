import type { Database } from '../database/db.ts';
import { episodeMarker, releaseText } from '../media/fileInfo.ts';
import { canonicalTitle } from '../discovery/identity.ts';

/** TMDB's specials for one show. `last` holds the final episode of each loaded regular season. */
export interface Specials {
  episodes: { number: number; name: string; year?: number }[];
  last: Record<string, number>;
}

/** Inventory marker for a file in a series pack that has no usable episode number. */
export const UNNUMBERED = -3;

export function specialsFor(db: Database, titleId: number): Specials {
  const rows = db.all<{ number: number; name: string | null; air: string | null }>(
    'SELECT episode_number number,name,air_date air FROM episodes WHERE title_id=:id AND season_number=0 ORDER BY episode_number', { id: titleId });
  const last = db.all<{ season: number; episode: number }>(
    'SELECT season_number season,max(episode_number) episode FROM episodes WHERE title_id=:id AND season_number>0 GROUP BY season_number', { id: titleId });
  return {
    episodes: rows.map(r => ({ number: r.number, name: r.name ?? '', ...(r.air ? { year: Number(r.air.slice(0, 4)) } : {}) })),
    last: Object.fromEntries(last.map(r => [r.season, r.episode])),
  };
}

// The first of these ends an episode name. Words that also occur in names are left out.
export const technical = /^(?:\d{3,4}[pi]|\d{3,4}x\d{3,4}|4k|uhd|web|webrip|webdl|webmux|blu|bluray|bdrip|brrip|bdremux|bd|hdtv|pdtv|dvd|dvdrip|remux|hdr\d*|hevc|avc|av1|xvid|divx|[xh]26[45]|10bit|8bit|aac\d*|ac3|e?ac3|ddp?\d*|dts|flac|opus|multi|dual|v\d|repack\d*|proper|internal|remastered|uncensored|amzn|nf|dsnp|hmax|pmtp|atvp|pcok|hulu|cr|vostfr|truefrench|subbed|dubbed|mkv|mp4|avi|m4v|english|dub|subs?|jpn|jap|directors)$/;
// Alone these say what kind of file it is, not which special.
const filler = /^(?:specials?|sp|ova|oad|oav|ona|webisodes?|minisodes?|episodes?|ep|movie|part|\d+)$/;
const extra = /\b(?:trailers?|teasers?|featurettes?|sample|making of|commentary)\b/;
// Every season has one of these, so without a number they name nothing.
const common = /^(?:deleted scenes?|behind the scenes|outtakes|bloopers|gag reel|unaired pilot|original pilot|christmas special|season \d+.*)$/;
const small = new Set(['the', 'a', 'an', 'and', 'of', 'to', 'in', 'on', 'for', 'from', 'with']);
const digits: Record<string, string> = { ii: '2', iii: '3', iv: '4' };
const counts = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];

export function words(text: string) {
  const list = canonicalTitle(releaseText(text).replace(/[`´]/g, "'").replace(/[[\]]/g, ' ').replace(/\b(\p{L})\.(?=\p{L}\b)/gu, '$1').replace(/\.(?:mkv|mp4|m4v|avi|webm|mov|ts|wmv)$/i, ''))
    .split(' ').filter(Boolean).map(w => digits[w] ?? w.replace(/^0+(?=\d)/, ''));
  // "Part Two" and "(2)" name the same part.
  return list.map((w, i) => /^(?:part|pt)$/.test(list[i - 1] ?? '') && counts.includes(w) ? String(counts.indexOf(w) + 1) : w)
    .filter((w, i, all) => !(/^(?:part|pt)$/.test(w) && /^\d+$/.test(all[i + 1] ?? '')));
}

function withoutTitle(list: string[], titles: string[]) {
  for (const title of titles) {
    const prefix = words(title);
    if (prefix.length && prefix.length < list.length && prefix.every((w, i) => w === list[i])) return list.slice(prefix.length);
  }
  return list;
}

const isYear = (w: string) => /^(?:19|20)\d\d$/.test(w);
const numbers = (list: string[]) => list.filter(w => /^\d+$/.test(w)).sort().join();
// "Election Night 2000" belongs to "1996-2001 - Election Night (2000)".
const sameNumbers = (a: string[], b: string[]) => {
  if (numbers(a) === numbers(b)) return true;
  const years = [a.filter(isYear), b.filter(isYear)] as const;
  return years[0].length > 0 && years[0].every(w => b.lastIndexOf(w) === b.length - 1) &&
    numbers(a.filter(w => !isYear(w))) === numbers(b.filter(w => !isYear(w)));
};
const telling = (list: string[]) => list.filter(w => !small.has(w));
const generic = (list: string[]) => list.every(w => filler.test(w));

// "Simpson" and "Simpsons" are the same word. One letter in a short word is not a typo.
function close(a: string, b: string) {
  if (a === b || a.length > 3 && b === a + 's' || b.length > 3 && a === b + 's') return true;
  if (Math.min(a.length, b.length) < 5 || Math.abs(a.length - b.length) > 1 || /\d/.test(a + b)) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return a.slice(i + 1) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i) || a.slice(i) === b.slice(i + 1);
}

/** 1 is the same name and 0 a different one. Differing numbers mean different parts. */
function sameName(label: string[], name: string[]): number {
  if (label.join('') === name.join('')) return 1;
  // "Bridging the Rift, Part 4 - Musical Misfits" counts the series, not parts of the name.
  const [plain, counted] = /\d/.test(numbers(label)) ? [name, label] : [label, name];
  if (!numbers(plain) && numbers(counted)) {
    const index = counted.findIndex(w => /^\d+$/.test(w)), tail = counted.slice(index + 1);
    if (telling(tail).length >= 2 && !numbers(tail) && telling(tail).every(w => plain.some(x => close(w, x))))
      return 0.95 * sameName(counted.slice(0, index).concat(tail).filter(w => w !== 'episode'), plain);
  }
  if (!sameNumbers(label, name)) return 0;
  const a = telling(label), b = telling(name);
  const extraInLabel = a.filter(w => !b.some(x => close(w, x))), extraInName = b.filter(w => !a.some(x => close(w, x)));
  // "Film for Theaters" and "Film for Television" share most words but are two films.
  if (extraInLabel.length && extraInName.length) return 0;
  const shared = extraInLabel.length ? b : a;
  if (!shared.length) return 0;
  if (extraInLabel.length || extraInName.length) {
    // A series of specials goes before the name. Words after it describe another cut.
    const trailing = !close(a.at(-1)!, b.at(-1)!);
    if (trailing && (extraInLabel.length || a.length / b.length < 0.65)) return 0;
    if (shared.filter(w => !filler.test(w) && w !== 'christmas').length < 2) return 0;
  }
  return 0.9 * Math.min(a.length, b.length) / Math.max(a.length, b.length) + 0.05;
}

/** How much of two names agrees, for a file whose number already points at this special. */
function overlap(label: string[], name: string[]) {
  const a = telling(label).filter(w => !/^\d+$/.test(w)), b = telling(name).filter(w => !/^\d+$/.test(w));
  return a.length + b.length ? 2 * a.filter(w => b.some(x => close(w, x))).length / (a.length + b.length) : 0;
}

// A show can have hundreds of specials and a search a thousand results.
type Known = (Specials['episodes'][number] & { words: string[] })[];
const prepared = new WeakMap<Specials, Known>();
function prepare(specials: Specials, titles: string[]) {
  let known = prepared.get(specials);
  if (!known) prepared.set(specials, known = specials.episodes.map(e => ({ ...e, words: withoutTitle(words(e.name), titles) })));
  return known;
}

/**
 * Which special a file holds, or undefined when its name doesn't say. `named` is true when
 * the name settled it.
 *
 * Releases often follow TVDB's numbers, which differ from TMDB's, so a name in the file
 * decides and its number only breaks ties. A bare number is used when there is no name to
 * check it against. A file without any number must carry a special's whole name.
 */
export function findSpecial(specials: Specials, titles: string[], file: string): { number: number; named: boolean } | undefined {
  const base = file.split(/[\\/]/).at(-1)!;
  const marker = episodeMarker(base);
  const numbered = marker?.season === 0 && marker.episodes.length > 0;
  // "S03E00", or a number past the end of its season, is how some releases file a special.
  if (marker && !numbered && marker.episodes.length &&
      !(marker.episodes.length === 1 && marker.episodes[0]! > (specials.last[marker.season] ?? Infinity))) return;
  const text = marker ? base.slice(marker.end) : base;
  // "24 Redemption (2008) - S00E09" puts the name first.
  const lead = numbered ? words(base.slice(0, marker.index).replace(/^\s*\[[^\]]*\]/, '')).filter(w => !/^(?:19|20)\d\d$/.test(w)) : [];
  const before = withoutTitle(lead, titles);
  let label = words(text);
  if (!marker) {
    label = withoutTitle(label, titles);
    // "Show S02 Special White Christmas" and "Show 2005 Specials - Name".
    label = words(label.join(' ').replace(/^(?:(?:19|20)\d\d )?(?:s\d{1,2} |season \d{1,2} )?(?:(?:christmas )?specials? )?(?=.)/, ''));
  }
  const cut = (list: string[]) => {
    const end = list.findIndex(w => technical.test(w));
    return end < 0 ? list : list.slice(0, end);
  };
  label = cut(label);
  const variants: [string[], number][] = [[label, 1]];
  let year: number | undefined;
  const dated = label.findIndex((w, i) => i > 0 && /^(?:19|20)\d\d$/.test(w));
  if (dated > 0) {
    year = Number(label[dated]);
    variants.push([label.slice(0, dated), 1]);
    if (!marker && extra.test(label.slice(dated + 1).join(' '))) return;
  }
  // "Night at the Harbor - group.mkv".
  const group = numbered ? /^(.*\S)\s+-\s*[\w]+\.\w{3,4}$/.exec(text)?.[1] : undefined;
  if (group) variants.push([cut(words(group)), 0.9]);
  const aside = numbered ? text.search(/\S\s*\((?!\s*(?:part\s*)?\d+\s*\))/i) : -1;
  if (aside > 0) variants.push([cut(words(text.slice(0, aside + 1))), 0.9]);
  if (before.length < lead.length && generic(label)) variants.push([before, 1]);
  const cleaned = variants.flatMap(([list, weight]): [string[], number][] => {
    const named = withoutTitle(list, titles);
    const start = named.findIndex(w => !filler.test(w));
    return start > 0 ? [[named, weight], [named.slice(start), weight]] : [[named, weight]];
  }).filter(([list]) => list.length && !titles.some(title => words(title).join() === list.join()));
  const number = numbered ? marker!.episodes[0]! : undefined;
  const known = prepare(specials, titles);
  const own = known.find(e => e.number === number);

  if (cleaned.some(([list]) => !generic(list))) {
    let best = 0, hits: Known = [];
    for (const e of known) {
      if (!e.words.length || generic(e.words)) continue;
      const score = Math.max(...cleaned.map(([list, weight]) => weight * sameName(list, e.words)));
      if (score > best) { best = score; hits = [e]; }
      else if (score && score === best) hits.push(e);
    }
    if (best >= (numbered ? 0.3 : 1)) {
      if (hits.length > 1 && hits.some(e => e.number === number)) return { number: number!, named: true };
      if (hits.length > 1 && year) hits = hits.filter(e => e.year === year);
      const hit = hits.length === 1 ? hits[0]! : undefined;
      if (!hit) return;
      // Without a season number, the name has to be distinctive or the year has to agree.
      if (!numbered && (year && hit.year ? Math.abs(year - hit.year) > 1
        : !marker && (common.test(hit.words.join(' ')) || hit.words.length < 2 || hit.words.join('').length < 8))) return;
      return { number: hit.number, named: true };
    }
    // The file is named after something else, so its number follows another order.
    // TMDB's own "Episode 4" has nothing to compare.
    if (!own || !(generic(own.words) || cleaned.some(([list]) => overlap(list, own.words) >= 0.5))) return;
  }
  return number !== undefined && own ? { number, named: false } : undefined;
}

export const specialNumber = (specials: Specials, titles: string[], file: string) => findSpecial(specials, titles, file)?.number;
