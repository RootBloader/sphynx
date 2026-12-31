import {
  ExtensionError, TtlCache,
  type Context, type DiscoveredRelease, type ExtensionDefinition, type Fetch, type Integration,
} from '#sdk';
import { downloadLink, idQueries, search, video, type Found } from './client.ts';
import { isPublicDomain, knownFilms, type KnownFilm } from './rights.ts';
import { fileName, Shelf, toItem, type Checked, type Film } from './shelf.ts';
import { archiveId, isEdited, namesFilm } from './text.ts';

const HOUR = 3_600_000, DAY = 24 * HOUR;
/** Copies to look into for one film. Each takes a request. */
const COPIES = 4;
/** A copy that was only matched by its title has to be at least this large and long, or it's probably a clip. */
const FILM_BYTES = 50_000_000, FILM_SECONDS = 300;
/** Shorts can be searched for, but only longer films are featured. */
const FEATURE_SECONDS = 40 * 60;
/** Read a copy's files again after this long, in case archive.org replaced or removed them. */
const CHECK_AGAIN = 30 * DAY;
/** Save an unfinished list after this many requests. A long one takes several runs, because Sphynx stops a task after 10 minutes. */
const SAVE_EVERY = 25;

export interface ArchiveOptions {
  fetch?: Fetch;
  now?: () => number;
  /** Replaces the built-in list in tests. */
  films?: ReadonlyMap<number, KnownFilm>;
}

