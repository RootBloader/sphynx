import type { LongPoll } from '../../services/longPoll.ts';
import { approvalRoutes } from './approvals.ts';
import { editProfile, PinInUseError, profiles } from '../../config/profiles.ts';
import { verifyPassword } from '../../config/store.ts';
import { Type } from 'typebox';
import type { FastifyInstance } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { AppContext } from '../../app.ts';
import type { Database } from '../../database/db.ts';
import { authOf, FailureThrottle, requireSession } from '../middleware/auth.ts';
import { requireCurrentClient } from '../middleware/clientVersion.ts';
import { errors, nullableString } from '../schemas/common.ts';
import { safeEqual } from '../../security/crypto.ts';
import { ApiError, lockedOut } from '../errors.ts';

/** Five wrong PINs lock sign-in until this window ends. */
const PIN_WINDOW_MS = 25 * 60_000;

let hashing = 0;

// PIN checks are slow on purpose, so only two run at once. Nobody is locked out here.
const pinBusy = () => new ApiError('PIN_LOCKED', { text: 'The server is checking another PIN. Try again in a moment.', retryAfterSeconds: 2 });

// Every settings change rebuilds the app. Lockouts stay with the database, which outlives it.
const limits = new WeakMap<Database, { attempts: FailureThrottle; changes: FailureThrottle }>();

