import { resetLibrary } from '../src/admin/resetLibrary.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { migrate } from '../src/database/migrations.ts';
import { hashPassword, openStore, verifyMaster, verifyPassword } from '../src/config/store.ts';
import { exportKey, importKey } from '../src/config/keys.ts';
import { management } from '../src/admin/server.ts';
import { buildApp, VERSION } from '../src/app.ts';
import { ExtensionHost } from '../src/extensions/host.ts';
import { silentLogger } from '../src/logging.ts';
import { createFinder } from './cloud.ts';
import { fileDb, memoryLaunch, pack, testPackages, uploads } from './helpers.ts';
import { createWebDAV } from '../extensions/webdav/src/index.ts';

test('fresh secure store persists across reopen and refuses key mismatch or tampering', async (t) => {
  const { dir, db } = fileDb(t);
  migrate(db);
  const store = openStore(db, dir, testPackages(dir));
  const adminHash = await hashPassword(randomBytes(16).toString('hex'));
  const initial = store.read();
  assert.equal(initial.adminHash, undefined);
  assert.equal(initial.host, '0.0.0.0');
  assert.equal(initial.port, 941);
  assert.equal(initial.discoverySeconds, 30);
  assert.equal(initial.episodeBatch, 12);
  assert.equal(initial.tmdbRpm, 600);
  assert.equal(initial.waitForHomeRelease, true);
  assert.equal(initial.releaseRegion, 'US');
  assert.equal(initial.homeReleaseDays, 45);
  assert.equal(initial.restrictPool,true);
  assert.equal(initial.continueWatchingDays,90);
  // A new server has only the built-in extensions, and no source until someone adds one.
  assert.deepEqual([initial.integrations, initial.packages.map(p => p.id).sort()], [[], ['http', 's3', 'webdav']]);
  assert.throws(() => store.write({ ...initial, discoverySeconds: 0 }));
  assert.throws(() => store.write({ ...initial, pinHash: 'plain' }));
  store.write({ ...initial, adminHash });
  const next = openStore(db, dir, testPackages(dir));
  assert.equal(next.read().adminHash, adminHash);
  assert.throws(() => verifyMaster(db, randomBytes(32)));
  const file = path.join(dir, 'recovery');
  const phrase = randomBytes(32).toString('hex');
  await exportKey(store.config().masterKey, file, phrase);
  verifyMaster(db, await importKey(file, phrase));
  await assert.rejects(importKey(file, phrase + 'x'));
  db.exec("UPDATE application_settings SET ciphertext='changed'");
  assert.throws(() => store.read(), /authenticate/);
});

