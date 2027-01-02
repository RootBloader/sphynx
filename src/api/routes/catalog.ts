import { orderVersions, type VersionPreferences } from '../../catalog/versionOrder.ts';
import { Readable } from 'node:stream';
import { ApiError } from '../errors.ts';
import type { FastifyInstance } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { Type as T } from 'typebox';
import { preparationStates, states, type PlayKey, type Preparation, type Title } from '../../contracts.ts';
import type { AppContext } from '../../app.ts';
import { requireSession, authOf } from '../middleware/auth.ts';
import { requireCurrentClient } from '../middleware/clientVersion.ts';
import { HomeVersion, PlayKeySchema as play, ProfileHeaders, AudioLanguage, errors, nullableInt, nullableString } from '../schemas/common.ts';
import type { CatalogService } from '../../catalog/catalog.ts';
import { homeChoices } from '../../catalog/shelves.ts';

const key = T.String({ pattern: '^(movie|tv):[1-9][0-9]{0,8}$' });
const publicState = (state: typeof states[number]) =>
  state === 'account_access_required' || state === 'instant' ? 'ready' : state;
const availability = T.String({ enum: [...new Set(states.map(publicState))] });

function publicItem<T extends { availability: typeof states[number] }>(item: T) {
  return { ...item, availability: publicState(item.availability) };
}

/** An item from the catalog itself, which can have an end to its availability. */
function catalogItem({ discoveryKey, discoveryExpiresAt, ...item }: Title) {
  return { ...publicItem(item), availableUntil: discoveryExpiresAt };
}

function versions(result: Awaited<ReturnType<CatalogService['sources']>>, prefs: VersionPreferences, preparation?: Preparation) {
  const { availability, retryAfterSeconds, sources } = orderVersions(result, prefs);
  return {
    availability: publicState(availability),
    ...(preparation && { preparation }),
    retryAfterSeconds,
    sources: sources.map(({ libraryFileId, availability, ...version }) => version),
  };
}

const title = T.Object({
  key,
  title: T.String(),
  year: nullableInt,
  voteAverage: T.Optional(T.Union([T.Number(), T.Null()])),
  voteCount: T.Optional(nullableInt),
  contentRating: T.Optional(nullableString),
  genres: T.Optional(T.Array(T.String())),
  overview: T.String(),
  posterPath: nullableString,
  availableUntil: T.Optional(T.Integer()),
  backdropPath: nullableString,
  logoPath: T.Optional(T.String()),
  logoURL: T.Optional(T.String()),
  availability,
});
const collection = T.Object({
  id: T.String(),
  name: T.String(),
  posterPath: nullableString,
  overview: T.String(),
});
const person = T.Object({
  id: T.Integer(),
  name: T.String(),
  portrait: nullableString,
  department: nullableString,
});
const credit = T.Object({
  id: T.Optional(T.Integer()),
  name: T.String(),
  role: T.String(),
  portrait: nullableString,
});
const items = T.Array(title);
const season = T.Object({ number: T.Integer(), name: T.String(), episodeCount: T.Integer() });
const episode = T.Object({
  next: T.Optional(T.Object({ episode: T.Optional(T.Integer()), season: T.Optional(T.Integer()) })),
  key: play,
  number: T.Integer(),
  name: T.String(),
  overview: T.String(),
  stillPath: nullableString,
  runtime: T.Optional(nullableInt),
  airDate: T.Optional(nullableString),
  availability,
});
const source = T.Object({
  id: T.String(),
  name: T.String(),
  height: nullableInt,
  hdr: T.Boolean(),
  episodes: T.Optional(T.Array(T.Integer())),
  formats: T.Optional(T.Array(T.String())),
  audio: T.Optional(T.Array(T.String())),
  edition: T.Optional(nullableString),
  codec: nullableString,
  sizeBytes: nullableInt,
  part: T.Optional(T.Integer({ minimum: 1, description: 'Set when this version holds only one part of the episode.' })),
  nextPart: T.Optional(T.String({ description: 'The id of the version that continues this one. Play it next, before the next episode.' })),
});
const versionPreferences = {
  audioLanguage: AudioLanguage,
  automatic: T.Optional(T.Boolean()),
  maxHeight: T.Optional(T.Integer({ minimum: 1, maximum: 16384 })),
  preferHDR: T.Optional(T.Boolean()),
  supportsHDR: T.Optional(T.Boolean()),
};
const preparation = T.Object({
  state: T.String({ enum: [...preparationStates] }),
  progress: T.Optional(T.Number({ minimum: 0, maximum: 1, description: 'Fraction transferred, if known. Only availability determines playback.' })),
}, { description: 'Oldest active server import for this movie or episode. Other versions may already be playable.' });
const sources = T.Object({
  retryAfterSeconds: T.Optional(T.Integer({ minimum: 1 })), availability, sources: T.Array(source),
  preparation: T.Optional(preparation),
});
// Slow optional work can finish in the shared lookup while the app draws
// the detail. A follow-up request joins it and still receives normal errors.
async function ifQuick<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<undefined>(done => {
      timer = setTimeout(() => done(undefined), ms);
    })]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

