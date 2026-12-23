/**
 * Reads technical hints out of a release or file name. These are claims made by a
 * name, not verified properties of the stream: the API labels them as name hints, and
 * the player reports what it actually found once the file is open.
 */

const VIDEO_EXTENSIONS = new Set([
  'mkv', 'mp4', 'm4v', 'mov', 'avi', 'ts', 'm2ts', 'mts', 'webm', 'wmv', 'mpg', 'mpeg', 'flv', 'ogv',
  '3gp', '3g2', 'vob', 'asf', 'rm', 'rmvb',
]);

// Preserve UTF-16 offsets: episodeMarker.index is used to slice the original title.
export function releaseText(name: string): string {
  return name.replace(/[٠-٩۰-۹]/g, c => String(c.charCodeAt(0) & 15))
    .replace(/[！-～]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[\u2010-\u2015\u2212]/g, '-').replace(/[\u00a0\u3000]/g, ' ');
}

// A title may include a question mark or an @ sign. Never let a link, query string
// or credential become searchable metadata or supply playback hints.
export function unsafeMediaLabel(text: string): boolean {
  return /https?:|magnet:|[a-z][a-z0-9+.-]{0,31}:(?:\/\/|\?)|[?&][\w-]+=|api[_-]?key=|\b(?:access[_-]?token|token|key|sig|signature|auth|pass(?:word)?)=/i.test(text);
}

export function isPackLabel(name: string): boolean {
  const text = releaseText(name).replace(/[._]/g, ' ');
  return /\b(?:complete (?:series|seasons?)|(?:series|seasons?) pack|(?:s|seasons?|staffel|saison|temporada|stagione|seizoen|sezon)\s*\d{1,4}(?=ep?\b|\b))/i.test(text)
    || /(?:сезон|시즌|الموسم)\s*\d{1,4}\b|第\s*\d+\s*[季期]/iu.test(text);
}

// Discovery labels can be release names without an extension. Reject explicit
// non-video suffixes here; real provider files must pass the allowlist below.
export function nonVideoName(name: string): boolean {
  const base = releaseText(name).trim();
  return /\.(?:zipx?|rar|7z|r\d{2,3}|z\d{2}|(?<!\b[hx]\.)\d{3}|tar|gz|tgz|xz|bz2|cab|par2?|iso|img|dmg|cue|mds|nrg|torrent|nzb|part|crdownload|tmp|url|lnk|exe|msi|apk|bat|cmd|sh|js|html?|xml|json|pdf|txt|log|nfo|sfv|md5|srt|ass|ssa|sub|idx|vtt|sup|smi|ttml|scc|jpe?g|png|gif|webp|avif|bmp|mp3|aac|ac3|eac3|dts|flac|m4a|mka|ogg|opus|wav|wma|m3u8?|mpd|pls|strm)$/i.test(base);
}

// "S02E09 Extra Large" is an episode title. "S02E09 Extra 720p" is not.
const supplement = /\b(?:trailer|featurette|extras|(?!(?<=\bs\d{1,3} ?e\d{1,4} )extra (?!web|hdtv|hevc|dvdrip|bluray|mkv|avi)[a-z]{3})extra|bonus)\b/i;
const titleEnd = /\b(?:s\d{1,4}(?=\b|e\d)|seasons? ?\d|\d{1,2}x\d{2}|(?:19|20)\d{2}\b|complete\b)/i;

// "Trailer Town Band S01E01", "Extras 2005" and "The Bonus Army 2006" are titles. Before
// the first episode, season or year, a supplement word counts only where the title ends
// ("Movie Trailer 2019"). A name without any of those is judged whole.
export function isSupplement(name: string): boolean {
  // TMDB lists trailers and featurettes as specials, so an explicit S00E01 is never a stray extra.
  if (isNumberedSpecial(name)) return nonVideoName(name);
  return nonVideoName(name) || releaseText(name).split(/[\\/]/).some(part => {
    const text = part.replace(/[^\p{L}\p{N}]+/gu, ' ');
    const end = text.search(titleEnd);
    return end <= 0 ? supplement.test(text) : supplement.test(text.slice(end)) ||
      /\bfeaturette\b|(?:\btrailer|\S (?:extras?|bonus))(?: \d)? $/i.test(text.slice(0, end));
  });
}