export function createArchive({ fetch: request = fetch, now = Date.now, films = knownFilms }: ArchiveOptions = {}): ExtensionDefinition {
  const shelf = new Shelf();
  /** Copies looked into lately. Null means it can't be played as one film. */
  const seen = new TtlCache<string, Film | null>(2000, now);
  const owners = new Map([...films.values()].flatMap(film => film.ids.map(id => [id, film] as const)));

  async function look(ctx: Context, id: string, title: string, year: number | null): Promise<Film | null> {
    const known = seen.get(id);
    if (known !== undefined) return known;
    await ctx.slot();
    const found = await video(ctx, request, id);
    const film = found && { id, title, year, ...found, checkedAt: now() };
    seen.set(id, film, 6 * HOUR);
    return film;
  }

  /**
   * A copy that a search offered earlier, perhaps before a restart. The name it was offered under
   * has the title and year Sphynx knows the film by, so that comes before anything remembered.
   */
  async function recall(ctx: Context, id: string, name?: string): Promise<Film | null> {
    const named = /^(.+) \((\d{4})\)/.exec(name ?? ''), owner = owners.get(id);
    const film = seen.get(id) ?? await shelf.findAnywhere(id) ?? await look(ctx, id, owner?.title || id, owner?.year ?? null);
    return film && named ? { ...film, title: named[1]!, year: Number(named[2]) } : film;
  }

  const shared: Integration = {
    // archive.org counts by address, so the library and its search share one budget.
    limit: ({ settings }) => ({ key: 'archive.org', perMinute: settings.requestsPerMinute as number | undefined }),
    async test(ctx) {
      await ctx.slot();
      if (!(await search(ctx, request, 'collection:feature_films', 1)).length)
        throw new ExtensionError('invalid_response', 'archive.org search found no films at all');
    },
  };

  /** This week's views for each copy. One that is gone from archive.org is missing here too. */
  async function views(ctx: Context, ids: string[]) {
    const result = new Map<string, number>();
    for (const { query, count } of idQueries(ids)) {
      await ctx.slot();
      for (const { identifier, week } of await search(ctx, request, query, count))
        result.set(identifier, Number(week) || 0);
    }
    return result;
  }

  async function updateFeatured(ctx: Context) {
    const wanted = Number(ctx.settings.featured ?? 200);
    const last = await ctx.state.get<{ at: number; wanted: number }>('featuredRun');
    if (last?.wanted === wanted && now() - last.at < DAY - HOUR / 2) return;

    const fresh = <T extends Checked>(entries: T[]) => entries.filter(entry => now() - entry.checkedAt < CHECK_AGAIN);
    const before = await shelf.featured(ctx), old = new Map(fresh(before).map(film => [film.id, film]));
    const rejected = new Map(fresh(await shelf.rejected(ctx)).map(copy => [copy.id, copy]));
    const next = new Map<string, Film>();
    if (wanted > 0) {
      const eligible = [...films.values()].filter(film => film.title && isPublicDomain(film.tmdb, film.year, now()));
      const week = await views(ctx, eligible.flatMap(film => film.ids));
      const ranked = eligible.map(film => {
        const ids = film.ids.filter(id => week.has(id)).sort((a, b) => week.get(b)! - week.get(a)!);
        return { film, ids, views: week.get(ids[0] ?? '') ?? -1 };
      }).filter(entry => entry.ids.length).sort((a, b) => b.views - a.views);
      // An answer without films is a fault at archive.org. Keep the list there is.
      if (!ranked.length) throw new ExtensionError('invalid_response', 'archive.org knows none of the films');
      let read = 0;
      for (const { film, ids } of ranked) {
        if (next.size >= wanted) break;
        for (const id of ids.slice(0, COPIES)) {
          if (rejected.has(id)) continue;
          let copy = old.get(id);
          if (!copy) {
            const found = await look(ctx, id, film.title, film.year);
            if (found && found.seconds >= FEATURE_SECONDS) copy = found;
            else rejected.set(id, { id, checkedAt: now() });
          }
          if (copy) next.set(id, copy);
          // Films from the last list stay until this one is complete.
          if (!old.has(id) && ++read % SAVE_EVERY === 0) await shelf.feature(ctx, [...new Map([...before.map(film => [film.id, film] as const), ...next]).values()], [...rejected.values()]);
          if (copy) break;
        }
      }
    }
    await shelf.feature(ctx, [...next.values()], [...rejected.values()]);
    await ctx.state.set('featuredRun', { at: now(), wanted });
    const known = new Set(before.map(film => film.id));
    ctx.log('info', `Featured films updated: ${next.size}, ${[...next.keys()].filter(id => !known.has(id)).length} of them new`);
  }

  /** What to ask archive.org for, and which answers are this film. */
  function copiesOf(title: string, year: number, ids: string[]) {
    // The index keeps apostrophes, so “gullivers travels” would miss most copies of “Gulliver's Travels”.
    const phrase = title.replace(/[’`]/g, "'").replace(/["\\]+/g, ' ').trim();
    const known = ids.length ? `identifier:(${ids.slice(0, 30).map(id => `"${id}"`).join(' OR ')}) OR ` : '';
    return {
      query: `${known}(title:"${phrase}" AND NOT title:(trailer OR colorized))`,
      fits: (found: Found) => ids.includes(found.identifier) ||
        (Number(found.item_size) >= FILM_BYTES && !isEdited(`${found.identifier} ${found.title}`) && namesFilm(found, title, year)),
    };
  }

  return {
    integrations: {
      library: {
        ...shared,
        configure(ctx) { shelf.open(ctx); },
        dispose(instance) { shelf.close(instance); },
        tasks: { feature: updateFeatured },
        storage: {
          async *list(ctx) { yield (await shelf.films(ctx)).map(toItem); },
          revision: ctx => shelf.revision(ctx),
          async get(ctx, { ref, contentId }) {
            const film = await shelf.find(ctx, ref ?? contentId ?? '');
            return film ? toItem(film) : null;
          },
          link(_ctx, { item, file }) {
            if (!archiveId(item)) throw new ExtensionError('request', 'Invalid archive.org reference');
            // The address doesn't expire. archive.org forwards it to the server that has the file.
            return { url: downloadLink(item, file), expiresInMs: DAY };
          },
        },
      },
      search: {
        ...shared,
        discovery: {
          async search(ctx, { mode, type, key, title, year, limit }) {
            const tmdb = Number(key.split(':')[1]);
            // Most titles stop here, without a request. That is what makes it cheap to scan popular ones.
            if (mode !== 'search' || type !== 'movie' || !isPublicDomain(tmdb, year, now())) return [];
            const known = films.get(tmdb), released = year ?? known?.year;
            if (!released) return [];
            const { query, fits } = copiesOf(title, released, known?.ids ?? []);
            await ctx.slot();
            const copies = (await search(ctx, request, query, 50)).filter(fits).slice(0, Math.min(COPIES, limit));
            const looked = (await Promise.all(copies.map(copy => look(ctx, copy.identifier, title, released)))).filter(film => film !== null);
            const longest = Math.max(0, ...looked.map(film => film.seconds));
            return looked.flatMap((film): DiscoveredRelease[] => {
              // Wikidata ties these to the film. The others were matched by title and year.
              const exact = !!known?.ids.includes(film.id);
              if (film.seconds < longest * 0.6 || (!exact && film.seconds < FILM_SECONDS)) return [];
              return [{ releaseId: film.id, name: fileName(film), sizeBytes: film.size, ...(exact && { key }) }];
            });
          },
        },
        acquisition: {
          async check(ctx, releaseIds) {
            const copies = await Promise.all(releaseIds.map(id => recall(ctx, id)));
            return copies.flatMap(film => film ? [{ releaseId: film.id, name: fileName(film), files: [{ path: film.file, size: film.size }] }] : []);
          },
          // Nothing is copied. The film stays on archive.org and only joins the library's list.
          async add(ctx, { releaseId, name }) {
            const film = await recall(ctx, releaseId, name);
            if (!film) throw new ExtensionError('not_found', 'archive.org no longer has this film');
            if (!await shelf.add(film)) throw new ExtensionError('configuration', 'The archive.org library is turned off');
            return { item: { kind: 'film', ref: film.id }, name: fileName(film), files: [{ path: film.file, size: film.size }] };
          },
          async status(_ctx, { releaseId }) {
            const film = await shelf.findAnywhere(releaseId);
            return film ? { state: 'ready', progress: 1, item: { kind: 'film', ref: film.id }, name: fileName(film), files: [{ path: film.file, size: film.size }] }
              : { state: 'failed' };
          },
        },
      },
    },
  };
}
