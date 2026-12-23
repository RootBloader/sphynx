import type { FastifyInstance } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { Type as T } from 'typebox';
import type { AppContext } from '../../app.ts';
import type { WatchlistAlerts } from '../../notifications/watchlist.ts';
import { ApiError } from '../errors.ts';
import { authOf, requireSession } from '../middleware/auth.ts';
import { errors, PlayKeySchema, ProfileHeaders } from '../schemas/common.ts';

const fields = {
  enabled: T.Boolean(),
  minHeight: T.Integer({ enum: [0, 720, 1080, 2160] }),
  months: T.Integer({ minimum: 1, maximum: 24 }),
};
const settings = T.Object(fields);

export async function notificationRoutes(fastify: FastifyInstance, ctx: AppContext, alerts: WatchlistAlerts) {
  const app = fastify.withTypeProvider<TypeBoxTypeProvider>();
  const preHandler = requireSession(ctx.services.connections);
  const schema = { tags: ['account'], security: [{ session: [] }] };
  app.put(
    '/v1/account/notifications/inbox',
    {
      preHandler,
      schema: {
        ...schema,
        summary: 'Enroll for local alerts, acknowledge displayed events and fetch pending alerts',
        body: T.Object(
          {
            timeZone: T.String({ minLength: 1, maxLength: 100 }),
            acknowledged: T.Array(T.String({ format: 'uuid' }), { maxItems: 64 }),
          },
          { additionalProperties: false },
        ),
        response: {
          200: T.Object({
            items: T.Array(T.Object({ id: T.String(), label: T.String(), playKey: PlayKeySchema, title: T.String() })),
          }),
          ...errors(400, 401),
        },
      },
    },
    async (req) => {
      const { timeZone, acknowledged } = req.body;
      try {
        new Intl.DateTimeFormat('en', { timeZone });
      } catch {
        throw new ApiError('INVALID_REQUEST', { detail: 'Choose a valid time zone.' });
      }
      return alerts.inbox(authOf(req), timeZone, acknowledged);
    },
  );
  app.get(
    '/v1/account/notifications',
    {
      preHandler,
      schema: { ...schema, summary: 'Watchlist alerts for this profile', response: { 200: settings, ...errors(401) } },
    },
    async (req) => {
      const { connectionId, profileId } = authOf(req);
      return alerts.settings(connectionId, profileId);
    },
  );
  app.put(
    '/v1/account/notifications',
    {
      preHandler,
      schema: {
        ...schema,
        summary: 'Set watchlist alerts for this profile',
        headers: ProfileHeaders,
        body: T.Object(fields, { additionalProperties: false }),
        response: { 200: settings, ...errors(400, 401, 409) },
      },
    },
    async (req) => {
      const { connectionId, profileId } = authOf(req);
      ctx.services.progress.requireGeneration(connectionId, profileId, req.headers['x-profile-generation'] ?? 0);
      return alerts.save(connectionId, profileId, req.body);
    },
  );
  app.delete(
    '/v1/account/notifications/device',
    {
      preHandler,
      schema: {
        ...schema,
        summary: 'Stop alerts on this device',
        response: { 204: T.Null(), ...errors(401) },
      },
    },
    async (req, reply) => {
      ctx.db.run('DELETE FROM notification_devices WHERE session_id=:session', { session: authOf(req).sessionId });
      return reply.code(204).send(null);
    },
  );
}
