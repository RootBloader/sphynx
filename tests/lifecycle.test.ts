import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { MAX_PACKAGE_BYTES, readPackage } from '../sdk/src/archive.ts';
import { installPackage, removePackage, rollBack } from '../src/admin/packages.ts';
import { VERSION } from '../src/app.ts';
import { ExtensionHost } from '../src/extensions/host.ts';
import type { StoredSettings } from '../src/management.ts';
import { fileDb, integration, pack, testPackages } from './helpers.ts';
import { migrate } from '../src/database/migrations.ts';

// Speaks the protocol directly, so this covers the real process and its pipes without a build.
const manifest = (version: string) => ({
  manifestVersion: 1, id: 'fixture', name: 'Fixture', version, description: 'Fixture', protocol: 2, entry: 'extension.mjs',
  integrations: [{ id: 'folder', name: 'Folder', description: 'Fixture', storage: { kinds: ['fixture'], links: 'reusable', delivery: 'direct' } }],
});
const program = (version: string, configure = '{ result: null }') => pack(manifest(version), `
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const denied = () => { try { readFileSync('..'); } catch (error) { return error.code; } };
const actions = {
  crash: () => process.exit(3),
  look: () => ({ message: '${version}', env: process.env.FIXTURE_SECRET, denied: denied() }),
};
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  const reply = method === 'initialize' ? { result: { protocol: 2 } } : method === 'instance.configure' ? ${configure}
    : { result: method === 'instance.action' ? actions[params.action]() : null };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...reply }) + '\\n', () => { if (method === 'shutdown') process.exit(0); });
});`);

test('an extension survives crashes, a broken update, a rollback and removal, and an unsafe file is never unpacked', async t => {
  const { dir, db } = fileDb(t);
  migrate(db);
  const real = setTimeout;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  process.env.FIXTURE_SECRET = 'not for extensions';
  const packages = testPackages(dir);
  const host = new ExtensionHost({ db, packages, version: VERSION });
  t.after(async () => { delete process.env.FIXTURE_SECRET; await host.close(); });
  let settings = { integrations: [integration('one', 'fixture', 'folder', {})], packages: [] } as unknown as StoredSettings;
  // The same steps as the dashboard: change a copy, and keep it only once it runs.
  async function change(edit: (next: StoredSettings) => void) {
    const next = structuredClone(settings);
    edit(next);
    await host.apply(next);
    settings = next;
  }
  const install = (archive: Buffer) => change(next => { installPackage(next, host, readPackage(archive)); });
  const run = async (action: string) => await host.call('instance.action', 'one', { action }) as { message: string; env?: string; denied?: string };
  const state = async (wanted: string) => { while (host.status('fixture').state !== wanted) await new Promise(resolve => real(resolve, 5)); return host.status('fixture'); };

  await install(program('1.0.0'));
  assert.deepEqual(await run('look'), { message: '1.0.0', denied: 'ERR_ACCESS_DENIED' });

  // Each crash waits longer before the next start, and the fifth one pauses it.
  for (const wait of [1, 2, 4, 8]) {
    await assert.rejects(run('crash'), { name: 'StorageError' });
    assert.ok(Math.abs((await state('restarting')).retryAt! - Date.now() - wait * 1000) < 900);
    t.mock.timers.tick(wait * 1000);
    await state('running');
  }
  assert.equal((await run('look')).message, '1.0.0');
  await assert.rejects(run('crash'));
  assert.match((await state('failed')).lastError!, /code 3/);
  await assert.rejects(run('look'), { name: 'StorageError' });
  await host.restart('fixture');
  assert.equal((await run('look')).message, '1.0.0');

  // A version that stops at once, or refuses settings that worked, never replaces the running one.
  for (const broken of [pack(manifest('2.0.0'), 'process.exit(1);'),
    program('2.0.1', "{ error: { code: -32000, message: 'no', data: { reason: 'configuration' } } }")])
    await assert.rejects(install(broken), /could not start/);
  assert.equal((await run('look')).message, '1.0.0');
  await install(program('2.1.0'));
  assert.equal((await run('look')).message, '2.1.0');
  await change(next => { rollBack(next, host, 'fixture'); });
  assert.equal((await run('look')).message, '1.0.0');
  assert.deepEqual([settings.packages[0]?.version, settings.packages[0]?.previous?.version], ['1.0.0', '2.1.0']);

  // Removal takes the code and keeps the source, which works again once the code is back.
  await change(next => removePackage(next, host, 'fixture', false));
  packages.prune(settings.packages);
  const folder = path.join(dir, 'extensions');
  assert.ok(!existsSync(path.join(folder, 'fixture')));
  await assert.rejects(run('look'), { name: 'StorageError' });
  await install(program('1.0.0'));
  assert.equal((await run('look')).message, '1.0.0');

  const tar = gunzipSync(program('3.0.0'));
  /** Rewrites the first header, which belongs to `extension.mjs`, with a valid checksum. */
  function forge(edit: (header: Buffer) => void) {
    const copy = Buffer.from(tar), header = copy.subarray(0, 512);
    edit(header);
    header.write('        ', 148);
    header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148);
    return gzipSync(copy);
  }
  const named = (name: string) => forge(header => header.fill(0, 0, 100).write(name));
  assert.equal(readPackage(forge(() => {})).manifest.version, '3.0.0');
  for (const [archive, reason] of [
    [named('../escape.mjs'), /unsafe path/], [named('/tmp/escape.mjs'), /unsafe path/], [named('a\\escape.mjs'), /unsafe path/],
    [forge(header => header.write('2', 156)), /other than files/], [forge(header => header.write('5', 156)), /other than files/],
    [named('manifest.json'), /repeats a file/], [Buffer.alloc(MAX_PACKAGE_BYTES + 1), /larger than 16 MB/],
    [gzipSync(Buffer.alloc(65 * 1024 * 1024)), /not a valid/], [gzipSync(tar.subarray(0, 700)), /damaged/],
  ] as const) await assert.rejects(install(archive), reason);
  assert.equal(readdirSync(path.join(folder, 'fixture')).length, 1);
});
