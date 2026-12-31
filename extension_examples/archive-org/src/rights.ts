import { films, publicDomain } from './films.ts';

export interface KnownFilm { tmdb: number; year: number; title: string; ids: string[] }

export const knownFilms: ReadonlyMap<number, KnownFilm> =
  new Map(films.map(([tmdb, year, title, ids]) => [tmdb, { tmdb, year, title, ids }]));
const listed: ReadonlySet<number> = new Set(publicDomain);

/**
 * Copyright on a film published in the United States ends after 95 calendar years. Later films
 * count only when Wikidata gives a reason that holds there, such as a copyright that wasn't
 * renewed, or has a source for an American film. update-films.ts has the exact rules.
 * archive.org's own license marks come from whoever uploaded the file, so they aren't used.
 */
export function isPublicDomain(tmdb: number, year: number | null, now: number): boolean {
  return listed.has(tmdb) || (year !== null && year > 1870 && year <= new Date(now).getUTCFullYear() - 96);
}
