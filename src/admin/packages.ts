import { ManifestError, type Manifest } from '../../sdk/src/manifest.ts';
import { readPackage, type Package } from '../../sdk/src/archive.ts';
import { compareVersions } from '../extensions/packages.ts';
import type { ExtensionHost } from '../extensions/host.ts';
import type { PackageRecord, StoredSettings } from '../management.ts';
import { invalid } from './integrations.ts';

const STAGE_MS = 10 * 60_000;

/** Uploads wait here, unpacked in memory only, until the administrator confirms exactly this file. */
export class Staging {
  readonly #files = new Map<string, { pkg: Package; size: number; at: number }>();

  add(session: string, archive: Buffer) {
    let pkg: Package;
    try { pkg = readPackage(archive); }
    catch (error) { invalid(error instanceof ManifestError ? error.message : 'This file isn’t a working extension. Download it again, then retry.'); }
    this.#prune();
    if (!this.#files.has(session) && this.#files.size >= 4) invalid('Finish or cancel the other installation first.');
    this.#files.set(session, { pkg, size: archive.length, at: Date.now() });
    return { pkg, size: archive.length };
  }
  take(session: string, digest: unknown): Package {
    this.#prune();
    const staged = this.#files.get(session);
    if (!staged || staged.pkg.digest !== digest) invalid('Choose the file again.');
    return staged.pkg;
  }
  drop(session: string) { this.#files.delete(session); }
  #prune() { for (const [id, { at }] of this.#files) if (at < Date.now() - STAGE_MS) this.#files.delete(id); }
}

export function describePackage({ id, name, description, version, author, homepage, access, integrations }: Manifest) {
  return { id, name, description, version, author: author ?? null, homepage: homepage ?? null, readsFiles: !!access?.files,
    integrations: integrations.map(i => ({ id: i.id, name: i.name, description: i.description })) };
}

/** Everything the review page shows before anything is installed. */
export function reviewPackage(s: StoredSettings, host: ExtensionHost, { manifest, digest }: Package, size: number) {
  const current = s.packages.find(p => p.id === manifest.id);
  if (host.packages.included.has(manifest.id)) invalid(`${manifest.name} comes with Sphynx and is updated with it.`);
  if (current?.digest === digest) invalid(`${manifest.name} ${manifest.version} is already installed.`);
  keepsIntegrations(s, manifest);
  return { ...describePackage(manifest), digest, size, current: current?.version ?? null, older: !!current && compareVersions(manifest.version, current.version) < 0 };
}

// Replacing code must not orphan a source that is still set up.
function keepsIntegrations(s: StoredSettings, manifest: Manifest) {
  const lost = s.integrations.find(i => i.package === manifest.id && !manifest.integrations.some(m => m.id === i.integration));
  if (lost) invalid(`This version no longer supports ${lost.name}. Remove ${lost.name} first.`);
}

function replace(s: StoredSettings, next: PackageRecord) {
  const old = s.packages.find(p => p.id === next.id);
  if (old) s.packages[s.packages.indexOf(old)] = next;
  else s.packages.push(next);
}

export function installPackage(s: StoredSettings, host: ExtensionHost, pkg: Package) {
  reviewPackage(s, host, pkg, 0);
  const { id, version, digest } = host.packages.install(pkg);
  const old = s.packages.find(p => p.id === id);
  replace(s, { id, version, digest, enabled: true, source: 'uploaded', ...(old && { previous: { version: old.version, digest: old.digest } }) });
  return pkg.manifest;
}

/** Update to the copy that came with Sphynx. */
export function installIncluded(s: StoredSettings, host: ExtensionHost, id: unknown) {
  const found = host.packages.included.get(String(id));
  if (!found) invalid('This extension didn’t come with Sphynx.');
  keepsIntegrations(s, found.manifest);
  const record = host.packages.installIncluded(found.manifest.id);
  const old = s.packages.find(p => p.id === record.id);
  replace(s, { ...record, enabled: old?.enabled ?? true, source: 'included',
    ...(old && old.digest !== record.digest && { previous: { version: old.version, digest: old.digest } }) });
  return found.manifest;
}

export function rollBack(s: StoredSettings, host: ExtensionHost, id: unknown) {
  const old = s.packages.find(p => p.id === id);
  if (!old?.previous) invalid('There is no earlier version to return to.');
  const { previous } = old;
  const installed = host.packages.open({ id: old.id, ...previous });
  keepsIntegrations(s, installed.manifest);
  const included = host.packages.included.get(old.id);
  replace(s, { id: old.id, ...previous, enabled: old.enabled, previous: { version: old.version, digest: old.digest },
    // A copy Sphynx no longer ships can't be followed, so it stays until someone updates it.
    source: included?.digest === previous.digest ? 'included' : old.source, held: true });
  return installed.manifest;
}

/** Takes the code away. Sources and everything stored for them only go when that was chosen too. */
export function removePackage(s: StoredSettings, host: ExtensionHost, id: unknown, deleteData: boolean) {
  const old = s.packages.find(p => p.id === id);
  if (!old) invalid('This extension was already removed.');
  if (host.packages.included.has(old.id)) invalid('This extension comes with Sphynx. Turn it off instead.');
  if (deleteData) {
    const own = new Set(s.integrations.filter(i => i.package === old.id).map(i => i.id));
    const user = s.integrations.find(i => i.package !== old.id && i.destination && own.has(i.destination));
    if (user) invalid(`${user.name} adds titles to a library from this extension. Change or remove ${user.name} first.`);
    s.integrations = s.integrations.filter(i => !own.has(i.id));
  }
  s.packages = s.packages.filter(p => p !== old);
}
