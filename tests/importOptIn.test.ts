import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { AcquisitionStatus, ExtensionDefinition } from '#sdk';
import { addCompanion, editIntegration, FieldError } from '../src/admin/integrations.ts';
import { importAction } from '../src/admin/imports.ts';
import { snapshot } from '../src/admin/state.ts';
import { acquirers, importPolicy } from '../src/extensions/mirror.ts';
import type { StoredSettings } from '../src/management.ts';
import { cloudItem, FakeCloud } from './cloud.ts';
import { cloud, includedDir, integration, pack, signIn, testApp } from './helpers.ts';

const credentials = [{ key: 'token', type: 'secret', label: 'Access token' }, { key: 'address', type: 'url', label: 'Address' }];
const optIn = { key: 'allow', label: 'Allow imports', type: 'toggle', default: false };
writeFileSync(path.join(includedDir, 'archive.sphynx'), pack({
  manifestVersion: 1, id: 'archive', name: 'Archive', version: '1.0.0', description: 'Fixture', protocol: 2, entry: 'extension.mjs',
  integrations: [
    { id: 'library', name: 'Library', description: 'Fixture', storage: { namespace: 'archive', kinds: ['video'], links: 'reusable', delivery: 'direct' },
      settings: [credentials[0], { ...credentials[1], default: 'https://example.org' }, optIn] },
    { id: 'add', name: 'Add to archive', description: 'Fixture',
      acquisition: { namespace: 'archive', check: true, requests: 'allow', cancel: true, destinations: ['library'], withLibrary: true },
      settings: [...credentials.map(f => ({ ...f, inherit: true })), optIn] },
  ],
}));

test('a paired integration keeps instant checks and only offers slow imports while explicitly enabled', async t => {
  const library = integration('shelf', 'archive', 'library', { token: 'first-account', allow: true });
  const added: string[] = [];
  const archive = (): ExtensionDefinition => ({ integrations: {
    library: { storage: { async *list() {}, get: () => null, link: () => assert.fail() } },
    add: { acquisition: {
      check: (_, ids) => ids.map(releaseId => ({ releaseId })),
      add: (_, { mode }) => { added.push(mode); return { id: 'transfer' }; },
      cancel() {},
    } },
  } });
  const fixture = await testApp(t, { integrations: [library], definitions: { archive } });
  const s = { packages: fixture.config.packages, integrations: [library] } as StoredSettings;
  const { host } = fixture;
  const { id } = addCompanion(s, host, library)!;
  const candidate = { releaseId: 'archive:film', name: 'Sintel.mkv', authorized: true, providers: ['find'], confidence: 1, height: 1080, hdr: false, codec: null };
  const check = async (enabled: boolean) => {
    const { ctx } = await fixture.build([...s.integrations]);
    const page = snapshot(ctx, s, new Map());
    assert.equal(page.integrations.find(i => i.id === id)!.importsEnabled, enabled);
    assert.equal(!!ctx.storage.imports, enabled);
    const service = ctx.storage.forConnection(ctx.services.connections.server()).acquisition!;
    const found = await service.verify([candidate], AbortSignal.timeout(2000), false);
    assert.ok(found.has(candidate.releaseId));
    if (!enabled) await assert.rejects(importAction(ctx, 'import-start', { optionId: 'old-option' }), FieldError);
    return ctx.storage.imports;
  };
  // A new companion has no value of its own. The library’s toggle has no effect.
  await check(false);
  editIntegration(s, host, { id, settings: { allow: true } });
  const service = (await check(true))!;
  const job = await service.startImport(service.importers[0]!, 'movie:123', 'Sintel', candidate);
  await service.cancelImport(job.id);
  editIntegration(s, host, { id, settings: { allow: false } });
  await check(false);
  assert.deepEqual(added, ['import']);

  // An old account override remains valid for instant checks. Slow requests must use the selected library.
  for (const [field, value] of [['token', 'second-account'], ['address', 'https://elsewhere.example']] as const) {
    editIntegration(s, host, { id, settings: { [field]: value } });
    assert.throws(() => editIntegration(s, host, { id, settings: { allow: true } }),
      error => error instanceof FieldError && error.field === field && !error.message.includes(value));
    editIntegration(s, host, { id, settings: { [field]: null } });
  }
  editIntegration(s, host, { id, settings: { token: 'first-account', address: 'https://example.org', allow: true } });
  await check(true);
  editIntegration(s, host, { id: library.id, settings: { token: 'changed-account' } });
  await check(false);
});

