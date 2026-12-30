import { ExtensionError } from '../../sdk/src/errors.ts';
import { isShown, type IntegrationManifest, type Manifest } from '../../sdk/src/manifest.ts';
import type { EventName, EventPayloads, HookName, HookPayloads, HostRequests, Settings } from '../../sdk/src/protocol.ts';
import type { CallOptions, Handler } from '../../sdk/src/rpc.ts';
import type { Database } from '../database/db.ts';
import { silentLogger, type Logger } from '../logging.ts';
import type { IntegrationConfig, PackageRecord, StoredSettings } from '../management.ts';
import { StorageError, type ProviderProfile, type StorageReason } from '../providers/errors.ts';
import { redactText } from '../security/redact.ts';
import type { Installed, PackageStore } from './packages.ts';
import { ExtensionProcess, launchProcess, type InstanceConfig, type Launch } from './process.ts';

const MAX_VALUE = 64 * 1024;
const MAX_KEYS = 1000;
const LOG_LINES = 200;

export interface LogLine { time: number; level: 'info' | 'warn' | 'error'; message: string }
type Wanted = Map<string, { installed: Installed; instances: Map<string, InstanceConfig> }>;
export type Desired = Pick<StoredSettings, 'integrations' | 'packages'>;

/** Form defaults, plus values a discovery half borrows from its library in the same package. */
export function effectiveSettings(config: IntegrationConfig, pkg: Manifest, all: readonly IntegrationConfig[]): Settings {
  const manifest = pkg.integrations.find(i => i.id === config.integration);
  const library = all.find(c => c.id === config.destination && c.package === config.package && c.id !== config.id);
  const shared = library && manifest?.settings?.some(f => f.inherit) ? effectiveSettings(library, pkg, []) : undefined;
  const result: Settings = {};
  const fields = manifest?.settings ?? [];
  for (const field of fields) {
    const { key, inherit, default: fallback } = field;
    // Nobody can see or clear a hidden value, so it must not outweigh the library's.
    const own = inherit && !isShown(field, config.settings, fields) ? undefined : config.settings[key];
    const value = own !== undefined && own !== '' ? own : (inherit ? shared?.[key] : undefined) ?? fallback;
    if (value !== undefined) result[key] = value;
  }
  return result;
}

export function profileOf(config: Pick<IntegrationConfig, 'id' | 'name'>, manifest: IntegrationManifest | undefined): ProviderProfile {
  return { id: config.id, name: manifest?.service ?? manifest?.name ?? config.name, ...(manifest?.errors && { wording: manifest.errors as ProviderProfile['wording'] }) };
}

/**
 * Owns every extension process. Created once and kept while the API around it is rebuilt, so a
 * settings change never restarts an extension it doesn't concern.
 */
export class ExtensionHost {
  readonly packages: PackageStore;
  readonly #db: Database;
  readonly #launch: Launch;
  readonly #version: string;
  readonly #now: () => number;
  readonly #logger: Logger;
  readonly #processes = new Map<string, ExtensionProcess>();
  readonly #logs = new Map<string, LogLine[]>();
  readonly #busy = new Map<string, { until: number; slots: number }>();
  readonly #progress = new Map<string, number>();
  #current: Desired = { integrations: [], packages: [] };
  #trials = 0;
  /** Instances being started, before their settings are current. */
  readonly #joining = new Map<string, string>();
  readonly #trialState = new Map<string, { package: string; values: Map<string, string> }>();
  readonly #secrets = new Map<string, Set<string>>();
  #stopping: Promise<unknown>[] = [];

  constructor(options: { db: Database; packages: PackageStore; version: string; launch?: Launch; now?: () => number; logger?: Logger }) {
    this.#db = options.db;
    this.packages = options.packages;
    this.#version = options.version;
    this.#launch = options.launch ?? launchProcess;
    this.#now = options.now ?? Date.now;
    this.#logger = options.logger ?? silentLogger;
  }

  // ---- What is installed

