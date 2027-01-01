import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { Type as T, type TObject } from 'typebox';
import type { AppContext } from '../../app.ts';
import type { LongPoll } from '../../services/longPoll.ts';
import type { ConnectionService } from '../../services/connections/connectionService.ts';
import { safeEqual } from '../../security/crypto.ts';
import { ApiError, lockedOut, notFound } from '../errors.ts';
import { authOf, FailureThrottle, requireSession } from '../middleware/auth.ts';
import { requireCurrentClient } from '../middleware/clientVersion.ts';
import { errors } from '../schemas/common.ts';

type Identity = { profileId: string; profileName: string; connectionId: string };
type Request = {
  requestId: string; secret: string; code: string; expiresAt: number; deviceName: string;
  status: 'pending' | 'approved' | 'denied' | 'expired';
  session?: ReturnType<ConnectionService['enroll']> & Identity;
};

const lifetime = 300_000;
const code = T.String({ pattern: '^[0-9]{6}$' });

export function approvalRoutes(fastify: FastifyInstance, ctx: AppContext, polls: LongPoll, now: () => number,
  identity: (connectionId: string, profileId: string) => Identity, connected: TObject) {
  const app = fastify.withTypeProvider<TypeBoxTypeProvider>();
  const { connections } = ctx.services;
  const requests = new Map<string, Request>();
  const attempts = new FailureThrottle(5, lifetime, now);
  const global = new FailureThrottle(20, lifetime, now);
  function limit(key: string, throttle = attempts) {
    if (throttle.blocked(key)) throw lockedOut('TOO_MANY_ATTEMPTS', throttle.remainingMs(key));
    throttle.fail(key);
  }
  function expire(request: Request) {
    const abandoned = request.session && connections.authenticate(request.session.sessionToken);
    if (abandoned) connections.disconnect(abandoned);
    delete request.session;
    request.status = 'expired';
    polls.wake(request.requestId);
  }
  function prune() {
    for (const request of requests.values()) {
      if (request.expiresAt > now()) continue;
      if (request.status !== 'expired') expire(request);
      if (request.expiresAt + lifetime <= now()) requests.delete(request.requestId);
    }
  }
  const cleanup = setInterval(prune, 30_000).unref();
  app.addHook('onClose', async () => {
    clearInterval(cleanup);
    for (const request of requests.values()) expire(request);
    requests.clear();
  });
  app.post('/v1/connection/requests', {
    onRequest: requireCurrentClient,
    schema: {
      tags: ['connection'], summary: 'Request approval from a signed-in device over HTTPS',
      body: T.Object({ deviceName: T.String({ minLength: 1, maxLength: 64, pattern: '\\S' }) }),
      response: { 201: T.Object({ requestId: T.String(), secret: T.String(), code, expiresAt: T.Integer() }), ...errors(400, 409, 426, 429) },
    },
  }, async (req, reply) => {
    if (!ctx.tlsFingerprint || !ctx.config.pairing) throw new ApiError('PAIRING_DISABLED');
    limit('create:' + req.ip);
    limit('create', global);
    prune();
    const requestId = randomUUID();
    const secret = randomBytes(32).toString('base64url');
    let code: string;
    do {
      code = String(randomInt(1_000_000)).padStart(6, '0');
    } while ([...requests.values()].some(request => request.code === code));
    const result = { requestId, secret, code, expiresAt: now() + lifetime };
    requests.set(requestId, { ...result, deviceName: req.body.deviceName, status: 'pending' });
    return reply.header('cache-control', 'no-store').code(201).send(result);
  });

  app.get('/v1/connection/requests/:requestId', {
    schema: {
      tags: ['connection'], summary: 'Collect an approved device session once', security: [{ requestSecret: [] }],
      params: T.Object({ requestId: T.String() }),
      querystring: T.Object({ wait: T.Optional(T.Integer({ minimum: 0, maximum: 25 })) }),
      response: { 200: T.Object({
        status: T.Union([T.Literal('pending'), T.Literal('approved'), T.Literal('denied'), T.Literal('expired')]),
        session: T.Optional(connected),
      }), ...errors(400, 401, 404, 429) },
    },
  }, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const { requestId } = req.params;
    const request = requests.get(requestId);
    if (!request) throw notFound('Sign-in request');
    if (!safeEqual(req.headers.authorization ?? '', 'Bearer ' + request.secret)) throw new ApiError('UNAUTHORIZED');
    if (request.status === 'pending')
      await polls.wait(reply, requestId, [requestId], Math.min((req.query.wait ?? 0) * 1000, request.expiresAt - now()));
    if (!requests.has(requestId)) throw notFound('Sign-in request');
    if (request.expiresAt <= now()) expire(request);
    if (request.session && !reply.raw.destroyed) {
      requests.delete(requestId);
      if (!connections.authenticate(request.session.sessionToken)) throw notFound('Sign-in request');
      return { status: request.status, session: request.session };
    }
    return { status: request.status };
  });

  const preHandler = requireSession(connections);
  const schema = {
    tags: ['account'], security: [{ session: [] }], body: T.Object({ code }, { additionalProperties: false }),
  };
  function pending(code: string, caller: number) {
    limit('caller:' + caller);
    limit('code:' + code);
    limit('decision', global);
    let match: Request | undefined;
    for (const request of requests.values())
      if (safeEqual(request.code, code) && request.status === 'pending' && request.expiresAt > now()) match = request;
    if (!match) throw notFound('Sign-in code');
    return match;
  }
  app.post('/v1/account/devices/approve', {
    preHandler, schema: {
      ...schema, summary: 'Sign another device into this profile',
      response: { 200: T.Object({ deviceName: T.String() }), ...errors(400, 401, 404, 409, 429) },
    },
  }, async req => {
    const auth = authOf(req);
    const request = pending(req.body.code, auth.sessionId);
    const profile = identity(auth.connectionId, auth.profileId);
    request.session = { ...profile, ...connections.enroll(auth, request.deviceName) };
    request.status = 'approved';
    polls.wake(request.requestId);
    return { deviceName: request.deviceName };
  });
  app.post('/v1/account/devices/deny', {
    preHandler, schema: {
      ...schema, summary: 'Reject a sign-in request',
      response: { 204: T.Null(), ...errors(400, 401, 404, 429) },
    },
  }, async (req, reply) => {
    const request = pending(req.body.code, authOf(req).sessionId);
    request.status = 'denied';
    polls.wake(request.requestId);
    return reply.code(204).send(null);
  });
}
