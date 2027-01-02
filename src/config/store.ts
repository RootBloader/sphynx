import { removeUnknownMovieSources } from '../media/releaseQuality.ts';
import { releaseRegions, releaseSettings } from '../catalog/homeRelease.ts';
import { serverAccount } from './account.ts';
import { profiles } from './profiles.ts';
import { preferenceBounds, schedule, scheduleBounds, scheduleFields } from './schedule.ts';
import { hkdfSync, randomBytes } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import type { Database } from '../database/db.ts';
import { integrationRevision, type PackageRecord, type StoredSettings } from '../management.ts';
import { PackageStore } from '../extensions/packages.ts';
import { activePackages, mirrorIntegrations } from '../extensions/mirror.ts';
import { decryptSecret, deriveKeys, encryptSecret } from '../security/crypto.ts';
import { ConfigError, loadConfig, type AppConfig } from './config.ts';
import { readKey, storeKey } from './keys.ts';

export { hashPassword, verifyPassword } from './keys.ts';

const aad = 'application-settings-v1';
interface Envelope {
  settings: StoredSettings;
  privateSettings: {
    logLevel: AppConfig['logLevel'];
    trustProxy: boolean;
    tlsMode: AppConfig['tls']['mode'];
    certFile?: string;
    keyFile?: string;
  };
}

function settingsKey(master: Buffer) {
  return Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), aad, 32));
}

function row(db: Database) {
  return db.get<{ ciphertext: string }>('SELECT ciphertext FROM application_settings WHERE id=1');
}

function unwrap(db: Database, master: Buffer): Envelope {
  const stored = row(db);
  if (!stored) throw new ConfigError('Missing settings. Initialize the server first.');
  try {
    return JSON.parse(decryptSecret(stored.ciphertext, settingsKey(master), aad));
  } catch {
    throw new ConfigError('Cannot authenticate settings. Restore the matching encryption key and database.');
  }
}

export function verifyMaster(db: Database, master: Buffer) {
  if (row(db)) unwrap(db, master);
}

/** Settings from another server, encrypted again with this server's key. */
export function adoptSettings(db: Database, from: Buffer, to: Buffer) {
  const envelope = unwrap(db, from), { settings } = envelope;
  // The other server may have listened on an address that this computer doesn't have.
  const here = Object.values(networkInterfaces()).flatMap(list => list ?? []).some(a => a.address === settings.host);
  if (settings.host !== '0.0.0.0' && !here) settings.host = '0.0.0.0';
  save(db, to, envelope);
}

function save(db: Database, master: Buffer, value: Envelope) {
  const serialized = JSON.stringify(value);
  const ciphertext = encryptSecret(serialized, settingsKey(master), aad);
  db.transaction(() => {
    db.run('INSERT OR REPLACE INTO application_settings (id,ciphertext,updated_at) VALUES (1,:ciphertext,:now)', {
      ciphertext,
      now: Date.now(),
    });
    if (JSON.stringify(unwrap(db, master)) !== serialized) throw new ConfigError('Settings verification failed.');
  });
}

