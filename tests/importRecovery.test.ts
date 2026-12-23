import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { AcquisitionStatus, ExtensionDefinition } from '#sdk';
import { checkImportChanges, importAction } from '../src/admin/imports.ts';
import type { StoredSettings } from '../src/management.ts';
import { includedDir, integration, pack, testApp } from './helpers.ts';

writeFileSync(path.join(includedDir, 'depot.sphynx'), pack({
  manifestVersion: 1, id: 'depot', name: 'Depot', version: '1.0.0', description: 'Fixture', protocol: 2, entry: 'extension.mjs',
  integrations: [
    { id: 'shelf', name: 'Shelf', description: 'Fixture', storage: { namespace: 'depot', kinds: ['video'], links: 'reusable', delivery: 'direct' } },
    { id: 'folder', name: 'Folder', description: 'Fixture', storage: { kinds: ['video'], links: 'reusable', delivery: 'direct' } },
    { id: 'plain', name: 'No cancellation', description: 'Fixture', acquisition: { namespace: 'depot', requests: true, destinations: ['shelf'] } },
    { id: 'both', name: 'Instant too', description: 'Fixture', acquisition: { namespace: 'depot', check: true, requests: true, cancel: true, destinations: ['shelf'] } },
    { id: 'copy', name: 'Copy', description: 'Fixture', acquisition: { namespace: 'depot', requests: true } },
  ],
}));

const release = { releaseId: 'depot:film', name: 'Sintel.2010.1080p.mkv', authorized: true, providers: ['find'], confidence: 1, height: 1080, hdr: false, codec: null };

async function start(t: Parameters<typeof testApp>[0], service: 'plain' | 'both' | 'copy') {
  let now = Date.now(), lists = 0;
  const state = { status: { state: 'transferring', progress: 0.4 } as AcquisitionStatus, added: [] as string[] };
  const acquisition = {
    check: async (_: unknown, ids: string[]) => ids.map(releaseId => ({ releaseId })),
    add: async (_: unknown, { mode }: { mode: string }) => { state.added.push(mode); return { id: mode }; },
    status: async () => state.status, cancel() {},
  };
  const depot = (): ExtensionDefinition => ({ integrations: {
    shelf: { storage: { async *list() {}, link: () => assert.fail(),
      get: () => ({ ref: '1', kind: 'video', contentId: 'film', name: release.name, ready: true, files: [{ ref: '1', path: release.name, size: 900000000 }] }) } },
    folder: { storage: { async *list() { lists++; }, get: () => null, link: () => assert.fail() } },
    plain: { acquisition }, both: { acquisition }, copy: { acquisition },
  } });
  const shelf = service === 'copy' ? 'folder' : 'shelf';
  const integrations = [integration('shelf', 'depot', shelf, {}), integration('adder', 'depot', service, {}, { destination: 'shelf' })];
  const fixture = await testApp(t, { now: () => now, definitions: { depot }, integrations });
  const imports = fixture.ctx.storage.imports!;
  const job = await imports.startImport(imports.importers[0]!, 'movie:123', 'Sintel', release);
  return { fixture, integrations, imports, job, state, lists: () => lists, pass: (ms: number) => { now += ms; } };
}

test('an import its service cannot cancel can be dropped, even after the service is turned off', async t => {
  const { fixture, integrations, job } = await start(t, 'plain');
  const settings = { ...fixture.config, integrations } as unknown as StoredSettings;
  const rotated = { ...settings, integrations: integrations.map(i => i.id === 'adder' ? { ...i, settings: { apiKey: 'new' } } : i) };
  assert.equal(job.canCancel, false);
  assert.throws(() => checkImportChanges(fixture.ctx.db, settings, rotated), /import to finish/);

  const { ctx } = await fixture.build(integrations.map(i => i.id === 'adder' ? { ...i, enabled: false } : i));
  assert.equal(ctx.storage.imports?.imports()[0]?.id, job.id, 'a waiting import stays visible');
  assert.equal(ctx.storage.imports!.preparation(ctx.services.connections.server(), 'movie:123'), undefined, 'nothing is preparing while it is off');
  await assert.rejects(importAction(ctx, 'import-cancel', { id: job.id }));
  const { request } = await importAction(ctx, 'import-forget', { id: job.id }) as { request: { state: string } };
  assert.equal(request.state, 'cancelled');
  assert.doesNotThrow(() => checkImportChanges(ctx.db, settings, rotated));
});

test('Play after a cancelled import asks the service again instead of reusing its receipt', async t => {
  const { imports, job, state } = await start(t, 'both');
  await imports.cancelImport(job.id);
  await imports.verify([release], AbortSignal.timeout(2000), false);
  await imports.prepare({ key: 'movie:123', releaseId: release.releaseId, signal: AbortSignal.timeout(2000), find: async () => true });
  assert.deepEqual(state.added, ['import', 'playback']);
});

test('a finished transfer that never appears in its library is looked for less and less often', async t => {
  const { imports, state, lists, pass } = await start(t, 'copy');
  const minutes = async (n: number) => {
    const before = lists();
    for (let i = 0; i < n * 4; i++) { pass(15_000); await imports.resume(AbortSignal.timeout(5000)); }
    return lists() - before;
  };
  assert.equal(await minutes(30), 0, 'the library is left alone during the transfer');
  state.status = { state: 'ready' };
  assert.ok(await minutes(1) >= 2, 'a finished file is found promptly');
  await minutes(30);
  assert.ok(await minutes(60) <= 7);
});

test('a service that reports nonsense neither stops other work nor keeps its import forever', async t => {
  const { imports, state, pass } = await start(t, 'plain');
  state.status = { state: 'transferring', progress: 1.01 };
  pass(60_000);
  assert.deepEqual(await imports.resume(AbortSignal.timeout(5000)), { ready: [], pending: 1, failed: 0 });
  pass(8 * 24 * 60 * 60_000);
  assert.equal((await imports.resume(AbortSignal.timeout(5000))).failed, 1);
});

test('no importer setting changes during its transfer, not even a number', async t => {
  const { fixture, integrations } = await start(t, 'plain');
  const settings = { ...fixture.config, integrations } as unknown as StoredSettings;
  const change = (id: string) => ({ ...settings, integrations: integrations.map(i => i.id === id ? { ...i, settings: { limit: 5 } } : i) });
  assert.throws(() => checkImportChanges(fixture.ctx.db, settings, change('adder')), /import to finish/);
  assert.doesNotThrow(() => checkImportChanges(fixture.ctx.db, settings, change('shelf')));
});
