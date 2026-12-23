import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { AcquisitionStatus, ExtensionDefinition } from '#sdk';
import { checkImportChanges } from '../src/admin/imports.ts';
import { management } from '../src/admin/server.ts';
import { openStore } from '../src/config/store.ts';
import { migrate } from '../src/database/migrations.ts';
import { fileDb, includedDir, integration, pack, signIn, testApp, testPackages } from './helpers.ts';

writeFileSync(path.join(includedDir, 'vault.sphynx'), pack({
  manifestVersion: 1, id: 'vault', name: 'Vault', version: '1.0.0', description: 'Fixture', protocol: 2, entry: 'extension.mjs',
  integrations: [
    { id: 'crowded', name: 'More releases', description: 'Fixture', discovery: { namespace: 'instant' } },
    { id: 'find', name: 'Find', description: 'Fixture', discovery: { namespace: 'vault' } },
    { id: 'shelf', name: 'Shelf', description: 'Fixture', storage: { namespace: 'vault', kinds: ['video'], links: 'reusable', delivery: 'direct' } },
    { id: 'copy', name: 'Copy', description: 'Fixture', acquisition: { namespace: 'vault', check: true, requests: true, cancel: true, destinations: ['shelf'] } },
    { id: 'other', name: 'Other', description: 'Fixture', acquisition: { namespace: 'other', check: true, requests: true } },
  ],
}));

