import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { copyFile, open } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { ConfigError } from '../config/config.ts';
import { stretch } from '../config/keys.ts';
import { adoptSettings, verifyMaster } from '../config/store.ts';
import { Database } from '../database/db.ts';
import { latestVersion, migrate, SchemaError, schemaVersion } from '../database/migrations.ts';

/**
 * Two kinds of backup. A snapshot in `data/backups` is only the database, and needs this server's
 * own encryption key. A backup file also holds that key, the certificate and the extensions, all
 * encrypted with a password, so it can start a new server.
 */
const MAGIC = Buffer.from('SPHYNX-BACKUP-1\n');
const HEADER = MAGIC.length + 16 + 16 + 12, TAG = 16;
export const MAX_BACKUP_BYTES = 4 * 1024 ** 3;
const MAX_INDEX_BYTES = 4 * 1024 * 1024;
/** Only what a backup file may put in the data folder. No part can start with a dot. */
const CONTENT = /^(?:app\.db|tls\/(?:cert|key)\.pem|extensions(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*){3,9})$/;

interface Index { master: string; version: string; created: number; files: { path: string; size: number }[] }
/** A checked backup, ready to take the place of the current data. */
export interface Staged { dir: string }

const damaged = () => new ConfigError('This backup is damaged or incomplete.');
/** Restores are prepared here, on the same disk as the data, so the final step is only a rename. */
const workFolder = (dataDir: string) => path.join(dataDir, '.restore');
const uploadFile = (dataDir: string) => path.join(workFolder(dataDir), 'upload');
const backupFolder = (dataDir: string) => path.join(dataDir, 'backups');
export const clearWork = (dataDir: string) => rmSync(workFolder(dataDir), { recursive: true, force: true });

function workPath(dataDir: string, kind: string) {
  mkdirSync(workFolder(dataDir), { recursive: true, mode: 0o700 });
  return path.join(workFolder(dataDir), `${kind}-${randomBytes(8).toString('hex')}`);
}

// ---- Snapshots on this server

const KINDS: [RegExp, string][] = [
  [/^dashboard-/, 'Made in the dashboard'], [/^before-library-reset-/, 'Before a catalog rebuild'],
  [/^before-restore-/, 'Before a restore'], [/./, 'Made in the console'],
];
export function listBackups(dataDir: string) {
  const folder = backupFolder(dataDir);
  if (!existsSync(folder)) return [];
  return readdirSync(folder, { withFileTypes: true }).filter(f => f.isFile() && f.name.endsWith('.db')).map(({ name }) => {
    const { mtimeMs, size } = statSync(path.join(folder, name));
    return { name, at: Math.round(mtimeMs), size, kind: KINDS.find(([pattern]) => pattern.test(name))![1] };
  }).sort((a, b) => b.at - a.at);
}

// ---- Backup files

async function secrets(password: string, salt: Buffer) {
  const bytes = Buffer.from(hkdfSync('sha256', await stretch(password, salt.toString('hex')), salt, 'sphynx-backup-v1', 48));
  // The second part tells a wrong password from a damaged file.
  return { key: bytes.subarray(0, 32), check: bytes.subarray(32) };
}

function filesIn(dir: string, prefix: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).filter(e => !e.name.startsWith('.')).flatMap(e =>
    e.isDirectory() ? filesIn(path.join(dir, e.name), `${prefix}/${e.name}`) : e.isFile() ? [`${prefix}/${e.name}`] : []);
}

/** One encrypted file with everything a new server needs. */
export async function createBackup(db: Database, dataDir: string, master: Buffer, password: string, version: string): Promise<Readable> {
  const salt = randomBytes(16), iv = randomBytes(12), { key, check } = await secrets(password, salt);
  const header = Buffer.concat([MAGIC, salt, check, iv]);
  const snapshot = workPath(dataDir, 'download');
  const small = new Map<string, Buffer>();
  try {
    db.run('VACUUM INTO :file', { file: snapshot });
    for (const name of [...filesIn(path.join(dataDir, 'tls'), 'tls'), ...filesIn(path.join(dataDir, 'extensions'), 'extensions')])
      if (CONTENT.test(name)) small.set(name, readFileSync(path.join(dataDir, name)));
  } catch (error) { rmSync(snapshot, { force: true }); throw error; }
  const index = Buffer.from(JSON.stringify({
    master: master.toString('base64'), version, created: Date.now(),
    files: [{ path: 'app.db', size: statSync(snapshot).size }, ...[...small].map(([name, data]) => ({ path: name, size: data.length }))],
  } satisfies Index));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(index.length);

  async function* content() {
    yield length;
    yield index;
    yield* createReadStream(snapshot);
    for (const data of small.values()) if (data.length) yield data;
  }
  async function* sealed() {
    try {
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(header);
      yield header;
      const zip = createGzip();
      const done = pipeline(content, zip);
      done.catch(() => {});
      for await (const chunk of zip) yield cipher.update(chunk as Buffer);
      await done;
      cipher.final();
      yield cipher.getAuthTag();
    } finally { rmSync(snapshot, { force: true }); }
  }
  return Readable.from(sealed(), { objectMode: false });
}

