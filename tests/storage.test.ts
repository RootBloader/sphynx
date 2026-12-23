import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { PAGE_ITEMS, type StorageItem } from '../sdk/src/protocol.ts';
import type { Context, ExtensionDefinition } from '../sdk/src/extension.ts';
import { includedDir, integration, pack, signIn, testApp, testPackages } from './helpers.ts';

// A library of its own kind, so nothing here can depend on a provider Sphynx ships.
writeFileSync(path.join(includedDir, 'nas.sphynx'), pack({
  manifestVersion: 1, id: 'nas', name: 'NAS', version: '1.0.0', description: 'Fixture', protocol: 2, entry: 'extension.mjs',
  integrations: [{ id: 'share', name: 'Share', description: 'Fixture', storage: { kinds: ['nas'], links: 'reusable', delivery: 'direct', revision: true } }],
}));
// Finds releases and adds them, under IDs of its own.
writeFileSync(path.join(includedDir, 'post.sphynx'), pack({
  manifestVersion: 1, id: 'post', name: 'Post', version: '1.0.0', description: 'Fixture', protocol: 2, entry: 'extension.mjs',
  integrations: [{ id: 'desk', name: 'Desk', description: 'Fixture', discovery: {}, acquisition: { check: true } }],
}));
const share = (id: string, rest = {}) => integration(id, 'nas', 'share', {}, { indexed: true, ...rest });
const item = (file: string, size = 900000000): StorageItem =>
  ({ ref: file, kind: 'nas', name: file, ready: true, size, files: [{ ref: file, path: file, size }] });

class Shares {
  readonly files: Record<string, string[]> = {};
  revision = '';
  listings = 0;
  readonly contexts = new Map<string, Context>();
  /** Runs after the first page was handed over. */
  interrupt?: ((instance: string) => void | Promise<void>) | undefined;
  readonly definition = (): ExtensionDefinition => {
    const shares = this;
    return { integrations: { share: { configure: ctx => { shares.contexts.set(ctx.instance, ctx); }, storage: {
      async *list({ instance }) {
        shares.listings++;
        const items = shares.files[instance]!.map(file => item(file));
        yield items.slice(0, PAGE_ITEMS);
        await shares.interrupt?.(instance);
        yield items.slice(PAGE_ITEMS);
      },
      revision: () => shares.revision,
      link: (_ctx, { path }) => ({ url: 'https://nas.example.test/' + encodeURIComponent(path), expiresInMs: 3600000 }),
    } } } };
  };
}

