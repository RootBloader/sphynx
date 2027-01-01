import type { FastifyInstance } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { Type as T, type Static } from 'typebox';
import type { AppContext } from '../../app.ts';
import type { CatalogService } from '../../catalog/catalog.ts';
import type { AuthContext } from '../../services/connections/connectionService.ts';
import type { LongPoll } from '../../services/longPoll.ts';
import { ApiError, notFound } from '../errors.ts';
import { authOf, requireSession } from '../middleware/auth.ts';
import { requireCurrentClient } from '../middleware/clientVersion.ts';
import { errors, PlayKeySchema } from '../schemas/common.ts';

const session = T.String({ format: 'uuid' });
const durationSeconds = T.Union([T.Number({ minimum: 0 }), T.Null()]);
const position = { mediaKey: PlayKeySchema, positionSeconds: T.Number({ minimum: 0 }), durationSeconds };
const player = T.Object({ session, deviceName: T.String(), ...position, paused: T.Boolean(), updatedAt: T.Integer() });
const cursor = T.Optional(T.Integer({ minimum: 0 }));
const ttl = 30_000;
type Player = Static<typeof player> & { owner: number; timer: NodeJS.Timeout; takenOver?: { deviceName: string } };

function current(item: Player, now: number) {
  const { mediaKey, durationSeconds, updatedAt, paused } = item;
  const elapsed = paused ? 0 : Math.max(0, now - updatedAt) / 1000;
  const positionSeconds = Math.min(durationSeconds || Infinity, item.positionSeconds + elapsed);
  return { mediaKey, positionSeconds, durationSeconds };
}

