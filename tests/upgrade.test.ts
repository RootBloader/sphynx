import assert from 'node:assert/strict';
import { createHash, hkdfSync, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { createWebDAV } from '../extensions/webdav/src/index.ts';
import { buildApp, VERSION } from '../src/app.ts';
import { storeKey } from '../src/config/keys.ts';
import { openStore } from '../src/config/store.ts';
import { migrate, schemaVersion } from '../src/database/migrations.ts';
import { ExtensionHost } from '../src/extensions/host.ts';
import { silentLogger } from '../src/logging.ts';
import { encryptSecret, hashToken, newSessionToken } from '../src/security/crypto.ts';
import { FakeCloud, cloudItem } from './cloud.ts';
import { bearer, cloud, fileDb, integration, memoryLaunch, records, testPackages } from './helpers.ts';

test('a database from before the current schema is refused and left alone', t => {
  const { dir, db } = fileDb(t);
  db.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL);
    CREATE TABLE titles (id INTEGER PRIMARY KEY); INSERT INTO titles VALUES(1); INSERT INTO schema_migrations VALUES(35,'release_ids',1)`);
  assert.throws(() => migrate(db), /older Sphynx.*version 36/);
  assert.deepEqual([schemaVersion(db), db.all('SELECT id FROM titles').length, existsSync(path.join(dir, 'app.db.pre-v36.bak'))], [35, 1, false]);
});

test('a server with stored data keeps its devices, files and history when it starts again', async t => {
  const { dir, db } = fileDb(t);
  assert.deepEqual(migrate(db).applied, [36, 37, 38, 39, 40]);

  const master = randomBytes(32), key = 'server-key-' + randomBytes(8).toString('hex'), password = randomBytes(12).toString('hex');
  const root = 'https://dav.example.test/media/', film = 'Sintel.2010.mkv', releaseId = 'a'.repeat(40);
  const owner = 'c_owner', guest = 'c_guest';
  const tokens: Record<string, string> = { [owner]: newSessionToken(), [guest]: newSessionToken() };
  db.exec(`INSERT INTO titles(id,media_type,tmdb_id,title) VALUES(1,'movie',123,'Sintel');
    INSERT INTO releases VALUES('${releaseId}',1,1);
    INSERT INTO release_availability VALUES('${releaseId}','cloud','ready',1,1,9e15,NULL);
    INSERT INTO storage_instances(id) VALUES('cloud'),('webdav')`);
  for (const id of [owner, guest]) {
    db.run("INSERT INTO connections(id,library_synced_at,created_at,updated_at) VALUES(:id,1,1,1)", { id });
    for (const profile of ['default', 'second']) {
      db.run('INSERT INTO device_sessions(connection_id,revoked_at,token_hash,created_at,last_seen_at,profile_id) VALUES(:id,:revoked,:hash,:now,:now,:profile)',
        { id, revoked: id === guest ? 1 : null, hash: hashToken(profile === 'default' ? tokens[id]! : newSessionToken()), now: Date.now(), profile });
      db.run('INSERT INTO playback_progress(connection_id,media_key,position_seconds,watched_at,updated_at,profile_id) VALUES(:id,:key,42,1,1,:profile)',
        { id, key: `file:${releaseId}:3`, profile });
      db.run('INSERT INTO watchlist VALUES(:id,1,1,:profile)', { id, profile });
    }
  }
  const item = db.raw.prepare(`INSERT INTO library_items(id,connection_id,instance_id,source_kind,ref,release_id,name,download_present,first_seen_at,synced_at)
    VALUES(?,?,?,?,?,?,?,1,1,1)`);
  const file = db.raw.prepare('INSERT INTO library_files(id,library_item_id,ref,provider_file_id,path,short_name,size_bytes,is_video) VALUES(?,?,?,?,?,?,900000000,1)');
  const davHash = createHash('sha256').update(root + '\n' + film).digest('hex');
  item.run(11, owner, 'cloud', 'video', '5', releaseId, 'Film.2012.mkv');
  file.run(21, 11, '3', 3, 'Film.2012.mkv', 'Film.2012.mkv');
  item.run(12, owner, 'webdav', 'webdav', String(parseInt(davHash.slice(0, 12), 16)), davHash, film);
  file.run(22, 12, '0', 0, film, film);
  db.exec("INSERT INTO library_metadata(file_id,title_id,play_key,outcome,next_at) VALUES(22,1,'movie:123','matched',9e15)");
  const packages = records(testPackages(dir), ['http', 's3', 'webdav', 'cloud']);
  const settings = {
    format: 2, host: '0.0.0.0', port: 941, movies: 10, series: 20, metadataHours: 24, discoverySeconds: 30, maxJobs: 2, packages,
    integrations: [...cloud(key), integration('webdav', 'webdav', 'folder', { root, username: 'me', password, mode: 'redirect' }, { indexed: true })],
  };
  const aad = 'application-settings-v1';
  const envelope = { settings, privateSettings: { serverAccessKey: 'x'.repeat(32), logLevel: 'silent', trustProxy: false, tlsMode: 'off' } };
  db.run('INSERT INTO application_settings VALUES(1,:c,1)', {
    c: encryptSecret(JSON.stringify(envelope), Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), aad, 32)), aad) });
  storeKey(dir, master);

  const history = () => ['SELECT * FROM playback_progress ORDER BY connection_id,profile_id', 'SELECT * FROM watchlist ORDER BY connection_id,profile_id',
    'SELECT id FROM connections ORDER BY id'].map(sql => db.all(sql));
  const files = () => [`SELECT id,name FROM library_items WHERE connection_id='${owner}' ORDER BY id`,
    'SELECT id,library_item_id,provider_file_id,path FROM library_files WHERE id<23 ORDER BY id', 'SELECT file_id,title_id,play_key,outcome FROM library_metadata',
    `SELECT * FROM device_sessions WHERE connection_id='${owner}' ORDER BY id`].map(sql => db.all(sql));
  const kept = [history(), files()];

  const candidates = [{ releaseId, key: 'movie:123', name: 'Sintel', authorized: true, confidence: 1, height: 2160 }];
  db.run("INSERT INTO account_acquirers VALUES(:owner,'cloud')", { owner });
  db.run("INSERT INTO discovery_results VALUES(:owner,'movie:123','finder','1',1,9e15,:candidates)",
    { owner, candidates: JSON.stringify(candidates) });
  db.run('INSERT INTO server_account VALUES(1,:owner)', { owner });
  assert.deepEqual(migrate(db).applied, []);
  assert.deepEqual([history(), files()], kept);
  assert.equal(db.get<{ available_until: number }>('SELECT available_until FROM discovery_evidence WHERE release_id=:releaseId', { releaseId })?.available_until, 9e15);
  assert.deepEqual(db.all('PRAGMA foreign_key_check'), []);

  const store = openStore(db, dir, testPackages(dir));
  const opened = store.read();
  assert.deepEqual(opened.integrations.map(i => [i.id, i.settings.apiKey ?? i.settings.password]), [['cloud', key], ['cloud-add', undefined], ['webdav', password]]);
  // The installed extension says which of its items are releases. A folder's hashes never are.
  assert.deepEqual(db.all('SELECT * FROM file_releases').map(r => ({ ...r as object })), [{ file_id: 21, connection_id: owner, release_id: releaseId }]);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const bytes = readFileSync(db.file);
  for (const secret of [key, password]) assert.ok(!bytes.includes(secret));

  // The first listings recognize what was stored, and the server's devices stay signed in.
  const fake = new FakeCloud();
  fake.addAccount(key, 1).items.push(cloudItem(5, releaseId, [[3, 'Film.2012.mkv', 900000000]]));
  const host = new ExtensionHost({ db, packages: store.packages, version: VERSION, launch: memoryLaunch({
    cloud: fake.definition,
    webdav: () => createWebDAV({ fetch: async () => new Response(`<d:multistatus xmlns:d="DAV:">
      <d:response><d:href>/media/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
      <d:response><d:href>/media/${film}</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>900000000</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
      </d:multistatus>`, { status: 207 }) }),
  }) });
  await host.apply(opened);
  const { app, ctx } = await buildApp({ db, store, host, config: store.config(), logger: silentLogger });
  t.after(async () => { await app.close(); await host.close(); });
  const status = async (id: string) => (await app.inject({ url: '/v1/account/status', headers: bearer(tokens[id]!) })).statusCode;
  assert.deepEqual([await status(owner), await status(guest)], [200, 401]);
  await ctx.services.library.sync(owner, 'interactive');
  assert.deepEqual(db.all<{ id: number }>('SELECT id FROM library_files WHERE is_video=1 ORDER BY id').map(f => f.id), [21, 22]);
  assert.deepEqual(history(), kept[0]);

  // Removing one source takes only its own files along. History stays.
  store.write({ ...opened, integrations: opened.integrations.filter(i => i.id !== 'webdav') });
  assert.deepEqual(db.all<{ id: number }>('SELECT id FROM library_files ORDER BY id').map(f => f.id), [21]);
  assert.deepEqual(history(), kept[0]);
});

test('the upgrade works out from the history which episodes were played again', t => {
  const { db } = fileDb(t);
  migrate(db);
  db.exec(`ALTER TABLE playback_progress DROP COLUMN rewatch;
    INSERT INTO connections(id,library_synced_at,created_at,updated_at) VALUES('c',1,1,1)`);
  const episodes: [position: number, completed: number, finishes: number, rewatch: number][] = [
    [2700, 1, 1, 0], [2700, 1, 2, 1], // finished once & twice
    [900, 0, 0, 0], [900, 0, 1, 1], // partway through the first time & the second
    [0, 1, 1, 0], [0, 0, 1, 0], // only marked
  ];
  for (const [i, [position, completed, finishes]] of episodes.entries()) {
    const key = 'episode:900:1:' + (i + 1);
    db.run(`INSERT INTO playback_progress(connection_id,media_key,position_seconds,completed,watched_at,updated_at)
      VALUES('c',:key,:position,:completed,5,5)`, { key, position, completed });
    for (let n = 0; n < finishes; n++) db.run("INSERT INTO watch_history(connection_id,media_key,watched_at,completed) VALUES('c',:key,:n,1)", { key, n });
  }
  db.exec(readFileSync('migrations/039_rewatch.sql', 'utf8'));
  assert.deepEqual(db.all<{ rewatch: number }>('SELECT rewatch FROM playback_progress ORDER BY media_key').map(r => r.rewatch), episodes.map(e => e[3]));
});
