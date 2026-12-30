import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { ExtensionError, type Context, type ExtensionDefinition, type Limit } from '#sdk';
import { connectExtension } from '#sdk/testing';
import { parseManifest, type SettingField } from '../sdk/src/manifest.ts';
import { Registry } from '../src/discovery/index.ts';
import { discoverySource } from '../src/extensions/discovery.ts';
import { effectiveSettings, type ExtensionHost } from '../src/extensions/host.ts';
import type { ActiveIntegration } from '../src/extensions/mirror.ts';
import { integration, memoryDb } from './helpers.ts';

const query = { mode: 'search', type: 'movie', key: 'movie:1', title: 'Sintel', year: 2010, limit: 100 } as const;

/** A finder on a clock that only moves when told to. `work` is one search. */
async function finder(t: TestContext, work: (ctx: Context) => unknown, limit?: false | ((ctx: Pick<Context, 'instance' | 'settings'>) => Limit)) {
  const clock = { now: 1_000_000 };
  const source = { ...(limit !== undefined && { limit }), discovery: { search: async (ctx: Context) => { await work(ctx); return []; } } };
  const session = await connectExtension({ integrations: { source } } satisfies ExtensionDefinition, { now: () => clock.now });
  t.after(async () => { await session.close(); });
  return {
    clock,
    configure: (instance: string, settings = {}) => session.configure(instance, 'source', settings),
    search: (priority: 'interactive' | 'background', rest: { instance?: string; followUp?: boolean } = {}) =>
      session.call('discovery.search', { instance: 'one', query, priority, ...rest }),
    /** The latest thing Sphynx was told about its room. */
    room: (instance = 'one') => session.notices.filter(n => n.method === 'instance.busy').map(n => n.params as { instance: string; until: number; slots: number })
      .findLast(p => p.instance === instance),
  };
}

test('a source that sets no limit still gets one, which people can pass and background work makes up for', async t => {
  let sent = 0;
  const source = await finder(t, () => { sent++; });
  await source.configure('one');
  assert.equal(source.room()!.slots, 2);
  for (let i = 0; i < 70; i++) await source.search('interactive');
  assert.equal(sent, 70, 'nobody waiting is held back');
  await assert.rejects(source.search('background'), { reason: 'busy' });
  assert.equal(sent, 70);
  // 60 a minute with 15 kept: 70 sent leaves a debt of 10, so one background request fits after 26 seconds. The rolling minute takes longer.
  assert.deepEqual(source.room(), { instance: 'one', until: source.clock.now + 60_000, slots: 0 });
  source.clock.now += 60_000;
  await source.search('background');
  assert.equal(sent, 71);
});

test('a source with a limit counts the requests it sends, and a search that got its turn can finish', async t => {
  let sent = 0, requests = 2;
  const source = await finder(t, async ctx => { for (let i = 0; i < requests; i++) { await ctx.slot(); sent++; } },
    ({ settings }) => ({ perMinute: settings.requestsPerMinute as number }));
  await source.configure('one', { requestsPerMinute: 1 });
  assert.equal(source.room()!.slots, 1, 'one request at a time');
  requests = 0;
  await source.search('background');
  assert.equal(source.room()!.slots, 1, 'a search that sent nothing used nothing');
  requests = 2;
  await source.search('background');
  assert.equal(sent, 2);
  assert.equal(source.room()!.until, source.clock.now + 120_000, 'both requests count');
  await assert.rejects(source.search('background'), { reason: 'busy' });
  await source.search('background', { followUp: true });
  assert.equal(sent, 4);
  // Saving settings must not hand out a fresh minute.
  await source.configure('one', { requestsPerMinute: 1 });
  await assert.rejects(source.search('background'), { reason: 'busy' });
  assert.equal(sent, 4);
});

test('sources that share a key share one budget and its strictest limit', async t => {
  const source = await finder(t, ctx => ctx.slot(), ({ settings }) => ({ key: settings.apiKey as string, perMinute: settings.requestsPerMinute as number, reserve: 0 }));
  await source.configure('one', { apiKey: 'shared', requestsPerMinute: 300 });
  await source.configure('two', { apiKey: 'shared', requestsPerMinute: 3 });
  await source.configure('other', { apiKey: 'different', requestsPerMinute: 3 });
  for (const instance of ['one', 'two', 'one']) await source.search('interactive', { instance });
  for (const instance of ['one', 'two']) {
    assert.equal(source.room(instance)!.slots, 0, instance);
    await assert.rejects(source.search('background', { instance }), { reason: 'busy' });
  }
  await source.search('background', { instance: 'other' });
});

test('a service that asks for a pause gets one, even from people, and a local source has no limit', async t => {
  let sent = 0;
  const source = await finder(t, () => { if (++sent === 1) throw new ExtensionError('rate_limit', 'Slow down', { retryAfterMs: 30_000 }); });
  await source.configure('one');
  await assert.rejects(source.search('interactive'), { reason: 'rate_limit' });
  await assert.rejects(source.search('interactive'), { reason: 'busy', retryAfterMs: 30_000 });
  assert.equal(sent, 1);
  source.clock.now += 30_000;
  await source.search('interactive');
  assert.equal(sent, 2);

  const local = await finder(t, ctx => ctx.slot(), false);
  await local.configure('one');
  for (let i = 0; i < 100; i++) await local.search('background');
  assert.equal(local.room(), undefined);
});

