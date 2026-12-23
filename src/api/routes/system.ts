import { ApiError, errorBody } from '../errors.ts';
import { Type } from 'typebox';
import type { FastifyInstance } from 'fastify';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { AppContext } from '../../app.ts';
import { schemaVersion } from '../../database/migrations.ts';
import { errors } from '../schemas/common.ts';

export async function systemRoutes(fastify: FastifyInstance, ctx: AppContext) {
  const app = fastify.withTypeProvider<TypeBoxTypeProvider>();

  app.get(
    '/ready',
    {
      schema: {
        tags: ['system'],
        summary: 'Readiness: the database answers and is migrated',
        response: { 200: Type.Object({ status: Type.Literal('ready'), schemaVersion: Type.Integer() }), ...errors(503) },
      },
    },
    async (_req, reply) => {
      try {
        ctx.db.get('SELECT 1');
        return { status: 'ready' as const, schemaVersion: schemaVersion(ctx.db) };
      } catch {
        return reply.code(503).send(errorBody(new ApiError('DATABASE_UNAVAILABLE')));
      }
    },
  );

  app.get(
    '/v1/server/info',
    {
      schema: {
        tags: ['system'],
        summary: 'Public server facts a client needs before connecting',
        response: {
          200: Type.Object({
            name: Type.String(),
            version: Type.String(),
            apiVersion: Type.Integer(),
            tls: Type.Object({ enabled: Type.Boolean(), fingerprintSha256: Type.Union([Type.String(), Type.Null()]) }),
          }),
        },
      },
    },
    async () => ({
      name: 'Sphynx',
      version: ctx.version,
      apiVersion: 1,
      tls: { enabled: ctx.tlsFingerprint !== null, fingerprintSha256: ctx.tlsFingerprint },
    }),
  );
}