test('management setup, session rotation, local request policy, source isolation, trusted packages and encrypted backup', async (t) => {
  const { dir, db } = fileDb(t);
  migrate(db);
  const store = openStore(db, dir, testPackages(dir));
  const extensions = new ExtensionHost({ db, packages: store.packages, version: VERSION, launch: memoryLaunch({
    finder: () => createFinder(),
    webdav: () => createWebDAV({ fetch: async () => new Response('', { status: 401 }) }),
    uploaded: () => ({ integrations: {} }),
  }) });
  await extensions.apply(store.read());
  const { ctx, app } = await buildApp({ db, store, host: extensions, config: store.config(), logger: silentLogger });
  const admin = management(
    8788,
    store,
    () => ctx,
    async (s, operation) => {
      await extensions.apply(s);
      if (operation === 'reset-library') resetLibrary(db, dir);
      else store.write(s);
    },
  );
  t.after(async () => {
    await admin.close();
    await app.close();
    await extensions.close();
  });
  const host = '127.0.0.1:8788',
    origin = 'http://' + host;
  const headers = { host, origin, cookie: '', 'x-csrf-token': '' };
  const get = (url: string) => admin.inject({ method: 'GET', url, headers });
  const post = (url: string, payload: object) =>
    admin.inject({ method: 'POST', url: '/admin/' + url, headers, payload });
  const upload = (payload: Buffer) =>
    admin.inject({ method: 'POST', url: '/admin/package', headers: { ...headers, 'content-type': 'application/octet-stream' }, payload });
  const file = pack({
    manifestVersion: 1, id: 'uploaded', name: 'Uploaded', version: '1.0.0', description: 'Fixture', protocol: 2, entry: 'extension.mjs',
    integrations: [{ id: 'folder', name: 'Folder', description: 'Fixture', storage: { kinds: ['webdav'], links: 'reusable', delivery: 'direct' } }],
  });
  assert.equal((await app.inject('/admin/session')).statusCode, 404);
  assert.equal((await app.inject('/admin/state')).statusCode, 404);
  assert.equal((await get('/admin/state')).statusCode, 401);
  assert.equal((await get('/admin/jobs')).statusCode, 401);
  assert.equal((await admin.inject({ url: '/', headers: { host: 'other.invalid' } })).statusCode, 403);
  for (const asset of ['app', 'ui', 'forms', 'sources', 'extensions', 'people', 'settings', 'setup']) {
    const script = await get('/' + asset + '.js');
    assert.match(String(script.headers['content-type']), /^text\/javascript/);
    assert.match(String(script.headers['content-security-policy']), /default-src 'self'/);
  }
  const logo = await get('/tmdb.svg');
  assert.match(String(logo.headers['content-type']), /^image\/svg\+xml/);
  assert.match(logo.body, /<svg /);
  assert.equal((await get('/src/admin/server.ts')).statusCode, 404);
  const first = await get('/admin/session');
  assert.equal(first.json().setup, true);
  assert.match(String(first.headers['set-cookie']), /HttpOnly; SameSite=Strict/);
  headers.cookie = String(first.headers['set-cookie']).split(';')[0]!;
  const password = randomBytes(24).toString('hex');
  assert.equal((await post('login', { password })).statusCode, 403);
  headers['x-csrf-token'] = first.json().csrf;
  // A session that never signed in can neither send code nor change sources.
  assert.equal((await upload(file)).statusCode, 401);
  assert.equal((await post('integration', { package: 'webdav', integration: 'folder' })).statusCode, 401);
  assert.equal((await post('action', { action: 'extension-install', trust: true })).statusCode, 401);
  headers.origin = 'https://other.invalid';
  assert.equal((await post('login', { password })).statusCode, 403);
  headers.origin = origin;
  assert.equal((await post('login', { password: '1234567' })).statusCode, 400);
  const login = await post('login', { password });
  assert.equal(login.statusCode, 200);
  assert.equal((await get('/admin/state')).statusCode, 401);
  headers.cookie = String(login.headers['set-cookie']).split(';')[0]!;
  headers['x-csrf-token'] = (await get('/admin/session')).json().csrf;
  // Only the first visitor chooses the password.
  const hash = store.read().adminHash;
  const late = (await get('/admin/session')).json();
  assert.equal(late.setup, false);
  assert.equal((await post('login', { password: 'another password' })).statusCode, 401);
  assert.equal(store.read().adminHash, hash);
  // Visitors who never sign in cannot push the administrator out of the session table.
  for (let i = 0; i < 130; i++) await admin.inject({ url: '/admin/session', headers: { host } });
  assert.equal((await get('/admin/state')).statusCode, 200);
  assert.equal((await post('settings', { pin: '000123', movies: 77 })).statusCode, 200);
  assert.ok(await verifyPassword('000123', store.read().pinHash!));
  assert.equal((await post('profile', { name:'Guest', pin:'000123' })).statusCode,400);
  assert.equal((await post('profile', { name:'Guest', pin:'000456' })).statusCode,200);
  const guest = store.read().profiles![0]!;
  const publicState = await get('/admin/state');
  assert.equal(publicState.json().profiles[1].name,'Guest');
  assert.deepEqual(publicState.json().alerts.map((a: { id: string }) => a.id), ['no-tls', 'no-storage', 'no-tmdb']);
  assert.ok(!publicState.body.includes(guest.pinHash));
  assert.equal((await post('settings', {pin:'000456'})).statusCode,400);
  // A viewer gets five PIN changes per window. A successful one counts, or new PINs
  // could be tried without limit until one collides with another profile's.
  ctx.tlsFingerprint = 'fixture';
  const viewer = { authorization: 'Bearer ' + ctx.services.connections.pair({ platform: 'ios' }).sessionToken };
  const change = async (currentPin: string, newPin: string) => {
    ctx.config.pairing = {};
    const response = await app.inject({ method: 'PUT', url: '/v1/account/pin', headers: viewer, payload: { currentPin, newPin } });
    return response.statusCode === 204 ? 204 : response.json().error.code;
  };
  assert.equal(await change('000123', '000456'), 'PIN_IN_USE');
  assert.equal(await change('000123', '000321'), 204);
  const viewerHash = store.read().pinHash!;
  assert.ok(await verifyPassword('000321', viewerHash));
  assert.equal(await change('000321', '000321'), 'PIN_UNCHANGED');
  for (let i = 0; i < 3; i++) assert.equal(await change('999999', '000111'), 'INVALID_CURRENT_PIN');
  assert.equal(await change('000321', '000111'), 'PIN_LOCKED');
  assert.equal(store.read().pinHash, viewerHash);
  db.exec("INSERT INTO connections(id,created_at,updated_at) VALUES('a',1,1)");
  for (const id of ['default',guest.id]) {
    db.run("INSERT INTO device_sessions(connection_id,profile_id,token_hash,created_at,last_seen_at) VALUES('a',:id,:id,1,1)",{id});
    ctx.services.progress.apply('a',{mediaKey:'movie:1',positionSeconds:12,watchedAt:1},id);
  }
  assert.equal((await post('profile',{id:guest.id,pin:'000789'})).statusCode,200);
  assert.equal(db.get<{profile_id:string}>('SELECT profile_id FROM device_sessions WHERE revoked_at IS NULL')?.profile_id,'default');
  assert.equal((await post('profile',{id:guest.id,remove:true})).statusCode,200);
  assert.equal(ctx.services.progress.list('a',{limit:10},guest.id).records.length,0);
  assert.equal(ctx.services.progress.list('a',{limit:10}).records.length,1);
  assert.equal((await post('settings', { tmdbRpm: 180, poolBatch: 24, episodeBatch: 0 })).statusCode, 200);
  assert.equal(store.config().catalog.tmdbRpm, 180);
  assert.equal((await post('settings', { releaseRegion:'ZZ' })).statusCode,400);
  assert.equal((await post('settings', { continueWatchingDays:0 })).statusCode,400);
  assert.equal((await post('settings', { restrictPool:'false' })).statusCode,400);
  assert.equal((await post('settings', { homeReleaseDays:366 })).statusCode,400);
  assert.equal((await post('settings', { waitForHomeRelease:'false' })).statusCode,400);
  assert.equal((await post('settings', { librarySearchOnly:'true' })).statusCode,400);
  assert.equal(store.config().catalog.librarySearchOnly,false);
  assert.equal((await post('settings', { restrictPool:false,librarySearchOnly:true,continueWatchingDays:30,waitForHomeRelease:false,releaseRegion:'CA',homeReleaseDays:30 })).statusCode,200);
  assert.equal(store.config().catalog.releaseRegion,'CA');
  assert.equal(store.read().episodeBatch, 0);
  assert.equal((await post('settings', { tmdbRpm: 3000 })).statusCode, 400);
  assert.equal((await post('settings', { recheckMinutes: 60, availabilityMinutes: 60 })).statusCode, 400);
  assert.equal((await post('settings', { host: '127.0.0.1', port: 8787 })).statusCode, 200);
  assert.equal(store.config().host, '127.0.0.1');
  assert.equal(store.config().port, 8787);
  assert.equal((await post('settings', { port: 8788 })).statusCode, 400);
  assert.equal((await post('settings', { adminHash: 'bad' })).statusCode, 400);
  const apiKey = randomBytes(20).toString('hex');
  const source = { package: 'finder', integration: 'ids' };
  const address = 'https://fixture.invalid/feed';
  const values = { endpoint: address, apiKey };
  assert.match((await post('integration', { ...source, settings: values })).json().error, /Install the extension first/);
  // Only what ships with Sphynx installs without a file.
  assert.equal((await post('action', { action: 'extension-include', id: 'finder' })).statusCode, 400);
  const review = await upload(uploads.get('finder')!);
  assert.equal((await post('action', { action: 'extension-install', trust: true, digest: review.json().digest })).statusCode, 200);
  // The extension refuses an address, so nothing is saved.
  assert.equal((await post('integration', { ...source, settings: { ...values, endpoint: 'http://fixture.invalid/feed' } })).statusCode, 400);
  // A connection that fails its check is reported beside its field and saved nowhere.
  const refused = await post('integration', { package: 'webdav', integration: 'folder',
    settings: { root: 'https://dav.invalid/media', username: 'viewer', password: apiKey } });
  assert.deepEqual([refused.statusCode, refused.body.includes(apiKey)], [400, false]);
  assert.deepEqual(store.read().integrations, []);
  const ids: string[] = [];
  for (const name of ['One', 'Two']) {
    const added = await post('integration', { ...source, name, settings: values });
    assert.equal(added.statusCode, 200);
    ids.push(added.json().id);
  }
  const state = await get('/admin/state');
  assert.deepEqual(store.read().integrations.map(i => i.id), ids);
  const jobs = await get('/admin/jobs');
  assert.equal(jobs.statusCode, 200);
  assert.deepEqual(jobs.json(), state.json().toolbar);
  assert.deepEqual(jobs.json().running, []);
  assert.equal(state.json().settings.movies, 77);
  assert.equal(state.json().settings.waitForHomeRelease,false);
  assert.equal(state.json().settings.homeReleaseDays,30);
  assert.equal(state.json().settings.restrictPool,false);
  assert.equal(state.json().settings.librarySearchOnly,true);
  assert.equal(state.json().settings.continueWatchingDays,30);
  assert.ok(state.json().releaseRegions.includes('CA'));
  assert.equal(state.json().settings.tmdbRpm, 180);
  assert.equal(state.json().settings.poolBatch, 24);
  assert.equal((await post('action', { action: 'backup' })).statusCode, 200);
  // Nothing is configured to check, so no failed check is recorded.
  assert.match((await post('action', { action: 'test-tmdb' })).json().error, /^Set this up and turn it on first/);
  assert.ok(!db.get("SELECT 1 FROM activity WHERE message='Connection check failed'"));
  const folder = path.join(dir, 'backups');
  const backup = readFileSync(path.join(folder, readdirSync(folder)[0]!));
  for (const v of [address, password, apiKey, store.read().pinHash!]) {
    assert.ok(!state.body.includes(v));
    assert.ok(!backup.includes(v));
  }
  const [id, other] = ids as [string, string];
  const saved = (id: string) => store.read().integrations.find(i => i.id === id);
  db.run("INSERT INTO discovery_results VALUES('a','movie:1',:id,'revision',1,2,'[]')", { id });
  assert.equal((await post('integration', { id, settings: { requestsPerMinute: 11 } })).statusCode, 200);
  assert.equal((await post('integration', { id, settings: { requestsPerMinute: 0 } })).statusCode, 400);
  assert.ok(db.get('SELECT 1 FROM discovery_results WHERE provider=:id', { id }));
  // A saved key is never sent to a new address.
  const endpoint = 'https://new.invalid/feed';
  assert.equal((await post('integration', { id, settings: { endpoint } })).statusCode, 400);
  assert.equal(saved(id)?.settings.endpoint, address);
  assert.equal((await post('integration', { id, settings: { endpoint, apiKey: null } })).statusCode, 200);
  assert.equal(saved(id)?.settings.apiKey, undefined);
  assert.ok(!db.get('SELECT 1 FROM discovery_results WHERE provider=:id', { id }));
  // A title may be in a backup that was never asked, so allowing that looks again at once.
  assert.equal((await post('integration', { id: other, watchlist: 'yes' })).statusCode, 400);
  const shown = async () => (await get('/admin/state')).json().integrations.find((i: { id: string }) => i.id === other).watchlist;
  assert.deepEqual([saved(other)?.watchlist, await shown()], [undefined, true], 'on unless someone turned it off');
  assert.equal((await post('integration', { id: other, watchlist: false })).statusCode, 200);
  assert.equal((await post('integration', { id: other, name: 'Renamed' })).statusCode, 200);
  assert.deepEqual([saved(other)?.watchlist, await shown()], [false, false], 'other changes keep it off');
  assert.equal((await post('integration', { id: other, watchlist: true })).statusCode, 200);
  assert.deepEqual([saved(other)?.watchlist, await shown()], [undefined, true]);
  assert.equal((await post('integration', { id, enabled: false })).statusCode, 200);
  assert.deepEqual([saved(id)?.enabled, saved(other)?.enabled], [false, true]);
  assert.equal((await post('action', { action: 'remove-integration', id })).statusCode, 400);
  assert.equal((await post('action', { action: 'remove-integration', id, confirm: true })).statusCode, 200);
  assert.deepEqual([saved(id), saved(other)?.settings.apiKey], [undefined, apiKey]);

  // Uploaded code runs only after someone confirmed exactly that file.
  const csrf = headers['x-csrf-token'];
  headers['x-csrf-token'] = '';
  assert.equal((await upload(file)).statusCode, 403);
  headers['x-csrf-token'] = csrf;
  assert.equal((await upload(Buffer.from('not a package'))).statusCode, 400);
  const { digest, version } = (await upload(file)).json();
  assert.equal(version, '1.0.0');
  const install = (body: object) => post('action', { action: 'extension-install', digest, ...body });
  assert.equal((await install({})).statusCode, 400);
  assert.equal((await install({ trust: true, digest: digest.replace(/./g, '0') })).statusCode, 400);
  assert.ok(!store.read().packages.some(p => p.id === 'uploaded'));
  assert.equal((await install({ trust: true })).statusCode, 200);
  assert.deepEqual(store.read().packages.filter(p => p.id === 'uploaded'), [{ id: 'uploaded', version, digest, enabled: true, source: 'uploaded' }]);
  assert.equal((await post('action', { action: 'reset-library' })).statusCode, 400);
  assert.equal(readdirSync(folder).length, 1);
  assert.equal((await post('action', { action: 'reset-library', confirm: true })).statusCode, 200);
  assert.ok(readdirSync(folder).some(file => file.startsWith('before-library-reset-')));
  const numeric = '01234567';
  const changed = await post('settings', { currentPassword: password, password: numeric });
  assert.equal(changed.statusCode, 200);
  assert.ok(await verifyPassword(numeric, store.read().adminHash!));
  headers.cookie = String(changed.headers['set-cookie']).split(';')[0]!;
  headers['x-csrf-token'] = (await get('/admin/session')).json().csrf;
  assert.equal((await post('logout', {})).statusCode, 200);
  assert.equal((await get('/admin/state')).statusCode, 401);
});