export function validatePreferences(s: StoredSettings) {
  function range(value: number, min: number, max: number) {
    return Number.isSafeInteger(value) && value >= min && value <= max;
  }
  if (!/^[a-z0-9.:-]{1,253}$/i.test(s.host)) throw new ConfigError('Use an address such as 0.0.0.0 for host.');
  for (const [field, [, min, max]] of Object.entries(preferenceBounds))
    if (!range(s[field as keyof typeof preferenceBounds], min, max)) throw new ConfigError(`Use ${min} to ${max} for ${field}.`);
  const release = releaseSettings(s);
  if (typeof release.restrictPool !== 'boolean') throw new ConfigError('Choose whether to keep checking titles people looked up once.');
  if (!range(release.continueWatchingDays, 1, 365)) throw new ConfigError('Use 1 to 365 days for Continue Watching.');
  if (typeof release.librarySearchOnly !== 'boolean') throw new ConfigError('Choose whether to show only titles you can play.');
  if ([release.includeUnknownSources, release.requireNotificationSource, release.notifyEpisodes, release.notifyUpgrades].some(v => typeof v !== 'boolean'))
    throw new ConfigError('Choose a release quality setting.');
  if (typeof release.waitForHomeRelease !== 'boolean' || !range(release.homeReleaseDays, 0, 365))
    throw new ConfigError('Use a fallback of 0 to 365 days.');
  if (!releaseRegions.includes(release.releaseRegion))
    throw new ConfigError('Choose a two-letter release region such as US or GB.');
  const timing = schedule(s);
  for (const field of scheduleFields) {
    const [, min, max] = scheduleBounds[field];
    if (!range(timing[field], min, max)) throw new ConfigError(`Use ${min} to ${max} for ${field}.`);
  }
  if (timing.recheckMinutes >= timing.availabilityMinutes)
    throw new ConfigError('“Search again for a found title after” must be shorter than “Show a found title as playable for”.');
  for (const hash of [...profiles(s).map(p => p.pinHash), s.adminHash]) {
    if (hash !== undefined && !/^scrypt-v1\$[0-9a-f]{32}\$[0-9a-f]{64}$/.test(hash))
      throw new ConfigError('Expected a password hash.');
  }
}

export class SettingsStore {
  readonly #master: Buffer;
  readonly #db: Database;
  readonly #dir: string;
  readonly packages: PackageStore;
  /** Packages this start moved to the copy that came with a newer Sphynx. */
  readonly updated: readonly string[];
  constructor(db: Database, dir: string, master: Buffer, packages: PackageStore, updated: readonly string[] = []) {
    this.updated = updated;
    this.packages = packages;
    this.#master = master;
    this.#db = db;
    this.#dir = dir;
  }