test('a background search waits for its turn, and says how long', async t => {
  const session = await connectExtension({ integrations: { source: { discovery: { search: () => [] } } } });
  t.after(async () => { await session.close(); });
  await session.configure('one', 'source', { requestsPerMinute: 800 });
  const search = () => session.call('discovery.search', { instance: 'one', query, priority: 'background' });
  await search();
  // 600 a minute for background work is one every 100 ms.
  const { waitedMs } = await search();
  assert.ok(waitedMs! >= 50 && waitedMs! < 1000, String(waitedMs));
});

const active = (settings: Record<string, number> = {}): ActiveIntegration => ({
  config: integration('one', 'fixture', 'source', settings), active: true,
  manifest: { id: 'source', name: 'Source', description: 'Fixture', discovery: {} },
});

test('Sphynx counts for a package that was built before the SDK had limits', async () => {
  let now = 1_000_000, sent = 0, limits = false;
  const host = { limitsItself: () => limits, backgroundSlots: () => 7, call: async () => { sent++; return { releases: [] }; } } as unknown as ExtensionHost;
  const { provider, slots } = discoverySource(active({ requestsPerMinute: 2 }), host, undefined, () => now);
  const search = (priority: 'interactive' | 'background') => provider.search({ connectionId: 'a', key: 'movie:1', title: 'Sintel', year: 2010, priority });
  await search('interactive');
  await search('interactive');
  assert.equal(slots(), 0);
  await assert.rejects(search('background'), { reason: 'busy' });
  await search('interactive');
  assert.equal(sent, 3);
  now += 120_000;
  assert.ok(slots() > 0);
  limits = true;
  assert.equal(slots(), 7, 'a newer package reports its own');
});

test('a search held back by our own limit is no failure of the source', async () => {
  const db = memoryDb();
  let reason: 'busy' | 'unavailable' = 'busy';
  const registry = new Registry({ db }).register({ id: 'one', capabilities: [], search: async () => { throw new ExtensionError(reason); } }, 0);
  const search = () => registry.discover({ connectionId: 'a', key: 'movie:1', title: 'Sintel', year: 2010, priority: 'background' });
  await assert.rejects(search());
  assert.equal(registry.health()[0]!.failures, 0);
  assert.equal(db.get('SELECT 1 FROM provider_metrics'), undefined);
  reason = 'unavailable';
  await assert.rejects(search());
  assert.equal(registry.health()[0]!.failures, 1);
  db.close();
});

test('a source states its limit once and gets a form field for it, and a hidden field yields to the library', () => {
  const parse = (integrations: object[]) => parseManifest({
    manifestVersion: 1, id: 'fixture', name: 'Fixture', version: '1.0.0', description: 'Fixture', protocol: 2, entry: 'extension.mjs',
    integrations: integrations.map((i, n) => ({ id: `part-${n}`, name: 'Part', description: 'Fixture', ...i })),
  });
  const own: SettingField = { key: 'requestsPerMinute', type: 'number', label: 'Own' };
  const limit = { default: 5, max: 50, tips: ['Keep 5.'] };
  const [first, second, third] = parse([{ discovery: { requestsPerMinute: limit } }, { discovery: { requestsPerMinute: limit }, settings: [own] }, { discovery: {} }]).integrations;
  const { help, ...field } = first!.settings![0]!;
  assert.deepEqual(field, { key: 'requestsPerMinute', type: 'number', label: 'Requests per minute', min: 1, max: 50, default: 5, tips: ['Keep 5.'] });
  assert.ok(help);
  assert.deepEqual(second!.settings, [own]);
  assert.equal(third!.settings, undefined);

  const key: SettingField = { key: 'apiKey', type: 'secret', label: 'Key', inherit: true };
  const pace: SettingField = { ...own, inherit: true, when: { key: 'apiKey', filled: true } };
  const pkg = parse([
    { storage: { kinds: ['video'], links: 'reusable', delivery: 'Link' }, settings: [{ ...key, inherit: false }, { ...own, default: 90 }] },
    { acquisition: { destinations: ['part-0'] }, settings: [key, pace] },
  ]);
  const library = integration('library', 'fixture', 'part-0', { apiKey: 'a' });
  const settings = (values: Record<string, string | number>) => effectiveSettings(integration('add', 'fixture', 'part-1', values, { destination: 'library' }), pkg, [library]);
  assert.deepEqual(settings({ requestsPerMinute: 20 }), { apiKey: 'a', requestsPerMinute: 90 }, 'left over from a key that was removed');
  assert.deepEqual(settings({ requestsPerMinute: 20, apiKey: 'b' }), { apiKey: 'b', requestsPerMinute: 20 });
  assert.throws(() => parse([{ settings: [key, { ...own, when: { key: 'apiKey', filled: false } }] }]), /filled/);
});
