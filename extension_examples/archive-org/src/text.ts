export const archiveId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(id);

/**
 * New color, music or commentary can have a copyright of its own. Skip those, disc copies, trailers
 * and clips. The turner_video items are clips that carry the full title of their film.
 */
const EDITED = /colou?ri[sz]ed|in colou?r\b|\bcolou?r version|commentary|rifftrax|mst3k|re-?scored|new score|criterion|blu-?ray|\bbd-?rip|rarbg|\byts\b|y-?2-?mate|trailer|\bclips?\b|excerpt|\bpreview\b|turner video|credits\b/i;
export const isEdited = (text: string) => EDITED.test(text.replace(/[_.]+/g, ' '));

/** Lowercase words without accents or punctuation, so “Way Down East” equals "Way-Down East". */
export const words = (text: string) => text.normalize('NFKD').replace(/\p{M}+/gu, '').replace(/['’`]/g, '').replace(/&/g, ' and ')
  .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** “General, The” is “The General”. */
const plain = (text: string) => words(text.replace(/^(.+), (the|an?)(?=$| ?\()/i, '$2 $1'));

/**
 * Whether an upload's own title and year name this film. Uploaders write anything here, so the
 * title may be followed only by its year, and one of the two has to say the right year.
 */
export function namesFilm(found: { title?: string | string[]; year?: string | number; date?: string }, title: string, year: number): boolean {
  const name = plain(String(Array.isArray(found.title) ? found.title[0] : found.title ?? '')), wanted = plain(title);
  if (!wanted || (name !== wanted && !name.startsWith(wanted + ' '))) return false;
  const rest = name.slice(wanted.length).trim();
  const own = /^(1[89]\d\d)(?: |$)/.exec(rest)?.[1];
  if (rest && !own) return false;
  const said = Number(own ?? found.year ?? found.date?.slice(0, 4));
  return Math.abs(said - year) <= 1;
}

/** A title as part of a file name and of a path. */
export const fileTitle = (title: string) => title.replace(/[\\/]+/g, '-').replace(/[\x00-\x1f<>]+/g, ' ').trim();