const detail = T.Object({
  initialSeason: T.Optional(T.Object({
    number: T.Integer(), episodes: T.Array(episode),
    playKey: T.Optional(play), playback: T.Optional(sources),
  })),
  item: title,
  playback: T.Optional(sources),
  seasons: T.Array(season),
  seasonLengths: T.Optional(T.Array(T.Integer({ minimum: 1 }))),
  runtime: nullableInt,
  genres: T.Array(T.String()),
  trailer: nullableString,
  cast: T.Array(credit),
  crew: T.Array(credit),
});
const continueTarget = T.Object({ key, playKey: play, displayLabel:T.Optional(T.String()), watchedAt: T.Integer(), next: T.Boolean() });
const shelf = T.Object({
  id: T.String({ description: 'Stable, and unique within its page.' }),
  name: T.String(),
  style: T.String({ enum: ['posters', 'wide', 'ranked'], description: 'ranked numbers its cards.' }),
  content: T.String({ enum: ['titles', 'continue', 'watchlist', 'downloads'],
    description: 'Anything but titles is a slot. It is always listed. The app fills it from continueWatching, the watchlist or the device, and hides it while it is empty.' }),
  keys: T.Optional(T.Array(key, { description: 'Only with titles.' })),
  hidesWatched: T.Optional(T.Boolean({ description: 'A setting that hides watched titles applies to this shelf.' })),
  personal: T.Optional(T.Boolean({ description: 'Built from watch history. Drop it when the history is reset.' })),
});
const page = T.Object({
  id: T.String({ description: 'Stable. home is always first.' }),
  name: T.String(),
  heading: T.Optional(T.String({ description: 'The title of the page, if it isn’t the name.' })),
  icon: T.Optional(T.String({ description: 'SF Symbol name.' })),
  group: T.String({ enum: ['main', 'genres'], description: 'main pages are tabs.' }),
  grid: T.Optional(T.Array(key, { description: 'Every title on the page, in display order.' })),
  shelves: T.Array(shelf),
});
const hideWatched = (description: string) => T.Optional(T.Boolean({ description }));
const homeShelf = { id: T.String({ enum: homeChoices }), shown: T.Boolean() };
const home = T.Object({
  custom: T.Boolean({ description: 'false while this profile has the standard shelves.' }),
  hideWatched: hideWatched('Hide watched titles on shelves with hidesWatched. Missing until a device saves it, & each keeps its own until then.'),
  shelves: T.Array(T.Object({
    ...homeShelf,
    name: T.String(),
    note: T.Optional(T.String({ description: 'What the name doesn’t say.' })),
  }), { description: 'Everything this profile can have on Home, from top to bottom.' }),
});
const catalog = T.Object({
  version: T.Integer(),
  homeVersion: HomeVersion,
  spotlight: T.Object({ day: T.Integer(), keys: T.Array(key) }),
  items,
  removed: T.Array(key),
  refresh: T.Optional(T.Object({ continueWatchingDays: T.Optional(T.Integer({ minimum: 1, maximum: 365 })) })),
  continueWatching: T.Array(continueTarget, { description: 'Always complete, also with since.' }),
  pages: T.Array(page, { description: 'Always complete, also with since. In the order to show them.' }),
});
const schema = <S extends T.TSchema>(summary: string, success: S, conditional = false, ...refusals: 426[]) => ({
  summary,
  security: [{ session: [] }],
  tags: ['catalog'],
  response: { 200: success, ...(conditional ? { 304: T.Null() } : {}), ...errors(400, 401, 403, 404, 409, 429, 502, 503, ...refusals) },
});

