import type { CatalogService } from '../../catalog/catalog.ts';
import { Type } from 'typebox';
import type { FastifyInstance } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { AppContext } from '../../app.ts';
import { ApiError } from '../errors.ts';
import { authOf, requireSession } from '../middleware/auth.ts';
import { errors, HomeVersion, ProfileHeaders } from '../schemas/common.ts';
import { homeShelves } from '../../catalog/shelves.ts';
import { FINISH_WINDOW } from '../../services/progress/progressService.ts';

const ProgressRecord = Type.Object({
  mediaKey: Type.String(),
  positionSeconds: Type.Number(),
  durationSeconds: Type.Union([Type.Number(), Type.Null()]),
  completed: Type.Boolean(),
  hidden: Type.Boolean(),
  watchedAt: Type.Integer(),
  updatedAt: Type.Integer(),
  version: Type.Integer(),
  rewatch: Type.Boolean({ description: 'Played again after it was finished' }),
});

const FinishRule = Type.Object({ fraction: Type.Number(), minSeconds: Type.Number(), maxSeconds: Type.Number() });

const ProgressUpdate = Type.Object(
  {
    mediaKey: Type.String({ maxLength: 120 }),
    positionSeconds: Type.Number({ minimum: 0 }),
    durationSeconds: Type.Optional(Type.Union([Type.Number({ minimum: 0 }), Type.Null()])),
    watchedAt: Type.Integer({ minimum: 0, description: 'Device clock, ms since epoch' }),
    completed: Type.Optional(Type.Boolean()),
    stopped: Type.Optional(Type.Boolean({ description: 'Playback explicitly closed at this position' })),
    throughEpisode: Type.Optional(Type.Integer({ minimum: 1, maximum: 99999, description: 'Last episode in a confirmed combined file' })),
    hidden: Type.Optional(Type.Boolean({ description: 'true removes it from Continue Watching' })),
    rewatch: Type.Optional(Type.Boolean({ description: 'true when the device knows it was finished or marked as played before this' })),
    finishWindowSeconds: Type.Optional(Type.Integer({ minimum: 0, maximum: 86400,
      description: 'How close to the end this device keeps a paused player alive. Without it, a player that goes quiet is never taken for lost' })),
  },
  { additionalProperties: false },
);

