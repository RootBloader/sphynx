import { localId } from './identity.ts';
import { createHash } from 'node:crypto';
import type { AppConfig } from '../config/config.ts';
import { schedule } from '../config/schedule.ts';
import { ApiError } from '../api/errors.ts';
import type { Database } from '../database/db.ts';
import { StorageError } from '../providers/errors.ts';
import { Acquisition, type Acquirer } from '../services/acquisition/acquisition.ts';
import type { ConnectionService } from '../services/connections/connectionService.ts';
import type { ServiceHealth } from '../services/health.ts';
import type { LibraryService } from '../services/library/libraryService.ts';
import type { AccountStorage, StorageProvider, StorageRegistry } from '../services/library/storage.ts';
import { TtlCache } from '../utils/coalesce.ts';
import type { Receipt } from '../../sdk/src/protocol.ts';
import { profileOf, type ExtensionHost } from './host.ts';
import { acquirerOf, acquirers, activePackages, importPolicy, type ActiveIntegration } from './mirror.ts';
import { acquisitionStatus, available, receipt, storageItem, storageLink, storagePage, storageRevision } from './validate.ts';

/** Only whole-service failures count. One missing file doesn't make storage unhealthy. */
export function reportStorage(health: ServiceHealth, error: unknown) {
  if (error instanceof StorageError && error.info.outage)
    health.fail(error.provider.id, { title: error.userMessage.replace(/ Check the Sphynx dashboard.*$/, ''),
      fix: error.fix, kind: error.info.outage });
}

interface Binding {
  host: ExtensionHost;
  onError?: (error: unknown) => void;
  onSuccess?: (id: string) => void;
}

/** A malformed answer is the service's failure, not Sphynx's. */
const reader = ({ config, manifest }: ActiveIntegration) => <T>(parse: () => T): T => {
  try { return parse(); } catch { throw new StorageError(profileOf(config, manifest), 'invalid_response', 'Unexpected response'); }
};

/** Adapts one configured library to what the library service needs. */
function storageProvider(source: ActiveIntegration, binding: Binding): StorageProvider {
  const { config, manifest, releaseKind } = source;
  const { host, onError, onSuccess } = binding;
  const storage = manifest.storage!;
  const { id } = config;
  // Links issued for an earlier address or credential must not be reused.
  const revision = createHash('sha256').update(JSON.stringify([config.package, config.integration, config.settings])).digest('hex');
  async function tracked<T>(work: () => Promise<T>, proves = true): Promise<T> {
    try {
      const result = await work();
      if (proves) onSuccess?.(id);
      return result;
    } catch (error) { onError?.(error); throw error; }
  }
  const read = reader(source);
  return {
    id, name: config.name, profile: profileOf(config, manifest), kinds: storage.kinds, releaseKind, indexed: !!config.indexed,
    get visited() { return host.progress(id); },
    get busyUntil() { return host.busyUntil(id); },
    ...(storage.revision && { revision: (signal?: AbortSignal) => tracked(async () => {
      const answer = await host.call('storage.revision', id, {}, { signal, timeoutMs: 30_000 });
      return read(() => storageRevision(answer));
    }) }),
    async *list(priority, signal, full) {
      host.resetProgress(id);
      let cursor: string | undefined;
      try {
        do {
          const page = await tracked(async () => {
            // A slow folder walk can take minutes to fill one page.
            const answer = await host.call('storage.list', id, { priority, ...(full && { full }), ...(cursor && { cursor }) }, { signal, timeoutMs: 10 * 60_000 });
            return read(() => storagePage(answer, storage.kinds, storage.namespace));
          });
          cursor = page.cursor;
          yield page;
        } while (cursor);
      } finally {
        if (cursor) void host.call('storage.close', id, { cursor }, { timeoutMs: 5000 }).catch(() => {});
      }
    },
    get: (item, signal) => tracked(async () => {
      const found = await host.call('storage.get', id, { ...item, ...(item.contentId && { contentId: localId(storage.namespace, item.contentId) }) }, { signal, timeoutMs: 20_000 });
      return found === null ? null : read(() => storageItem(found, storage.kinds, storage.namespace));
    }),
    playback(file, clientIp, now) {
      if (!storage.kinds.includes(file.kind)) return null;
      if (!file.downloadPresent) throw new ApiError('NOT_READY');
      return {
        singleUse: storage.links === 'single-use',
        identity: JSON.stringify([id, revision, ...(storage.clientIp ? [clientIp ?? null] : [])]),
        issue: () => tracked(async () => {
          const answer = await host.call('storage.link', id, {
            kind: file.kind, item: file.item, file: file.file, path: file.path, contentId: file.contentId && localId(storage.namespace, file.contentId),
            ...(storage.clientIp && clientIp && { clientIp }),
          }, { timeoutMs: 30_000 });
          const link = read(() => storageLink(answer));
          return { url: link.url, expiresAt: now() + link.expiresInMs };
        }),
      };
    },
  };
}

