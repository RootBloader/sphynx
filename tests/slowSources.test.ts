import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ExtensionError } from '#sdk';
import type { DiscoveryQuery, ProviderResult } from '../src/contracts.ts';
import { Registry } from '../src/discovery/index.ts';
import { discoverySource } from '../src/extensions/discovery.ts';
import type { ExtensionHost } from '../src/extensions/host.ts';
import type { ActiveIntegration } from '../src/extensions/mirror.ts';
import type { Installed } from '../src/extensions/packages.ts';
import { ExtensionProcess, type Launch } from '../src/extensions/process.ts';
import { StorageError } from '../src/providers/errors.ts';
import { integration, memoryDb } from './helpers.ts';

const release = (n: number): ProviderResult => ({ releaseId: String(n).repeat(40), name: 'Sintel.2010.1080p.WEB-DL.x264-GROUP', authorized: true });
const waits = { soon: 60, last: 250, answer: 700 };

/** Sources that answer when told to, and people who ask them about one movie. */
function setup(t: TestContext, limits = waits) {
  const db = memoryDb();
  db.run(`INSERT INTO connections(id,created_at,updated_at) VALUES('a',1,1)`);
  const registry = new Registry({ db, waits: limits });
  t.after(() => { registry.close(); db.close(); });
  const query: DiscoveryQuery = { connectionId: 'a', key: 'movie:1', title: 'Sintel', year: 2010, priority: 'interactive' };
  return {
    db, registry,
    source(id: string, answer: (q: DiscoveryQuery, n: number) => Promise<ProviderResult[]>, backup = false) {
      const calls: DiscoveryQuery[] = [];
      registry.register({ id, capabilities: [], search: q => answer(q, calls.push(q)) }, 60_000, { backup });
      return calls;
    },
    find: (rest: Partial<DiscoveryQuery> = {}) => registry.discover({ ...query, ...rest }),
    health: (id: string) => registry.health().find(h => h.id === id)!,
    messages: () => db.all<{ message: string }>('SELECT message FROM activity ORDER BY id').map(a => a.message),
  };
}
const after = (ms: number, n = 1) => (q: DiscoveryQuery) => delay(ms, [release(n)], { signal: q.signal! });
async function timed<T>(work: Promise<T>) {
  const started = performance.now();
  const result = await work.catch((error: Error) => error);
  return { result, ms: performance.now() - started };
}

test('an answer that comes too late for the person waiting is there for their next try', async t => {
  const s = setup(t);
  const calls = s.source('slow', after(150));
  s.source('spare', async () => [], true);
  const first = await timed(s.find());
  assert.ok(first.result instanceof Error && first.ms < 130, `gave up after ${first.ms} ms`);
  await delay(150);
  assert.equal((await s.find())[0]?.releaseId, release(1).releaseId);
  // “Try again” asks for a fresh search, and this answer has just come in.
  assert.equal((await s.find({ refresh: true })).length, 1);
  assert.equal(calls.length, 1, 'the source was asked once');
  assert.equal(s.health('slow').failures, 0, 'it did answer');
  assert.ok(s.messages().every(m => !/error|timed out/.test(m)), s.messages().join());
});

test('a second try joins a search that is still running', async t => {
  const s = setup(t);
  const calls = s.source('slow', after(100));
  s.source('spare', async () => [], true);
  await assert.rejects(s.find());
  assert.equal((await s.find({ refresh: true })).length, 1);
  assert.equal(calls.length, 1);
});

test('asking the backup does not wait for the slow source again', async t => {
  const s = setup(t);
  const calls = s.source('slow', after(400, 1));
  s.source('spare', after(5, 2), true);
  await assert.rejects(s.find());
  const { result, ms } = await timed(s.find({ backups: 1 }));
  assert.deepEqual((result as ProviderResult[]).map(r => r.releaseId), [release(2).releaseId]);
  assert.ok(ms < 40, `${ms} ms`);
  assert.equal(calls.length, 1);
});

test('playing what the backup found does not wait for the slow source either', async t => {
  const s = setup(t);
  const calls = s.source('slow', after(400, 1));
  s.source('spare', after(5, 2), true);
  await assert.rejects(s.find());
  await s.find({ backups: 1 });
  const { result, ms } = await timed(s.find());
  assert.deepEqual((result as ProviderResult[]).map(r => r.releaseId), [release(2).releaseId]);
  assert.ok(ms < 40, `${ms} ms`);
  assert.equal(calls.length, 1);
});

test('with only one source, people wait longer for it', async t => {
  const s = setup(t);
  s.source('only', after(150));
  assert.equal((await s.find()).length, 1);
});

test('a slow source does not hold up what another one found', async t => {
  const s = setup(t);
  s.source('slow', after(200, 1));
  s.source('quick', after(5, 2));
  const { result, ms } = await timed(s.find());
  assert.deepEqual((result as ProviderResult[]).map(r => r.releaseId), [release(2).releaseId]);
  assert.ok(ms < 180, `${ms} ms`);
  await delay(200);
  assert.equal((await s.find()).length, 2, 'its versions are offered the next time');
});

test('a source that never answers is skipped for other titles and counts as one failure', async t => {
  const s = setup(t, { soon: 40, last: 80, answer: 160 });
  const calls = s.source('stuck', after(5000));
  await assert.rejects(s.find());
  const next = await timed(s.find({ key: 'movie:2' }));
  assert.ok(next.result instanceof Error && next.ms < 30, `${next.ms} ms`);
  assert.equal(calls.length, 1);
  await delay(150);
  assert.equal(s.health('stuck').failures, 1);
  assert.deepEqual(s.messages(), ['stuck: timed out']);
});