test('a failed or crashed listing never empties a library, and an unchanged one is not read again', async t => {
  const shares = new Shares();
  let now = Date.now();
  const { ctx, db, kill, host } = await testApp(t, {
    packages: testPackages(), integrations: [share('attic'), share('cellar', { refreshMinutes: 60 })], definitions: { nas: shares.definition }, now: () => now,
  });
  const { connectionId } = signIn(ctx);
  const sync = (due = false) => ctx.services.library.sync(connectionId, due ? 'background' : 'interactive', undefined, { due });
  const stored = (id: string) => db.all<{ ref: string }>('SELECT ref FROM library_items WHERE instance_id=:id ORDER BY ref', { id }).map(r => r.ref);
  const many = Array.from({ length: PAGE_ITEMS }, (_, i) => `clip ${String(i).padStart(3, '0')}.mkv`);
  shares.files.attic = [...many, 'zulu.mkv'];
  shares.files.cellar = ['old.mkv'];
  await sync();
  assert.equal(stored('attic').length, PAGE_ITEMS + 1);

  // The first page arrives without the last file, then the service fails. The other library still updates.
  shares.files.cellar = ['new.mkv'];
  shares.interrupt = instance => { if (instance === 'attic') throw new Error('offline'); };
  now += 1000;
  assert.deepEqual((await sync()).failed, ['attic']);
  assert.deepEqual([stored('attic').includes('zulu.mkv'), stored('cellar')], [true, ['new.mkv']]);
  // The same when the whole extension dies halfway. Sphynx starts it again.
  shares.interrupt = () => { kill('nas'); return new Promise(() => {}); };
  now += 1000;
  await assert.rejects(sync());
  assert.deepEqual([stored('attic').length, stored('cellar')], [PAGE_ITEMS + 1, ['new.mkv']]);
  assert.equal(host.status('nas').state, 'restarting');
  shares.interrupt = undefined;
  await host.restart('nas');
  // Only a finished listing removes what is gone.
  shares.files.attic = ['zulu.mkv'];
  now += 1000;
  await sync();
  assert.deepEqual(stored('attic'), ['zulu.mkv']);

  // Each library is checked at its own pace, and one that reports no change is not listed.
  shares.revision = 'one';
  now += 1000;
  await sync();
  const count = async (minutes: number) => {
    now += minutes * 60000;
    const before = shares.listings;
    await sync(true);
    return shares.listings - before;
  };
  const fresh = () => db.get<{ n: number }>('SELECT count(DISTINCT library_item_id) n FROM library_files WHERE is_video=1')!.n;
  assert.equal(await count(5), 0);
  shares.files.attic = ['zulu.mkv', 'late.mkv'];
  assert.deepEqual([await count(15), fresh()], [0, 2]);
  shares.revision = 'two';
  assert.deepEqual([await count(15), fresh()], [1, 3]);
  assert.equal(await count(30), 1);
  for (let i = 0; i < 3; i++) assert.equal(await count(180), 0);
  // The marker can miss something, so everything is still read twice a day.
  assert.equal(await count(240), 2);
  // An extension that hears about a change asks for a check of its own library.
  shares.contexts.get('attic')!.changed();
  const due = () => db.all<{ id: string }>("SELECT id FROM storage_instances WHERE checked_at IS NULL").map(r => r.id);
  for (let i = 0; i < 50 && !due().length; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(due(), ['attic']);
  assert.equal(await count(0), 1);
});

test('one service adds a release to another’s library once, and it plays only when its file is certain', async t => {
  const shares = new Shares(), releaseId = 'release0042', file = 'Sintel.2010.1080p.mkv';
  const added: string[] = [], files = [{ path: 'Sintel.2010.1080p/' + file, size: 900000000 }];
  let done = false;
  const post = (): ExtensionDefinition => ({ integrations: { desk: {
    discovery: { search: async () => [{ releaseId, name: file }] },
    acquisition: {
      check: async (_ctx, releaseIds) => releaseIds.filter(h => h === releaseId).map(releaseId => ({ releaseId, name: 'Sintel.2010.1080p', files })),
      add: async (_ctx, { releaseId, mode }) => { assert.equal(mode, 'playback'); added.push(releaseId); return {}; },
      status: async () => ({ state: done ? 'ready' : 'preparing' }),
    },
  } } });
  shares.files.nas = [];
  let now = Date.now();
  const movie = { id: 123, title: 'Sintel', media_type: 'movie', release_date: '2010-09-27' };
  const { app, ctx, db } = await testApp(t, {
    now: () => now, packages: testPackages(), definitions: { nas: shares.definition, post }, env: { TMDB_READ_TOKEN: 'fixture' },
    integrations: [
      share('nas'), integration('desk', 'post', 'desk', {}, { destination: 'nas' }),
    ],
    tmdbFetch: async url => {
      const { pathname } = new URL(String(url));
      return Response.json(pathname.endsWith('/external_ids') ? { imdb_id: 'tt1727587' } : pathname.endsWith('/movie/123') ? movie : { results: [movie], total_pages: 1 });
    },
  });
  const { connectionId, headers } = signIn(ctx);
  const api = async (url: string, auth = headers) => {
    const res = await app.inject({ url: '/v1/' + url, headers: auth });
    assert.equal(res.statusCode, 200, res.body);
    return res.json();
  };
  const sources = async (auth = headers) => (await api('content?view=sources&key=movie:123', auth)).sources;
  await ctx.services.library.sync(connectionId, 'interactive');
  await api('content?q=Sintel');
  const [release, ...rest] = await sources();
  assert.equal(rest.length, 0);

  const { acquisition } = ctx.storage.forConnection(connectionId);
  const tap = () => acquisition!.prepare({ releaseId, key: 'movie:123', name: file, signal: AbortSignal.timeout(400), find: async () => true });
  const step = async () => { now += 10 * 60000; return acquisition!.resume(AbortSignal.timeout(5000)); };
  const linked = () => db.all<{ path: string }>('SELECT f.path FROM release_files r JOIN library_files f ON f.id=r.file_id').map(r => r.path);
  // Two taps give up waiting. The request goes on without them and is never repeated.
  await Promise.allSettled([tap(), tap()]);
  await assert.rejects(tap());
  assert.deepEqual([added, (await step()).pending], [[releaseId], 1]);
  // The service is done before its file is listed. Then two files fit equally well, so neither is taken.
  done = true;
  assert.equal((await step()).pending, 1);
  shares.files.nas = ['one/' + file, 'two/' + file];
  assert.deepEqual([(await step()).pending, linked()], [1, []]);
  shares.files.nas.push('Sintel.2010.1080p/' + file);
  assert.deepEqual([(await step()).ready, linked()], [['movie:123'], ['Sintel.2010.1080p/' + file]]);
  assert.equal(await tap(), true);
  assert.deepEqual(added, [releaseId]);

  const play = (payload: object, auth = headers) => app.inject({ method: 'POST', url: '/v1/playback/resolve', headers: auth, payload });
  const url = 'https://nas.example.test/' + encodeURIComponent('Sintel.2010.1080p/' + file);
  // The version chosen before it was ready leads to exactly that file.
  const res = await play({ key: 'movie:123', versionId: release.id });
  assert.deepEqual([res.statusCode, res.json().url], [200, url], res.body);
  assert.equal((await sources()).length, 3);
});
