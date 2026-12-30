import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createBackup, listBackups, receiveBackup, stageSnapshot, stageUpload, swapIn } from '../src/admin/backups.ts';
import { management, type Recovery } from '../src/admin/server.ts';
import { buildApp, VERSION } from '../src/app.ts';
import { hashPassword, openStore } from '../src/config/store.ts';
import { Database } from '../src/database/db.ts';
import { migrate } from '../src/database/migrations.ts';
import { ExtensionHost } from '../src/extensions/host.ts';
import { silentLogger } from '../src/logging.ts';
import { fileDb, testPackages } from './helpers.ts';
import type { TestContext } from 'node:test';

const password = 'correct horse';
function server(t: TestContext) {
  const { dir, db } = fileDb(t);
  migrate(db);
  return { dir, db, store: openStore(db, dir, testPackages(dir)) };
}
async function bytes(stream: AsyncIterable<Uint8Array>) {
  const parts: Uint8Array[] = [];
  for await (const part of stream) parts.push(part);
  return Buffer.concat(parts);
}
const put = (dir: string, name: string, text: string) => {
  mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  writeFileSync(path.join(dir, name), text);
};

test('a backup file moves everything to a new server, and a wrong, damaged or cut-off one changes nothing', async (t) => {
  const old = server(t), fresh = server(t);
  const adminHash = await hashPassword(password);
  old.store.write({ ...old.store.read(), adminHash, tmdb: 'tmdb-secret-token', port: 9410, host: '203.0.113.9' });
  put(old.dir, 'tls/cert.pem', 'old cert'); put(old.dir, 'tls/key.pem', 'old key');
  put(fresh.dir, 'tls/cert.pem', 'new cert'); put(fresh.dir, 'tls/key.pem', 'new key');
  const extension = 'extensions/uploaded/1.0.0-0123456789abcdef/extension.mjs';
  put(old.dir, extension, 'export {}');

  const oldKey = old.store.config().masterKey, key = fresh.store.config().masterKey;
  const file = await bytes(await createBackup(old.db, old.dir, oldKey, password, VERSION));
  for (const secret of ['tmdb-secret-token', 'old key', oldKey.toString('base64')]) assert.ok(!file.includes(secret));
  // The temporary copy is gone once the download ends.
  assert.deepEqual(readdirSync(path.join(old.dir, '.restore')), []);

  const send = async (data: Buffer, secret = password) => {
    await receiveBackup(fresh.dir, Readable.from([data]));
    return stageUpload(fresh.dir, secret, key);
  };
  await assert.rejects(send(file, 'wrong password'), /isn’t the password/);
  await assert.rejects(send(Buffer.from('not a backup')), /isn’t a Sphynx backup/);
  await assert.rejects(send(file.subarray(0, -1000)), /damaged/);
  const tampered = Buffer.from(file);
  tampered[tampered.length - 1]! ^= 1;
  await assert.rejects(send(tampered), /damaged/);
  assert.deepEqual(readdirSync(path.join(fresh.dir, '.restore')), ['upload']);
  assert.equal(fresh.store.read().adminHash, undefined);

  const staged = await send(file);
  fresh.db.close();
  const undo = swapIn(fresh.dir, staged, false);
  const db = new Database(path.join(fresh.dir, 'app.db'));
  const restored = openStore(db, fresh.dir, testPackages(fresh.dir));
  assert.deepEqual([restored.read().adminHash, restored.read().tmdb, restored.read().port], [adminHash, 'tmdb-secret-token', 9410]);
  // An address only the old computer had would keep the new one from starting.
  assert.equal(restored.read().host, '0.0.0.0');
  // The new server keeps its own key.
  assert.deepEqual(restored.config().masterKey, key);
  assert.equal(readFileSync(path.join(fresh.dir, 'tls/key.pem'), 'utf8'), 'old key');
  db.close();

  undo();
  const again = new Database(path.join(fresh.dir, 'app.db'));
  assert.equal(openStore(again, fresh.dir, testPackages(fresh.dir)).read().adminHash, undefined);
  again.close();
  assert.equal(readFileSync(path.join(fresh.dir, 'tls/key.pem'), 'utf8'), 'new key');
});

