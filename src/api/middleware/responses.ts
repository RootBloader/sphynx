import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import type { FastifyInstance } from 'fastify';

const compress = promisify(gzip);
const browse = new Set(['/v1/catalog', '/v1/watchlist', '/v1/content', '/v1/people/:id', '/v1/collections/:id', '/v1/similar/:key']);

function acceptsGzip(header = '') {
  let wildcard = false;
  for (const field of header.toLowerCase().split(',')) {
    const [coding, quality] = field.trim().split(/\s*;\s*/);
    const allowed = quality === undefined || (/^q=(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(quality) && Number(quality.slice(2)) > 0);
    if (coding === 'gzip') return allowed;
    if (coding === '*') wildcard = allowed;
  }
  return wildcard;
}

export function browseResponses(app: FastifyInstance) {
  app.addHook('onSend', async (req, reply, body) => {
    const path = req.routeOptions.url;
    if (req.method !== 'GET' || !path || !browse.has(path) || reply.statusCode !== 200 || typeof body !== 'string') return body;
    reply.header('vary', 'Accept-Encoding').header('cache-control', 'private, no-cache');
    if (path === '/v1/catalog' || path === '/v1/watchlist') {
      // A shelf can change without a new title revision. Validate the complete
      // serialized response, including ordering, personal targets and settings.
      const tag = 'W/"' + createHash('sha256').update(body).digest('base64url') + '"';
      reply.header('etag', tag);
      if (req.headers['if-none-match']?.split(',').some(value => value.trim() === tag)) {
        reply.code(304);
        return null;
      }
    }
    if (body.length < 1024 || !acceptsGzip(req.headers['accept-encoding'])) return body;
    const bytes = await compress(body, { level: 1 });
    reply.header('content-encoding', 'gzip');
    return bytes;
  });
}