export async function liveRoutes(fastify: FastifyInstance, ctx: AppContext, catalog: CatalogService,
  polls: LongPoll, now: () => number) {
  const app = fastify.withTypeProvider<TypeBoxTypeProvider>();
  const { connections, progress } = ctx.services;
  const preHandler = requireSession(connections);
  const schema = { tags: ['playback'], security: [{ session: [] }] };
  const viewers = new Map<string, { version: number; players: Map<string, Player> }>();
  const key = (c: string, profile: string) => JSON.stringify([c, profile]);
  const viewerKey = ({ connectionId, profileId }: AuthContext) => key(connectionId, profileId);
  const device = ({ sessionId }: AuthContext) => ctx.db.get<{ name: string | null }>(
    'SELECT device_name AS name FROM device_sessions WHERE id=:sessionId', { sessionId })?.name || 'Another device';
  const viewer = (id: string) => {
    if (!viewers.has(id)) viewers.set(id, { version: 0, players: new Map() });
    return viewers.get(id)!;
  };
  function changed(id: string) {
    const state = viewer(id);
    state.version = Math.max(state.version + 1, now());
    polls.wake('presence:' + id);
  }
  function remove(id: string, uuid: string) {
    const state = viewer(id);
    const item = state.players.get(uuid);
    if (!item) return;
    clearTimeout(item.timer);
    state.players.delete(uuid);
    if (!item.takenOver) changed(id);
  }
  function active(auth: AuthContext) {
    const id = viewerKey(auth);
    const state = viewer(id);
    for (const [uuid, item] of state.players)
      if (item.updatedAt + ttl <= now()) remove(id, uuid);
    return state;
  }
  app.addHook('onClose', async () => {
    for (const { players } of viewers.values())
      for (const item of players.values()) clearTimeout(item.timer);
    viewers.clear();
  });

  progress.onChange = (c, profile) => polls.wake('progress:' + key(c, profile));
  catalog.onPublish = c => polls.wake('catalog:' + c);
  app.get('/v1/changes', {
    // Otherwise an old app that's open hears of a change, can't load it & asks again at once.
    onRequest: requireCurrentClient, preHandler, schema: {
      tags: ['sync'], security: schema.security, summary: 'Wait for a catalog, profile or playback change',
      querystring: T.Object({ catalog: cursor, progress: cursor, presence: cursor,
        wait: T.Optional(T.Integer({ minimum: 0, maximum: 25 })) }),
      response: { 200: T.Object({ catalog: T.Integer(), progress: T.Integer(), presence: T.Integer() }), ...errors(400, 401, 426, 429) },
    },
  }, async (req, reply) => {
    reply.header('cache-control', 'private, no-store');
    const auth = authOf(req);
    const { connectionId: c, profileId: profile, sessionId } = auth;
    const sample = () => ({
      catalog: catalog.publish(c), progress: progress.cursor(c, profile), presence: active(auth).version,
    });
    const before = sample();
    const topics = [];
    for (const name of ['catalog', 'progress', 'presence'] as const) {
      if (req.query[name] === undefined) continue;
      if (req.query[name] !== before[name]) return before;
      topics.push(name + ':' + (name === 'catalog' ? c : viewerKey(auth)));
    }
    // Snapshot and subscription share one synchronous turn. Recheck auth after every wait.
    const wait = polls.wait(reply, String(sessionId), topics, (req.query.wait ?? 0) * 1000);
    if (!wait) return before;
    await wait;
    await preHandler(req, reply);
    return sample();
  });

  app.post('/v1/playback/presence', {
    preHandler, schema: {
      ...schema, summary: 'Update a live player without writing watch history',
      body: T.Object({ session, ...position, durationSeconds: T.Optional(durationSeconds), paused: T.Boolean(),
        state: T.Union([T.Literal('started'), T.Literal('progress'), T.Literal('stopped')]) }),
      response: { 200: T.Object({ takenOver: T.Optional(T.Object({ deviceName: T.String() })) }), ...errors(400, 401, 404, 429) },
    },
  }, async req => {
    const auth = authOf(req);
    const id = viewerKey(auth);
    const { players } = active(auth);
    const { state, session, mediaKey, paused, positionSeconds, durationSeconds } = req.body;
    const uuid = session.toLowerCase();
    const previous = players.get(uuid);
    if (previous && previous.owner !== auth.sessionId) throw notFound('Playback session');
    if (state === 'stopped') {
      remove(id, uuid);
      return {};
    }
    if (previous?.takenOver) return { takenOver: previous.takenOver };
    if (!previous && players.size >= 100) throw new ApiError('TOO_MANY_ATTEMPTS', { retryAfterSeconds: 30 });
    clearTimeout(previous?.timer);
    players.set(uuid, { owner: auth.sessionId, deviceName: previous?.deviceName ?? device(auth),
      session, mediaKey, positionSeconds, durationSeconds: durationSeconds ?? null, paused, updatedAt: now(),
      timer: setTimeout(() => remove(id, uuid), ttl).unref() });
    if (!previous || previous.paused !== paused || previous.mediaKey !== mediaKey || state === 'started') changed(id);
    return {};
  });

  app.get('/v1/playback/presence', {
    preHandler, schema: {
      ...schema, summary: 'Other devices playing on this profile',
      response: { 200: T.Object({ version: T.Integer(), sessions: T.Array(player) }), ...errors(401) },
    },
  }, async (req, reply) => {
    reply.header('cache-control', 'private, no-store');
    const auth = authOf(req);
    const { version, players } = active(auth);
    const sessions = [...players.values()].filter(item => item.owner !== auth.sessionId && !item.takenOver)
      .map(item => ({ session: item.session, deviceName: item.deviceName, paused: item.paused,
        updatedAt: item.updatedAt, ...current(item, now()) }));
    return { version, sessions };
  });

  app.post('/v1/playback/presence/:session/takeover', {
    preHandler, schema: {
      ...schema, summary: 'Claim another player’s current position once',
      params: T.Object({ session }), response: { 200: T.Object(position), ...errors(400, 401, 404) },
    },
  }, async req => {
    const auth = authOf(req);
    const item = active(auth).players.get(req.params.session.toLowerCase());
    if (!item || item.owner === auth.sessionId || item.takenOver) throw notFound('Playback session');
    item.takenOver = { deviceName: device(auth) };
    changed(viewerKey(auth));
    return current(item, now());
  });
}
