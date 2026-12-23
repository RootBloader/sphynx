import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { ManifestError, parseManifest, type Manifest } from './manifest.ts';

/**
 * A `.sphynx` package is a gzipped tar with regular files only, so `tar -tzf` can list it.
 * The reader accepts just the plain ustar subset the writer produces.
 */
export const MAX_PACKAGE_BYTES = 16 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 200;
const BLOCK = 512;
const PATH = /^[A-Za-z0-9_][A-Za-z0-9._-]*(\/[A-Za-z0-9_][A-Za-z0-9._-]*){0,5}$/;
// These names are unusable on Windows, whatever their extension.
const RESERVED = /(^|\/)(con|prn|aux|nul|com\d|lpt\d)(\.|\/|$)|\.(\/|$)/i;

export interface Package { manifest: Manifest; files: Map<string, Buffer>; digest: string }

const fail = (message: string): never => { throw new ManifestError(message); };

export function packPackage(files: Map<string, Buffer>): Buffer {
  const blocks: Buffer[] = [];
  for (const [path, data] of [...files].sort(([a], [b]) => a < b ? -1 : 1)) {
    if (!PATH.test(path) || RESERVED.test(path) || path.length > 99) fail(`Unsupported file name: ${path}`);
    const header = Buffer.alloc(BLOCK);
    const octal = (value: number, length: number) => value.toString(8).padStart(length - 1, '0') + '\0';
    header.write(path, 0);
    // Fixed owner, mode and date make the same sources produce the same bytes.
    header.write(octal(0o644, 8), 100); header.write(octal(0, 8), 108); header.write(octal(0, 8), 116);
    header.write(octal(data.length, 12), 124); header.write(octal(0, 12), 136);
    header.write('        ', 148); header.write('0', 156); header.write('ustar\0' + '00', 257);
    header.write(octal(header.reduce((sum, byte) => sum + byte, 0), 7) + ' ', 148);
    blocks.push(header, data, Buffer.alloc((BLOCK - data.length % BLOCK) % BLOCK));
  }
  blocks.push(Buffer.alloc(BLOCK * 2));
  const archive = gzipSync(Buffer.concat(blocks), { level: 9 });
  archive[9] = 255; // The operating system byte would otherwise differ between build machines.
  return archive;
}

/** Validates everything before returning. Nothing is written to disk here. */
export function readPackage(archive: Buffer): Package {
  if (archive.length > MAX_PACKAGE_BYTES) fail('This file is larger than 16 MB.');
  let tar: Buffer;
  try {
    tar = gunzipSync(archive, { maxOutputLength: MAX_UNPACKED_BYTES });
  } catch {
    return fail('This is not a valid Sphynx extension.');
  }
  const files = new Map<string, Buffer>();
  const folded = new Set<string>();
  let offset = 0;
  let ended = false;
  while (offset + BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK);
    offset += BLOCK;
    if (header.every(byte => byte === 0)) { ended = true; break; }
    const string = (start: number, length: number) => header.toString('latin1', start, start + length).replace(/\0.*$/s, '');
    const number = (start: number, length: number) => {
      const raw = string(start, length).trim();
      return /^[0-7]+$/.test(raw) ? parseInt(raw, 8) : NaN;
    };
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : header[i]!;
    const path = string(0, 100);
    const size = number(124, 12);
    if (number(148, 8) !== sum || string(257, 5) !== 'ustar' || string(345, 155)) fail('The extension archive is damaged.');
    // Links, folders, devices and long-name records are never needed, so none are accepted.
    if (!['0', ''].includes(string(156, 1))) fail('The extension archive contains something other than files.');
    if (!PATH.test(path) || RESERVED.test(path)) fail('The extension archive contains an unsafe path.');
    if (folded.has(path.toLowerCase())) fail('The extension archive repeats a file.');
    if (!Number.isSafeInteger(size) || offset + size > tar.length) fail('The extension archive is damaged.');
    if (files.size >= MAX_FILES) fail('The extension contains too many files.');
    folded.add(path.toLowerCase());
    files.set(path, Buffer.from(tar.subarray(offset, offset + size)));
    offset += Math.ceil(size / BLOCK) * BLOCK;
  }
  if (!ended) fail('The extension archive is damaged.');
  // One path cannot be both a file and a folder.
  for (const path of folded) for (let i = path.indexOf('/'); i > 0; i = path.indexOf('/', i + 1))
    if (folded.has(path.slice(0, i))) fail('The extension archive contains an unsafe path.');
  const raw = files.get('manifest.json') ?? fail('The extension has no manifest.json.');
  if (raw.length > 256 * 1024) fail('manifest.json is too large.');
  let json: unknown;
  try { json = JSON.parse(raw.toString('utf8')); } catch { fail('manifest.json is not valid JSON.'); }
  const manifest = parseManifest(json);
  if (!files.get(manifest.entry)?.length) fail('The extension has no extension.mjs.');
  return { manifest, files, digest: createHash('sha256').update(archive).digest('hex') };
}