function acquirer(a: ActiveIntegration, destination: StorageProvider, source: ActiveIntegration, { host, onError }: Binding): Acquirer {
  const { config, manifest } = a;
  const { id } = config;
  const read = reader(a);
  const { batch = 100, destinations = [], namespace, check, cancel } = manifest.acquisition!;
  const requests = importPolicy(a, source).enabled;
  const external = (releaseId: string) => {
    const value = localId(namespace, releaseId);
    if (!value) throw new ApiError('RELEASE_UNAVAILABLE');
    return value;
  };
  const tracked = async <T>(work: () => Promise<T>) => {
    try { return await work(); } catch (error) { onError?.(error); throw error; }
  };
  return {
    id, scope: acquirerOf(a), name: config.name, batch, destination, instant: !!check, requests,
    accepts: releaseId => localId(namespace, releaseId) !== undefined,
    native: source.config.package === config.package && destinations.includes(source.config.integration),
    get busy() { return host.busyUntil(id) > Date.now(); },
    check: (ids, background, signal) => tracked(async () => {
      const answer = await host.call('acquisition.check', id, { releaseIds: ids.map(external), priority: background ? 'background' : 'interactive' }, { signal, timeoutMs: 90_000 });
      return read(() => available(answer, ids, namespace));
    }),
    add: (releaseId, name, signal, mode) => tracked(async () => {
      if (mode === 'import' && !requests) throw new ApiError('RELEASE_UNAVAILABLE');
      const answer = await host.call('acquisition.add', id, { releaseId: external(releaseId), mode, ...(name && { name }) }, { signal, timeoutMs: 60_000 });
      return read(() => receipt(answer));
    }),
    ...(requests && cancel && { cancel: (releaseId: string, receipt: Receipt, signal: AbortSignal) => tracked(async () => {
      await host.call('acquisition.cancel', id, { releaseId: external(releaseId), receipt }, { signal, timeoutMs: 30_000 });
    }) }),
    status: (releaseId, saved, signal) => tracked(async () => {
      const answer = await host.call('acquisition.status', id, { releaseId: external(releaseId), receipt: saved }, { signal, timeoutMs: 30_000 });
      return read(() => acquisitionStatus(answer));
    }),
  };
}

export interface ExtensionStorageOptions {
  db: Database; host: ExtensionHost; config: AppConfig; connections: ConnectionService; health: ServiceHealth; now: () => number;
}

export class ExtensionStorage implements StorageRegistry {
  readonly server: readonly StorageProvider[];
  /** Set while a service offers imports, or one is still waiting for a service that was turned off. */
  readonly imports?: Acquisition;
  /** A release was requested and its files have yet to appear. */
  onRequested?: () => void;
  /** Set once the library service exists. The two depend on each other. */
  library!: LibraryService;
  readonly integrations: readonly ActiveIntegration[];
  readonly #o: ExtensionStorageOptions;
  readonly #account: AccountStorage;
  readonly #registrations: TtlCache<string, Promise<Receipt>>;

  constructor(options: ExtensionStorageOptions) {
    this.#o = options;
    const { host, config, health } = options;
    this.integrations = activePackages(host.packages, config);
    this.#registrations = new TtlCache(512, options.now);
    const binding: Binding = { host, onError: error => reportStorage(health, error), onSuccess: id => health.ok(id) };
    const { providers, acquisition, imports } = this.#build(this.integrations, () => options.connections.server(), binding);
    this.server = providers;
    if (imports.importers.length || imports.waiting) this.imports = imports;
    this.#account = { providers, ...(acquisition && { acquisition }) };
  }

  #build(all: readonly ActiveIntegration[], connection: () => string, binding: Binding) {
    const libraries = all.filter(a => a.active && a.manifest.storage).map(a => ({ source: a, provider: storageProvider(a, binding) }));
    const services = acquirers(all).map(a => {
      const library = libraries.find(l => l.source.config.id === a.config.destination)!;
      return acquirer(a, library.provider, library.source, binding);
    });
    const { db, config, now, host } = this.#o;
    const imports = new Acquisition({
      db, connection: connection(), acquirers: services, library: () => this.library,
      timers: schedule(config.catalog), registrations: this.#registrations, now,
      onRequested: () => this.onRequested?.(),
      onReady: (instance, key) => host.emit('acquisition.completed', { instance, key }),
    });
    return { providers: libraries.map(l => l.provider), imports, ...(services.length && { acquisition: imports }) };
  }

  forConnection(id: string): AccountStorage {
    if (!this.#o.connections.isServer(id)) throw new ApiError('STORAGE_MISCONFIGURED');
    return this.#account;
  }
}