test('a late answer doesn’t cut short a pause the service asked for', async t => {
  const s = setup(t);
  s.source('slow', q => q.key === 'movie:1' ? after(120)(q)
    : delay(80).then(() => { throw new StorageError({ id: 'slow', name: 'Slow' }, 'rate_limit', 'Slow down', 30_000); }));
  s.source('spare', async () => [], true);
  await Promise.allSettled([s.find(), s.find({ key: 'movie:2' })]);
  await delay(100);
  assert.equal((await s.find()).length, 1);
  assert.ok(s.health('slow').retryAt > Date.now() + 25_000);
});

test('someone who leaves early does not waste a search', async t => {
  const s = setup(t);
  const calls = s.source('one', after(30));
  await assert.rejects(s.find({ signal: AbortSignal.timeout(5) }));
  await delay(60);
  assert.equal((await s.find()).length, 1);
  assert.equal(calls.length, 1);
});

test('a person is not queued behind a background search that waits for its turn', async t => {
  const s = setup(t);
  s.source('one', q => q.priority === 'background' ? after(200)(q) : after(5)(q));
  const background = s.find({ priority: 'background' });
  const { result, ms } = await timed(s.find());
  assert.equal((result as ProviderResult[]).length, 1);
  assert.ok(ms < 50, `${ms} ms`);
  await background;
});

test('closing stops searches nobody is waiting for, without calling them failures', async t => {
  const s = setup(t);
  let stopped = false;
  s.source('slow', q => after(400)(q).catch(error => { stopped = true; throw error; }));
  s.source('spare', async () => [], true);
  await assert.rejects(s.find());
  s.registry.close();
  await delay(10);
  assert.ok(stopped);
  assert.deepEqual(s.messages(), []);
});

test('the log says what went wrong with a source', async t => {
  const s = setup(t);
  const error = (reason: ConstructorParameters<typeof ExtensionError>[0], message?: string) => async () => { throw new ExtensionError(reason, message); };
  s.source('own-limit', error('unavailable', 'Request timed out'));
  s.source('offline', error('unavailable'));
  s.source('garbled', error('invalid_response'));
  s.source('locked', error('auth'));
  await assert.rejects(s.find());
  assert.deepEqual(s.messages().sort(), ['garbled: unexpected response', 'locked: login refused', 'offline: couldn’t be reached', 'own-limit: timed out']);
});

const active = (discovery: object): ActiveIntegration => ({
  config: integration('one', 'fixture', 'source', {}), active: true,
  manifest: { id: 'source', name: 'Source', description: 'Fixture', discovery },
});
const movie = { connectionId: 'a', key: 'movie:1', title: 'Sintel', year: 2010, priority: 'background' } as const;

test('a background search may wait for its turn and still get its full time to answer', async () => {
  let allowed = 0;
  const host = { limitsItself: () => true, call: async (_m: string, _i: string, _p: object, { timeoutMs = 30_000 }) => { allowed = timeoutMs; return { releases: [] }; } } as unknown as ExtensionHost;
  await discoverySource(active({}), host, undefined).provider.search(movie);
  assert.ok(allowed > 35_000, String(allowed));
});

test('a source is not blamed for an IMDb ID that could not be looked up', async t => {
  const db = memoryDb(), host = { limitsItself: () => true } as unknown as ExtensionHost;
  t.after(() => db.close());
  const { provider } = discoverySource(active({ ids: ['imdb'] }), host, async () => { throw new Error('TMDB is down'); });
  const registry = new Registry({ db }).register(provider, 0);
  await assert.rejects(registry.discover(movie));
  assert.equal(registry.health()[0]!.failures, 0);
});

test('a source that can’t say whether it changed keeps its saved results', async () => {
  let down = false;
  const host = { limitsItself: () => true, call: async () => { if (down) throw new Error('down'); return { revision: 'r1' }; } } as unknown as ExtensionHost;
  const revision = discoverySource(active({ revision: true }), host, undefined).revision as () => Promise<string>;
  const before = await revision();
  down = true;
  assert.equal(await revision(), before);
});

test('an extension that hangs during a search is started again, but not because someone left', async t => {
  const real = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => real(ms / 100));
  let killed = 0;
  // It starts, then never answers anything.
  const launch: Launch = () => {
    const { promise: exited, resolve } = Promise.withResolvers<string>();
    let receive = (_line: string) => {};
    return { exited, kill: () => { killed++; resolve('stopped'); }, transport: {
      onLine: next => { receive = next; }, drain: async () => {},
      send: line => {
        const { id, method } = JSON.parse(line);
        if (method === 'initialize') queueMicrotask(() => receive(JSON.stringify({ jsonrpc: '2.0', id, result: { protocol: 2, limits: true } })));
        return true;
      },
    } };
  };
  const installed = { dir: '', manifest: { id: 'source', version: '1.0.0', protocol: 2 } } as unknown as Installed;
  const extension = new ExtensionProcess({ installed, server: '1.0.0', launch, handlers: {}, log() {} });
  t.after(() => extension.stop(0));
  await extension.start();
  const left = new AbortController();
  const search = extension.call('discovery.search', {}, { signal: left.signal });
  left.abort(new Error('Someone left'));
  await assert.rejects(search, /Someone left/);
  await delay(150);
  assert.equal(killed, 0);
  await assert.rejects(extension.call('discovery.search', {}, { signal: AbortSignal.timeout(1000) }), { name: 'TimeoutError' });
  await delay(150);
  assert.equal(killed, 1);
});
