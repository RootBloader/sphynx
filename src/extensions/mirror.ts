import type { IntegrationManifest, Manifest } from '../../sdk/src/manifest.ts';
import type { Database } from '../database/db.ts';
import type { IntegrationConfig, StoredSettings } from '../management.ts';
import type { PackageStore } from './packages.ts';

export interface ActiveIntegration { config: IntegrationConfig; manifest: IntegrationManifest; active: boolean;
  /** The kind of library item whose content ID is also a release ID. */
  releaseKind?: string }

/** Configured integrations whose code is installed. `active` also needs both switches on. */
export function activePackages(packages: PackageStore, { integrations, packages: records }: Pick<StoredSettings, 'integrations' | 'packages'>): ActiveIntegration[] {
  const open = new Map<string, Manifest>();
  for (const record of records) try { open.set(record.id, packages.open(record).manifest); } catch { /* reported by the dashboard */ }
  return integrations.flatMap(config => {
    const all = open.get(config.package)?.integrations ?? [];
    const manifest = all.find(i => i.id === config.integration);
    if (!manifest) return [];
    // An extension that adds releases to its own library lists them there under the kind it declares first.
    const releaseKind = all.some(i => i.acquisition?.destinations?.includes(manifest.id)) ? manifest.storage?.kinds[0] : undefined;
    return [{ config, manifest, active: config.enabled && !!records.find(p => p.id === config.package)?.enabled, ...(releaseKind && { releaseKind }) }];
  });
}

/** Who answers “is this release ready?”. Several integrations can share one service-wide answer. */
export const acquirerOf = ({ config, manifest }: Pick<ActiveIntegration, 'config' | 'manifest'>) => manifest.acquisition?.availabilityScope ?? config.id;

type Integration = Pick<ActiveIntegration, 'config' | 'manifest'>;

/** Approval belongs to this source. Never take it from defaults or its destination library. */
export function importPolicy({ config, manifest }: Integration, library?: Integration) {
  const { requests, destinations } = manifest.acquisition ?? {};
  if (requests !== true && !(typeof requests === 'string' && config.settings[requests] === true)) return { enabled: false };
  // A native import must land in the account whose library will pick it up.
  if (destinations) {
    if (!library?.manifest.storage || library.config.id !== config.destination || library.config.package !== config.package || !destinations.includes(library.config.integration))
      return { enabled: false, problem: { field: 'destination', message: 'Choose a library from this extension for background imports.' } };
    for (const { key, type, inherit, label } of manifest.settings ?? []) {
      if (!inherit || (type !== 'secret' && type !== 'url')) continue;
      const own = config.settings[key];
      if (own === undefined || own === '') continue;
      const setting = library.manifest.settings?.find(f => f.key === key);
      const shared = setting && (library.config.settings[key] ?? setting.default);
      if (own !== shared) return { enabled: false, problem: { field: key,
        message: `Clear “${label}” to use the selected library’s value for background imports.` } };
    }
  }
  return { enabled: true };
}

/** Acquisition needs a library that is on, and must support instant or explicit imports. */
export function acquirers(all: readonly ActiveIntegration[]) {
  return all.filter(a => a.active && a.manifest.acquisition &&
    all.some(d => d.active && d.manifest.storage && d.config.id === a.config.destination &&
      (a.manifest.acquisition?.check || importPolicy(a, d).enabled)));
}

/** Cheap enough for any service. A slow library gets more room in LibraryService.dueAt. */
export const usualRefresh = (manifest: IntegrationManifest) => manifest.storage?.refresh?.default ?? 5;
/** How often to check one library. */
export const refreshMinutes = (config: Pick<IntegrationConfig, 'refreshMinutes'>, manifest: IntegrationManifest) =>
  config.refreshMinutes ?? usualRefresh(manifest);

/** Copy what SQL queries need to know out of the encrypted settings. Holds no settings values. */
export function mirrorIntegrations(db: Database, packages: PackageStore, settings: Pick<StoredSettings, 'integrations' | 'packages'>) {
  const all = activePackages(packages, settings);
  db.run('UPDATE storage_instances SET active=0');
  for (const { config, manifest, active, releaseKind } of all) if (manifest.storage) db.run(
    `INSERT INTO storage_instances(id,active,indexed,refresh_ms,release_kind) VALUES(:id,:active,:indexed,:refresh,:releaseKind)
     ON CONFLICT(id) DO UPDATE SET active=excluded.active,indexed=excluded.indexed,refresh_ms=excluded.refresh_ms,release_kind=excluded.release_kind`,
    { id: config.id, active, indexed: !!config.indexed, refresh: refreshMinutes(config, manifest) * 60_000, releaseKind: releaseKind ?? null });
  // Remove entries that no source uses.
  db.run(`DELETE FROM storage_instances WHERE id NOT IN (SELECT value FROM json_each(:ids))
    AND NOT EXISTS (SELECT 1 FROM library_items WHERE instance_id=storage_instances.id)`,
    { ids: JSON.stringify(settings.integrations.map(i => i.id)) });

  const wanted = [...new Set(acquirers(all).filter(a => a.manifest.acquisition?.check).map(acquirerOf))];
  const owner = db.get<{ id: string }>('SELECT connection_id id FROM server_account')?.id;
  if (owner) setAcquirers(db, owner, wanted);
}

export function setAcquirers(db: Database, connection: string, wanted: string[]) {
  const params = { c: connection, wanted: JSON.stringify(wanted) };
  db.run('DELETE FROM account_acquirers WHERE connection_id=:c AND acquirer NOT IN (SELECT value FROM json_each(:wanted))', params);
  db.run('INSERT OR IGNORE INTO account_acquirers SELECT :c,value FROM json_each(:wanted)', params);
}