test('dashboard-only imports preserve opaque IDs, survive a restart and stay out of playback until ready', async t => {
  const movie = { id: 123, title: 'Sintel', media_type: 'movie', release_date: '2010-09-27' };
  const key = 'movie:123', name = 'Sintel.2010.1080p.mkv', releaseId = 'Ab-C_4';
  let now = Date.now(), status: AcquisitionStatus = { state: 'transferring', progress: 0.3 };
  let searches = 0, checks = 0, polls = 0;
  const added: string[] = [], cancelled: string[] = [], unexpected: string[] = [];
  const vault = (): ExtensionDefinition => ({ integrations: {
    // Higher-ranked but incompatible results cannot displace the one importable version.
    crowded: { discovery: { search: async () => Array.from({ length: 100 }, (_, i) =>
      ({ releaseId: 'film-' + i, name: 'Sintel.2010.2160p.mkv' })) } },
    find: { discovery: { search: async () => { searches++; return [{ releaseId, name }]; } } },
    other: { acquisition: {
      check: async (_, ids) => { unexpected.push(...ids); return []; },
      add: async () => assert.fail('Wrong namespace'),
    } },
    copy: { acquisition: {
      check: async () => { checks++; return []; },
      add: async (_, { releaseId, mode }) => { assert.equal(mode, 'import'); added.push(releaseId); return { id: 'private-job' }; },
      status: async (_, job) => { polls++; assert.equal(job.receipt.id, 'private-job'); return status; },
      cancel: async (_, job) => { cancelled.push(job.releaseId); },
    } },
    shelf: { storage: {
      async *list() {},
      get(_, { contentId }) {
        assert.equal(contentId, releaseId);
        return { ref: '42', kind: 'video', contentId, name, ready: true, files: [{ ref: '12', path: name, size: 900000000 }] };
      },
      link(_, { contentId }) {
        assert.equal(contentId, releaseId);
        return { url: 'https://example.org/video', expiresInMs: 900000 };
      },
    } },
  } });
  const integrations = [integration('shelf', 'vault', 'shelf', {}, { indexed: true }), integration('find', 'vault', 'find', {}),
    integration('crowded', 'vault', 'crowded', {}),
    ...['copy','other'].map(id => integration(id, 'vault', id, {}, { destination: 'shelf' }))];
  const fixture = await testApp(t, {
    now: () => now, definitions: { vault }, env: { TMDB_READ_TOKEN: 'fixture' }, integrations,
    tmdbFetch: async url => Response.json(String(url).includes('/movie/123') ? movie : { results: [movie], total_pages: 1 }),
  });
  let { ctx, app } = fixture;
  const auth = signIn(ctx);
  const sources = async () => (await app.inject({ url: '/v1/content?view=sources&key=' + key, headers: auth.headers })).json();
  const progressURL = '/v1/content?view=preparation&key=';
  const preparation = async (playKey = key) => {
    const res = await app.inject({ url: progressURL + playKey, headers: auth.headers });
    assert.equal(res.statusCode, 200, res.body);
    return res.json();
  };
  assert.equal((await app.inject({ url: progressURL + key })).statusCode, 401);
  for (const query of ['tv:123', 'movie:123&refresh=true', 'movie:123&season=1'])
    assert.equal((await app.inject({ url: progressURL + query, headers: auth.headers })).statusCode, 400);
  assert.deepEqual(await preparation(), { preparation: null });
  assert.equal('preparation' in await sources(), false);
  assert.deepEqual((await sources()).sources, []);
  assert.equal((await app.inject({ url: '/v1/requests', headers: auth.headers })).statusCode, 404);
  assert.equal((await app.inject({ url: '/admin/state', headers: auth.headers })).statusCode, 404);
  assert.deepEqual(added, []);
  assert.deepEqual(unexpected, []);

  const { dir, db } = fileDb(t);
  migrate(db);
  const store = openStore(db, dir, testPackages(dir));
  const admin = management(8788, store, () => ctx, async () => {});
  t.after(() => admin.close());
  const host = '127.0.0.1:8788', headers = { host, origin: 'http://' + host, cookie: '', 'x-csrf-token': '' };
  const post = (action: string, params = {}) => admin.inject({ url: '/admin/action', method: 'POST', headers, payload: { action, ...params } });
  const session = await admin.inject({ url: '/admin/session', headers });
  headers.cookie = String(session.headers['set-cookie']).split(';')[0]!;
  headers['x-csrf-token'] = session.json().csrf;
  assert.equal((await post('import-options', { key })).statusCode, 401);
  const login = await admin.inject({ url: '/admin/login', method: 'POST', headers, payload: { password: 'test dashboard password' } });
  headers.cookie = String(login.headers['set-cookie']).split(';')[0]!;
  assert.equal((await post('import-options', { key })).statusCode, 403);
  headers['x-csrf-token'] = (await admin.inject({ url: '/admin/session', headers })).json().csrf;
  assert.deepEqual((await post('import-search', { query: 'Sintel' })).json().items, [{ key, title: 'Sintel', year: 2010 }]);
  const options = await post('import-options', { key });
  assert.equal(options.statusCode, 200, options.body);
  assert.equal(options.json().options.length, 1, options.body);
  const optionId = options.json().options[0].id;
  assert.equal((await post('import-start', { key, optionId: 'forged' })).statusCode, 400);
  assert.deepEqual(added, []);
  const start = async () => {
    const res = await post('import-start', { key, optionId });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.body.includes('private-job'), false);
    return res.json().request;
  };
  const first = await start();
  assert.equal(first.state, 'queued');
  assert.deepEqual(await preparation(), { preparation: { state: 'queued' } });
  assert.deepEqual((await sources()).preparation, { state: 'queued' });
  assert.deepEqual(await preparation('episode:123:1:1'), { preparation: null });
  assert.deepEqual(await preparation('movie:124'), { preparation: null });
  assert.equal(ctx.storage.imports!.preparation('another-account', key), undefined);
  assert.equal((await start()).id, first.id);
  assert.deepEqual(added, [releaseId]);
  assert.equal((await post('import-cancel', { id: first.id })).json().request.state, 'cancelled');
  assert.deepEqual(await preparation(), { preparation: null });
  assert.deepEqual(cancelled, [releaseId]);
  const next = await start();
  assert.notEqual(next.id, first.id);
  ({ ctx, app } = await fixture.build(integrations));
  const step = async () => {
    now += 30_000;
    await ctx.storage.imports!.resume(AbortSignal.timeout(5000));
    return (await admin.inject({ url: '/admin/state', headers })).json().imports[0];
  };
  const active = { ...store.read(), integrations };
  for (const change of [{ destination: 'elsewhere' }, { settings: { root: 'https://elsewhere.example' } }])
    assert.throws(() => checkImportChanges(ctx.db, active, {
      ...active, integrations: integrations.map(i => i.id === 'copy' ? { ...i, ...change } : i),
    }), /import to finish/);
  assert.doesNotThrow(() => checkImportChanges(ctx.db, active, active));
  // Even a fresh service-wide hit must not offer this unfinished transfer for playback.
  ctx.db.run("UPDATE release_availability SET state='ready' WHERE release_id=:id", { id: 'vault:' + releaseId });
  assert.deepEqual((await sources()).sources, []);
  await assert.rejects(ctx.storage.imports!.prepare({
    key: 'movie:123', releaseId: 'vault:' + releaseId, signal: AbortSignal.timeout(500), find: async () => true,
  }), { code: 'RELEASE_UNAVAILABLE' });
  const pending = await step();
  assert.equal(pending.id, next.id);
  assert.equal(pending.progress, 0.3);
  const before = { searches, checks, polls };
  const transfer = { state: 'transferring', progress: 0.3 };
  for (let i = 0; i < 3; i++) assert.deepEqual(await preparation(), { preparation: transfer });
  assert.deepEqual({ searches, checks, polls }, before);
  const response = await sources();
  assert.deepEqual(response.sources, []);
  assert.equal(response.availability, 'unavailable');
  assert.deepEqual(response.preparation, transfer);
  for (const view of ['', '&view=open']) {
    const detail = await app.inject({ url: '/v1/content?key=' + key + view, headers: auth.headers });
    assert.deepEqual(detail.json().playback.preparation, transfer);
  }
  for (const progress of [0, 1]) {
    status = { state: 'transferring', progress };
    await step();
    assert.deepEqual(await preparation(), { preparation: status });
    assert.deepEqual((await sources()).sources, []);
  }
  status = { state: 'processing' };
  await step();
  assert.deepEqual(await preparation(), { preparation: { state: 'processing' } });

  // An independent copy remains playable while this version is being prepared.
  const existing = 'Sintel.2010.720p.mkv';
  ctx.services.library.store(auth.connectionId, 'shelf', {
    ref: '84', kind: 'video', contentId: 'vault:second', name: existing, ready: true,
    files: [{ ref: '3', path: existing, size: 600000000 }],
  });
  const available = await sources();
  assert.equal(available.availability, 'ready');
  assert.deepEqual(available.sources.map((s: { name: string }) => s.name), [existing]);
  assert.deepEqual(available.preparation, { state: 'processing' });
  status = { state: 'ready' };
  assert.equal((await step()).state, 'ready');
  assert.deepEqual(await preparation(), { preparation: null });
  const result = await sources();
  assert.equal(result.availability, 'ready', JSON.stringify(result));
  assert.equal('preparation' in result, false);
  assert.equal(result.sources.length, 2);
  assert.equal(JSON.stringify(result).includes(releaseId), false);
  const payload = { key, versionId: result.sources.find((s: { name: string }) => s.name === name).id };
  const play = await app.inject({ url: '/v1/playback/resolve', method: 'POST', headers: auth.headers, payload });
  assert.equal(play.statusCode, 200, play.body);
  assert.equal(play.json().url, 'https://example.org/video');
  assert.deepEqual(added, [releaseId, releaseId]);
  assert.deepEqual(unexpected, []);
});
