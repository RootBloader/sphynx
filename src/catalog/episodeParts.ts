import type { Source } from '../contracts.ts';
import type { Database } from '../database/db.ts';
import { episodeMarker, isSampleFile, numberedFile } from '../media/fileInfo.ts';
import { inExtrasFolder } from './libraryMetadata.ts';
import { technical, words } from './specials.ts';

const namesPart = /\b(?:part|pt)\b|\(\d\)|\b(?:I{2,3}|[1-4])$/i;
const counts: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, i: 1, ii: 2, iii: 3 };
const count = '([1-4]|one|two|three|four|i{1,3})(?![\\p{L}\\p{N}])';
const partLabel = new RegExp(`(?<![\\p{L}\\p{N}])(?:part|pt) ?-? ?${count}`, 'iu');
const another = new RegExp(`^ *(?:[&+,-]|and)? *(?:(?:part|pt) ?)?${count}`, 'iu');
const value = (text: string) => counts[text.toLowerCase()] ?? Number(text);

/**
 * Whether TMDB lists two broadcasts as this one episode: it runs at least 1.6 times as long as
 * the season's median, & its own title doesn't name a part. "Part 1" in any other file name is
 * just a title, because most two-part stories are two episodes on TMDB as well.
 */
export function isDouble(episode: { name: string; runtime?: number | null }, season: readonly { runtime?: number | null }[]): boolean {
  const lengths = season.flatMap(e => e.runtime ? [e.runtime] : []).sort((a, b) => a - b);
  return !!episode.runtime && lengths.length >= 4 && episode.runtime >= 1.6 * lengths[lengths.length >> 1]! && !namesPart.test(episode.name.trim());
}

function read(name: string, season: number) {
  const base = numberedFile(name.split(/[\\/]/).at(-1)!, season), marker = episodeMarker(base);
  if (marker?.episodes.length !== 1) return;
  const rest = base.slice(marker.end).replace(/[._]/g, ' '), hit = partLabel.exec(rest);
  const after = hit ? rest.slice(hit.index + hit[0].length) : '', next = another.exec(after);
  // "Part 1 & 2" and "Part 1-2" hold the whole episode.
  const part = hit && !(next && value(next[1]!) === value(hit[1]!) + 1) ? value(hit[1]!) : undefined;
  const label = words(hit ? rest.slice(0, hit.index) + ' ' + after : rest), end = label.findIndex(word => technical.test(word));
  return {
    season: marker.season, episode: marker.episodes[0]!, part, show: words(base.slice(0, marker.index)).join(' '),
    title: label.slice(0, end < 0 ? undefined : end).join(' '), label: label.join(' '),
  };
}

interface PartFile {
  name: string; size: number | null; path?: string; id?: number;
  /** Stored as an item of its own, so only the same name shows that it belongs here. */
  apart?: boolean;
}

/** The video files stored with this one: in the same item, or in the same folder when each file is its own item. */
function filesBeside(db: Database, id: number): PartFile[] {
  const own = db.get<{ item: number; path: string; instance: string; connection: string }>(
    `SELECT i.id item,f.path,i.instance_id instance,i.connection_id connection
     FROM library_files f JOIN library_items i ON i.id=f.library_item_id WHERE f.id=:id`, { id });
  if (!own) return [];
  const inItem = db.all<PartFile>('SELECT id,short_name name,path,size_bytes size FROM library_files WHERE library_item_id=:item AND is_video=1', { item: own.item });
  if (inItem.length > 1) return inItem;
  const folder = own.path.slice(0, own.path.lastIndexOf('/') + 1);
  return db.all<PartFile>(
    `SELECT f.id,f.short_name name,f.path,f.size_bytes size FROM library_items i JOIN library_files f ON f.library_item_id=i.id AND f.is_video=1
     WHERE i.instance_id=:instance AND i.connection_id=:connection
       AND substr(f.path,1,length(:folder))=:folder AND instr(substr(f.path,length(:folder)+1),'/')=0`,
    { instance: own.instance, connection: own.connection, folder }).map(f => ({ ...f, apart: f.id !== id }));
}

/** The same for a release that isn't in the library, as far as its file list is known. */
const filesIn = (db: Database, releaseId: string, season: number, episode: number) => db.all<PartFile>(
  `SELECT name,bytes size FROM release_episode_files
   WHERE release_id=:releaseId AND season=:season AND episode BETWEEN :episode-3 AND :episode+3`, { releaseId, season, episode });

/**
 * The parts that belong to one version, in order. They share its episode number, or count on
 * from it under the same title: "S02E01 Name Part 1", "S02E02 Name Part 2".
 */
function partsOf(source: Source, files: PartFile[], season: number): Map<number, PartFile> {
  const own = read(source.name, season)!, found = new Map<number, { file: PartFile; same: boolean }>();
  for (const file of files) {
    const it = read(file.name, season);
    if (!it || it.season !== own.season || it.show !== own.show || isSampleFile(file.name, file.size) || inExtrasFolder(file.path ?? file.name)) continue;
    if (!it.part) {
      // The release has the whole episode as well, & that's the file it plays.
      if (!own.part && it.episode === own.episode) return new Map();
      continue;
    }
    const same = it.label === own.label;
    if (file.apart && !same) continue;
    if (it.episode !== own.episode && !(own.part && own.title && it.title === own.title && it.episode - own.episode === it.part - own.part)) continue;
    // Of several copies, take the one named like this version. Otherwise the largest.
    const best = found.get(it.part);
    if (!best || (same !== best.same ? same : (file.size ?? 0) > (best.file.size ?? 0))) found.set(it.part, { file, same });
  }
  const parts = new Map([...found].map(([part, { file }]) => [part, file]));
  if (own.part) parts.set(own.part, { name: source.name, size: source.sizeBytes, ...(source.libraryFileId != null && { id: source.libraryFileId }) });
  return new Map([...parts].sort(([a], [b]) => a - b));
}

/**
 * Lists every part of a double episode that a release keeps in several files, & links each to
 * the next. Only for an episode that passes `isDouble`. Versions with the whole episode stay as
 * they are.
 */
export function splitVersions(db: Database, sources: Source[], season: number, options: {
  /** The release behind a version that isn't in the library yet. */
  releaseId: (source: Source) => string | undefined;
  playable: (fileId: number) => boolean;
  id: (source: Source, part: number, fileId?: number) => string;
}): Source[] {
  const inLibrary = new Map(sources.flatMap(s => s.libraryFileId == null ? [] : [[s.libraryFileId, s] as const]));
  const used = new Set<string>();
  return sources.flatMap(source => {
    if (used.has(source.id)) return [];
    const own = read(source.name, season), file = source.libraryFileId, releaseId = file == null ? options.releaseId(source) : undefined;
    if (!own || (file != null && !own.part)) return [source];
    const files = file != null ? filesBeside(db, file).filter(f => f.id === file || options.playable(f.id!))
      : releaseId ? filesIn(db, releaseId, own.season, own.episode) : [];
    const parts = [...partsOf(source, files, season)].map(([part, { id, name, size }]): Source => {
      const listed = id == null ? undefined : inLibrary.get(id);
      return { ...(listed ?? source), id: listed?.id ?? options.id(source, part, id), name, sizeBytes: size, libraryFileId: id ?? null, part };
    }).filter(part => !used.has(part.id));
    for (const [i, part] of parts.entries()) {
      used.add(part.id);
      const next = parts[i + 1];
      if (next && next.part === part.part! + 1) part.nextPart = next.id;
    }
    return parts.length ? parts : [source];
  });
}