export async function connectionRoutes(fastify: FastifyInstance, ctx: AppContext, polls: LongPoll, now: () => number) {
  const app = fastify.withTypeProvider<TypeBoxTypeProvider>();
  const { connections, library } = ctx.services;
  if (!limits.has(ctx.db)) limits.set(ctx.db, {
    // A single budget across all addresses prevents distributed guessing on a home LAN.
    attempts: new FailureThrottle(5, PIN_WINDOW_MS, now),
    // Every PIN change counts, successful or not. A signed-in viewer must not be
    // able to probe other profiles' PINs through collisions faster than by pairing.
    changes: new FailureThrottle(5, PIN_WINDOW_MS, now),
  });
  const { attempts, changes } = limits.get(ctx.db)!;
  const session = requireSession(connections);

  const device = {
    deviceName: Type.Optional(Type.String({ maxLength: 80 })),
    platform: Type.Optional(Type.Union([Type.Literal('ios'), Type.Literal('ipados'), Type.Literal('macos'), Type.Literal('tvos')])),
  };
  function identity(connectionId: string, profileId: string) {
    const pairing = ctx.config.pairing;
    const profileName = profileId === 'default' ? pairing?.profileName ?? 'Home'
      : pairing?.profiles?.find(p => p.id === profileId)?.name;
    if (!profileName) throw new ApiError('UNAUTHORIZED', { detail: 'Profile no longer exists.' });
    // Catro keeps offline data by connection ID, so each profile needs its own.
    return { profileId, profileName, connectionId: profileId === 'default' ? connectionId : connectionId + '.' + profileId };
  }
  const connected = {
    200: Type.Object({
      connectionId: Type.String(),
      profileId: Type.String(),
      profileName: Type.String(),
      sessionToken: Type.String(),
    }),
    ...errors(400, 401, 429, 502, 503),
  };
  approvalRoutes(fastify, ctx, polls, now, identity, connected[200]);
  app.post('/v1/connection/pair', {
    onRequest: requireCurrentClient,
    schema: {
      tags: ['connection'],
      summary: 'Select a viewer profile by six-digit PIN over HTTPS',
      body: Type.Object({ pin: Type.String({ pattern: '^[0-9]{6}$' }), ...device }, { additionalProperties: false }),
      response: { ...connected, ...errors(409, 426) },
    },
  }, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const pairing = ctx.config.pairing;
    if (!pairing || !ctx.tlsFingerprint) {
      throw new ApiError('PAIRING_DISABLED');
    }
    if (attempts.blocked('pair')) throw lockedOut('PIN_LOCKED', attempts.remainingMs('pair'));
    if (hashing >= 2) throw pinBusy();
    // Reserve the attempt before the asynchronous scrypt call.
    attempts.fail('pair');
    hashing++;
    let profileId: string | undefined;
    try {
      const valid = pairing.pinHash ? await verifyPassword(req.body.pin, pairing.pinHash)
        : !!pairing.pin && safeEqual(req.body.pin, pairing.pin);
      if (valid) profileId = 'default';
      // Verify sequentially to bound scrypt memory and avoid leaking profile order.
      for (const profile of pairing.profiles ?? []) {
        if (await verifyPassword(req.body.pin, profile.pinHash)) profileId = profile.id;
      }
    } finally { hashing--; }
    if (!profileId) {
      throw new ApiError('INVALID_PIN');
    }
    // Return this attempt only. Clearing earlier misses would let one valid PIN buy unlimited guesses.
    attempts.release('pair');
    const { deviceName, platform } = req.body;
    const result = connections.pair({ deviceName, platform, profileId });
    // A viewer can change their PIN while scrypt is running.
    if (pairing !== ctx.config.pairing) {
      const stale = connections.authenticate(result.sessionToken);
      if (stale) connections.disconnect(stale);
      throw new ApiError('PAIRING_CHANGED');
    }
    if (!ctx.db.get('SELECT 1 FROM connections WHERE id=:id AND library_synced_at IS NOT NULL', { id: result.connectionId })) {
      void library.sync(result.connectionId, 'interactive').catch(() => req.log.warn({ source: 'Library' }, 'The first scan failed'));
    }
    return { ...result, ...identity(result.connectionId, profileId) };
  });

  app.get(
    '/v1/account/status',
    {
      preHandler: session,
      schema: {
        tags: ['account'],
        summary: 'This device’s connection',
        security: [{ session: [] }],
        response: {
          200: Type.Object({
            connectionId: Type.String(),
            profileId: Type.String(),
            profileName: Type.String(),
          }),
          ...errors(401),
        },
      },
    },
    async (req) => {
      const auth = authOf(req);
      return identity(auth.connectionId, auth.profileId);
    },
  );

  const pin = Type.String({ pattern: '^[0-9]{6}$', writeOnly: true });
  app.put('/v1/account/pin', {
    preHandler: session,
    preValidation: async req => {
      // Reject numeric input before schema coercion can lose leading zeros.
      if (typeof req.body?.currentPin !== 'string' || typeof req.body.newPin !== 'string' ||
          Object.keys(req.body).length !== 2)
        throw new ApiError('INVALID_REQUEST', { text: 'Enter your current and new PIN as six digits each.' });
    },
    schema: {
      tags: ['account'], security: [{ session: [] }],
      summary: 'Change the signed-in viewer’s six-digit PIN on iOS, iPadOS or macOS',
      description: 'Requires HTTPS and the current PIN. Keeps this session and signs out other devices on this profile.',
      querystring: Type.Object({}, { maxProperties: 0 }),
      body: Type.Object({ currentPin: pin, newPin: pin }, { additionalProperties: false }),
      response: { 204: Type.Null(), ...errors(400, 401, 403, 409, 429) },
    },
  }, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const { profileId, sessionId } = authOf(req);
    const { currentPin, newPin } = req.body;
    const { store, db } = ctx;
    if (!store || !ctx.tlsFingerprint || !ctx.config.pairing)
      throw new ApiError('PAIRING_DISABLED');
    if (!db.get("SELECT 1 FROM device_sessions WHERE id=:sessionId AND platform IN ('ios','ipados','macos')", { sessionId }))
      throw new ApiError('PIN_PLATFORM');
    // The request alone shows this, so it is no attempt.
    if (newPin === currentPin)
      throw new ApiError('PIN_UNCHANGED');
    if (changes.blocked(profileId)) throw lockedOut('PIN_LOCKED', changes.remainingMs(profileId));
    if (hashing >= 2) throw pinBusy();
    if (!store.beginChange())
      throw new ApiError('SETTINGS_BUSY');
    hashing++;
    try {
      const settings = store.read();
      const hash = profiles(settings).find(p => p.id === profileId)?.pinHash;
      if (!hash) throw new ApiError('PAIRING_DISABLED', { text: 'This profile has no PIN. Ask the server administrator to set one.' });
      changes.fail(profileId);
      if (!await verifyPassword(currentPin, hash))
        throw new ApiError('INVALID_CURRENT_PIN');
      await editProfile(settings, { id: profileId, pin: newPin });
      // A sign-out during hashing must win. Commit the hash and revocations together.
      await session(req, reply);
      const pairing = store.config(settings).pairing;
      store.write(settings, sessionId);
      ctx.config.pairing = pairing;
      return reply.code(204).send(null);
    } catch (error) {
      if (error instanceof PinInUseError) throw new ApiError('PIN_IN_USE');
      throw error;
    } finally {
      hashing--;
      store.endChange();
    }
  });

  // Only the session selects the viewer. A PIN change keeps the same profile ID.
  const photoPath = '/v1/account/photo';
  const photoSchema = { tags: ['account'], security: [{ session: [] }] };
  app.get(photoPath, {
    preHandler: session,
    schema: { ...photoSchema, summary: 'Read this profile’s JPEG as base64',
      response: { 200: Type.Object({ jpeg: nullableString }), ...errors(401) } },
  }, async (req, reply) => {
    const { connectionId, profileId } = authOf(req);
    const photo = ctx.db.get<{ jpeg: Uint8Array }>(
      'SELECT jpeg FROM profile_photos WHERE connection_id=:connectionId AND profile_id=:profileId',
      { connectionId, profileId });
    reply.header('cache-control', 'no-store');
    return { jpeg: photo ? Buffer.from(photo.jpeg).toString('base64') : null };
  });

  app.put(photoPath, {
    preHandler: session, bodyLimit: 1024 * 1024,
    schema: { ...photoSchema, summary: 'Replace this profile’s JPEG (up to 512 KiB)',
      body: Type.Object({ jpeg: Type.String({ maxLength: 699052 }) }, { additionalProperties: false }),
      response: { 204: Type.Null(), ...errors(400, 401, 413) } },
  }, async (req, reply) => {
    const { connectionId, profileId } = authOf(req);
    const jpeg = Buffer.from(req.body.jpeg, 'base64');
    if (jpeg.length > 524288 || jpeg.toString('base64') !== req.body.jpeg ||
        jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || jpeg[2] !== 0xff || jpeg.at(-2) !== 0xff || jpeg.at(-1) !== 0xd9)
      throw new ApiError('INVALID_PHOTO');
    ctx.db.run(`INSERT INTO profile_photos(connection_id,profile_id,jpeg) VALUES(:connectionId,:profileId,:jpeg)
      ON CONFLICT(connection_id,profile_id) DO UPDATE SET jpeg=excluded.jpeg`, { connectionId, profileId, jpeg });
    return reply.code(204).send(null);
  });

  app.delete(photoPath, {
    preHandler: session,
    schema: { ...photoSchema, summary: 'Remove this profile’s photo',
      response: { 204: Type.Null(), ...errors(401) } },
  }, async (req, reply) => {
    const { connectionId, profileId } = authOf(req);
    ctx.db.run('DELETE FROM profile_photos WHERE connection_id=:connectionId AND profile_id=:profileId',
      { connectionId, profileId });
    return reply.code(204).send(null);
  });

  app.delete(
    '/v1/connection',
    {
      preHandler: session,
      schema: {
        tags: ['connection'],
        summary: 'Sign this device out',
        description: 'Watch progress is kept and returns at the next sign-in.',
        security: [{ session: [] }],
        response: { 204: Type.Null(), ...errors(401) },
      },
    },
    async (req, reply) => {
      connections.disconnect(authOf(req));
      return reply.code(204).send(null);
    },
  );
}
