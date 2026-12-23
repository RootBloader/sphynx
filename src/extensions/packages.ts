import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPackage, type Package } from '../../sdk/src/archive.ts';
import { ManifestError, parseManifest, type Manifest } from '../../sdk/src/manifest.ts';
import type { PackageRecord } from '../management.ts';

/** The packages every server comes with, built by `npm run extensions`. Anything else is uploaded. */
export const INCLUDED_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../extensions/dist');

export interface Included { manifest: Manifest; digest: string; archive: Buffer }
/** Enough to start a package. Nothing here comes from an unvalidated archive. */
export interface Installed { manifest: Manifest; digest: string; dir: string }

export function compareVersions(a: string, b: string) {
  const left = a.split('.').map(Number), right = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i]! - right[i]!;
  return 0;
}

/**
 * Extracted packages live in `data/extensions/<id>/<version>-<digest>/`. A folder appears
 * under its final name only after every file was written, and is never changed afterwards.
 */
export class PackageStore {
  readonly #root: string;
  readonly included = new Map<string, Included>();
  readonly #open = new Map<string, Installed>();

  constructor(dataDir: string, includedDir = INCLUDED_DIR) {
    this.#root = path.join(dataDir, 'extensions');
    if (!existsSync(includedDir)) return;
    for (const file of readdirSync(includedDir).filter(name => name.endsWith('.sphynx')).sort()) {
      const archive = readFileSync(path.join(includedDir, file));
      const { manifest, digest } = readPackage(archive);
      this.included.set(manifest.id, { manifest, digest, archive });
    }
  }

  #folder({ id, version, digest }: Pick<PackageRecord, 'id' | 'version' | 'digest'>) {
    return path.join(this.#root, id, `${version}-${digest.slice(0, 16)}`);
  }

  /** Writes a validated package. Safe to repeat. */
  install({ manifest, files, digest }: Package): Pick<PackageRecord, 'id' | 'version' | 'digest'> {
    const record = { id: manifest.id, version: manifest.version, digest };
    const target = this.#folder(record);
    if (existsSync(target)) return record;
    const parent = path.dirname(target);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const staging = path.join(parent, '.new-' + randomBytes(8).toString('hex'));
    try {
      for (const [name, data] of files) {
        const file = path.join(staging, name);
        mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        writeFileSync(file, data, { mode: 0o600, flush: true });
      }
      renameSync(staging, target);
    } catch (error) {
      rmSync(staging, { recursive: true, force: true });
      throw error;
    }
    return record;
  }

  installIncluded(id: string) {
    const found = this.included.get(id);
    if (!found) throw new ManifestError(`The ${id} extension did not come with this server.`);
    return this.install(readPackage(found.archive));
  }

  open(record: Pick<PackageRecord, 'id' | 'version' | 'digest'>): Installed {
    const dir = this.#folder(record);
    const known = this.#open.get(dir);
    if (known) return known;
    if (!existsSync(dir) && this.included.get(record.id)?.digest === record.digest) this.installIncluded(record.id);
    let manifest: Manifest;
    try { manifest = parseManifest(JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'))); }
    catch (error) {
      if (error instanceof ManifestError) throw error;
      throw new ManifestError(`The files for the ${record.id} extension are missing. Install it again.`);
    }
    const installed = { manifest, digest: record.digest, dir };
    this.#open.set(dir, installed);
    return installed;
  }

  /** Delete every version that no record still names, including abandoned uploads. */
  prune(records: readonly PackageRecord[]) {
    if (!existsSync(this.#root)) return;
    const keep = new Set(records.flatMap(r => [this.#folder(r), ...(r.previous ? [this.#folder({ id: r.id, ...r.previous })] : [])]));
    for (const id of readdirSync(this.#root)) {
      const parent = path.join(this.#root, id);
      for (const version of readdirSync(parent)) {
        const dir = path.join(parent, version);
        if (keep.has(dir)) continue;
        // A stopping process can still hold files open on Windows. The next start tries again.
        // Renaming first means a folder is either whole or gone, never half deleted.
        try {
          const gone = version.startsWith('.') ? dir : path.join(parent, '.old-' + randomBytes(8).toString('hex'));
          if (gone !== dir) renameSync(dir, gone);
          this.#open.delete(dir);
          rmSync(gone, { recursive: true, force: true });
        } catch { /* retried later */ }
      }
      if (!readdirSync(parent).length) rmSync(parent, { recursive: true, force: true });
    }
  }
}
