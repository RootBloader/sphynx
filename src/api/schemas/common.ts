import { Type } from 'typebox';

export const PlayKeySchema = Type.String({ pattern: '^(movie:[1-9][0-9]{0,8}|episode:[1-9][0-9]{0,8}:[0-9]{1,4}:[1-9][0-9]{0,4})$' });

export const ProfileHeaders = Type.Object({
  'x-profile-generation': Type.Optional(Type.Integer({
    minimum: 0, description: 'Generation from GET /v1/progress. Required after the first profile reset.',
  })),
});

export const HomeVersion = Type.Optional(Type.Integer({
  description: 'Changes when this profile changes Home. GET /v1/catalog and GET /v1/progress both have it. ' +
    'If they differ, load the catalog & GET /v1/account/home again. Missing until the first change.',
}));

export const AudioLanguage = Type.Optional(Type.String({
  maxLength: 64, pattern: '^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$',
  description: 'Preferred audio language tag for automatic selection. A resolved file ID always stays fixed.',
}));

export const ErrorResponse = Type.Object(
  {
    error: Type.Object({
      code: Type.String(),
      message: Type.String(),
      retryable: Type.Boolean(),
      userMessage: Type.Optional(Type.String({ description: 'Written for viewers. Show it as is.' })),
    }),
  },
  { $id: 'ErrorResponse' },
);

/** Every error status a route can answer with, for the OpenAPI document. */
export function errors<C extends number>(...codes: C[]): Record<C, typeof ErrorResponse> {
  return Object.fromEntries(codes.map((c) => [c, ErrorResponse])) as Record<C, typeof ErrorResponse>;
}

export const nullableInt = Type.Union([Type.Integer(), Type.Null()]);
export const nullableString = Type.Union([Type.String(), Type.Null()]);