  read(): StoredSettings {
    const settings = unwrap(this.#db, this.#master).settings;
    return { ...settings, ...schedule(settings), ...releaseSettings(settings) };
  }

  // Dashboard updates and viewer PIN changes both read, await hashing, then
  // replace the encrypted settings. Never let a stale snapshot win.
  #changing = false;
  beginChange(): boolean {
    if (this.#changing) return false;
    this.#changing = true;
    return true;
  }

  endChange() { this.#changing = false; }

  write(settings: StoredSettings, keepSessionId?: number): void {
    validatePreferences(settings);
    this.#db.transaction(() => {
      const { settings: previous, privateSettings } = unwrap(this.#db, this.#master);
      const db = this.#db;
      const current = profiles(settings);
      for (const old of profiles(previous)) {
        const profile = current.find(p => p.id === old.id);
        if (!profile || profile.pinHash !== old.pinHash) {
          db.run('UPDATE device_sessions SET revoked_at=:now WHERE profile_id=:id AND revoked_at IS NULL AND id != :keep',
            { id: old.id, now: Date.now(), keep: profile ? keepSessionId ?? -1 : -1 });
        }
        if (!profile) {
          for (const table of ['playback_progress','watchlist','watch_history','notification_settings','home_shelves','profile_photos','profile_resets','profile_changes'])
            db.run(`DELETE FROM ${table} WHERE profile_id=:id`, { id: old.id });
        }
      }
      const due = (name: string, ms = 0) =>
        db.run('UPDATE job_state SET next_run_at=:next WHERE name=:name', { name, next: Date.now() + ms });
      const prior = schedule(previous);
      const next = schedule(settings);
      if (next.unavailableMinutes < prior.unavailableMinutes || next.trendingRetryMinutes < prior.trendingRetryMinutes) {
        // Bring old misses forward without rescheduling good results or overriding failure backoff.
        db.run(`UPDATE play_checks SET expires_at=min(expires_at,checked_at + 60000 *
          CASE WHEN title_id IN (SELECT id FROM titles WHERE trending_rank IS NOT NULL) THEN :trend ELSE :regular END)
          WHERE state='unavailable'`, {regular:next.unavailableMinutes,
          trend:Math.min(next.unavailableMinutes,next.trendingRetryMinutes)});
        db.run(`UPDATE pool_visits AS v SET next_at=min(next_at,(
          SELECT max(p.checked_at) + 60000 * CASE WHEN t.trending_rank IS NULL THEN :regular ELSE :trend END
          FROM play_checks p JOIN titles t ON t.id=p.title_id
          WHERE p.connection_id=v.connection_id AND p.title_id=v.title_id
        )) WHERE EXISTS (SELECT 1 FROM play_checks p WHERE p.connection_id=v.connection_id AND p.title_id=v.title_id
          GROUP BY p.title_id HAVING min(p.state='unavailable')=1)`,
          { regular:next.unavailableMinutes, trend:Math.min(next.unavailableMinutes,next.trendingRetryMinutes) });
      }
      if (settings.tmdb !== previous.tmdb || settings.movies !== previous.movies || settings.series !== previous.series ||
          prior.trendingPages !== next.trendingPages ||
          prior.trendingMinutes !== next.trendingMinutes) due('tmdb-trending');
      if (prior.libraryMetadataSeconds !== next.libraryMetadataSeconds)
        due('library-metadata', next.libraryMetadataSeconds * 1000);
      if (prior.maintenanceHours !== next.maintenanceHours)
        due('database-maintenance', next.maintenanceHours * 3600000);
      if (prior.cleanupHours !== next.cleanupHours)
        due('session-cleanup', next.cleanupHours * 3600000);
      if (settings.discoverySeconds !== previous.discoverySeconds)
        due('catalog-refresh', settings.discoverySeconds * 1000);
      if (settings.metadataHours !== previous.metadataHours) due('tmdb-pool', settings.metadataHours * 3600000);
      if (
        settings.tmdb !== previous.tmdb ||
        settings.movies !== previous.movies ||
        settings.series !== previous.series
      )
        due('tmdb-pool');
      const before = releaseSettings(previous), after = releaseSettings(settings);
      if (JSON.stringify(after) !== JSON.stringify(before)) due('catalog-refresh');
      if (after.includeUnknownSources !== before.includeUnknownSources) {
        if (!after.includeUnknownSources) removeUnknownMovieSources(db);
        else {
          // Relaxing the filter can turn a miss into a match. Keep positive checks intact.
          db.run("DELETE FROM discovery_results WHERE provider!='library' AND candidates='[]'");
          db.run("DELETE FROM pool_visits WHERE title_id IN (SELECT title_id FROM play_checks WHERE state='unavailable')");
          db.run("UPDATE play_checks SET expires_at=0 WHERE state='unavailable'");
        }
      }
      const changed = this.#integrationsChanged(previous, settings);
      const intervals = (s: StoredSettings) => JSON.stringify(s.integrations.map(i => [i.id, i.enabled, i.refreshMinutes]));
      if (changed.storage || intervals(previous) !== intervals(settings)) due('library-sync');
      if (changed.storage) due('library-metadata');
      if (changed.discovery) {
        db.run('DELETE FROM pool_visits');
        db.run('DELETE FROM discovery_misses');
        db.run("UPDATE play_checks SET expires_at=0 WHERE state='unavailable'");
      }
      // A backup that may now search for watchlist titles has not been asked about their misses.
      const watching = (s: StoredSettings) => new Set(s.integrations.filter(i => i.backup && i.watchlist !== false).map(i => i.id));
      const widened = [...watching(settings)].some(id => !watching(previous).has(id));
      if (widened) {
        db.run('DELETE FROM pool_visits WHERE title_id IN (SELECT title_id FROM discovery_watchlist)');
        db.run("UPDATE play_checks SET expires_at=0 WHERE state='unavailable' AND title_id IN (SELECT title_id FROM discovery_watchlist)");
      }
      if (changed.storage || changed.discovery || widened) due('catalog-refresh');
      save(this.#db, this.#master, { settings, privateSettings });
    });
  }

  /**
   * Removing an integration deletes what was stored for it. Turning one off, or removing its
   * package, only hides that until it returns.
   */
  #integrationsChanged(previous: StoredSettings, next: StoredSettings) {
    const db = this.#db;
    const before = activePackages(this.packages, previous), after = activePackages(this.packages, next);
    const changed = { storage: false, discovery: false };
    for (const old of previous.integrations) {
      const current = next.integrations.find(i => i.id === old.id);
      const manifest = before.find(a => a.config.id === old.id)?.manifest ?? after.find(a => a.config.id === old.id)?.manifest;
      const revised = !current || integrationRevision(old) !== integrationRevision(current);
      const wasOn = before.some(a => a.config.id === old.id && a.active), isOn = after.some(a => a.config.id === old.id && a.active);
      if (!current) {
        db.run('DELETE FROM storage_instances WHERE id=:id', { id: old.id });
        db.run('DELETE FROM extension_state WHERE instance_id=:id', { id: old.id });
        db.run('DELETE FROM acquisitions WHERE instance_id=:id', { id: old.id });
        db.run('DELETE FROM provider_metrics WHERE id=:id', { id: old.id });
        db.run('DELETE FROM discovery_results WHERE provider=:id', { id: old.id });
      }
      if (manifest?.storage) {
        if (current && revised) {
          db.run('UPDATE storage_instances SET relist=:relist,error=NULL,checked_at=NULL,revision=NULL,full_at=NULL WHERE id=:id', { id: old.id, relist: current.indexed });
          // Nothing lists this library again, so drop the files remembered from earlier playback
          // instead of hiding everything until a listing that never comes.
          if (!current.indexed) db.run('DELETE FROM library_items WHERE instance_id=:id', { id: old.id });
        }
        if (current && old.indexed && !current.indexed) {
          db.run('DELETE FROM library_items WHERE instance_id=:id', { id: old.id });
          db.run('UPDATE storage_instances SET relist=0,listed_at=NULL,error=NULL,checked_at=NULL,revision=NULL,full_at=NULL WHERE id=:id', { id: old.id });
        }
        if (revised || wasOn !== isOn || old.indexed !== current?.indexed) {
          db.run("DELETE FROM play_checks WHERE state='ready'");
          changed.storage = true;
        }
      }
      if (manifest?.discovery || manifest?.acquisition) {
        const moved = revised || wasOn !== isOn || old.destination !== current?.destination;
        if (moved) {
          db.run('DELETE FROM discovery_results WHERE provider=:id', { id: old.id });
          changed.discovery = true;
        }
      }
    }
    for (const { config, manifest } of after) if (!previous.integrations.some(i => i.id === config.id)) {
      if (manifest.storage) changed.storage = true;
      if (manifest.discovery || manifest.acquisition) changed.discovery = true;
    }
    mirrorIntegrations(db, this.packages, next);
    return changed;
  }

  config(s = this.read()): AppConfig {
    const { privateSettings: p } = unwrap(this.#db, this.#master);
    const dir = this.#dir;
    return {
      host: s.host,
      port: s.port,
      dataDir: dir,
      databasePath: path.join(dir, 'app.db'),
      masterKey: Buffer.from(this.#master),
      logLevel: p.logLevel,
      trustProxy: p.trustProxy,
      tls: {
        mode: p.tlsMode,
        certFile: p.certFile ?? path.join(dir, 'tls', 'cert.pem'),
        keyFile: p.keyFile ?? path.join(dir, 'tls', 'key.pem'),
      },
      integrations: s.integrations,
      packages: s.packages,
      pairing:
        (s.pinHash || s.profiles?.length) && p.tlsMode !== 'off'
          ? { ...(s.pinHash ? {pinHash: s.pinHash} : {}), profileName:s.profileName, profiles:s.profiles }
          : undefined,
      catalog: { ...schedule(s), ...releaseSettings(s), token: s.tmdb, movies: s.movies, series: s.series },
      jobs: {
        maxConcurrentJobs: s.maxJobs,
        discoverySeconds: s.discoverySeconds,
        metadataHours: s.metadataHours,
      },
    };
  }
}

function included(packages: PackageStore): PackageRecord[] {
  return [...packages.included.values()].map(({ manifest, digest }) =>
    ({ id: manifest.id, version: manifest.version, digest, enabled: true, source: 'included' }));
}

function defaults(dir: string, master: Buffer, records: PackageRecord[]): Envelope {
  const cfg = loadConfig({ DATA_DIR: dir, CREDENTIALS_ENCRYPTION_KEY: master.toString('base64') });
  return {
    settings: {
      format: 2,
      host: cfg.host,
      port: cfg.port,
      movies: cfg.catalog.movies,
      series: cfg.catalog.series,
      metadataHours: 24,
      discoverySeconds: 30,
      maxJobs: cfg.jobs.maxConcurrentJobs,
      integrations: [],
      packages: records,
    },
    privateSettings: { logLevel: cfg.logLevel, trustProxy: cfg.trustProxy, tlsMode: cfg.tls.mode },
  };
}

/** Included packages follow the server's own copy, so updating Sphynx updates them. */
function refreshIncluded(db: Database, master: Buffer, packages: PackageStore): string[] {
  const envelope = unwrap(db, master);
  const { settings } = envelope;
  let changed = false;
  const updated: string[] = [];
  for (const record of settings.packages) {
    const latest = packages.included.get(record.id);
    if (record.source === 'included' && !latest) {
      // Sphynx no longer ships it. The installed copy keeps working and is updated from a file.
      record.source = 'uploaded';
      changed = true;
    }
    if (record.source !== 'included' || record.held || !latest || latest.digest === record.digest) continue;
    packages.installIncluded(record.id);
    record.previous = { version: record.version, digest: record.digest };
    record.version = latest.manifest.version;
    record.digest = latest.digest;
    updated.push(record.id);
    changed = true;
  }
  for (const record of included(packages)) if (!settings.packages.some(p => p.id === record.id)) {
    packages.installIncluded(record.id);
    settings.packages.push(record);
    changed = true;
  }
  db.transaction(() => {
    if (changed) save(db, master, envelope);
    mirrorIntegrations(db, packages, settings);
  });
  packages.prune(settings.packages);
  return updated;
}

/** The caller opens app.db and applies migrations first. */
export function openStore(db: Database, dataDir: string, packages = new PackageStore(path.resolve(dataDir))): SettingsStore {
  const dir = path.resolve(dataDir);
  if (!packages.included.size) throw new ConfigError('The included extensions are missing. Run npm ci in the sphynx folder, then start again.');
  let master = readKey(dir);
  if (row(db)) {
    if (!master) throw new ConfigError('Encryption key missing. Restore the matching key backup.');
    verifyMaster(db, master);
    const updated = refreshIncluded(db, master, packages);
    return new SettingsStore(db, dir, master, packages, updated);
  }
  if (db.get('SELECT 1 FROM connections LIMIT 1'))
    throw new ConfigError('This database has accounts but no settings. Restore a complete backup.');
  if (!master) storeKey(dir, master = randomBytes(32));
  const records = included(packages);
  for (const record of records) packages.installIncluded(record.id);
  const initial = defaults(dir, master, records);
  db.transaction(() => {
    serverAccount(db, deriveKeys(master));
    mirrorIntegrations(db, packages, initial.settings);
    save(db, master, initial);
  });
  return new SettingsStore(db, dir, master, packages);
}
