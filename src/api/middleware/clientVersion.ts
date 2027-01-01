import type { FastifyRequest } from 'fastify';
import { compareVersions } from '../../extensions/packages.ts';
import { ApiError } from '../errors.ts';

/** The oldest version of each app this server works with, by its name in the User-Agent header. */
export const minimumVersions = { Catro: '0.1.0' };

/**
 * Tells an old app to update, before anything else looks at its request. This isn't there to
 * keep other apps out, so a request that doesn't name one of these isn't checked.
 */
export async function requireCurrentClient(request: FastifyRequest) {
  const products = request.headers['user-agent']?.split(/\s+/) ?? [];
  for (const [app, minimum] of Object.entries(minimumVersions)) {
    const product = products.find((name) => name.split('/', 1)[0]!.toLowerCase() === app.toLowerCase());
    if (!product) continue;
    // Builds of Catro from before this check sent only 0.1, so anything without all three numbers is older.
    const version = /^\/(\d+\.\d+\.\d+)$/.exec(product.slice(app.length))?.[1];
    if (!version || compareVersions(version, minimum) < 0) throw new ApiError('UPDATE_REQUIRED');
  }
}