export async function catalogRoutes(server: FastifyInstance, ctx: AppContext, service: CatalogService) {
  const app = server.withTypeProvider<TypeBoxTypeProvider>();
  const preHandler = requireSession(ctx.services.connections);
  app.get(
    '/v1/catalog',
    {
      onRequest: requireCurrentClient,
      preHandler,
      schema: {
        ...schema('Titles this server can play, and the pages that show them', catalog, true, 426),
        querystring: T.Object({ since: T.Optional(T.Integer({ minimum: 0 })) }),
      },
    },
    async (req) => {
      const result = service.catalog(authOf(req).connectionId, req.query.since, authOf(req).profileId);
      return { ...result, items: result.items.map(catalogItem) };
    },
  );
  const account = (summary: string) => ({ ...schema(summary, home), tags: ['account'] });
  app.get('/v1/account/home', {
    preHandler,
    schema: account('The shelves this profile can have on Home'),
  }, async (req) => service.home(authOf(req).connectionId, authOf(req).profileId));
  app.put('/v1/account/home', {
    preHandler,
    schema: {
      ...account('Choose & arrange this profile’s Home shelves'),
      description: 'Send only what changes. shelves has every shelf in the order to show them. One that’s left out of it is turned off & goes last.',
      headers: ProfileHeaders,
      body: T.Object({
        shelves: T.Optional(T.Array(T.Object(homeShelf), { maxItems: homeChoices.length })),
        hideWatched: hideWatched('Hide watched titles on shelves with hidesWatched, on all of this profile’s devices.'),
      }, { additionalProperties: false, minProperties: 1 }),
    },
  }, async (req) => {
    const { connectionId, profileId } = authOf(req);
    const { shelves } = req.body;
    if (shelves && new Set(shelves.map(({ id }) => id)).size !== shelves.length)
      throw new ApiError('INVALID_REQUEST', { detail: 'List each shelf once.' });
    return service.arrangeHome(connectionId, profileId, req.headers['x-profile-generation'] ?? 0, req.body);
  });
  app.delete('/v1/account/home', {
    preHandler,
    schema: { ...account('Go back to the standard Home shelves'), headers: ProfileHeaders },
  }, async (req) => {
    const { connectionId, profileId } = authOf(req);
    return service.arrangeHome(connectionId, profileId, req.headers['x-profile-generation'] ?? 0, { shelves: null });
  });
  app.get(
    '/v1/similar/:key',
    {
      preHandler,
      schema: {
        ...schema('Up to 12 titles like this one that this server can play, best first', T.Object({ items })),
        params: T.Object({ key }),
      },
    },
    async (req) => {
      const row = await service.metadata.title(req.params.key);
      // Without an answer from TMDB, shared genres decide. A late one is saved for the next request.
      const recommended = await ifQuick(service.metadata.recommendations(row), 3000);
      return { items: service.similar(authOf(req).connectionId, row, recommended ?? []).map(catalogItem) };
    },
  );
  app.get(
    '/v1/content',
    {
      preHandler,
      schema: {
        ...schema('Search or load content by canonical key', T.Union([
          T.Object({ items, people: T.Array(person), collections: T.Array(collection), page: T.Integer(), totalPages: T.Integer() }),
          detail, sources, T.Object({ episodes: T.Array(episode) }), T.Object({ url: nullableString }),
          T.Object({ preparation: T.Union([preparation, T.Null()]) }),
        ])),
        querystring: T.Object({
          category: T.Optional(T.Union([T.Literal('movie'), T.Literal('tv'), T.Literal('person'), T.Literal('collection')])),
          q: T.Optional(T.String({ minLength: 1, maxLength: 150, pattern: '\\S' })),
          page: T.Optional(T.Integer({ minimum: 1, maximum: 500 })),
          key: T.Optional(T.Union([key, play])),
          view: T.Optional(T.String({ enum: ['detail', 'art', 'sources', 'open', 'preparation'] })),
          season: T.Optional(T.Integer({ minimum: 0, maximum: 9999 })),
          initialSeason: T.Optional(T.Integer({ minimum: 0, maximum: 9999 })),
          initialEpisode: T.Optional(T.Integer({ minimum: 1, maximum: 99999 })),
          refresh: T.Optional(T.Boolean()),
          ...versionPreferences,
        }),
      },
    },
    async (req, reply) => {
      const c = authOf(req).connectionId;
      const { q, category, page, key, view, season, initialSeason, initialEpisode, refresh, ...preferences } = req.query;
      const invalid = () => new ApiError('INVALID_CONTENT', { detail: 'Specify a search or a compatible content key and view.' });
      if (initialSeason !== undefined && (view !== 'open' || !key?.startsWith('tv:'))) throw invalid();
      if (initialEpisode !== undefined && initialSeason === undefined) throw invalid();
      if (view === 'open' && refresh !== undefined) throw invalid();
      const sourceOptions = refresh !== undefined || Object.keys(preferences).length > 0;
      if (q !== undefined) {
        if (key || view || season !== undefined || sourceOptions) throw invalid();
        if ((page ?? 1) === 1) await service.identify(c, [q], 1500);
        if (ctx.config.catalog.librarySearchOnly) {
          const { items, ...result } = service.searchLibrary(c, q.trim(), page ?? 1, category);
          return { ...result, collections: [], items: items.map(publicItem) };
        }
        const { rows, ...result } = await service.metadata.search(q.trim(), page ?? 1, category, () => !reply.raw.destroyed);
        return { ...result, items: service.items(c, rows).map(publicItem) };
      }
      if (!key || page !== undefined || category !== undefined) throw invalid();
      const series = key.startsWith('tv:');
      const isEpisode = key.startsWith('episode:');
      const preparing = (playKey: PlayKey) => ctx.storage.imports?.preparation(c, playKey);
      if (view === 'preparation') {
        if (series || season !== undefined || sourceOptions) throw invalid();
        return { preparation: preparing(key as PlayKey) ?? null };
      }
      if (season !== undefined) {
        if (!series || view || sourceOptions) throw invalid();
        return { episodes: (await service.episodes(c, key, season)).map(publicItem) };
      }
      if (view !== 'open' && sourceOptions && (series || view === 'art' || view === 'detail')) throw invalid();
      if (isEpisode && view && view !== 'sources') throw invalid();
      if (view === 'sources' || isEpisode) {
        if (series) throw invalid();
        return versions(await service.sources(c, key as PlayKey, { refresh }), preferences, preparing(key as PlayKey));
      }
      if (view === 'art') return service.metadata.titleArt(key);
      const metadata = await service.metadata.title(key, true);
      const opening = view === 'open';
      const lookup = async (playKey: PlayKey) => versions(await service.sources(c, playKey, { refresh }), preferences, preparing(playKey));
      // Catro loads pages ahead of a tap, so opening one must never spend a search. It asks for
      // sources separately once someone is really there.
      const known = async (playKey: PlayKey) => {
        const result = await ifQuick(service.known(c, playKey), 60);
        return result && versions(result, preferences, preparing(playKey));
      };
      const seasons = service.seasons(c, metadata);
      const preview = async () => {
        const regular = seasons.find(s => s.number > 0 && s.episodeCount > 0);
        const preferred = seasons.find(s => s.number === initialSeason) ?? regular ?? seasons.find(s => s.episodeCount > 0);
        if (!preferred) return;
        const number = preferred.number;
        const list = await ifQuick(service.episodes(c, key, number, true), 180);
        if (!list?.length) return;
        const selected = list.find(e => number === initialSeason && e.number === initialEpisode)
          ?? list.find(e => e.number > 0);
        const playback = selected && await known(selected.key);
        return { number, episodes: list.map(publicItem), playKey: playback ? selected?.key : undefined, playback };
      };
      const [row, playback, initial, seasonLengths] = await Promise.all([
        // A missing logo never holds up the page. The lookup goes on for the next request.
        opening ? metadata : ifQuick(service.metadata.withLogo(metadata), 300).then(row => row ?? metadata),
        series ? undefined : opening ? known(key as PlayKey) : !view ? lookup(key as PlayKey) : undefined,
        series && opening ? preview() : undefined,
        service.metadata.seasonLengths(metadata),
      ]);
      const item = publicItem(service.item(c, row, playback?.availability));
      return {
        item, playback, initialSeason: initial,
        runtime: row.runtime_minutes,
        trailer: row.trailer_key,
        cast: JSON.parse(row.cast_json ?? '[]'),
        crew: JSON.parse(row.crew_json ?? '[]'),
        genres: item.genres!, seasons, seasonLengths,
      };
    },
  );
  app.get(
    '/v1/collections/:id',
    {
      preHandler,
      schema: {
        ...schema('Movie collection in provider order', T.Object({ items })),
        params: T.Object({ id: T.Integer({ minimum: 1, maximum: 999999999 }) }),
      },
    },
    async (req) => {
      const c = authOf(req).connectionId;
      const rows = await service.metadata.collection(req.params.id);
      const library = ctx.config.catalog.librarySearchOnly ? service.libraryTitleIds(c, rows.map(row => row.id)) : null;
      return { items: service.items(c, rows.filter(row => !library || library.has(row.id))).map(publicItem) };
    },
  );
  app.get(
    '/v1/people/:id',
    {
      preHandler,
      schema: {
        ...schema(
          'Person and combined movie and television credits',
          T.Object({
            ...person.properties,
            biography: T.String(),
            credits: T.Array(T.Object({ item: title, roles: T.Array(T.String()) })),
            page: T.Integer(),
            totalPages: T.Integer(),
          }),
        ),
        params: T.Object({ id: T.Integer({ minimum: 1, maximum: 999999999 }) }),
        querystring: T.Object({ page: T.Optional(T.Integer({ minimum: 1, maximum: 500 })) }),
      },
    },
    async (req) => {
      const c = authOf(req).connectionId;
      const result = await service.metadata.person(req.params.id, req.query.page ?? 1);
      const library = ctx.config.catalog.librarySearchOnly
        ? service.libraryTitleIds(c, result.credits.map(({ row }) => row.id))
        : null;
      const credits = result.credits.filter(({ row }) => !library || library.has(row.id));
      const titles = service.items(c, credits.map(credit => credit.row));
      return {
        ...result,
        credits: credits.map(({ roles }, index) => ({
          item: publicItem(titles[index]!),
          roles,
        })),
      };
    },
  );
  app.post(
    '/v1/content/downloads',
    {
      preHandler,
      schema: {
        ...schema('Stream ordered episode availability as newline-delimited JSON', T.Unsafe<Readable>({
          content: { 'application/x-ndjson': { schema: { type: 'string', description: 'One { key, result } per line. The result uses the single source response schema.' } } },
        })),
        querystring: T.Object(versionPreferences),
        body: T.Object({
          keys: T.Array(T.String({ pattern: '^episode:[1-9][0-9]{0,8}:[0-9]{1,4}:[1-9][0-9]{0,4}$' }),
            { minItems: 1, maxItems: 32, uniqueItems: true }),
        }, { additionalProperties: false }),
      },
    },
    async (req, reply) => {
      const keys = req.body.keys as PlayKey[];
      if (new Set(keys.map(key => key.slice(0, key.lastIndexOf(':')))).size !== 1)
        throw new ApiError('INVALID_SEASON');
      const controller = new AbortController();
      reply.raw.once('close', () => controller.abort());
      const rows = service.downloadSources(authOf(req).connectionId, keys, controller.signal);
      async function* stream() {
        for await (const row of rows) yield JSON.stringify({ key: row.key, result: versions(row.result, req.query) }) + '\n';
      }
      return reply.type('application/x-ndjson').header('Cache-Control', 'no-store')
        .send(Readable.from(stream(), { objectMode: false }));
    },
  );
  app.get(
    '/v1/watchlist',
    { preHandler, schema: schema('Current account watchlist', T.Object({ items }), true) },
    async (req) => ({ items: service.watchlist(authOf(req).connectionId, authOf(req).profileId).items.map(publicItem) }),
  );
  app.put(
    '/v1/watchlist/:key',
    {
      preHandler,
      schema: {
        ...schema('Save or remove a title', T.Object({ items })),
        params: T.Object({ key }),
        headers: ProfileHeaders,
        body: T.Object({ saved: T.Boolean() }),
      },
    },
    async (req) => {
      const { connectionId, profileId } = authOf(req);
      const result = await service.save(connectionId, req.params.key, req.body.saved, profileId, req.headers['x-profile-generation'] ?? 0);
      return { items: result.items.map(publicItem) };
    },
  );
}
