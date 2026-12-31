import { ApiError } from '../api/errors.ts';
import { absoluteNumber, absoluteLabel, broadcastLengths, episodeTitles, listedNumber, matchesEpisode, placeholderNumbers, plainNumber } from './episodeOrder.ts';
import { identifyFile } from '../extensions/hooks.ts';
import { schedule } from '../config/schedule.ts';
import type { AppContext } from '../app.ts';
import type { Candidate, DiscoveryQuery, PlayKey } from '../contracts.ts';
import { episodeMarker, episodeText, isNumberedSpecial, isPackLabel, isSampleFile, isSupplement, numberedFile, releaseText, unsafeMediaLabel } from '../media/fileInfo.ts';
import { knownEpisodes, packLayout, placeEpisodes, placesByTitle, reorderedSeasons, titleAfterNumber } from './episodePlacement.ts';
import { titleVariants } from './titleVariants.ts';
import { findSpecial, specialNumber, specialsFor, UNNUMBERED } from './specials.ts';
import { datedLabel } from '../discovery/identity.ts';
import { canonicalTitle, match, matchFile, withoutPrefix } from '../discovery/match.ts';
import { listedPack } from '../discovery/packFiles.ts';
import type { Row } from './tmdb.ts';
import { createHash } from 'node:crypto';

type FileRow = {
  id: number;
  groupId: number;
  path: string;
  name: string;
  parent: string;
  size: number | null;
  account: string;
  item: string;
  releaseId: string | null;
};
type Hint = { title: string; year?: number; season?: number; episode?: number; /** Set when one file holds several. */ episodes?: number[] };
const DAY = 86400000;
const extrasFolder = /^(?:samples?|deleted scenes|behind the scenes|outtakes)(?:\b|$)|^(?:extras?|trailers?|featurettes?|bonus(?: (?:features?|material|content|disc))?)(?: ?\d+)?$/i;

/** Whether a file sits in a release's own folder of extras. */
export function inExtrasFolder(path: string) {
  return releaseText(path).split(/[\\/]/).slice(0, -1).some(folder => extrasFolder.test(folder.replace(/[._]/g, ' ').trim()));
}

// Accept episode-only basenames only in an unambiguous season folder. Never
// infer order from file position, a bare number, or the outer pack's range.
function contextualName(name: string, parent: string, path: string): string | null {
  const folders = releaseText(path).split(/[\\/]/).slice(0, -1);
  // A full-width slash is part of a name, not a folder.
  const basename = episodeText(name.split(/[\\/]/).at(-1)!).replaceAll('/', ' ');
  // "S00E04" is exact wherever the release keeps it, including an extras folder.
  if (isNumberedSpecial(basename)) return basename;
  const seasons = new Set<number>();
  if (folders.some(isSpecialsFolder)) seasons.add(0);
  else for (const folder of [...folders, parent]) {
    const label = releaseText(folder).replace(/[._]/g, ' ')
      .replace(/\s+(?:480p|720p|1080[pi]|2160p|4k|uhd|web[- ]?dl|blu[- ]?ray)\b.*$/i, '').trim();
    const match = /^(?:s|season|saison|staffel|temporada|stagione|seizoen|sezon|сезон|시즌|الموسم)\s*(\d{1,4})$/iu.exec(label)
      ?? /^第\s*(\d{1,4})\s*[季期]$/u.exec(label);
    if (match) seasons.add(Number(match[1]));
    // "Name S02" is useful, "Name S01-S05" is not a season assignment.
    const named = /\b(?:s|season\s*)(?!(?:19|20)\d\d\b)(\d{1,4})(?:\s+complete)?$/i.exec(label);
    if (named && !isPackLabel(label.slice(0, named.index))) seasons.add(Number(named[1]));
    if (extrasFolder.test(label)) return null;
  }
  if (seasons.size > 1) return null;
  const [season] = seasons;
  if (season == null) return basename;
  const file = numberedFile(basename, season);
  const marker = episodeMarker(file);
  return marker?.season === season ? file : null;
}

// "Show/Season 4/Specials" holds specials, whichever season folder it sits in.
function isSpecialsFolder(folder: string) {
  return /^(?:(?:s00|season 0+|tv|christmas|holiday) )?(?:specials|special episodes)$|^(?:s|season )0+$/i
    .test(releaseText(folder).replace(/[._-]+/g, ' ').trim());
}