test('native imports require a listed destination in the same package, even for restored settings', () => {
  const library = { active: true, config: integration('shelf', 'archive', 'library', {}), manifest: {
    id: 'library', name: 'Library', description: 'Fixture', storage: { kinds: ['video'], links: 'reusable' as const, delivery: 'direct' },
  } };
  const adder = { active: true, config: integration('copy', 'archive', 'add', { allow: true }, { destination: 'shelf' }),
    manifest: { id: 'add', name: 'Add', description: 'Fixture', acquisition: { requests: 'allow', destinations: ['library'] } } };
  assert.deepEqual(acquirers([adder, library]), [adder]);
  for (const change of [{ package: 'different' }, { integration: 'different' }]) {
    const other = { ...library, config: { ...library.config, ...change } };
    assert.equal(importPolicy(adder, other).problem?.field, 'destination');
    assert.deepEqual(acquirers([adder, other]), []);
  }
  for (const allow of [false, 'true', 1]) {
    const disabled = { ...adder, config: { ...adder.config, settings: { allow } } };
    assert.deepEqual(acquirers([disabled, library]), []);
  }
});

test('an import into a paired library reports its progress and plays only once the file is listed', async t => {
  const fake = new FakeCloud(), account = fake.addAccount('fixture', 1);
  const releaseId = 'a'.repeat(40), key = 'movie:123', name = 'Sintel.2010.1080p.mkv';
  const film = { id: 123, title: 'Sintel', media_type: 'movie', release_date: '2010-09-27' };
  let now = Date.now();
  const fixture = await testApp(t, {
    fake, now: () => now, env: { TMDB_READ_TOKEN: 'fixture' },
    integrations: [...cloud('fixture'), integration('open', 'finder', 'ids', { endpoint: 'https://test.invalid' })],
    tmdbFetch: async url => {
      const { pathname } = new URL(String(url));
      if (pathname.endsWith('/external_ids')) return Response.json({ imdb_id: 'tt1727587' });
      return Response.json(pathname.endsWith('/movie/123') ? film : { results: [film], total_pages: 1 });
    },
    search: () => [{ releaseId, name }],
  });
  assert.equal(fixture.ctx.storage.imports, undefined);
  const allow = (settings: object) => fixture.build(cloud('fixture').concat(integration('open', 'finder', 'ids', { endpoint: 'https://test.invalid' }))
    .map(i => i.id === 'cloud-add' ? { ...i, settings: { allowImports: true, ...settings } } : i));
  // Another account than the library's can't be used for imports.
  assert.equal((await allow({ apiKey: 'another' })).ctx.storage.imports, undefined);
  const { ctx, app } = await allow({});
  const { headers } = signIn(ctx);
  const content = async (view: string) => (await app.inject({ url: '/v1/content?view=' + view + '&key=' + key, headers })).json();
  await importAction(ctx, 'import-search', { query: 'Sintel' });
  const { options } = await importAction(ctx, 'import-options', { key });
  assert.equal(options?.length, 1);
  assert.deepEqual(fake.added, []);
  const start = () => importAction(ctx, 'import-start', { key, optionId: options![0]!.id });
  const { request } = await start();
  assert.equal(request?.canCancel, false);
  assert.equal((await start()).request?.id, request?.id);
  assert.deepEqual(fake.added, [releaseId]);

  const step = async (transfer: AcquisitionStatus) => {
    fake.transfer = transfer;
    now += 30_000;
    await ctx.storage.imports!.resume(AbortSignal.timeout(5000));
    return content('preparation');
  };
  assert.deepEqual(await step({ state: 'transferring', progress: 0.42 }), { preparation: { state: 'transferring', progress: 0.42 } });
  account.items.push({ ...cloudItem(42, releaseId, [[0, name, 900000000]]), ready: false });
  assert.deepEqual(await step({ state: 'processing', progress: 1 }), { preparation: { state: 'processing', progress: 1 } });
  assert.deepEqual((await content('sources')).sources, []);
  account.items[0]!.ready = true;
  assert.deepEqual(await step({ state: 'ready', progress: 1, item: { kind: 'video', ref: '42' }, files: [{ path: name, size: 900000000 }] }), { preparation: null });
  assert.equal(ctx.storage.imports!.imports()[0]?.state, 'ready');
  assert.equal((await content('sources')).sources.length, 1);
  assert.deepEqual(fake.added, [releaseId]);
});
