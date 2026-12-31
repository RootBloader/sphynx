/** What archive.org says about one file. Numbers arrive as text. */
export interface ArchiveFile { name?: string; format?: string; source?: string; size?: string; length?: string; width?: string; height?: string; private?: string }
export interface Video { file: string; size: number; height: number | null; seconds: number }

const PLAYABLE = /\.(?:mp4|m4v|mkv|mov|webm)$/i;
const VIDEO = /\.(?:mp4|m4v|mkv|mov|webm|avi|mpe?g|mpeg4|m2ts|ts|wmv|ogv|flv|vob)$/i;
const PART = /(?:^|[^a-z])(?:part|pt|reel|cd|dis[ck]|chapter|episode|ep|vol)[\s._-]*\d+/i;
/** Downloads from archive.org are often slower than this many bits a second, so larger files would stop to load. */
const SMOOTH = 6_000_000;

/** Seconds, from “5504.57”, “91:44” or “1:31:44”. */
function seconds(length: string | undefined) {
  const parts = String(length ?? '').split(':').map(Number);
  return parts.length <= 3 && parts.every(n => n >= 0) ? parts.reduce((sum, n) => sum * 60 + n, 0) : 0;
}

/** The usual name for a size. A wide film has fewer lines than its name says, so its width counts too. */
function lines(width: number, height: number) {
  for (const [name, w, h] of [[1080, 1800, 1000], [720, 1200, 700], [576, 1000, 560], [480, 600, 400]] as const)
    if (width >= w || height >= h) return name;
  return null;
}

/**
 * Choose what to play from an item that holds one film, usually in several formats. Returns
 * null for a collection of films or a film in parts, because either would play the wrong thing.
 */
export function pickFile(files: ArchiveFile[]): Video | null {
  const videos = files.flatMap(f => {
    const name = String(f?.name ?? ''), size = Number(f?.size), length = seconds(f?.length);
    return VIDEO.test(name) && size > 0 && length > 0 && f.private !== 'true' ? [{ ...f, name, size, length }] : [];
  });
  const longest = Math.max(0, ...videos.map(v => v.length));
  const full = videos.filter(v => v.length >= longest * 0.9);
  // Trailers and samples are short. Anything in between is another film or part of one.
  if (longest < 60 || videos.some(v => v.length < longest * 0.9 && v.length > longest * 0.25)) return null;
  const originals = full.filter(v => v.source === 'original');
  // One film can be there for ten devices, but then every copy has the same length.
  if ((originals.length > 6 && originals.some(v => v.length < longest * 0.99)) || originals.filter(v => PART.test(v.name)).length > 1) return null;

  const choices = full.filter(v => PLAYABLE.test(v.name)).map(v => ({
    file: v.name, size: v.size, seconds: Math.round(v.length), height: lines(Number(v.width) || 0, Number(v.height) || 0),
    smooth: v.size * 8 / v.length <= SMOOTH, mp4: /\.(?:mp4|m4v)$/i.test(v.name),
  }));
  choices.sort((a, b) => Number(b.smooth) - Number(a.smooth) || (b.height ?? 0) - (a.height ?? 0) || Number(b.mp4) - Number(a.mp4) || b.size - a.size);
  const best = choices[0];
  return best ? { file: best.file, size: best.size, height: best.height, seconds: best.seconds } : null;
}