test('a snapshot restores on its own server, after the current state was saved', async (t) => {
  const { dir, db, store } = server(t);
  const key = store.config().masterKey;
  mkdirSync(path.join(dir, 'backups'));
  store.write({ ...store.read(), tmdb: 'before-token' });
  db.run('VACUUM INTO :file', { file: path.join(dir, 'backups', 'dashboard-1.db') });
  store.write({ ...store.read(), tmdb: 'after-token' });
  await assert.rejects(async () => stageSnapshot(dir, '../app.db', key), /no longer on the server/);
  writeFileSync(path.join(dir, 'backups', 'dashboard-2.db'), 'not a database');
  await assert.rejects(stageSnapshot(dir, 'dashboard-2.db', key), /damaged/);
  const staged = await stageSnapshot(dir, 'dashboard-1.db', key);
  db.close();
  swapIn(dir, staged, true, 5);
  const next = new Database(path.join(dir, 'app.db'));
  assert.equal(openStore(next, dir, testPackages(dir)).read().tmdb, 'before-token');
  next.close();
  const saved = listBackups(dir).find(b => b.name === 'before-restore-5.db');
  assert.equal(saved?.kind, 'Before a restore');
  assert.ok(existsSync(path.join(dir, 'backups', 'dashboard-1.db')) && statSync(path.join(dir, 'app.db')).size);
});

test('anyone can restore a file before setup, but afterwards only the administrator', async (t) => {
  const { dir, db, store } = server(t);
  const extensions = new ExtensionHost({ db, packages: store.packages, version: VERSION });
  const { ctx, app } = await buildApp({ db, store, host: extensions, config: store.config(), logger: silentLogger });
  const restores: string[] = [];
  const recovery: Recovery = { restored: { id: 'last' }, restore: (_staged, id) => { restores.push(id); store.endChange(); } };
  const admin = management(8788, store, () => ctx, async s => store.write(s), recovery);
  t.after(async () => { await admin.close(); await app.close(); await extensions.close(); });
  const host = '127.0.0.1:8788', headers: Record<string, string> = { host, origin: 'http://' + host };
  const visit = async () => {
    const res = await admin.inject({ url: '/admin/session', headers });
    if (res.headers['set-cookie']) headers.cookie = String(res.headers['set-cookie']).split(';')[0]!;
    headers['x-csrf-token'] = res.json().csrf;
    return res.json();
  };
  const post = (url: string, payload: object) => admin.inject({ method: 'POST', url: '/admin/' + url, headers, payload });
  const upload = (payload: Buffer, extra = {}) =>
    admin.inject({ method: 'POST', url: '/admin/backup-file', headers: { ...headers, 'content-type': 'application/octet-stream', ...extra }, payload });

  assert.equal((await upload(Buffer.from('x'))).statusCode, 401);
  assert.deepEqual((await visit()).restored, { id: 'last' });
  assert.equal((await upload(Buffer.from('x'), { 'x-csrf-token': 'no' })).statusCode, 401);
  const file = await bytes(await createBackup(db, dir, store.config().masterKey, password, VERSION));
  assert.equal((await upload(file)).statusCode, 200);
  const wrong = await post('restore', { password: 'nope' });
  assert.deepEqual([wrong.statusCode, wrong.json().field], [400, 'password']);
  assert.equal((await post('backup-download', { password })).statusCode, 401);
  const accepted = await post('restore', { password });
  assert.equal(accepted.statusCode, 200);
  assert.deepEqual(restores, [accepted.json().id]);

  assert.equal((await post('login', { password })).statusCode, 200);
  delete headers.cookie;
  await visit();
  assert.equal((await upload(file)).statusCode, 401);
  assert.equal((await post('restore', { password })).statusCode, 401);
  const login = await post('login', { password });
  headers.cookie = String(login.headers['set-cookie']).split(';')[0]!;
  await visit();
  assert.equal((await post('backup-download', { password: 'wrong one' })).json().field, 'password');
  const download = await post('backup-download', { password });
  assert.equal(download.statusCode, 200);
  assert.equal(download.rawPayload.subarray(0, 15).toString(), 'SPHYNX-BACKUP-1');
  assert.equal((await post('action', { action: 'backup' })).statusCode, 200);
  const [saved] = listBackups(dir);
  assert.equal((await post('restore', { name: saved!.name })).statusCode, 200);
  assert.equal(restores.length, 2);
});