export function isNumberedSpecial(name: string): boolean {
  return /(?:^|[^a-z0-9])(?:s(?:eason)?[ ._-]*0{1,4}[ ._-]*e(?:p(?:isode)?)?[ ._-]*\d|0{1,2}x\d{2})/i.test(releaseText(name).split(/[\\/]/).at(-1)!);
}

export function extensionOf(name: string): string | null {
  const match = /\.([a-z0-9]{2,5})$/i.exec(name);
  return match ? match[1]!.toLowerCase() : null;
}

export function isVideoFile(name: string, mimeType?: string | null): boolean {
  const mime = mimeType?.split(';')[0]?.trim().toLowerCase() ?? '';
  if (/^(?:audio|image|text)\//.test(mime) ||
      /^application\/(?:.*(?:zip|rar|tar|compressed|iso9660|bittorrent|subtitle|subrip|mpegurl)|pdf|json|xml|dash\+xml)$/i.test(mime)) return false;
  const ext = extensionOf(releaseText(name).trim());
  if (ext && VIDEO_EXTENSIONS.has(ext)) return true;
  // A generic video/* claim cannot turn an archive into a movie.
  return (!ext || ext === 'bin') && !nonVideoName(name) &&
    /^video\/(mp4|x-matroska|webm|quicktime|mpeg|mp2t|x-msvideo|x-ms-wmv|x-flv|ogg|3gpp2?)$/.test(mime);
}