// Many packs name a special without numbering it. Keep those names so that the
// episode's own name can find them, but never infer a number from their order.
function unnumberedLabel(path: string, parent: string) {
  const parts = releaseText(path).split(/[\\/]/), file = parts.pop()!;
  if (!parts.some(isSpecialsFolder) && !isPackLabel(parent) && !/\bspecials?\b/i.test(parent) ||
      isSampleFile(file) || parts.some(part => /^(?:samples?|trailers?)$/i.test(part)) ||
      unsafeMediaLabel(file)) return;
  const series = releaseText(parent).replace(/[._]/g, ' ').replace(/^\s*\[[^\]]*\]\s*/, '')
    .split(/\b(?:s\d+|(?:seasons?|staffel|saison|temporada|stagione|seizoen|sezon)\s*\d+|complete|specials?|\d{3,4}p)\b|[([]/i)[0]!
    .replace(/\b(?:19|20)\d\d\b.*$/, '').replace(/[\s-]+$/, '').trim();
  if (!series || parent === path) return;
  // A leading "04 - " is the file's place in the folder, not its TMDB number.
  const name = canonicalTitle(file).startsWith(canonicalTitle(series) + ' ') ? file
    : series + ' ' + file.replace(/^\s*\d{1,3}\s*[-._]\s*(?=\S)/, '');
  if (name.length > 512) return;
  const id = parseInt(createHash('sha1').update(name).digest('hex').slice(0, 8), 16);
  return { name, series, season: UNNUMBERED, episode: id };
}

export function episodeFileLabel(path: string, parent: string) {
  const basename = path.split(/[\\/]/).at(-1)!;
  if (!episodeMarker(basename) && !datedLabel(basename) && !absoluteLabel(basename)) {
    const folder = releaseText(path).split(/[\\/]/).some(isSpecialsFolder);
    if (!folder || !episodeMarker(numberedFile(basename, 0))) {
      const label = isSupplement(basename) ? undefined : unnumberedLabel(path, parent);
      if (label) return { name: label.name, season: label.season, episode: label.episode };
    }
  }
  const file = contextualName(basename, parent, path);
  if (!file || isSampleFile(file) || isSupplement(file) || !isNumberedSpecial(file) &&
      /\b(?:deleted[ ._-]+scenes?|behind[ ._-]+the[ ._-]+scenes|outtakes?)\b/i.test(file)) return;
  const marker = episodeMarker(file);
  if (!marker) {
    const dated = datedLabel(file);
    if (dated && file.length <= 512 && !unsafeMediaLabel(file) && !isPackLabel(file))
      return {name:file, season:-2, episode:Number(dated.date.replaceAll('-',''))};
    const absolute = absoluteLabel(file);
    if (absolute && !isPackLabel(parent.replace(/complete series/ig,'')) && file.length <= 512 && !unsafeMediaLabel(file))
      return { name:file, season:-1, episode:absolute.episode };
    return;
  }
  // "S03E00" is a special filed beside its season.
  if (marker.episodes.length !== 1 && !/e0+\b/i.test(file.slice(marker.index, marker.end))) return;
  const hint = marker.index === 0 ? parseHint(file, parent, true, path) : null;
  const name = hint ? [hint.title, hint.year, file].filter(Boolean).join(' ') : file;
  if (name.length > 512 || unsafeMediaLabel(name)) return;
  return marker.episodes.length ? { name, season: marker.season, episode: marker.episodes[0]! }
    : { name, season: UNNUMBERED, episode: marker.season };
}

// Resolve only releases already supplied by discovery. Never seed catalog titles or
// persist library metadata from this lookup when its library is not indexed.
export function resolveDiscoveredFiles(
  ctx: AppContext, query: DiscoveryQuery, candidates: Candidate[], validSpan: (name: string) => boolean,
  /** Skip files that were not confirmed recently enough. */
  now?: number,
): Candidate[] {
  const releaseIds = candidates.filter(m => !m.libraryFileId).map(m => m.releaseId);
  if (!releaseIds.length) return candidates;
  const files = ctx.db.all<{ id: number; releaseId: string; name: string; parent: string; path: string; size: number | null; placed: PlayKey | null }>(
    `SELECT f.id, r.release_id releaseId, f.short_name name, i.name parent, f.path, f.size_bytes size, m.play_key placed
     FROM file_releases r JOIN library_files f ON f.id=r.file_id JOIN library_items i ON i.id=f.library_item_id
     JOIN storage_instances s ON s.id=i.instance_id LEFT JOIN library_metadata m ON m.file_id=f.id AND m.outcome='matched'
     WHERE r.connection_id=:account AND i.download_present=1 AND f.is_video=1
       AND (:now IS NULL OR max(i.synced_at,coalesce(s.confirmed_at,0))+s.fresh_ms>=:now) AND r.release_id IN (SELECT value FROM json_each(:releaseIds))
     ORDER BY f.size_bytes DESC, f.id`,
    { now: now ?? null, account: query.connectionId, releaseIds: JSON.stringify(releaseIds) },
  );
  const resolved = new Map<string, typeof files[number]>();
  for (const file of files) {
    if (resolved.has(file.releaseId)) continue;
    // The scan compared this file with its whole pack and the show's titles. Never overrule it.
    if (file.placed) {
      if (file.placed === query.key) resolved.set(file.releaseId, file);
      continue;
    }
    const name = query.specials ? episodeFileLabel(file.path, file.parent)?.name ?? file.name
      : contextualName(file.name, file.parent, file.path);
    if (!name || !validSpan(name)) continue;
    // The ID identifies the whole release. Check the episode inside a season pack separately.
    const marker = episodeMarker(name);
    const hint = marker?.index === 0 ? parseHint(file.name, file.parent, true, file.path) : null;
    const label = hint ? [hint.title, hint.year, name].filter(Boolean).join(' ') :
      query.key.startsWith('movie:') ? movieFileLabel(name, file.parent, file.path) ?? name : name;
    const candidate = matchFile(query, {
      releaseId: file.releaseId, name: label, sizeBytes: file.size ?? undefined, authorized: true,
    }, 'library', () => listedPack(ctx.db, query, file.releaseId, now ?? Date.now()));
    if (candidate && candidate.confidence >= 0.9) resolved.set(file.releaseId, file);
  }
  if (query.key.startsWith('movie:')) for (const releaseId of releaseIds) {
    const [file, ...others] = resolved.has(releaseId) ? [] : files.filter(f => f.releaseId === releaseId);
    if (file && !file.placed && !others.length && onlyMovieFile(query, file)) resolved.set(releaseId, file);
  }
  return candidates.map(m => {
    const file = resolved.get(m.releaseId);
    return file ? { ...m, name: file.name.trim(), libraryFileId: file.id, sizeBytes: file.size ?? undefined } : m;
  });
}

// Some files drop the year and run the title together, as in
// Mr.Bright.2015.1080p/mrbright.1080p.mkv. Trust the release name for its
// only video, but only when the file spells this title with nothing but release tags after it.
const releaseTags = /^ ?(?:(?:19|20)\d\d|(?:480|576|720|1080|2160)[pi]?|4k|uhd|limited|unrated|uncut|extended|theatrical|remastered|internal|proper|repack|rerip|multi|web|webrip|bluray|bdrip|brrip|dvdrip|hdtv|hdr|hevc|[xh] ?26[45]|mkv|mp4|m4v|avi)(?![\p{L}])/u;

/** Whether a compact file name spells this title, or is its initials, with only release tags after it. */
function spells(name: string, title: string, year: number | null, years: readonly number[] = []) {
  const canonical = canonicalTitle(title), initials = canonical.split(' ').map(word => word[0]).join('');
  const label = withoutPrefix(name, year);
  return [canonical.replaceAll(' ', ''), ...initials.length > 3 ? [initials] : []].some(short => {
    if (!short) return false;
    const spelled = new RegExp('^' + (short === initials ? initials : [...short].join(' ?')) + '(?<rest>.*)$', 'u');
    return [label, label.replace(/^[a-z][a-z0-9]{1,23}-/i, '')].some(text => {
      const rest = spelled.exec(canonicalTitle(text))?.groups!.rest;
      return rest != null && releaseTags.test(rest) &&
        !/\b(?:sample|specials?|deleted|scenes|making|outtakes?|interviews?|cd ?\d|dis[ck] ?\d|part ?\d)\b/.test(rest) &&
        [...rest.matchAll(/(?<!\d)(?:19|20)\d\d(?![\dpi])/g)].every(([found]) => Number(found) === year || years.includes(Number(found)));
    });
  });
}

const withoutExtras = (release: string) => release.replace(/[+&]\s*extras\b/gi, '');

// "group-htbac.2026.mkv" and "cab9965fc3a3402d.mkv" say nothing on their own. When such a file
// is the only video in its release, the release names it.
function releaseHint(ctx: AppContext, file: Pick<FileRow, 'groupId' | 'name' | 'parent' | 'path' | 'size'>): Hint | null {
  const { name, path } = file, parent = withoutExtras(file.parent);
  if (file.parent === name || parent.length > 512 || path.split(/[\\/]/).length > 2 || isSampleFile(path, file.size) ||
      isSupplement(name) || episodeMarker(name)) return null;
  const hint = parseHint(parent, parent, false, parent);
  if (!hint || hint.episodes || hint.season === -1) return null;
  const hashed = /^(?=.*\d)[a-z0-9]{24,}$/i.test(name.replace(/\.[a-z0-9]{2,5}$/i, ''));
  if (!hashed && (hint.season !== undefined || !spells(name, hint.title, hint.year ?? null))) return null;
  return ctx.db.get<{ n: number }>('SELECT count(*) n FROM library_files WHERE library_item_id=:id AND is_video=1', { id: file.groupId })!.n === 1 ? hint : null;
}

function onlyMovieFile(query: DiscoveryQuery, file: { releaseId: string; name: string; parent: string; path: string; size: number | null }) {
  const { name, parent, path } = file;
  const release = match(query, { releaseId: file.releaseId, name: withoutExtras(parent), authorized: true }, 'library');
  if (!release || release.confidence < 0.9 || name.length > 512 || episodeMarker(name) || isPackLabel(name) ||
      isSampleFile(name, file.size) || isSupplement(name)) return false;
  // Only the release's own folder may hold it, never an extras or disc folder inside.
  if (path.split(/[\\/]/).length > 2) return false;
  return [query.title, ...query.aliases ?? []].some(title => spells(name, title, query.year, query.premiereYears));
}

// Some releases use Title.Year.Quality-GROUP/group-title.year.mkv. Never
// discard a leading word on its own (e.g. Spider-Man). Both names must
// independently identify the same movie and year after removing the tag.
export function movieFileLabel(name: string, parent: string, path: string): string | undefined {
  const prefix = /^([a-z][a-z0-9]{2,23})-/i.exec(name);
  if (!prefix || name.length > 512 || parent.length > 512 || /[\\/]/.test(parent) ||
      !parent.toLowerCase().endsWith('-' + prefix[1]!.toLowerCase()) ||
      isSampleFile(name) || isSupplement(name) || isSampleFile(path) || episodeMarker(name) || isPackLabel(name)) return;
  const label = name.slice(prefix[0].length);
  // A bonus video can repeat both the release group and the full movie title.
  if (/\b(?:specials?|deleted scenes?|behind the scenes|outtakes?)\b/i.test(releaseText(label).replace(/[._-]/g, ' '))) return;
  const movie = parseHint(label, parent, false, path);
  if (!movie?.year || movie.season != null) return;
  const release = parseHint(withoutExtras(parent), parent, false, parent);
  if (!release || release.season != null || release.year !== movie.year) return;
  const title = canonicalTitle(movie.title);
  if (title && title === canonicalTitle(release.title)) return label;
}

// Only send a title fragment to TMDB. Keep release tags, paths and file identifiers local.
export function libraryHint(name: string, parent: string, path = name): Hint | null {
  const hint = parseHint(movieFileLabel(name, parent, path) ?? name, parent, false, path);
  // "Show Special The Long Night" says what it is without a specials folder.
  if (hint || episodeMarker(name) || inExtrasFolder(path) || !releaseText(path).split(/[\\/]/).slice(0, -1).some(isSpecialsFolder) &&
      !/\bspecial\b/i.test(releaseText(name).replace(/[._]/g, ' '))) return hint;
  const special = isSupplement(name) ? undefined : unnumberedLabel(path, parent);
  return special ? { title: special.series, season: 0 } : null;
}

function parseHint(name: string, parent: string, anchored: boolean, path: string): Hint | null {
  if (unsafeMediaLabel(releaseText(name))) return null;
  const file = contextualName(name, parent, path);
  if (!file) return null;
  const standalone = parent === name;
  name = file;
  parent = releaseText(parent);
  if (isSampleFile(name) || isSupplement(name)) return null;
  const clean = withoutPrefix(name,null)
    .replace(/\.(?:mkv|mp4|avi|webm|m4v|mov|wmv|m2ts|mpg|mpeg|ts|flv|ogv|mts)$/i, '')
    .replace(/[._]/g, ' ')
    .trim();
  const ep = episodeMarker(clean);
  // A date-only episode is not a movie titled after the host.
  if (!ep && datedLabel(clean)) return null;
  const absolute = !ep && absoluteLabel(file);
  if (absolute && !isPackLabel(parent.replace(/complete series/ig,'')) && absolute.title.length <= 150 && !/[\\/@=]/.test(absolute.title))
    return {title:absolute.name ?? absolute.title, year:absolute.year, season:-1, episode:absolute.episode};
  // "S03E00" is a special, found later by its name.
  const unnumbered = ep && !ep.episodes.length && /e0+\b/i.test(clean.slice(ep.index, ep.end));
  if (ep && !unnumbered && (!ep.episodes.length ||
      (!anchored && (ep.episodes.length > 4 || ep.episodes.some((n, i) => n !== ep.episodes[0]! + i))))) return null;
  let prefix = clean.slice(0, ep?.index ?? clean.length).trim();
  // WebDAV uses the basename as the item name. For episode-only files,
  // accept just a year-qualified show immediately above an explicit season.
  // contextualName has already rejected conflicts, extras and bare numbers.
  if (ep && !prefix && standalone) {
    const parts = releaseText(path).split(/[\\/]/);
    const show = parts.at(-3) ?? '';
    const season = /^(?:s|season)[ ._-]*(\d{1,4})$/i.exec(parts.at(-2) ?? '');
    if (!season || Number(season[1]) !== ep.season || !/^.+ \((?:19|20)\d{2}\)$/.test(show) ||
        isPackLabel(show) || /[:@?=%#]|[a-z0-9]{30}/i.test(show)) return null;
    prefix = show.replace(/[._]/g, ' ');
  }
  if (ep && !prefix)
    prefix = parent
      .replace(/[._]/g, ' ')
      .split(/\b(?:s\d+|(?:seasons?|staffel|saison|temporada|stagione|seizoen|sezon)\s*\d+|complete series|complete seasons?|\d{3,4}p)\b/i)[0]!
      .trim();
  // Some services name a pack after one of its files. "S01E08 Winter.mkv" isn't a show.
  if (ep?.index === 0 && episodeMarker(prefix)?.index === 0) return null;
  // "(1984-1996)" spans a show or a collection, so it never dates one movie.
  const span = [...prefix.matchAll(/[\s(\[]((?:19|20)\d{2})(?:-|\s+-\s+(?=\d{4}[)\]]))((?:19|20)\d{2})(?=$|[\s)\]])/g)]
    .find(m => Number(m[2]) > Number(m[1]));
  if (!ep && span) return null;
  const year = span ?? [...prefix.matchAll(/(?:^|[\s(\[,-])((?:19|20)\d{2})(?=$|[\s)\],-])/g)]
    // "Demon Lord 2099" is a title.
    .filter((m) => m.index! > 0 && Number(m[1]) <= new Date().getFullYear() + 2)
    .at(-1);
  if (!ep && (!year || isPackLabel(clean.slice(year.index)))) return null;
  const title = prefix
    .slice(0, year?.index ?? prefix.length)
    .replace(/[\s([\],-]+$/g, '')
    .trim();
  if (!title || title.length > 150 || unsafeMediaLabel(title) || /[\\/@=]|[a-f0-9]{30}/i.test(title)) return null;
  const hint: Hint = { title, year: year ? Number(year[1]) : undefined };
  if (ep) {
    hint.season = ep.season;
    hint.episode = ep.episodes[0] ?? 0;
    if (ep.episodes.length > 1) hint.episodes = ep.episodes;
  }
  return hint;
}

type Found = Awaited<ReturnType<AppContext['metadata']['lookupLibrary']>>['rows'][number];

/** The one TMDB title a name stands for, or undefined when that can't be told. */
async function findTitle(ctx: AppContext, hint: Hint, signal: AbortSignal, name: string, refresh: boolean, file: Pick<FileRow, 'groupId' | 'parent'>): Promise<Row | undefined> {
  const { metadata } = ctx, kind = hint.season === undefined ? 'movie' : 'tv';
  const names = async (r: Found) => [r.title, ...(typeof r.original === 'string' ? [r.original] : []), ...await metadata.otherNames(kind, r.tmdb_id, signal)];
  let listed: Found[] = [], unsure = false;
  const halves = new Map<number, Row>();
  for (const { title, country, other, guess } of titleVariants(hint.title, kind === 'tv', hint.year)) {
    const identity = canonicalTitle(title);
    if (!identity) continue;
    const same = (name: string) => canonicalTitle(name) === identity;
    const alike = (name: string) => sameLetters(name, title);
    const { rows, partial } = await metadata.lookupLibrary(kind, title, hint.year, signal, refresh, alike);
    if (!listed.length) { listed = rows; unsure = partial; }
    const called = (same: (name: string) => boolean) => rows.filter(r => (same(r.title) || typeof r.original === 'string' && same(r.original)) &&
      (!country || r.countries.includes(country)));
    // "The Devil s Double" and "Lilo Stitch" lost their punctuation.
    const literal = called(same), named = literal.length ? literal : called(alike);
    const exact = named.filter(r => !hint.year || hint.year === r.year);
    // TMDB also finds a movie by the year of a festival premiere, then dates it by its release.
    const premiered = kind === 'movie' && hint.year ? named.filter(r => r.year === hint.year! + 1) : [];
    // So an obscure movie of that year can stand beside the well-known one the release means.
    const best = (rows: Found[]) => Math.max(-1, ...rows.map(votes));
    const found = exact.length && best(premiered) > best(exact) ? clearlyKnown([...premiered, ...exact])
      : exact.length ? await choose(ctx, exact, partial, hint, signal, name, file, identity)
      : premiered.length === 1 && !partial ? premiered[0] : undefined;
    if (found && other) {
      // Both halves naming one movie is proof. One half alone could name another.
      if ((await names(found)).some(n => sameLetters(n, other))) return found;
      if (!guess) halves.set(found.tmdb_id, found);
      continue;
    }
    if (found) {
      // A famous title can go by this name in another language.
      const famous = rows.filter(r => !named.includes(r) && votes(r) >= Math.max(100, 10 * votes(found)) &&
        (!hint.year || r.year === hint.year) && (!country || r.countries.includes(country))).slice(0, 3);
      const rivals: Found[] = [];
      for (const r of famous) if ((await names(r)).some(alike)) rivals.push(r);
      if (!rivals.length) return found;
      // Only the episode titles in the release can tell "Hawaii Five-O" from its remake.
      if (kind === 'movie' || hint.season! < 1) return;
      const proven: Row[] = [];
      for (const r of [found, ...rivals]) if (await namesEpisodes(ctx, r, hint, signal, name, file)) proven.push(r);
      return proven.length === 1 ? proven[0] : undefined;
    }
    if (exact.length) return;
    // Discovery accepts these spellings too, such as "Thomas the Tank Engine and Friends".
    if (kind === 'tv' && !country && !partial) {
      const near = rows.filter(r => !hint.year || hint.year === r.year).slice(0, 3);
      for (const r of near) if (!r.detail_at) await metadata.title('tv:' + r.tmdb_id, true, signal);
      const alias = near.filter(r => metadata.aliases(r.id).includes(identity));
      if (alias.length === 1) return alias[0];
    }
  }
  if (halves.size) return halves.size === 1 ? [...halves.values()][0] : undefined;
  if (kind === 'tv' && hint.year && hint.season! > 0) {
    const near = await yearOff(ctx, hint, signal, name, refresh, file);
    if (near) return near;
  }
  // A translated or romanized title is only certain when one result alone carries it.
  const dated = listed.filter(r => !hint.year || r.year === hint.year);
  if (!dated.length || unsure || kind === 'movie' && (!hint.year || dated.length > 5)) return;
  const wanted = titleVariants(hint.title, kind === 'tv', hint.year).filter(v => !v.country && !v.other).map(v => v.title);
  const translated: Found[] = [];
  for (const r of dated.slice(0, 5)) {
    const all = await names(r), match = wanted.find(title => all.some(name => sameLetters(name, title)));
    if (!match) continue;
    // "Kimetsu no Yaiba Yuukaku-hen" is one season of the show, which numbers its own episodes.
    // So is "Steel Ball Run JoJo's Bizarre Adventure".
    const whole = ' ' + canonicalTitle(match) + ' ';
    const part = kind === 'tv' && all.some(name => canonicalTitle(name) && whole.trim() !== canonicalTitle(name) && whole.includes(' ' + canonicalTitle(name) + ' '));
    if (part) { await metadata.title('tv:' + r.tmdb_id, true, signal); if (metadata.seasons(r).filter(s => s.number > 0).length > 1) return; }
    translated.push(r);
  }
  return translated.length === 1 ? translated[0] : undefined;
}

/** Sources can date a show's first year one apart. Its episode titles must confirm it. */
async function yearOff(ctx: AppContext, hint: Hint, signal: AbortSignal, name: string, refresh: boolean, file: Pick<FileRow, 'groupId' | 'parent'>) {
  const alike = (title: string) => sameLetters(title, hint.title);
  const { rows } = await ctx.metadata.lookupLibrary('tv', hint.title, undefined, signal, refresh, alike);
  const near = rows.filter(r => r.year && Math.abs(r.year - hint.year!) === 1 && (alike(r.title) || typeof r.original === 'string' && alike(r.original)));
  return near.length === 1 && await namesEpisodes(ctx, near[0]!, hint, signal, name, file) ? near[0] : undefined;
}

/** Whether this file, or others of the same show beside it, carry this show's own episode titles. */
async function namesEpisodes(ctx: AppContext, row: Row, hint: Hint, signal: AbortSignal, name: string, file: Pick<FileRow, 'groupId' | 'parent'>) {
  const series = await ctx.metadata.title('tv:' + row.tmdb_id, true, signal);
  if (!ctx.metadata.seasons(series).some(s => s.number === hint.season)) return false;
  await ctx.metadata.episodes(series, hint.season!, signal);
  const episodes = knownEpisodes(ctx.db, row.id).filter(e => e.season === hint.season);
  const titled = (name: string, number: number) => placesByTitle(name, episodes)?.some(([first]) => first!.number === number);
  if (titled(name, hint.episode!)) return true;
  return ctx.db.all<{ path: string }>('SELECT path FROM library_files WHERE library_item_id=:id LIMIT 200', { id: file.groupId }).some(({ path }) => {
    const beside = path.split('/').at(-1)!, other = libraryHint(beside, file.parent, path);
    return other?.season === hint.season && canonicalTitle(other!.title) === canonicalTitle(hint.title) && titled(beside, other!.episode!);
  });
}

/** Equal but for spaces, punctuation and "&". */
function sameLetters(a: string, b: string) {
  const letters = (name: string) => canonicalTitle(name).replace(/\band\b/g, '').replaceAll(' ', '');
  return canonicalTitle(a) === canonicalTitle(b) || letters(a).length >= 6 && letters(a) === letters(b);
}

// Several titles can share a name. Use what the release itself says first, and how well known
// each one is last, and only when nobody could mean the others.
async function choose(ctx: AppContext, exact: Found[], partial: boolean, hint: Hint, signal: AbortSignal, name: string, file: Pick<FileRow, 'groupId' | 'parent'>, identity: string): Promise<Found | undefined> {
  if (exact.length === 1) return !partial || votes(exact[0]!) >= 25 ? exact[0] : undefined;
  // "给阿嬷的情书 Dear You" carries the original title as well.
  const text = ' ' + canonicalTitle(file.parent + ' ' + name) + ' ';
  const original = exact.filter(r => typeof r.original === 'string' && ![canonicalTitle(r.title), identity].includes(canonicalTitle(r.original)) &&
    r.original.length > 1 && (/^[^\p{Script=Latin}]+$/u.test(r.original) ? text.includes(canonicalTitle(r.original)) : text.includes(' ' + canonicalTitle(r.original) + ' ')));
  if (original.length === 1) return original[0];
  // The rest of this release was already identified.
  const siblings = ctx.db.all<{ id: number }>(
    `SELECT DISTINCT m.title_id id FROM library_metadata m JOIN library_files f ON f.id=m.file_id
     WHERE f.library_item_id=:id AND m.outcome='matched'`, { id: file.groupId }).map(r => r.id);
  const beside = exact.filter(r => siblings.includes(r.id));
  if (beside.length === 1) return beside[0];
  let left = exact.sort((a, b) => votes(b) - votes(a));
  if (hint.season !== undefined) {
    // A plain episode number fits every show that is long enough.
    if (hint.season === -1) {
      const long: Found[] = [];
      for (const r of left.slice(0, 4)) {
        const series = await ctx.metadata.title('tv:' + r.tmdb_id, true, signal);
        if (ctx.metadata.seasons(series).reduce((sum, s) => sum + (s.number > 0 ? Number(s.episodeCount ?? 0) : 0), 0) >= hint.episode!) long.push(r);
      }
      return left.length <= 4 && !partial && long.length === 1 && votes(long[0]!) >= 30 ? long[0] : undefined;
    }
    if (hint.season < 1) return hint.season ? undefined : clearlyKnown(left);
    const holds: Found[] = [], confirmed: Found[] = [];
    for (const r of left.slice(0, 4)) {
      const series = await ctx.metadata.title('tv:' + r.tmdb_id, true, signal);
      if (!ctx.metadata.seasons(series).some(s => s.number === hint.season)) continue;
      if (!(await ctx.metadata.episodes(series, hint.season, signal)).some(e => e.number === hint.episode)) continue;
      holds.push(r);
      if (await namesEpisodes(ctx, r, hint, signal, name, file)) confirmed.push(r);
    }
    if (confirmed.length === 1) return confirmed[0];
    if (left.length <= 4 && holds.length === 1 && !partial) return holds[0];
    // TMDB may number its seasons differently, which is worked out once the show is known.
    if (holds.length) left = [...holds, ...left.slice(4)];
  }
  // An obscure movie still beats ones that nobody has rated.
  if (hint.season === undefined && !partial && votes(left[0]!) >= 5 && left.slice(1).every(r => !votes(r))) return left[0];
  return clearlyKnown(left);
}

/** The first title when it is known and all others are obscure. Remakes are never that far apart. */
function clearlyKnown<T extends Row>(rows: T[]): T | undefined {
  const [first, ...rest] = [...rows].sort((a, b) => votes(b) - votes(a));
  return first && votes(first) >= 30 && rest.every(r => votes(r) < 50 && votes(r) * 10 <= votes(first)) ? first : undefined;
}

const votes = (r: Row) => Number(r.vote_count ?? 0);

async function resolve(
  ctx: AppContext,
  hint: Hint,
  signal: AbortSignal,
  name: string,
  refresh: boolean,
  file: Pick<FileRow, 'groupId' | 'parent'>,
): Promise<{ row: Row; key: PlayKey; split?: boolean } | null> {
  const kind = hint.season === undefined ? 'movie' : 'tv';
  const row = await findTitle(ctx, hint, signal, name, refresh, file);
  if (!row) return null;
  if (kind === 'movie') return { row, key: `movie:${row.tmdb_id}` };
  const series = await ctx.metadata.title('tv:' + row.tmdb_id, true, signal, refresh);
  // A special's own name decides, wherever its release filed it.
  const special = async () => {
    const regular = ctx.metadata.seasons(series).filter(s => s.number > 0 && s.number === hint.season);
    if (!ctx.metadata.seasons(series).some(s => s.number === 0)) return null;
    for (const { number } of [{ number: 0 }, ...regular]) await ctx.metadata.episodes(series, number, signal, refresh);
    const found = findSpecial(specialsFor(ctx.db, series.id), [series.title, ...ctx.metadata.aliases(series.id)], name);
    return found && (hint.season === 0 || found.named)
      ? { row: series, key: `episode:${series.tmdb_id}:0:${found.number}` as PlayKey, split: hint.season !== 0 } : null;
  };
  // Packs file a show's movies under its specials. TMDB lists those as movies.
  const film = async () => {
    const title = titleAfterNumber(name);
    if (!title?.includes(' ')) return null;
    const names = [`${series.title} the Movie ${title}`, `${series.title} ${title}`];
    const same = (found: string) => names.some(n => canonicalTitle(n) === canonicalTitle(found));
    for (const query of names) {
      const { rows, partial } = await ctx.metadata.lookupLibrary('movie', query, undefined, signal, refresh, same);
      const found = rows.filter(r => same(r.title));
      if (found.length) return found.length === 1 && !partial ? { row: found[0]!, key: `movie:${found[0]!.tmdb_id}` as PlayKey, split: true } : null;
    }
    return null;
  };
  if (hint.season === 0) return await special() ?? film();
  if (hint.episode === 0) return special();
  const lengths = hint.season !== 0 ? await ctx.metadata.seasonLengths(series,signal) : undefined;
  if (lengths) {
    const episodes = await ctx.metadata.episodes(series,1,signal,refresh);
    const placeholders = placeholderNumbers(episodes), seasonLengths = broadcastLengths(lengths,placeholders);
    const n = absoluteNumber(seasonLengths,hint.season === -1 ? 1 : hint.season!,hint.episode!);
    if (!n) return null;
    const key: PlayKey = `episode:${series.tmdb_id}:1:${listedNumber(placeholders,n)}`;
    if (!matchesEpisode({key,seasonLengths,episodeTitles:episodeTitles(episodes),placeholders}, name)) return null;
    return { row:series, key, split:true };
  }
  const seasons = ctx.metadata.seasons(series);
  if (hint.season === -1) {
    const today = new Date().toISOString().slice(0, 10);
    for (const { number } of seasons.filter(s => s.number > 0)) {
      const total = seasons.filter(s => s.number > 0 && s.number <= number).reduce((sum, s) => sum + s.episodeCount, 0);
      if (hint.episode! > total) continue;
      const episodes = await ctx.metadata.episodes(series, number, signal, refresh);
      const listed = listedNumber(placeholderNumbers(episodes), hint.episode!);
      const episode = episodes.find(e => e.number === listed);
      return episode && (!episode.airDate || episode.airDate <= today) && plainNumber(seasons, number, listed, episodes[0]?.number) === listed
        ? { row: series, key: `episode:${series.tmdb_id}:${number}:${listed}`, split: true } : null;
    }
    return null;
  }
  const load = async (number: number, again = false) => {
    if (seasons.some(s => s.number === number)) await ctx.metadata.episodes(series, number, signal, again);
  };
  await load(hint.season!, refresh);
  const today = new Date().toISOString().slice(0, 10);
  const find = async () => {
    const { episodes, layout } = readPack(ctx, series, file, hint.title);
    const places = placeEpisodes(name, hint.season!, hint.episodes ?? [hint.episode!], episodes, layout);
    if (!places) return;
    await load(places[0]!.season);
    // Like a single file in a pack, a combined file needs every episode to exist and to have aired.
    return places.every(place => ctx.db.get(`SELECT 1 FROM episodes WHERE title_id=:id AND season_number=:season AND episode_number=:number
      AND (:single OR air_date IS NULL OR air_date<=:today)`, { id: series.id, ...place, single: places.length === 1, today })) ? places[0] : undefined;
  };
  let found = await find();
  // The file's title can still place it once every season's titles are known.
  if (!found && titleAfterNumber(name)) {
    for (const s of seasons) if (s.number > 0) await load(s.number);
    found = await find();
  }
  return found ? { row: series, key: `episode:${series.tmdb_id}:${found.season}:${found.number}` } : special();
}

/** How a pack numbers its files, compared with TMDB. Other shows in the same pack don't count. */
function readPack(ctx: AppContext, series: Row, file: Pick<FileRow, 'groupId' | 'parent'>, title: string) {
  const { db } = ctx;
  const episodes = knownEpisodes(db, series.id), names: string[] = [];
  const seasons = new Map<number, Set<number>>();
  const wanted = canonicalTitle(title);
  for (const { name, path, size } of db.all<{ name: string; path: string; size: number | null }>(
    'SELECT short_name name,path,size_bytes size FROM library_files WHERE library_item_id=:id AND is_video=1', { id: file.groupId })) {
    if (isSampleFile(path, size)) continue;
    const hint = parseHint(name, file.parent, true, path);
    if (!hint?.season || hint.season < 0 || canonicalTitle(hint.title) !== wanted) continue;
    const numbers = seasons.get(hint.season) ?? new Set<number>();
    seasons.set(hint.season, numbers);
    const label = contextualName(name, file.parent, path) ?? name;
    names.push(label);
    for (const n of episodeMarker(label)?.episodes ?? []) numbers.add(n);
  }
  return { episodes, layout: packLayout(seasons, ctx.metadata.seasons(series), reorderedSeasons(names, episodes)) };
}

/** Where a regular episode file belongs, from what is already stored. Never asks TMDB. */
function storedPlace(ctx: AppContext, series: Row, file: { name: string; path: string; groupId: number; parent: string }, hint: Hint, packs = new Map<string, ReturnType<typeof readPack>>()) {
  const name = contextualName(file.name, file.parent, file.path) ?? file.name;
  const numbers = episodeMarker(name)?.episodes;
  if (!numbers?.length) return null;
  const pack = JSON.stringify([file.groupId, series.id, canonicalTitle(hint.title)]);
  const read = packs.get(pack) ?? readPack(ctx, series, file, hint.title);
  packs.set(pack, read);
  return placeEpisodes(name, hint.season!, numbers, read.episodes, read.layout);
}

// A unique, resolved episode is evidence for the series identity only.
// Each sibling must independently identify its season and actual TMDB episode(s).
// No inferred availability from a pack label, release ID or file ordering.
function expandSeries(ctx: AppContext, file: FileRow, hint: Hint, series: Row, now: number) {
  const db = ctx.db;
  const known = new Map(
    db.all<{ s: number; n: number; air: string | null }>(
      'SELECT season_number s,episode_number n,air_date air FROM episodes WHERE title_id=:id', { id: series.id })
      .map(e => [e.s + ':' + e.n, e.air]),
  );
  const packs = new Map<string, ReturnType<typeof readPack>>();
  const specials = hint.season === 0 ? specialsFor(db, series.id) : undefined;
  const names = specials ? [series.title, ...ctx.metadata.aliases(series.id)] : [];
  const today = new Date(now).toISOString().slice(0, 10);
  const matched: number[] = [];
  db.transaction(() => {
    const siblings = db.all<{
      id: number;
      name: string;
      size: number | null;
      path: string;
    }>(
      `SELECT f.id,f.short_name name,f.size_bytes size,f.path
       FROM mapped_files a JOIN library_metadata m ON m.file_id=a.file_id
       JOIN library_files anchor ON anchor.id=a.file_id JOIN library_files f ON f.library_item_id=anchor.library_item_id
       LEFT JOIN library_metadata existing ON existing.file_id=f.id
       WHERE a.connection_id=:c AND a.title_id=:title AND a.file_id=:file AND a.expires_at>:now
         AND anchor.library_item_id=:groupId AND f.id!=anchor.id AND f.is_video=1
         AND (existing.outcome IS NULL OR existing.outcome!='matched')
       ORDER BY f.id LIMIT 256`,
      { c: file.account, title: series.id, file: file.id, groupId: file.groupId, now },
    );
    for (const sibling of siblings) {
      if (isSampleFile(sibling.path, sibling.size)) continue;
      const candidate = parseHint(sibling.name, file.parent, true, sibling.path);
      if (
        !candidate ||
        candidate.season !== hint.season ||
        candidate.year !== hint.year ||
        canonicalTitle(candidate.title) !== canonicalTitle(hint.title)
      )
        continue;
      const special = hint.season === 0 ? specialNumber(specials!, names, episodeFileLabel(sibling.path, file.parent)?.name ?? '') : undefined;
      const claimed = hint.season === 0 ? [] : episodeMarker(numberedFile(sibling.name.split(/[\\/]/).at(-1)!, candidate.season!))?.episodes ?? [];
      if (claimed.some((n, i) => n !== candidate.episode! + i)) continue;
      const span = hint.season === 0 ? special === undefined ? [] : [{ season: 0, number: special }]
        : claimed.length ? storedPlace(ctx, series, { ...sibling, groupId: file.groupId, parent: file.parent }, candidate, packs) : [];
      if (!span?.length || span.some(p => !known.has(p.season + ':' + p.number) || (known.get(p.season + ':' + p.number) ?? '') > today))
        continue;
      // A combined file has no chapter boundaries. Offer it at its first episode
      // only. Source.episodes tells autoplay which consecutive episodes it covers.
      const key = `episode:${series.tmdb_id}:${span[0]!.season}:${span[0]!.number}`;
      db.run(
        `INSERT INTO library_metadata(file_id,title_id,play_key,outcome,next_at)
        VALUES(:id,:title,:key,'matched',:now)
        ON CONFLICT(file_id) DO UPDATE SET title_id=:title,play_key=:key,outcome='matched',retry_step=0,next_at=:now`,
        { id: sibling.id, title: series.id, key, now },
      );
      matched.push(sibling.id);
    }
  });
  return matched;
}

// Reuse an independently verified file only for its exact account, path,
// release ID and episode. Never guess a sibling from a yearless pack name.
export function reconcileVerified(ctx: AppContext, now: number, fileId?: number) {
  const {db} = ctx;
  // Keep verified files ahead of library_files in the join order. Scanning every
  // file against each ready playback check can stall requests during an import.
  const rows = db.all<Row & { file_id:number; groupId:number; play_key:PlayKey; name:string; path:string; parent:string; size:number }>(
    `SELECT t.*,f.id file_id,f.library_item_id groupId,p.play_key,f.short_name name,f.path,i.name parent,f.size_bytes size
     FROM verified_files v JOIN play_checks p USING(connection_id,play_key) JOIN titles t ON t.id=p.title_id
     CROSS JOIN library_files f ON f.id=v.file_id AND v.path=f.path AND f.is_video=1
     JOIN library_items i ON f.library_item_id=i.id AND i.connection_id=v.connection_id ${matchingScope}
     JOIN connections c ON c.id=i.connection_id AND c.credential_status='valid'
     LEFT JOIN library_metadata m ON m.file_id=f.id
     WHERE i.download_present=1 AND p.state='ready' AND p.expires_at>:now
       ${fileId == null ? '' : 'AND v.file_id=:fileId'} AND (m.file_id IS NULL OR m.outcome!='matched')
       AND EXISTS(SELECT 1 FROM file_releases r WHERE r.file_id=v.file_id AND r.release_id=v.release_id AND r.connection_id=v.connection_id)
       AND NOT EXISTS(SELECT 1 FROM verified_files other WHERE other.file_id=f.id AND other.play_key<>p.play_key)`,
    fileId == null ? { now } : { now, fileId });
  let count = 0;
  for (const row of rows) {
    const hint = libraryHint(row.name,row.parent,row.path);
    if (!hint || canonicalTitle(hint.title)!==canonicalTitle(row.title) ||
        (hint.year != null && hint.year !== row.year) || isSampleFile(row.path,row.size)) continue;
    if (row.media_type === 'tv') {
      if (hint.season === 0) hint.episode = specialNumber(specialsFor(db, row.id), [row.title, ...ctx.metadata.aliases(row.id)],
        episodeFileLabel(row.path, row.parent)?.name ?? row.name);
      else {
        const [place] = storedPlace(ctx, row, row, hint) ?? [];
        if (!place) continue;
        [hint.season, hint.episode] = [place.season, place.number];
      }
      if (hint.episode == null || row.play_key !== `episode:${row.tmdb_id}:${hint.season}:${hint.episode}` ||
          !db.get(`SELECT 1 FROM episodes WHERE title_id=:id AND season_number=:s AND episode_number=:e
            AND (air_date IS NULL OR air_date<=date(:now/1000,'unixepoch'))`,
            {id:row.id,s:hint.season,e:hint.episode,now})) continue;
    } else if (hint.season !== undefined || row.play_key !== 'movie:'+row.tmdb_id) continue;
    count += db.run(`INSERT INTO library_metadata(file_id,title_id,play_key,outcome,next_at)
      VALUES(:file,:title,:key,'matched',:now)
      ON CONFLICT(file_id) DO UPDATE SET title_id=excluded.title_id,play_key=excluded.play_key,
        outcome='matched',retry_step=0,next_at=excluded.next_at`, {file:row.file_id,title:row.id,key:row.play_key,now}).changes;
  }
  return count;
}

// Join after library_items as `i`. Scheduling and matching must see the same files, or
// excluded items keep the job due.
export const matchingScope = 'JOIN storage_instances s ON s.id=i.instance_id AND s.active=1 AND s.indexed=1 AND s.relist=0';

// A next_at of zero requests one manual pass, and a negative attempt time holds a failure for
// review. A matched file stays matched until its name, folder or size changes, which queues it again.
const scheduled = "(m.next_at=0 OR (m.retry_step>0 AND m.next_at>0))";
const retryMinutes = [5, 30, 360] as const;

// Bump when a parser change can match names it used to reject. Each bump gives
// every unmatched file one fresh pass. Matched episodes are checked again against stored
// titles without asking TMDB, and pending TMDB retries keep their schedule.
export const PARSER_REVISION = 5;

export function requeueAfterParserChange(ctx: AppContext) {
  const { db } = ctx;
  const stored = db.get<{ revision: number }>('SELECT revision FROM parser_state WHERE id=1');
  if (stored && stored.revision >= PARSER_REVISION) return 0;
  let requeued = 0;
  db.transaction(() => {
    requeued = db.run(
      `UPDATE library_metadata SET next_at=0 WHERE retry_step=0 AND next_at!=0
         AND (outcome='unmatched' OR (outcome='matched' AND play_key GLOB 'episode:*:0:*'))`).changes;
    // recheckEpisodes skips specials, so match those again from the start.
    db.run("DELETE FROM play_checks WHERE play_key GLOB 'episode:*:0:*'");
    requeued += recheckEpisodes(ctx);
    db.run(`INSERT INTO parser_state(id,revision) VALUES(1,:revision)
      ON CONFLICT(id) DO UPDATE SET revision=excluded.revision`, { revision: PARSER_REVISION });
  });
  return requeued;
}

/**
 * A file matched by its number alone can be another episode. Queue every file whose title or
 * pack now says otherwise, and forget what was verified for the wrong episode.
 */
function recheckEpisodes(ctx: AppContext) {
  const { db } = ctx;
  const packs = new Map<string, ReturnType<typeof readPack>>();
  let requeued = 0;
  for (const row of db.all<Row & { file: number; groupId: number; key: PlayKey; name: string; path: string; parent: string }>(
    `SELECT t.*,f.id file,f.library_item_id groupId,m.play_key key,f.short_name name,f.path,i.name parent
     FROM library_metadata m JOIN titles t ON t.id=m.title_id JOIN library_files f ON f.id=m.file_id JOIN library_items i ON i.id=f.library_item_id
     WHERE m.outcome='matched' AND m.play_key GLOB 'episode:*' AND m.play_key NOT GLOB 'episode:*:0:*'`)) {
    const hint = parseHint(row.name, row.parent, true, row.path);
    // Dated, absolute and verified alternative numbering have their own rules.
    if (!hint || hint.season === undefined || hint.season < 1 || db.get('SELECT 1 FROM episode_orders WHERE title_id=:id AND lengths IS NOT NULL', { id: row.id })) continue;
    const [place] = storedPlace(ctx, row, row, hint, packs) ?? [];
    if (place && row.key === `episode:${row.tmdb_id}:${place.season}:${place.number}`) continue;
    requeued += db.run("UPDATE library_metadata SET outcome='unmatched',title_id=NULL,play_key=NULL,retry_step=0,next_at=0 WHERE file_id=:file", { file: row.file }).changes;
    db.run('DELETE FROM play_checks WHERE (connection_id,play_key) IN (SELECT connection_id,play_key FROM verified_files WHERE file_id=:file)', { file: row.file });
  }
  return requeued;
}

const matchScope = `JOIN library_items i ON i.id=f.library_item_id ${matchingScope}
  JOIN connections c ON c.id=i.connection_id AND c.credential_status='valid'`;
const untriedFiles = `FROM library_files f ${matchScope}
  WHERE f.is_video=1 AND NOT EXISTS(SELECT 1 FROM library_metadata m WHERE m.file_id=f.id)`;
const queuedFiles = `FROM library_metadata m JOIN library_files f ON f.id=m.file_id ${matchScope}
  WHERE ${scheduled} AND f.is_video=1`;

export function nextMatchTime(db: AppContext['db'], now: number) {
  if (db.get(`SELECT 1 ${untriedFiles} LIMIT 1`)) return now;
  return db.get<{due:number|null}>(`SELECT min(m.next_at) due ${queuedFiles}`)!.due ?? now+DAY;
}

const matchBatch = 20;

// Take at most one batch from each ordered list before comparing priorities.
// During an import, resume after the last new file selected for the previous
// batch. Manual and timed retries always start at the head of their queue.
function nextFiles(db: AppContext['db'], now: number, after: number) {
  const pending = db.all<{ id: number; next_at: number }>(`SELECT m.file_id id,m.next_at ${queuedFiles}
    AND m.next_at<=:now ORDER BY m.next_at,m.file_id LIMIT ${matchBatch}`, { now });
  const room = matchBatch - pending.filter(row => row.next_at === 0).length;
  const fresh = db.all<{ id: number }>(`SELECT f.id ${untriedFiles}
    AND f.id>:after ORDER BY f.id LIMIT :room`, { after, room });
  return {
    ids: [...pending, ...fresh].map(row => row.id),
    nextAfter: fresh.length === room ? fresh.at(-1)?.id ?? after : undefined,
  };
}

/** Files nobody identified yet whose name or folder contains this title. */
export function waitingFiles(db: AppContext['db'], account: string, titles: string[], limit = 10): number[] {
  const wanted = [...new Set(titles.map(canonicalTitle))].filter(title => title.length > 1);
  const found: number[] = [];
  for (const title of wanted) {
    // SQLite narrows the rows by the longest word. The full title then has to appear as words.
    const word = title.split(' ').reduce((a, b) => b.length > a.length ? b : a);
    for (const row of db.raw.prepare(`SELECT f.id,f.path,i.name parent FROM library_files f JOIN library_items i ON i.id=f.library_item_id ${matchingScope}
        WHERE i.connection_id=:account AND f.is_video=1 AND (instr(lower(f.path),:word)>0 OR instr(lower(i.name),:word)>0)
          AND NOT EXISTS(SELECT 1 FROM library_metadata m WHERE m.file_id=f.id)`).iterate({ account, word: /^[\x00-\x7f]+$/.test(word) ? word : '' })) {
      if (!` ${canonicalTitle(`${row.parent} ${row.path}`)} `.includes(` ${title} `)) continue;
      if (!found.includes(Number(row.id))) found.push(Number(row.id));
      if (found.length >= limit) return found;
    }
  }
  return found;
}

/** Refresh names, artwork and dates of titles in a library. Runs when no file is waiting. */
export async function refreshLibraryTitles(ctx: AppContext, now: number, signal: AbortSignal, held: Map<number, number>) {
  const due = ctx.db.all<{ id: number; media_type: string; tmdb_id: number }>(
    `SELECT id,media_type,tmdb_id FROM titles t WHERE detail_at<:before AND EXISTS (SELECT 1 FROM library_metadata m
       JOIN library_files f ON f.id=m.file_id JOIN library_items i ON i.id=f.library_item_id ${matchingScope} WHERE m.title_id=t.id AND m.outcome='matched')
     ORDER BY detail_at LIMIT 20`, { before: now - schedule(ctx.config.catalog).matchDays * DAY })
    .filter(t => (held.get(t.id) ?? 0) < now).slice(0, 5);
  for (const title of due) {
    signal.throwIfAborted();
    // Try a title that fails again tomorrow instead of on every run.
    held.set(title.id, now + DAY);
    try {
      await ctx.metadata.title(`${title.media_type}:${title.tmdb_id}`, true, signal, true);
      held.delete(title.id);
    } catch { signal.throwIfAborted(); }
  }
  return due.length;
}

export async function matchLibrary(ctx: AppContext, now: () => number, signal: AbortSignal,
  { only, after = 0 }: { only?: number[]; after?: number } = {},
) {
  const { db } = ctx;
  requeueAfterParserChange(ctx);
  const recovered = only ? 0 : reconcileVerified(ctx, now());
  // Explicit retries first, then new files, then scheduled retries.
  const at = now();
  const { ids, nextAfter } = only ? { ids: only, nextAfter: undefined } : nextFiles(db, at, after);
  const files = db.all<FileRow & { manual: number; step: number }>(
    `SELECT f.id,f.library_item_id groupId,f.path,f.short_name name,i.name parent,f.size_bytes size,i.connection_id account,
     i.ref item,i.release_id releaseId,m.next_at IS 0 manual,
     coalesce(m.retry_step,0) step FROM library_files f ${matchScope}
     LEFT JOIN library_metadata m ON m.file_id=f.id
     WHERE f.is_video=1 AND (m.file_id IS NULL OR (${scheduled} AND m.next_at<=:now))
       AND f.id IN (SELECT value FROM json_each(:ids))
     ORDER BY manual DESC,m.next_at,f.id LIMIT ${matchBatch}`,
    { now: at, ids: JSON.stringify(ids) },
  );
  let matched = 0,
    unmatched = 0,
    failed = 0;
  const expanded = new Set<number>();
  const processed = new Set<string>();
  // Resolve explicit single episodes before considering combined siblings.
  const combined = (f: FileRow) => Number((episodeMarker(contextualName(f.name, f.parent, f.path) ?? f.name)?.episodes.length ?? 0) > 1);
  for (const { manual, step, ...f } of files.sort((a, b) => combined(a) - combined(b))) {
    if (expanded.has(f.id)) continue;
    signal.throwIfAborted();
    // Consume the request before I/O so a timeout or restart cannot loop it.
    if ((manual || step) && !db.run(
      'UPDATE library_metadata SET next_at=:held,retry_step=0 WHERE file_id=:id AND retry_step=:step AND next_at BETWEEN 0 AND :now',
      { id:f.id, step, now:now(), held:-Math.max(now(),1) }).changes) continue;
    let delay: number | undefined;
    let match = null,
      outcome = 'unmatched';
    const sample = isSampleFile(f.path, f.size);
    let hint = sample ? null : libraryHint(f.name, f.parent, f.path) ??
      await identifyFile(ctx.host, { path: f.path, name: f.name, sizeBytes: f.size }, signal);
    try {
      if (hint) match = await resolve(ctx, hint, signal, hint.season === 0 ? episodeFileLabel(f.path, f.parent)?.name ?? f.name : contextualName(f.name,f.parent,f.path) ?? f.name, !!manual || !!step, f);
      // The release may know what an abbreviated file name doesn't.
      const named = !match && !sample && releaseHint(ctx, f);
      if (named && (!hint?.year || !named.year || hint.year === named.year)) {
        hint = named;
        match = await resolve(ctx, named, signal, withoutExtras(f.parent), !!manual || !!step, f);
      }
      if (match) {
        matched++;
        outcome = 'matched';
      } else unmatched++;
    } catch (error) {
      signal.throwIfAborted();
      // A manual pass can bring a pending retry forward, but never restarts
      // the retry budget after exhaustion or for previously unmatched files.
      if ((!manual || step) && error instanceof ApiError && error.retryable &&
          (error.code === 'TMDB_BUSY' || error.code === 'TMDB_UNAVAILABLE'))
        delay = retryMinutes[step];
      failed++;
      outcome = 'retry';
    }
    signal.throwIfAborted();
    const saved = db.run(
      `INSERT INTO library_metadata(file_id,title_id,play_key,outcome,next_at,retry_step)
      SELECT f.id,:title,:key,:outcome,:next,:retryStep FROM library_files f JOIN library_items i ON f.library_item_id=i.id
      WHERE f.id=:id AND f.library_item_id=:groupId AND f.path=:path AND f.size_bytes IS :size AND f.short_name=:name AND f.is_video=1 AND i.connection_id=:account
      AND i.ref=:item AND i.release_id IS :releaseId AND i.name=:parent
      ON CONFLICT(file_id) DO UPDATE SET
      title_id=CASE WHEN :outcome='retry' THEN title_id ELSE excluded.title_id END,
      play_key=CASE WHEN :outcome='retry' THEN play_key ELSE excluded.play_key END,
      outcome=CASE WHEN :outcome='retry' AND title_id IS NOT NULL THEN outcome ELSE excluded.outcome END,
      next_at=:next,retry_step=:retryStep`,
      {
        ...f,
        title: match?.row.id,
        key: match?.key,
        outcome,
        retryStep: delay ? step + 1 : 0,
        next: match ? now() : delay ? now() + delay * 60000 : -Math.max(now(), 1),
      },
    );
    if (saved.changes && match && !match.split && hint?.season !== undefined) {
      const pack = JSON.stringify([f.groupId, match.row.id, hint.season, hint.year]);
      if (!processed.has(pack)) {
        processed.add(pack);
        for (const id of expandSeries(ctx, f, hint, match.row, now())) expanded.add(id);
      }
    }
  }
  return { matched: matched + expanded.size + recovered, unmatched, failed, nextAfter };
}