export async function progressRoutes(fastify: FastifyInstance, ctx: AppContext, catalog: CatalogService) {
  const app = fastify.withTypeProvider<TypeBoxTypeProvider>();
  const { progress } = ctx.services;
  const session = requireSession(ctx.services.connections);

  // At most one outstanding retry per viewer and series. Re-read the anchor
  // when it fires so replaying, hiding or resetting during backoff wins.
  const retries = new Map<string, NodeJS.Timeout>();
  let idleTimer: NodeJS.Timeout | undefined;
  let closed = false;
  app.addHook('onClose', async () => {
    closed = true;
    clearTimeout(idleTimer);
    for (const timer of retries.values()) clearTimeout(timer);
    retries.clear();
  });
  async function check(c: string, profile: string, tmdb: number, attempt = 0): Promise<boolean> {
    const id = JSON.stringify([c, profile, tmdb]);
    if (closed) return false;
    const retry = await catalog.checkSuccessor(c, tmdb, profile).catch(() => 15);
    if (!retry || closed) return false;
    if (!retries.has(id) && retries.size < 256 && attempt < 2) {
      const timer = setTimeout(() => {
        retries.delete(id);
        void check(c, profile, tmdb, attempt + 1);
      }, Math.min(2_147_483_647, Math.max(retry, attempt ? 60 : 15) * 1000));
      retries.set(id, timer.unref());
    }
    return true;
  }

  // One wake-up for the earliest persisted deadline. Seeks and fresh reports
  // replace the deadline in the same transaction as the playback position.
  function scheduleIdleCheck() {
    if (closed || idleTimer) return;
    const delay = progress.nextIdleDelay();
    if (delay === undefined) return;
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      try {
        for (const row of progress.finishIdle()) {
          const [kind, tmdb, season] = row.media_key.split(':');
          if (kind === 'episode' && Number(season) > 0) void check(row.connection_id, row.profile_id, Number(tmdb));
        }
        scheduleIdleCheck();
      } catch {
        app.log.error({ source: 'Playback' }, 'Couldn’t save where someone stopped watching. Trying again in 15 seconds');
        idleTimer = setTimeout(() => { idleTimer = undefined; scheduleIdleCheck(); }, 15000).unref();
      }
    }, Math.min(delay, 35000)).unref();
  }
  scheduleIdleCheck();

  app.post('/v1/account/reset', {
    preHandler: session,
    // Check before Fastify coerces numbers or strings into boolean true.
    preValidation: async req => {
      if (req.body?.confirm !== true || !Number.isSafeInteger(req.body.generation)) {
        throw new ApiError('INVALID_REQUEST', { detail: 'Confirm the reset with the current profile generation.' });
      }
    },
    schema: {
      tags: ['account'], security: [{ session: [] }],
      summary: 'Reset watch history, watchlist, Home shelves and alert preferences for the signed-in profile',
      description: 'Confirm with the current generation from GET /v1/progress. Preserves sign-in, PIN, photo and shared library.',
      querystring: Type.Object({}, { maxProperties: 0 }),
      body: Type.Object({ confirm: Type.Literal(true), generation: Type.Integer({ minimum: 0 }) }, { maxProperties: 2 }),
      response: { 200: Type.Object({ generation: Type.Integer() }), ...errors(400, 401, 409) },
    },
  }, async (req, reply) => {
    reply.header('cache-control', 'private, no-store');
    const { connectionId, profileId } = authOf(req);
    return progress.resetProfile(connectionId, profileId, req.body.generation);
  });

  app.post('/v1/progress/keep-alive', {
    preHandler: session,
    schema: {
      tags: ['progress'], security: [{ session: [] }],
      summary: 'Keep a paused near-end checkpoint active without changing watch history',
      body: Type.Object({ mediaKey: Type.String({ maxLength: 120 }), watchedAt: Type.Integer({ minimum: 0 }) }),
      response: { 204: Type.Null(), ...errors(400, 401) },
    },
  }, async (req, reply) => {
    const { connectionId, profileId } = authOf(req);
    progress.keepAlive(connectionId, profileId, req.body.mediaKey, req.body.watchedAt);
    return reply.code(204).send(null);
  });

  app.get(
    '/v1/progress',
    {
      preHandler: session,
      schema: {
        tags: ['progress'],
        summary: 'Watch progress changed since a cursor, or for given media keys',
        security: [{ session: [] }],
        querystring: Type.Object({
          since: Type.Optional(Type.Integer({ minimum: 0 })),
          mediaKey: Type.Optional(Type.Array(Type.String({ maxLength: 120 }), { maxItems: 200 })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000, default: 500 })),
        }),
        response: { 200: Type.Object({ generation: Type.Integer(), records: Type.Array(ProgressRecord), cursor: Type.Integer(),
          finishWindow: Type.Optional(Type.Object({ movie: FinishRule, episode: FinishRule }, {
            description: 'Stopping this close to the end finishes a video: a share of its length, within limits. Anything that is not a film follows episode' })),
          homeVersion: HomeVersion,
          watchlistKeys: Type.Optional(Type.Array(Type.String())) }), ...errors(401) },
      },
    },
    async (req, reply) => {
      reply.header('cache-control', 'private, no-store');
      const { connectionId, profileId } = authOf(req);
      const page = { generation: progress.generation(connectionId, profileId), ...progress.list(connectionId, {
        since: req.query.since,
        mediaKeys: req.query.mediaKey,
        limit: req.query.limit ?? 500,
      }, profileId) };
      if (req.query.since === undefined || req.query.mediaKey) return page;
      // Share the progress poll. Avoid rebuilding availability for every saved title
      // until the client sees a membership or ordering change.
      const watchlistKeys = ctx.db.all<{ key: string }>(
        `SELECT t.media_type||':'||t.tmdb_id AS key FROM watchlist w JOIN titles t ON t.id=w.title_id
         WHERE w.connection_id=:connectionId AND w.profile_id=:profileId ORDER BY w.added_at DESC,t.id`,
        { connectionId, profileId },
      ).map(row => row.key);
      const homeVersion = homeShelves(ctx.db, connectionId, profileId).version;
      return { ...page, watchlistKeys, finishWindow: FINISH_WINDOW, ...(homeVersion !== undefined && { homeVersion }) };
    },
  );

  app.post(
    '/v1/progress',
    {
      preHandler: session,
      schema: {
        tags: ['progress'],
        summary: 'Report watch progress, one update or a batch from an offline queue',
        description:
          'Each update is applied only if its watchedAt is newer than the stored one (ties go to the further position). ' +
          'The response holds the stored record for every key, so the device can adopt a newer position from another device.',
        security: [{ session: [] }],
        headers: ProfileHeaders,
        body: Type.Object({ updates: Type.Array(ProgressUpdate, { minItems: 1, maxItems: 100 }) }, { additionalProperties: false }),
        response: {
          200: Type.Object({
            continuationPending: Type.Optional(Type.Boolean()),
            results: Type.Array(Type.Object({ applied: Type.Boolean(), record: ProgressRecord })),
          }),
          ...errors(400, 401, 409),
        },
      },
    },
    async (req) => {
      const { connectionId, profileId } = authOf(req);
      const results = ctx.db.transaction(() => {
        progress.requireGeneration(connectionId, profileId, req.headers['x-profile-generation'] ?? 0);
        return req.body.updates.map((u) => progress.apply(connectionId, u, profileId));
      });
      scheduleIdleCheck();
      // One lookup per changed series. A whole season still costs only
      // one check. Serialize a large offline backlog behind one response deadline.
      const shows = new Set<number>();
      for (const { applied, record } of results) {
        const [kind, tmdb, season] = record.mediaKey.split(':');
        if (applied && kind === 'episode' && Number(season) > 0 && !record.hidden &&
            (record.completed || record.positionSeconds < 10)) shows.add(Number(tmdb));
      }
      if (shows.size) {
        const work = async () => {
          let pending = false;
          for (const tmdb of shows) {
            if (await check(connectionId, profileId, tmdb)) pending = true;
          }
          return pending;
        };
        const timeout = AbortSignal.timeout(2000);
        const pending = await Promise.race([
          work(),
          new Promise<boolean>(resolve => timeout.addEventListener('abort', () => resolve(true), { once: true })),
        ]);
        if (pending) return { results, continuationPending: true };
      }
      return { results };
    },
  );

  app.get(
    '/v1/history',
    {
      preHandler: session,
      schema: {
        tags: ['progress'],
        summary: 'Recently finished items',
        security: [{ session: [] }],
        querystring: Type.Object({ limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500, default: 100 })) }),
        response: {
          200: Type.Object({
            items: Type.Array(Type.Object({ mediaKey: Type.String(), watchedAt: Type.Integer(), completed: Type.Boolean() })),
          }),
          ...errors(401),
        },
      },
    },
    async (req) => ({ items: progress.history(authOf(req).connectionId, req.query.limit ?? 100, authOf(req).profileId) }),
  );
}