export function playableVideo(file: {
  name: string; short_name?: string | null; mimetype?: string | null; size?: number | null; infected?: boolean | null;
}): boolean {
  if (!file || typeof file.name !== 'string' || !file.name.trim() || file.name.length > 4096 || file.infected ||
      /[\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(file.name) ||
      (file.short_name != null && typeof file.short_name !== 'string') ||
      (file.mimetype != null && typeof file.mimetype !== 'string') ||
      (file.size != null && !(file.size > 0))) return false;
  const base = file.name.split(/[\\/]/).at(-1)!;
  return isVideoFile(file.name, file.mimetype) && !isSampleFile(base) && !isSupplement(base)
    && (!file.short_name || (!isSupplement(file.short_name) && !isSampleFile(file.short_name)));
}

export function isSampleFile(name: string, sizeBytes?: number | null): boolean {
  const base = releaseText(name).split(/[\\/]/).pop() ?? name;
  return /(^|[\W_])sample([\W_]|$)/i.test(base) && (sizeBytes == null || sizeBytes < 500 * 1024 * 1024);
}

export interface NameHints {
  resolution: '2160p' | '1440p' | '1080p' | '720p' | '576p' | '480p' | null;
  hdr: Array<'DV' | 'HDR10+' | 'HDR10' | 'HDR' | 'HLG'>;
  videoCodec: 'hevc' | 'h264' | 'av1' | 'vc1' | 'mpeg2' | null;
  audio: string[];
  source: 'remux' | 'bluray' | 'web-dl' | 'webrip' | 'web' | 'hdtv' | 'dvd' | null;
  container: string | null;
  season: number | null;
  episodes: number[];
  year: number | null;
}

// Reject ambiguous quality lists. Generic HD, file size and codec cannot
// distinguish a 720p release from 1080p.
const heights = [
  ['2160p', /\b(?:2160\s*p|3840\s*[x×]\s*2160)\b/i],
  ['1440p', /\b(?:1440\s*p|2560\s*[x×]\s*1440)\b/i],
  ['1080p', /\b(?:1080\s*[pi]|1920\s*[x×]\s*1080)\b/i],
  ['720p', /\b(?:720\s*p|1280\s*[x×]\s*720)\b/i],
  ['576p', /\b(?:576\s*p|720\s*[x×]\s*576)\b/i],
  ['480p', /\b(?:480\s*p|(?:720|640)\s*[x×]\s*480)\b/i],
] as const;

export function explicitResolution(text: string): NameHints['resolution'] {
  const label = releaseText(text).replace(/[._]/g, ' ');
  const found = new Set<NameHints['resolution']>();
  for (const [height, pattern] of heights) if (pattern.test(label)) found.add(height);
  // "UHD" and "4K" can name the disc or master ("1080p UHD BluRay", "4K Remaster
  // 720p"), so as a height they yield to any pixel count.
  if (!found.size && /\b(?:4k|uhd)\b/i.test(label)) found.add('2160p');
  if (/\b(?:fhd|full[ -]?hd)\b/i.test(label)) found.add('1080p');
  return found.size === 1 ? [...found][0]! : null;
}

export function parseNameHints(name: string): NameHints {
  const base = releaseText(name).split(/[\\/]/).pop() ?? name;
  const s = ` ${base.replace(/[._]/g, ' ')} `;
  const has = (re: RegExp) => re.test(s);

  const resolution = explicitResolution(s);

  const hdr: NameHints['hdr'] = [];
  if (has(/\b(dv|dovi|dolby ?vision)\b/i)) hdr.push('DV');
  if (has(/\bhdr10(\+|plus)/i)) hdr.push('HDR10+');
  else if (has(/\bhdr10\b/i)) hdr.push('HDR10');
  else if (has(/\bhdr\b/i)) hdr.push('HDR');
  if (has(/\bhlg\b/i)) hdr.push('HLG');

  let videoCodec: NameHints['videoCodec'] = null;
  if (has(/\b(x265|h ?265|hevc)\b/i)) videoCodec = 'hevc';
  else if (has(/\b(x264|h ?264|avc)\b/i)) videoCodec = 'h264';
  else if (has(/\bav1\b/i)) videoCodec = 'av1';
  else if (has(/\bvc-?1\b/i)) videoCodec = 'vc1';
  else if (has(/\bmpeg-?2\b/i)) videoCodec = 'mpeg2';

  const audio: string[] = [];
  if (has(/\btrue[ -]?hd(?=\b|[257])/i)) audio.push('truehd');
  if (has(/\batmos\b/i)) audio.push('atmos');
  if (has(/\bdts[ -]?x\b/i)) audio.push('dts-x');
  else if(has(/\bdts[ -]?hd[ -]?ma(?=\b|[257])/i)) audio.push('dts-hd-ma');
  else if (has(/\bdts[ -]?hd\b/i)) audio.push('dts-hd');
  else if (has(/\bdts\b/i)) audio.push('dts');
  if (has(/\b(ddp|dd\+|e-?ac-?3)/i)) audio.push('eac3');
  else if (has(/\b(dd|ac-?3)( ?[257] ?[01])?\b/i)) audio.push('ac3');
  if (has(/\baac(?=\b|[257]\s*[01]\b)/i)) audio.push('aac');
  if (has(/\bflac\b/i)) audio.push('flac');

  let source: NameHints['source'] = null;
  if (has(/\bremux\b/i)) source = 'remux';
  else if (has(/\b(blu[ -]?ray|bdrip|brrip)\b/i)) source = 'bluray';
  else if (has(/\bweb[ -]?dl\b/i)) source = 'web-dl';
  else if (has(/\bweb[ -]?rip\b/i)) source = 'webrip';
  else if (has(/\bhdtv\b/i)) source = 'hdtv';
  else if (has(/\bdvd(rip)?\b/i)) source = 'dvd';
  // File names often use "1080p WEB H264". Require a preceding
  // technical tag so a title like "Madame Web" cannot qualify by itself.
  else if (resolution && /\bweb\b/i.test(s) &&
    explicitResolution(s.slice(0, s.search(/\bweb\b/i))) === resolution) source = 'web';

  const marker = episodeMarker(s);
  const seasonOnly = /\b(?:s|season ?)(\d{1,4})\b/i.exec(s);
  const season = marker?.season ?? (seasonOnly ? Number(seasonOnly[1]) : null);
  const episodes = marker?.episodes ?? [];

  let year: number | null = null;
  const beforeEpisode = s.slice(0, marker?.index ?? s.length);
  const years = [...beforeEpisode.matchAll(/[\s(\[-]((?:19|20)\d{2})(?=$|[\s)\]-])/g)].map((m) => Number(m[1]));
  const plausible = years.filter((y) => y >= 1900 && y <= new Date().getUTCFullYear() + 1);
  if (plausible.length > 0) year = plausible[plausible.length - 1]!;

  return { resolution, hdr, videoCodec, audio, source, container: extensionOf(base), season, episodes, year };
}

// Explicit pairs only. Keep the season and episode captures in the same order.
const episodePatterns = [
  // A version ("E12v2") is not part of the number. "DD5.1x264" is an audio layout and a codec,
  // and "AC3 2.0x2" is two audio tracks.
  /\b(?:s(?:eason)?\s*(\d{1,4})[ -]*e(?:p(?:isode)?)?\s*(\d{1,5})(?:v\d)?|(\d{1,2})x(?!(?<=(?<!\d)\d [01]x)(?:26[45]|\d)\b)(\d{1,4}))(?=\b|e\d)/i,
  /\btemporada\s*(\d{1,4})[\s-]*(?:epis[oó]dio|cap[ií]tulo)\s*(\d{1,5})\b/i,
  /\bsaison\s*(\d{1,4})[\s-]*[ée]pisode\s*(\d{1,5})\b/i,
  /\bstaffel\s*(\d{1,4})[\s-]*(?:folge|episode)\s*(\d{1,5})\b/i,
  /\bstagione\s*(\d{1,4})[\s-]*(?:episodio|puntata)\s*(\d{1,5})\b/i,
  /\bseizoen\s*(\d{1,4})[\s-]*aflevering\s*(\d{1,5})\b/i,
  /\bsezon\s*(\d{1,4})[\s-]*(?:odcinek|bölüm)\s*(\d{1,5})\b/i,
  /(?<![\p{L}\d])сезон\s*(\d{1,4})[\s-]*серия\s*(\d{1,5})\b/iu,
  /\b(\d{1,4})\s*сезон[\s-]+(\d{1,5})\s*серия(?![\p{L}\d])/iu,
  /第\s*(\d{1,4})\s*[季期][\s-]*第?\s*(\d{1,5})\s*[集話话]/u,
  /시즌\s*(\d{1,4})[\s-]+(?:제\s*)?(\d{1,5})\s*화/u,
  /الموسم\s*(\d{1,4})[\s-]*الحلقة\s*(\d{1,5})\b/u,
];

// Anime groups write "S2 - 05" and "2nd Season - 05". Without a group or a video extension the
// same text can be a pack of several seasons ("Season 1 - 7 Complete").
const dashed = /\(?\b(?:(\d{1,2})(?:st|nd|rd|th)[ ._]+season|(?:s|season|series)[ ._]*(\d{1,2}))\)?[ ._]*-[ ._]+(\d{1,4})(?:v\d)?(?![\w~+-]|[ ._]*(?:[~+&]|-[ ._]*\d|complete\b|of\b|to\b))/i;
const plainTail = /^[ ._]*(?:$|[[(]|-|end\b|(?:\d{3,4}p|x26[45]|hevc|web|bluray|mkv|mp4|m4v|avi|ts|webm)\b)/i;

/**
 * Spell out "S2 - 05", "[Cap 205]", "Series 2 5of6" and "(S2) E05" the usual way. Every
 * replacement keeps its length, so an index still points at the same place in the name.
 */
export function episodeText(name: string): string {
  const text = releaseText(name);
  const put = (whole: string, season: string | number, episode: string, last?: string) => {
    const out = 'S' + Number(season) + 'E' + episode + (last ? '-E' + last : '');
    return out.length <= whole.length ? out.padEnd(whole.length) : whole;
  };
  const plain = text
    .replace(/^\[s(\d{1,2})[ ._]?e(\d{1,4})\](?=[ ._]*\S)/i, (whole, s: string, e: string) => put(whole, s, e))
    .replace(/\bs(\d{1,2})[ ._]*ep?[ ._]*\((\d{1,4})\)/i, (whole, s: string, e: string) => put(whole, s, e))
    .replace(/\(s(\d{1,2})\)[ ._-]*e(?:p[ ._]*)?(\d{1,4})\b/i, (whole, s: string, e: string) => ' ' + put(whole.slice(1), s, e));
  if (firstEpisodeToken(plain.replace(/[._]/g, ' '))) return plain;
  // Spanish releases number "Cap 205" as season 2, episode 05, with or without naming the season.
  const cap = /(?:\btemporada[ ._]*(\d{1,2})[ ._]*)?(?:\[[^\][]*\]+[ ._]*)*\[cap[ ._]*(\d{1,2})(\d\d)(?:_(\d{1,2})(\d\d))?\]/i.exec(plain);
  if (cap) {
    const [whole, named, season, episode, lastSeason, last] = cap;
    // "Temporada 2 Completa [Cap 201_213]" names a pack. Only a file can hold several episodes.
    if (last && !VIDEO_EXTENSIONS.has(extensionOf(plain.trim()) ?? '')) return plain;
    if (named && Number(named) !== Number(season) || lastSeason && lastSeason !== season) return plain;
    return plain.slice(0, cap.index) + put(whole, season!, episode!, last) + plain.slice(cap.index + whole.length);
  }
  const of = /\b(?:s|series|season)[ ._]*(\d{1,2})[ ._]+(?:(?:episode|ep|part)[ ._]*)?(\d{1,2})[ ._]?of[ ._]?(\d{1,2})\b/i.exec(plain);
  if (of && Number(of[2]) <= Number(of[3]))
    return plain.slice(0, of.index) + put(of[0], of[1]!, of[2]!) + plain.slice(of.index + of[0].length);
  const dash = dashed.exec(plain);
  if (!dash || !dash[1] && !/^\s*\[[^\]]+\][ ._]*\S/.test(plain) && !VIDEO_EXTENSIONS.has(extensionOf(plain.trim()) ?? '')) return plain;
  const end = dash.index + dash[0].length;
  // "S02 - 24 Hours" can be a title. "S02 - 04 Hours" can't.
  if (!plainTail.test(plain.slice(end)) && !/^0\d/.test(dash[3]!)) return plain;
  return plain.slice(0, dash.index) + put(dash[0], (dash[1] ?? dash[2])!, dash[3]!) + plain.slice(end);
}

function firstEpisodeToken(text: string) {
  let first: RegExpExecArray | null = null;
  for (const pattern of episodePatterns) {
    const found = pattern.exec(text);
    if (found && (!first || found.index < first.index)) first = found;
  }
  return first;
}

// Use only after a folder or a validated database mapping establishes the season.
export function numberedFile(name: string, season: number) {
  return releaseText(name).trim()
    .replace(/^(?:e(?:p(?:isode)?)?|[ée]pisode|epis[oó]dio|cap[ií]tulo|folge|puntata|aflevering|odcinek|bölüm|серия|الحلقة)[ ._-]*(?=\d)/iu, 'S' + season + 'E')
    .replace(/^第\s*(\d{1,5})\s*[集話话]/u, 'S' + season + 'E$1 ');
}

// A season pack without a specific episode is never a playable file. A range
// represents consecutive episodes, while repeated E tokens are explicit IDs.
export function episodeMarker(input: string) {
  const text = episodeText(input).replace(/[._]/g, ' ');
  const hit = firstEpisodeToken(text);
  if (!hit) return null;
  const season = Number(hit[1] ?? hit[3]);
  const first = Number(hit[2] ?? hit[4]);
  let rest = text.slice(hit.index + hit[0].length);
  const episodes = [first];
  let end = hit.index + hit[0].length;
  // Don't interpret a resolution, production year or codec as another episode.
  // A bare number needs a tight dash: "E02 - 24 Hours" is an episode title.
  const range = /^(?:\s*-\s*(?:s(\d{1,4})\s*)?e(\d{1,5})|-(\d{1,3}))\b/i.exec(rest);
  const chain = /^(?:-\d{2}){2,}(?![\d-])/.exec(rest)?.[0];
  const list = chain?.match(/\d+/g)!.map(Number);
  // "S01E13 - 7:00 P.M." is an episode named after its hour.
  if (/^\s*-\s*\d{1,2}[ -]\d\d [ap] ?m\b/i.test(rest)) { /* One episode. */ }
  else if (chain && list!.every((n, i) => n === first + i + 1)) {
    episodes.push(...list!);
    rest = rest.slice(chain.length);
    end += chain.length;
  } else if (range && (!range[1] || Number(range[1]) === season)) {
    const last = Number(range[2] ?? range[3]);
    if (last <= first || last - first >= 50) episodes.length = 0;
    else for (let n = first + 1; n <= last; n++) episodes.push(n);
    rest = rest.slice(range[0].length);
    end += range[0].length;
  } else {
    const more = rest.match(/^(?:\s*(?:[+&]\s*)?e\d{1,5})+\b/i)?.[0] ?? '';
    // "S01E04 E4" says the same thing twice.
    for (const match of more.matchAll(/e(\d+)/gi)) if (!episodes.includes(Number(match[1]))) episodes.push(Number(match[1]));
    end += more.length;
    rest = rest.slice(more.length);
  }
  // A second number makes the name ambiguous, but "4x4" and "9x7" are words.
  const other = firstEpisodeToken(rest);
  if (!first || other && !/^\d{1,2}x\d$/i.test(other[0]) || episodes.length > 50) episodes.length = 0;
  return { index: hit.index, end, season, episodes };
}
