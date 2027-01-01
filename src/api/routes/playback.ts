import { ApiError, toApiError } from '../errors.ts';
import type { ErrorCode } from '../errorIndex.ts';
import type { CatalogService } from '../../catalog/catalog.ts';
import type { PlayKey } from '../../contracts.ts';
import { Type } from 'typebox';
import type { FastifyInstance } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { AppContext } from '../../app.ts';
import { authOf, requireSession } from '../middleware/auth.ts';
import { requireCurrentClient } from '../middleware/clientVersion.ts';
import { PlayKeySchema, AudioLanguage, errors, nullableInt, nullableString } from '../schemas/common.ts';

// Only the chosen version failed. Clients get one code for all of these, so they can play
// another version without knowing which storage or provider was involved.
const versionFailures = new Set<ErrorCode>([
  'RELEASE_UNAVAILABLE', 'FILE_PENDING', 'FILE_UNMATCHED', 'INVALID_PLAYBACK_LINK', 'STORAGE_ITEM_NOT_FOUND', 'STORAGE_LINK_UNSUPPORTED',
]);

function versionError(error: unknown) {
  const { code, statusCode, retryable, retryAfterSeconds, userMessage } = toApiError(error);
  if (!versionFailures.has(code)) return error;
  return new ApiError('VERSION_UNAVAILABLE', { status: statusCode, retryable, retryAfterSeconds, text: userMessage });
}

export async function playbackRoutes(fastify: FastifyInstance, ctx: AppContext, catalog: CatalogService) {
  const app = fastify.withTypeProvider<TypeBoxTypeProvider>();
  const { playback } = ctx.services;

  app.post(
    '/v1/playback/resolve',
    {
      onRequest: requireCurrentClient,
      preHandler: requireSession(ctx.services.connections),
      schema: {
        tags: ['playback'],
        summary: 'Resolve a selected version to a temporary playback link',
        description:
          'If an extension supplies the version, this may add it to a library. ' +
          'The returned URL is a bearer link: the device plays it directly. Do not log or store it. ' +
          'After expiresAt, or when the player reports the link failed, call again with refresh=true.',
        security: [{ session: [] }],
        querystring: Type.Object({ audioLanguage: AudioLanguage }),
        body: Type.Object(
          {
            key: PlayKeySchema,
            versionId: Type.String({ pattern: '^[a-f0-9]{64}$' }),
            refresh: Type.Optional(Type.Boolean()),
          },
          { additionalProperties: false },
        ),
        response: {
          200: Type.Object({
            url: Type.String(),
            expiresAt: Type.Integer(),
            mediaKey: nullableString,
            file: Type.Object({
              id: Type.Integer(),
              name: Type.String(),
              sizeBytes: nullableInt,
              mimeType: nullableString,
              container: nullableString,
            }),
          }),
          ...errors(400, 401, 403, 404, 409, 426, 429, 502, 503),
        },
      },
    },
    async (req, reply) => {
      const auth = authOf(req);
      const started = performance.now();
      const { key, versionId, refresh } = req.body;
      const fileId = await catalog.resolveVersion(auth.connectionId, key as PlayKey, versionId).catch(error => {
        if (error instanceof ApiError)
          req.log.warn({ source: 'Playback', code: error.code, ms: Math.round(performance.now() - started) }, 'This version can’t be played right now');
        throw versionError(error);
      });
      const result = await playback.resolveLibraryFile(auth.connectionId, fileId, {
        clientIp: req.ip,
        refresh,
      }).catch(error => { throw versionError(error); });
      req.log.info(
        { source: 'Playback', ms: Math.round(performance.now() - started) },
        `File ${result.file.id} is ready to play`,
      );
      reply.header('cache-control', 'no-store');
      return result;
    },
  );
}
