import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { decryptSecret, encryptSecret } from '../security/crypto.ts';
import { ConfigError } from './config.ts';

// Changing these names would make saved keys and recovery files unreadable.
const service = 'io.github.rootbloader.sphynx';
const backupPurpose = 'streaming-master-recovery-v1';

export async function stretch(value: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(value, salt, 32, { N: 131072, r: 8, p: 1, maxmem: 160 * 1024 * 1024 }, (error, key) =>
      error ? reject(error) : resolve(key),
    );
  });
}

export async function hashPassword(value: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  const digest = await stretch(value, salt);
  return 'scrypt-v1$' + salt + '$' + digest.toString('hex');
}

export async function verifyPassword(value: string, hash: string): Promise<boolean> {
  if (!/^scrypt-v1\$[0-9a-f]{32}\$[0-9a-f]{64}$/.test(hash)) return false;
  const [, salt, digest] = hash.split('$');
  return timingSafeEqual(await stretch(value, salt!), Buffer.from(digest!, 'hex'));
}

function fail(): never {
  throw new ConfigError(
    'Secure storage unavailable. Use the original service user or restore a matching key backup.',
  );
}

// Use the system tool with a private input pipe. No master key in process arguments,
// environment variables, logs or intermediate plaintext files.
function tool(program: string, args: string[], input = '', missingCode?: number): string | undefined {
  const result = spawnSync(program, args, { input, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  if (missingCode !== undefined && result.status === missingCode) return undefined;
  if (result.status !== 0 || result.error) fail();
  return result.stdout.trim();
}

function dpapi(input: string, action: 'Protect' | 'Unprotect'): string {
  const script = [
    "$ErrorActionPreference='Stop'",
    'Add-Type -AssemblyName System.Security',
    '$data=[Convert]::FromBase64String([Console]::In.ReadToEnd())',
    '$result=[System.Security.Cryptography.ProtectedData]::' +
      action +
      '($data,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Convert]::ToBase64String($result))',
  ].join(';');
  const shell = path.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  return tool(
    shell,
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    input,
  )!;
}

function keyPath(dir: string) {
  const folder = path.join(dir, '.secrets');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const info = lstatSync(folder);
  if (
    !info.isDirectory() ||
    (process.platform !== 'win32' && (info.mode & 0o077 || info.uid !== process.getuid!()))
  )
    fail();
  return path.join(folder, process.platform === 'win32' ? 'master.dpapi' : 'master.key');
}

function account(dir: string) {
  return createHash('sha256').update(path.resolve(dir)).digest('hex');
}

export function readKey(dir: string): Buffer | undefined {
  let encoded: string | undefined;
  if (process.platform === 'darwin') {
    encoded = tool(
      '/usr/bin/security',
      ['find-generic-password', '-s', service, '-a', account(dir), '-w'],
      '',
      44,
    );
  } else {
    const file = keyPath(dir);
    if (!existsSync(file)) return undefined;
    const info = lstatSync(file);
    if (!info.isFile() || (process.platform !== 'win32' && (info.mode & 0o077 || info.uid !== process.getuid!())))
      fail();
    encoded = readFileSync(file, 'utf8').trim();
    if (process.platform === 'win32') encoded = dpapi(encoded, 'Unprotect');
  }
  if (encoded === undefined) return undefined;
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32) fail();
  return key;
}

export function storeKey(dir: string, key: Buffer): void {
  if (key.length !== 32 || readKey(dir)) fail();
  const encoded = key.toString('base64');
  if (process.platform === 'darwin') {
    tool(
      '/usr/bin/security',
      ['-i'],
      'add-generic-password -s ' + service + ' -a ' + account(dir) + ' -w ' + encoded + '\n',
    );
  } else {
    writeFileSync(keyPath(dir), process.platform === 'win32' ? dpapi(encoded, 'Protect') : encoded, {
      flag: 'wx',
      mode: 0o600,
    });
  }
  if (!readKey(dir)?.equals(key)) fail();
}

export async function exportKey(key: Buffer, file: string, passphrase: string) {
  if (passphrase.length < 16) throw new ConfigError('Use at least 16 characters for the recovery passphrase.');
  const salt = randomBytes(16).toString('hex');
  const encrypted = encryptSecret(key.toString('base64'), await stretch(passphrase, salt), backupPurpose);
  writeFileSync(file, salt + ':' + encrypted, { flag: 'wx', mode: 0o600 });
}

export async function importKey(file: string, passphrase: string): Promise<Buffer> {
  const text = readFileSync(file, 'utf8').trim();
  if (!/^[0-9a-f]{32}:v1:/.test(text)) fail();
  const secret = decryptSecret(text.slice(33), await stretch(passphrase, text.slice(0, 32)), backupPurpose);
  const key = Buffer.from(secret, 'base64');
  if (key.length !== 32) fail();
  return key;
}