  get desired(): Desired { return this.#current; }

  installed(id: string, records: readonly PackageRecord[] = this.#current.packages): Installed | undefined {
    const record = records.find(p => p.id === id);
    if (!record) return;
    try { return this.packages.open(record); } catch { return; }
  }
  manifest(id: string, records?: readonly PackageRecord[]): Manifest | undefined { return this.installed(id, records)?.manifest; }
  integration(config: Pick<IntegrationConfig, 'package' | 'integration'>, records?: readonly PackageRecord[]): IntegrationManifest | undefined {
    return this.manifest(config.package, records)?.integrations.find(i => i.id === config.integration);
  }

  status(id: string) {
    const process = this.#processes.get(id);
    return {
      state: process?.state ?? 'stopped' as const, startedAt: process?.startedAt ?? null, restarts: process?.restarts ?? 0,
      lastError: process?.lastError ?? null, retryAt: process?.retryAt ?? null,
      logs: this.#logs.get(id) ?? [],
    };
  }
  instanceError(config: IntegrationConfig): StorageError | undefined {
    const error = this.#processes.get(config.package)?.instanceError(config.id);
    return error && this.#storageError(config, error);
  }
  busyUntil(instance: string) { return this.#busy.get(instance)?.until ?? 0; }
  /** How many background requests fit now, as far as the extension said: none, one or more. */
  backgroundSlots(instance: string) {
    const room = this.#busy.get(instance);
    return !room ? Infinity : room.until > this.#now() ? 0 : Math.max(1, room.slots);
  }
  /** Whether the running package keeps its own request limit. */
  limitsItself(instance: string) {
    const config = this.#find(instance);
    return !!config && !!this.#processes.get(config.package)?.limitsItself;
  }
  progress(instance: string) { return this.#progress.get(instance); }
  /** An extension says its library changed. Repeats within ten seconds become one. */
  onChanged?: (instance: string) => void;
  readonly #changed = new Map<string, NodeJS.Timeout | undefined>();
  #notifyChange(instance: string) {
    if (this.#changed.get(instance)) return;
    const wait = this.#changed.has(instance) ? 10_000 : 0;
    const timer = setTimeout(() => {
      this.#changed.set(instance, undefined);
      setTimeout(() => { if (!this.#changed.get(instance)) this.#changed.delete(instance); }, 10_000).unref();
      this.onChanged?.(instance);
    }, wait);
    this.#changed.set(instance, timer.unref());
  }
  resetProgress(instance: string) { this.#progress.delete(instance); }

  // ---- Applying settings

  #wanted({ integrations, packages }: Desired) {
    const wanted: Wanted = new Map();
    for (const record of packages) {
      const installed = record.enabled ? this.installed(record.id, packages) : undefined;
      if (!installed) continue;
      const instances = new Map<string, InstanceConfig>();
      for (const config of integrations) {
        const manifest = config.package === record.id && config.enabled ? installed.manifest.integrations.find(i => i.id === config.integration) : undefined;
        if (manifest) instances.set(config.id, { id: config.id, integration: config.integration, settings: effectiveSettings(config, installed.manifest, integrations) });
      }
      if (instances.size) wanted.set(record.id, { installed, instances });
    }
    return wanted;
  }

  /**
   * Make the running processes match. A new version starts and accepts every instance before
   * it replaces the old one, which first finishes the calls it already has. With `strict`, a
   * version that can't start leaves everything as it was and throws.
   */
  apply(next: Desired, strict = true): Promise<void> { return this.#enqueue(() => this.#apply(next, strict)); }
  #enqueue(work: () => Promise<void>): Promise<void> {
    const run = this.#queue.then(work);
    this.#queue = run.catch(() => {});
    return run;
  }
  #queue: Promise<unknown> = Promise.resolve();

  async #apply(next: Desired, strict: boolean) {
    const wanted = this.#wanted(next);
    const starting = new Map<string, ExtensionProcess>();
    const known = new Set(this.#current.integrations.map(i => i.id));
    const added = [...wanted].flatMap(([id, { instances }]) => [...instances.keys()].filter(i => !known.has(i)).map(i => [i, id] as const));
    // They may log or store something while starting, before their settings are current.
    for (const [instance, id] of added) this.#joining.set(instance, id);
    for (const [id, { installed, instances }] of wanted) for (const config of instances.values()) this.#remember(id, installed.manifest, config);
    try { await this.#switch(next, strict, wanted, starting); }
    catch (error) {
      for (const [instance] of added) this.#db.run('DELETE FROM extension_state WHERE instance_id=:i', { i: instance });
      throw error;
    } finally { for (const [instance] of added) this.#joining.delete(instance); }
  }

  async #switch(next: Desired, strict: boolean, wanted: Wanted, starting: Map<string, ExtensionProcess>) {
    const attempts = await Promise.allSettled([...wanted].map(async ([id, { installed, instances }]) => {
      const running = this.#processes.get(id);
      if (running?.installed.digest === installed.digest) return;
      const process = new ExtensionProcess({
        installed, server: this.#version, launch: this.#launch, handlers: this.#handlers(id),
        log: (level, message) => this.#log(id, level, message),
      });
      starting.set(id, process);
      await process.start(instances.values());
      // An update that rejects settings the old version accepted is not an improvement.
      if (running?.state === 'running' && [...instances.keys()].some(i => process.instanceError(i) && !running.instanceError(i)))
        throw new Error('The new version rejected existing settings.');
    }));
    const failure = attempts.find(a => a.status === 'rejected');
    if (failure && strict) {
      await Promise.all([...starting.values()].map(process => process.stop(0)));
      throw new Error('The extension could not start.');
    }
    this.#current = structuredClone({ integrations: next.integrations, packages: next.packages });
    for (const [id, process] of starting) {
      const old = this.#processes.get(id);
      this.#processes.set(id, process);
      if (old) this.#retire(old);
    }
    await Promise.all([...this.#processes].map(async ([id, process]) => {
      const target = wanted.get(id);
      if (!target) {
        this.#processes.delete(id);
        return this.#retire(process);
      }
      if (starting.has(id)) return;
      for (const known of [...process.instances.keys()]) if (!target.instances.has(known)) await process.remove(known);
      for (const [instance, config] of target.instances)
        if (JSON.stringify(process.instances.get(instance)) !== JSON.stringify(config)) {
          this.#busy.delete(instance);
          await process.configure(config);
        }
    }));
  }

  #retire(process: ExtensionProcess) {
    const done = process.stop().catch(() => {});
    this.#stopping.push(done);
    void done.then(() => { this.#stopping = this.#stopping.filter(p => p !== done); });
  }

  async restart(id: string) { await this.#processes.get(id)?.restart(); }

  async close() {
    for (const process of this.#processes.values()) this.#retire(process);
    this.#processes.clear();
    await Promise.all(this.#stopping);
  }

  /** Start a package that nothing uses yet, so a broken one is refused at installation. */
  async check(id: string, records: readonly PackageRecord[]) {
    const installed = this.installed(id, records);
    if (!installed) throw new Error('The extension is missing.');
    if (this.#processes.get(id)?.installed.digest === installed.digest) return;
    const process = new ExtensionProcess({
      installed, server: this.#version, launch: this.#launch, handlers: this.#handlers(id),
      log: (level, message) => this.#log(id, level, message),
    });
    try { await process.start(); } finally { await process.stop(0); }
  }

  /** Try settings in a throwaway instance before anything is saved. */
  async trial<T>(config: IntegrationConfig, next: Desired, run: (call: <R>(method: string, params?: object) => Promise<R>) => Promise<T>): Promise<T> {
    const manifest = this.integration(config, next.packages);
    const installed = this.installed(config.package, next.packages);
    if (!manifest || !installed) throw new ExtensionError('configuration', 'Integration is not installed');
    const instance = `trial-${++this.#trials}`;
    const settings = effectiveSettings(config, installed.manifest, next.integrations);
    this.#remember(config.package, installed.manifest, { id: instance, integration: config.integration, settings });
    this.#trialState.set(instance, { package: config.package, values: new Map() });
    let process = this.#processes.get(config.package);
    const own = process?.installed.digest !== installed.digest || process.state !== 'running';
    if (own) process = new ExtensionProcess({
      installed, server: this.#version, launch: this.#launch, handlers: this.#handlers(config.package),
      log: (level, message) => this.#log(config.package, level, message),
    });
    try {
      if (own) await process!.start();
      await process!.call('instance.configure', { instance, integration: config.integration, settings }, { timeoutMs: 15_000 });
      return await run((method, params = {}) => process!.call(method, { instance, ...params }, { timeoutMs: 45_000 }));
    } catch (error) {
      throw this.#storageError({ ...config, id: config.id || instance }, error, manifest);
    } finally {
      this.#trialState.delete(instance);
      if (own) await process!.stop(0);
      else await process!.call('instance.remove', { instance }, { timeoutMs: 5000 }).catch(() => {});
    }
  }

  // ---- Calls

  #find(instance: string): IntegrationConfig | undefined {
    return this.#current.integrations.find(c => c.id === instance);
  }

  #storageError(config: Pick<IntegrationConfig, 'id' | 'name' | 'package' | 'integration'>, error: unknown, manifest = this.integration(config)): StorageError {
    if (error instanceof StorageError) return error;
    const known = error instanceof ExtensionError ? error : new ExtensionError('unavailable', 'Extension failed');
    const reason: StorageReason = known.reason === 'cancelled' ? 'unavailable' : known.reason;
    return new StorageError(profileOf(config, manifest), reason, known.message, known.retryAfterMs, known.status);
  }

  /** Every failure arrives as a StorageError that names the service. */
  async call<M extends keyof HostRequests>(
    method: M, instance: string, params: Omit<HostRequests[M]['in'], 'instance'>, options: CallOptions = {},
  ): Promise<HostRequests[M]['out']> {
    const config = this.#find(instance);
    const process = config && this.#processes.get(config.package);
    if (!config) throw new StorageError({ id: instance, name: 'Storage' }, 'configuration', 'Unknown integration');
    try {
      const rejected = process?.instanceError(instance);
      if (rejected) throw rejected;
      if (!process) throw new ExtensionError('configuration', 'Extension is turned off or missing');
      return await process.call(method, { instance, ...params }, options);
    } catch (error) {
      options.signal?.throwIfAborted();
      throw this.#storageError(config, error);
    }
  }

  #subscribers(match: (manifest: IntegrationManifest) => number | undefined) {
    return this.#current.integrations.flatMap(config => {
      const manifest = config.enabled && this.#processes.has(config.package) ? this.integration(config) : undefined;
      const order = manifest && match(manifest);
      return order === undefined ? [] : [{ config, order }];
    }).sort((a, b) => a.order - b.order || (a.config.package < b.config.package ? -1 : a.config.package > b.config.package ? 1 : a.config.id < b.config.id ? -1 : 1));
  }
  hasHook(name: HookName) { return this.#subscribers(m => m.hooks?.some(h => h.name === name) ? 0 : undefined).length > 0; }

  /**
   * Run a hook through each subscriber in manifest order. `fold` checks an answer and returns
   * the next payload. A slow, failing or malformed hook is logged and skipped.
   */
  async hook<H extends HookName>(
    name: H, payload: HookPayloads[H]['in'], fold: (payload: HookPayloads[H]['in'], answer: unknown) => HookPayloads[H]['in'] | undefined, signal?: AbortSignal,
  ): Promise<HookPayloads[H]['in']> {
    for (const { config } of this.#subscribers(m => { const hook = m.hooks?.find(h => h.name === name); return hook && (hook.order ?? 500); })) {
      try {
        const answer = await this.call('hook.run', config.id, { hook: name, payload }, { timeoutMs: 1500, signal });
        if (answer != null) payload = fold(payload, answer) ?? payload;
      } catch {
        signal?.throwIfAborted();
        this.#log(config.package, 'warn', `${config.id}: ${name} hook was skipped.`);
      }
    }
    return payload;
  }

  /** Tell subscribers, without making the caller wait. */
  emit<E extends EventName>(event: E, payload: EventPayloads[E]) {
    for (const { config } of this.#subscribers(m => m.events?.includes(event) ? 0 : undefined))
      void this.call('event.emit', config.id, { event, payload }, { timeoutMs: 10_000 })
        .catch(() => this.#log(config.package, 'warn', `${config.id}: ${event} event failed.`));
  }

  // ---- Requests from an extension

  #log(id: string, level: LogLine['level'], message: string) {
    const lines = this.#logs.get(id) ?? [];
    this.#logs.set(id, lines);
    // Extensions shouldn't log credentials. Remove any that slip through.
    let clean = redactText(message).slice(0, 1000);
    for (const value of this.#secrets.get(id) ?? []) clean = clean.replaceAll(value, '[redacted]');
    lines.push({ time: this.#now(), level, message: clean });
    lines.splice(0, lines.length - LOG_LINES);
    this.#logger[level]({ source: this.manifest(id)?.name ?? id }, clean);
  }

  /** Every credential this package was given, including ones only tried or since replaced. */
  #remember(id: string, manifest: Manifest, config: InstanceConfig) {
    const known = this.#secrets.get(id) ?? new Set();
    this.#secrets.set(id, known);
    for (const field of manifest.integrations.find(i => i.id === config.integration)?.settings ?? []) {
      const value = field.type === 'secret' && config.settings[field.key];
      if (typeof value !== 'string' || value.length <= 3) continue;
      known.delete(value);
      known.add(value);
    }
    for (const value of known) { if (known.size <= 1000) break; known.delete(value); }
  }

  #handlers(id: string): Record<string, Handler> {
    // An extension may only touch state that belongs to its own instances.
    const own = (instance: unknown) => {
      const owner = typeof instance !== 'string' ? undefined
        : this.#find(instance)?.package ?? this.#joining.get(instance) ?? this.#trialState.get(instance)?.package;
      if (owner !== id) throw new ExtensionError('request', 'Unknown instance');
      return instance as string;
    };
    // A connection test gets state of its own, gone when the test ends.
    const trial = (instance: unknown) => this.#trialState.get(own(instance))?.values;
    const key = (value: unknown) => {
      if (typeof value !== 'string' || !value || value.length > 200) throw new ExtensionError('request', 'Invalid key');
      return value;
    };
    const handlers: Record<string, (params: Record<string, unknown>) => unknown> = {
      'state.get': p => {
        const values = trial(p.instance);
        if (values) return { value: JSON.parse(values.get(key(p.key)) ?? 'null') };
        const row = this.#db.get<{ value: string }>('SELECT value FROM extension_state WHERE instance_id=:i AND key=:k', { i: own(p.instance), k: key(p.key) });
        return { value: row ? JSON.parse(row.value) : null };
      },
      'state.set': p => {
        const instance = own(p.instance), name = key(p.key), value = JSON.stringify(p.value ?? null);
        if (value.length > MAX_VALUE) throw new ExtensionError('request', 'State value is too large');
        if ([...this.#secrets.get(id) ?? []].some(secret => value.includes(JSON.stringify(secret).slice(1, -1)))) throw new ExtensionError('request', 'State must not contain a credential');
        const values = trial(instance);
        if (values) {
          if (values.size >= MAX_KEYS && !values.has(name)) throw new ExtensionError('request', 'Too many state values');
          values.set(name, value);
          return null;
        }
        const { n } = this.#db.get<{ n: number }>('SELECT count(*) n FROM extension_state WHERE instance_id=:i AND key<>:k', { i: instance, k: name })!;
        if (n >= MAX_KEYS) throw new ExtensionError('request', 'Too many state values');
        this.#db.run(`INSERT INTO extension_state(instance_id,key,value,updated_at) VALUES(:i,:k,:v,:now)
          ON CONFLICT(instance_id,key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`, { i: instance, k: name, v: value, now: this.#now() });
        return null;
      },
      'state.delete': p => { trial(p.instance)?.delete(key(p.key)); this.#db.run('DELETE FROM extension_state WHERE instance_id=:i AND key=:k', { i: own(p.instance), k: key(p.key) }); return null; },
      'state.keys': p => ({ keys: trial(p.instance)?.keys().toArray() ?? this.#db.all<{ key: string }>('SELECT key FROM extension_state WHERE instance_id=:i ORDER BY key', { i: own(p.instance) }).map(r => r.key) }),
      log: p => this.#log(id, p.level === 'warn' || p.level === 'error' ? p.level : 'info', String(p.message)),
      'instance.busy': p => { if (Number.isFinite(p.until)) this.#busy.set(own(p.instance), {
        until: Math.min(Number(p.until), this.#now() + 3_600_000), slots: Number.isSafeInteger(p.slots) ? Number(p.slots) : Infinity }); },
      'instance.changed': p => this.#notifyChange(own(p.instance)),
      'instance.progress': p => { if (Number.isSafeInteger(p.count)) this.#progress.set(own(p.instance), Number(p.count)); },
    };
    return handlers as unknown as Record<string, Handler>;
  }
}