/** Hands out the exact number of bytes asked for, across chunks. */
class Reader {
  readonly #chunks: AsyncIterator<Buffer>;
  #rest: Buffer = Buffer.alloc(0);
  constructor(stream: AsyncIterable<Buffer>) { this.#chunks = stream[Symbol.asyncIterator](); }
  async some(max: number): Promise<Buffer> {
    while (!this.#rest.length) {
      const next = await this.#chunks.next();
      if (next.done) throw damaged();
      this.#rest = next.value;
    }
    const part = this.#rest.subarray(0, max);
    this.#rest = this.#rest.subarray(part.length);
    return part;
  }
  async exactly(size: number) {
    const parts: Buffer[] = [];
    for (let left = size; left;) { const part = await this.some(left); parts.push(part); left -= part.length; }
    return Buffer.concat(parts);
  }
  async finished() { return !this.#rest.length && !!(await this.#chunks.next()).done; }
}

/** Unpacks into an empty folder and returns the encryption key from the file. */
async function unpack(file: string, password: string, target: string): Promise<Buffer> {
  const size = statSync(file).size, handle = await open(file), header = Buffer.alloc(HEADER), tag = Buffer.alloc(TAG);
  try {
    if (size <= HEADER + TAG) throw new ConfigError('This isn’t a Sphynx backup.');
    await handle.read(header, 0, HEADER, 0);
    await handle.read(tag, 0, TAG, size - TAG);
  } finally { await handle.close(); }
  if (!header.subarray(0, MAGIC.length).equals(MAGIC)) throw new ConfigError('This isn’t a Sphynx backup.');
  let at = MAGIC.length;
  const salt = header.subarray(at, at += 16), check = header.subarray(at, at += 16), iv = header.subarray(at);
  const found = await secrets(password, salt);
  if (!timingSafeEqual(found.check, check)) throw new WrongPassword('This isn’t the password the backup was made with.');
  const decipher = createDecipheriv('aes-256-gcm', found.key, iv);
  decipher.setAAD(header);
  decipher.setAuthTag(tag);
  const unzip = createGunzip();
  const done = pipeline(createReadStream(file, { start: HEADER, end: size - TAG - 1 }), decipher, unzip);
  done.catch(() => {});
  try {
    const reader = new Reader(unzip);
    const length = (await reader.exactly(4)).readUInt32BE();
    if (length > MAX_INDEX_BYTES) throw damaged();
    const index = JSON.parse((await reader.exactly(length)).toString('utf8')) as Index;
    const names = new Set(index.files.map(f => f.path));
    if (names.size !== index.files.length || !names.has('app.db')) throw damaged();
    for (const entry of index.files) {
      if (!CONTENT.test(entry.path) || !Number.isSafeInteger(entry.size) || entry.size < 0) throw damaged();
      const to = path.join(target, entry.path);
      mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
      const out = await open(to, 'wx', 0o600);
      try {
        for (let left = entry.size; left;) {
          const part = await reader.some(left);
          await out.writeFile(part);
          left -= part.length;
        }
        await out.sync();
      } finally { await out.close(); }
    }
    if (!await reader.finished()) throw damaged();
    // Nothing above counts until the whole file proved to be unchanged.
    await done;
    const master = Buffer.from(index.master, 'base64');
    if (master.length !== 32) throw damaged();
    return master;
  } catch (error) {
    unzip.destroy();
    // A full disk is not a damaged backup.
    if ((error as NodeJS.ErrnoException).code === 'ENOSPC') throw new ConfigError('There isn’t enough free space on the server.');
    throw damaged();
  }
}
export class WrongPassword extends ConfigError {}

/** Saves a backup file from the browser until its password arrives. */
export async function receiveBackup(dataDir: string, body: Readable) {
  const partial = workPath(dataDir, 'receiving');
  let size = 0;
  try {
    await pipeline(body, new Transform({
      transform(chunk: Buffer, _encoding, next) {
        size += chunk.length;
        if (size > MAX_BACKUP_BYTES) next(new ConfigError('This file is too large to be a Sphynx backup.'));
        else next(null, chunk);
      },
    }), createWriteStream(partial, { mode: 0o600, flags: 'wx' }));
    renameSync(partial, uploadFile(dataDir));
  } catch (error) { rmSync(partial, { force: true }); throw error; }
}

// ---- Restoring

/** Upgrades the copy and proves it opens with this server's key, before anything is replaced. */
function prepare(file: string, from: Buffer, to: Buffer) {
  let db: Database | undefined;
  try {
    db = new Database(file);
    if (db.get<{ quick_check: string }>('PRAGMA quick_check')?.quick_check !== 'ok') throw damaged();
    if (!db.get("SELECT 1 FROM sqlite_master WHERE name='application_settings'") || !db.get('SELECT 1 FROM application_settings')) throw damaged();
    if (schemaVersion(db) > latestVersion())
      throw new ConfigError('This backup is from a newer version of Sphynx. Update this server first.');
    migrate(db);
    if (from.equals(to)) verifyMaster(db, to); else adoptSettings(db, from, to);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch (error) {
    throw error instanceof ConfigError || error instanceof SchemaError ? error : damaged();
  } finally { db?.close(); }
}

async function stage(dataDir: string, master: Buffer, fill: (dir: string) => Promise<Buffer>): Promise<Staged> {
  const dir = workPath(dataDir, 'staged');
  mkdirSync(dir, { mode: 0o700 });
  try {
    prepare(path.join(dir, 'app.db'), await fill(dir), master);
    return { dir };
  } catch (error) { rmSync(dir, { recursive: true, force: true }); throw error; }
}

export function stageSnapshot(dataDir: string, name: unknown, master: Buffer) {
  // Only names from the list, never a path from the request.
  const found = listBackups(dataDir).find(b => b.name === name);
  if (!found) throw new ConfigError('This backup is no longer on the server.');
  return stage(dataDir, master, async dir => {
    await copyFile(path.join(backupFolder(dataDir), found.name), path.join(dir, 'app.db'));
    return master;
  });
}

export function stageUpload(dataDir: string, password: string, master: Buffer) {
  const file = uploadFile(dataDir);
  if (!existsSync(file)) throw new ConfigError('Choose the backup file again.');
  return stage(dataDir, master, dir => unpack(file, password, dir));
}

/**
 * Puts a staged backup in place. The server must be stopped and its database closed. Returns a
 * function that puts everything back, for when the server can't start with it.
 */
export function swapIn(dataDir: string, staged: Staged, keep: boolean, now = Date.now()): () => void {
  const live = path.join(dataDir, 'app.db'), tls = path.join(dataDir, 'tls'), oldTls = workPath(dataDir, 'tls');
  // Another program, such as the console, still has the database open.
  if (existsSync(live + '-wal') && statSync(live + '-wal').size) throw new ConfigError('The database is in use by another program.');
  let previous = workPath(dataDir, 'previous');
  if (keep) {
    mkdirSync(backupFolder(dataDir), { recursive: true, mode: 0o700 });
    previous = path.join(backupFolder(dataDir), `before-restore-${now}.db`);
  }
  copyFileSync(live, previous);
  const replace = (file: string) => {
    for (const end of ['-wal', '-shm']) rmSync(live + end, { force: true });
    renameSync(file, live);
  };
  let movedTls = false;
  const undo = () => {
    const copy = workPath(dataDir, 'undo');
    copyFileSync(previous, copy);
    replace(copy);
    if (movedTls) {
      rmSync(tls, { recursive: true, force: true });
      if (existsSync(oldTls)) renameSync(oldTls, tls);
    }
  };
  try {
    // Extension folders never change once written, so ones already here are the same.
    const extensions = path.join(staged.dir, 'extensions');
    for (const id of existsSync(extensions) ? readdirSync(extensions) : []) for (const version of readdirSync(path.join(extensions, id))) {
      const target = path.join(dataDir, 'extensions', id, version);
      if (existsSync(target)) continue;
      mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      renameSync(path.join(extensions, id, version), target);
    }
    const newTls = path.join(staged.dir, 'tls');
    if (['cert.pem', 'key.pem'].every(f => existsSync(path.join(newTls, f)))) {
      if (existsSync(tls)) renameSync(tls, oldTls);
      movedTls = true;
      renameSync(newTls, tls);
    }
    replace(path.join(staged.dir, 'app.db'));
  } catch (error) { undo(); throw error; }
  return undo;
}
