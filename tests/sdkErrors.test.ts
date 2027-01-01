import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { HttpError, NetworkError, httpRequest, type Context, type ExtensionDefinition } from '#sdk';
import { connectExtension } from '#sdk/testing';

/** An extension that lets every error through, as a first version would. */
async function careless(t: TestContext, work: (ctx: Context) => unknown) {
  const session = await connectExtension({ integrations: { source: { discovery: { search: async (ctx: Context) => { await work(ctx); return []; } } } } } satisfies ExtensionDefinition);
  t.after(() => session.close());
  await session.configure('one', 'source', {});
  return () => session.call('discovery.search', { instance: 'one', priority: 'interactive',
    query: { mode: 'search', type: 'movie', key: 'movie:1', title: 'Sintel', year: 2010, limit: 100 } });
}

test('the SDK explains HTTP, network and parsing errors that an extension lets through', async t => {
  const http = (status: number, retryAfterMs?: number) => () => { throw new HttpError(status, 'private body', retryAfterMs, `Index failed with HTTP ${status}`); };
  const cases: [() => unknown, object][] = [
    [http(401), { reason: 'auth', status: 401 }],
    [http(403), { reason: 'request', status: 403 }],
    [http(500), { reason: 'unavailable', status: 500 }],
    [() => { throw new NetworkError('timeout', 'Index timed out after 5 ms'); }, { reason: 'unavailable', message: 'Index timed out after 5 ms' }],
    [() => { throw new NetworkError('too_large', 'Index response is larger than 5 bytes'); }, { reason: 'invalid_response' }],
    [() => fetch('data:,', { signal: AbortSignal.abort(new DOMException('slow', 'TimeoutError')) }), { reason: 'unavailable', message: 'Request timed out' }],
    [() => JSON.parse('<html>'), { reason: 'invalid_response' }],
  ];
  for (const [work, expected] of cases) await assert.rejects(await careless(t, work), expected);
});

test('a service that answers “too many requests” gets its pause, even if the extension didn’t handle it', async t => {
  let sent = 0;
  const search = await careless(t, () => { sent++; throw new HttpError(429, '', 30_000, 'Index failed with HTTP 429'); });
  await assert.rejects(search(), { reason: 'rate_limit', retryAfterMs: 30_000 });
  await assert.rejects(search(), { reason: 'busy' });
  assert.equal(sent, 1);
});

test('a request needs no time limit of its own', async () => {
  const stuck = ((_url: string, { signal }: RequestInit) => new Promise((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason)))) as unknown as typeof fetch;
  const reason = new Error('Sphynx stopped waiting');
  const controller = new AbortController();
  const request = httpRequest(stuck, 'https://example.com', { maxBytes: 10, label: 'Index', signal: controller.signal });
  controller.abort(reason);
  await assert.rejects(request, reason);
});
