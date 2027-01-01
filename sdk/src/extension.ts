import { format } from 'node:util';
import { ExtensionError, explain } from './errors.ts';
import { Budgets, type Budget, type Limit } from './limiter.ts';
import {
  PAGE_BYTES, PAGE_ITEMS, PROTOCOL,
  type AccountInfo, type AcquisitionStatus, type ActionResult, type AvailableRelease, type DiscoveredRelease,
  type DiscoveryQuery, type EventName, type EventPayloads, type HookName, type HookPayloads, type HostRequests,
  type Priority, type Receipt, type Settings, type StorageGetParams, type StorageItem, type StorageLink, type StorageLinkParams,
} from './protocol.ts';
import { lineSplitter, RpcPeer, type Handler, type Transport } from './rpc.ts';

/** Small persistent values, kept by Sphynx for this instance only. Never store a credential here. */
export interface InstanceState {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

/** One configured instance and the request being handled. */
export interface Context {
  readonly instance: string;
  /** Values from the manifest's settings form, with defaults applied. */
  readonly settings: Settings;
  /** Pass this signal to each request. It fires when Sphynx has no more use for the answer, so a search needs no time limit of its own. */
  readonly signal: AbortSignal;
  readonly priority: Priority;
  readonly state: InstanceState;
  /** Goes to the server log. Never include a credential or a private address. */
  log(level: 'info' | 'warn' | 'error', message: string): void;
  /**
   * Call this before each request to the service. Background work waits here for room. A
   * viewer's request goes out at once, even past the limit, but still counts. Throws `busy`
   * if nothing may be sent now, so let that error through. Does nothing without a `limit`.
   */
  slot(): Promise<void>;
  /** The requests this service allows, for code that has to wait or pause in its own way. */
  readonly budget: Budget | undefined;
  /** Ask Sphynx to hold background work until this time (Unix ms). A `limit` does this by itself. */
  busy(until: number): void;
  /** Report how many folders or pages a listing has visited. */
  progress(count: number): void;
  /**
   * Ask for a check of this library within seconds, for services that can report changes.
   * Also works between requests: keep the context from `configure`.
   */
  changed(): void;
  /** Listings only. Don't reuse anything remembered from an earlier one. */
  readonly full: boolean;
}

type Maybe<T> = T | Promise<T>;

export interface Integration {
  /**
   * What the service allows. With this, call `ctx.slot()` before each request. Without it, every
   * discovery search counts as one request and other integrations have no limit. Set it to
   * false for a source that reaches no service, such as a local file.
   */
  limit?: false | ((ctx: Pick<Context, 'instance' | 'settings'>) => Limit);
  /** Check settings before they are saved. Throw `configuration` or `auth` to reject them. */
  configure?(ctx: Context): Maybe<void>;
  /** Drop anything held in memory for an instance that was changed, disabled or removed. */
  dispose?(instance: string): Maybe<void>;
  /** Prove the service works, end to end. Runs before settings are saved and from “Test”. */
  test?(ctx: Context): Maybe<void>;
  describe?(ctx: Context): Maybe<AccountInfo>;
  diagnostics?(ctx: Context): Maybe<Record<string, unknown>>;
  actions?: Record<string, (ctx: Context) => Maybe<ActionResult>>;
  storage?: {
    /**
     * Yield every item, one at a time or in batches. Yield `{ skipped: kind }` for a kind the
     * service can't list right now. Throw if the listing is incomplete: Sphynx keeps the last
     * good copy and removes nothing.
     */
    list(ctx: Context): AsyncIterable<StorageItem | StorageItem[] | { skipped: string }>;
    /**
     * A short value that changes whenever the library does, read with one cheap request.
     * Needs `revision` in the manifest. Sphynx still lists everything a few times a day.
     */
    revision?(ctx: Context): Maybe<string>;
    /** Look up one item without listing everything. Needed only with `acquisition.destinations`. */
    get?(ctx: Context, item: Omit<StorageGetParams, 'instance'>): Maybe<StorageItem | null>;
    /** Issue a direct HTTPS address for the player. */
    link(ctx: Context, file: Omit<StorageLinkParams, 'instance'>): Maybe<StorageLink>;
  };
  discovery?: {
    search(ctx: Context, query: DiscoveryQuery): Maybe<DiscoveredRelease[]>;
    revision?(ctx: Context): Maybe<string>;
  };
  acquisition?: {
    /** Which of these can be added and played at once? Leave out the rest. */
    check?(ctx: Context, releaseIds: string[]): Maybe<AvailableRelease[]>;
    /** Playback needs an immediate result. Only an explicit import may start a slow transfer. */
    add(ctx: Context, release: { releaseId: string; name?: string; mode: 'playback' | 'import' }): Maybe<Receipt>;
    /** Cancel a background request. Resolve only after the service accepts cancellation. */
    cancel?(ctx: Context, release: { releaseId: string; receipt: Receipt }): Maybe<void>;
    status?(ctx: Context, release: { releaseId: string; receipt: Receipt }): Maybe<AcquisitionStatus>;
  };
  hooks?: { [H in HookName]?: (ctx: Context, payload: HookPayloads[H]['in']) => Maybe<HookPayloads[H]['out']> };
  events?: { [E in EventName]?: (ctx: Context, payload: EventPayloads[E]) => Maybe<void> };
  tasks?: Record<string, (ctx: Context) => Maybe<void>>;
}

export interface ExtensionDefinition {
  /** Keys match the integration IDs in manifest.json. */
  integrations: Record<string, Integration>;
  start?(): Maybe<void>;
  /** Finish within a few seconds. Sphynx then ends the process. */
  stop?(): Maybe<void>;
}

interface Instance { id: string; integration: Integration; settings: Settings; budget?: Budget; leave?: () => void }
interface Listing { iterator: AsyncIterator<StorageItem | StorageItem[] | { skipped: string }>; abort: AbortController; rest: StorageItem[]; timer?: NodeJS.Timeout; instance: string }

/** Serve a definition over any transport. Most extensions call `defineExtension` instead. */
export function serveExtension(definition: ExtensionDefinition, transport: Transport, onShutdown: () => void = () => {}, now: () => number = Date.now): RpcPeer {
  const instances = new Map<string, Instance>();
  const listings = new Map<string, Listing>();
  const budgets = new Budgets(now);
  let cursors = 0;

  const find = (id: string) => {
    const found = instances.get(id);
    if (!found) throw new ExtensionError('configuration', 'Unknown instance');
    return found;
  };
  const context = (entry: Instance, signal: AbortSignal, priority: Priority = 'interactive', full = false, slot?: () => Promise<void>): Context => {
    const instance = entry.id;
    return {
      instance, settings: entry.settings, signal, priority, full, budget: entry.budget,
      slot: slot ?? (async () => { await entry.budget?.take(priority, { signal }); }),
      state: {
        async get<T>(key: string) { return (await peer.call<{ value: T | null }>('state.get', { instance, key }, { signal })).value ?? undefined; },
        async set(key, value) { await peer.call('state.set', { instance, key, value }, { signal }); },
        async delete(key) { await peer.call('state.delete', { instance, key }, { signal }); },
        async keys() { return (await peer.call<{ keys: string[] }>('state.keys', { instance }, { signal })).keys; },
      },
      log: (level, message) => peer.notify('log', { level, message: String(message).slice(0, 1000) }),
      busy: until => peer.notify('instance.busy', { instance, until }),
      progress: count => peer.notify('instance.progress', { instance, count }),
      changed: () => { if (instances.get(instance) === entry) peer.notify('instance.changed', { instance }); },
    };
  };
  const need = <T>(value: T | undefined, what: string): T => {
    if (value === undefined) throw new ExtensionError('configuration', `${what} is not implemented`);
    return value;
  };

  /** Searches are always limited, so a source that never thought about it can't flood its service. */
  function join(entry: Instance) {
    const { limit, discovery } = entry.integration, { id: instance, settings } = entry;
    if (limit === false || (!limit && !discovery)) return;
    const { key, perMinute = settings.requestsPerMinute as number | undefined, reserve } = limit?.({ instance, settings }) ?? {};
    entry.budget = budgets.get(instance, key);
    entry.leave = entry.budget.join({ perMinute, reserve }, (until, slots) => peer.notify('instance.busy', { instance, until, slots }));
  }
  /** Without a `limit` of its own, a source is counted here. */
  const count = async ({ integration }: Instance, ctx: Context) => { if (!integration.limit && integration.discovery) await ctx.slot(); };

  async function closeListing(cursor: string) {
    const listing = listings.get(cursor);
    if (!listing) return;
    listings.delete(cursor);
    clearTimeout(listing.timer);
    listing.abort.abort(new ExtensionError('cancelled'));
    await listing.iterator.return?.().catch(() => {});
  }
  async function closeInstance(id: string) {
    for (const [cursor, listing] of [...listings]) if (listing.instance === id) await closeListing(cursor);
    const old = instances.get(id);
    instances.delete(id);
    old?.leave?.();
    await old?.integration.dispose?.(id);
  }

  /** Split an async listing into bounded pages. The generator pauses between requests. */
  async function page({ instance, cursor, priority, full }: HostRequests['storage.list']['in'], signal: AbortSignal): Promise<HostRequests['storage.list']['out']> {
    const entry = find(instance);
    let id = cursor;
    let listing = id ? listings.get(id) : undefined;
    if (id && !listing) throw new ExtensionError('request', 'Listing expired');
    if (!listing) {
      const abort = new AbortController();
      const ctx = context(entry, abort.signal, priority, full);
      id = String(++cursors);
      listing = { abort, rest: [], instance, iterator: need(entry.integration.storage, 'Storage').list(ctx)[Symbol.asyncIterator]() };
      listings.set(id, listing);
    }
    clearTimeout(listing.timer);
    const current = listing;
    const cancel = () => void closeListing(id!);
    signal.addEventListener('abort', cancel, { once: true });
    const items: StorageItem[] = [];
    const skipped: string[] = [];
    let bytes = 0;
    try {
      for (;;) {
        while (current.rest.length && items.length < PAGE_ITEMS && bytes < PAGE_BYTES) {
          const item = current.rest.shift()!;
          bytes += JSON.stringify(item).length;
          items.push(item);
        }
        if (current.rest.length) break;
        const next = await current.iterator.next();
        signal.throwIfAborted();
        if (next.done) {
          listings.delete(id!);
          return { items, ...(skipped.length && { skipped }) };
        }
        const value = next.value;
        if (Array.isArray(value)) current.rest = [...value];
        else if ('skipped' in value) skipped.push(value.skipped);
        else current.rest = [value];
      }
      current.timer = setTimeout(cancel, 5 * 60_000);
      current.timer.unref();
      return { items, cursor: id!, ...(skipped.length && { skipped }) };
    } catch (error) {
      await closeListing(id!);
      throw error;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }

  const handlers: { [M in keyof HostRequests]: (params: HostRequests[M]['in'], signal: AbortSignal) => Maybe<HostRequests[M]['out']> } = {
    async initialize({ protocol }) {
      if (protocol !== PROTOCOL) throw new ExtensionError('configuration', 'Unsupported protocol');
      await definition.start?.();
      return { protocol: PROTOCOL, limits: true };
    },
    async 'instance.configure'({ instance, integration, settings }, signal) {
      const implementation = Object.hasOwn(definition.integrations, integration) ? definition.integrations[integration] : undefined;
      const next: Instance = { id: instance, integration: need(implementation, 'Integration'), settings: Object.freeze({ ...settings }) };
      await closeInstance(instance);
      join(next);
      try { await next.integration.configure?.(context(next, signal)); } catch (error) { next.leave?.(); throw error; }
      instances.set(instance, next);
      return null;
    },
    async 'instance.remove'({ instance }) { await closeInstance(instance); return null; },
    async 'instance.test'({ instance }, signal) {
      const i = find(instance), ctx = context(i, signal);
      await count(i, ctx);
      await i.integration.test?.(ctx);
      return null;
    },
    async 'instance.describe'({ instance }, signal) { const i = find(instance); return await i.integration.describe?.(context(i, signal)) ?? {}; },
    async 'instance.diagnostics'({ instance }, signal) { const i = find(instance); return await i.integration.diagnostics?.(context(i, signal)) ?? {}; },
    'instance.action'({ instance, action }, signal) {
      const i = find(instance);
      const actions = i.integration.actions ?? {};
      return need(Object.hasOwn(actions, action) ? actions[action] : undefined, 'Action')(context(i, signal));
    },
    'storage.list': page,
    async 'storage.revision'({ instance }, signal) {
      const i = find(instance);
      return { revision: await i.integration.storage?.revision?.(context(i, signal, 'background')) ?? '' };
    },
    async 'storage.close'({ cursor }) { await closeListing(cursor); return null; },
    'storage.get'({ instance, ...item }, signal) { const i = find(instance); return need(i.integration.storage?.get, 'Lookup').call(i.integration.storage, context(i, signal), item); },
    'storage.link'({ instance, ...file }, signal) { const i = find(instance); return need(i.integration.storage, 'Storage').link(context(i, signal), file); },
    async 'discovery.search'({ instance, query, priority = 'interactive', followUp }, signal) {
      const i = find(instance);
      let waitedMs = 0;
      const search = async (slot?: () => Promise<void>) => {
        const ctx = context(i, signal, priority, false, slot && (async () => {
          const asked = performance.now();
          try { await slot(); } finally { waitedMs += performance.now() - asked; }
        }));
        await count(i, ctx);
        // The budget has to recognize a request to slow down.
        try { return await need(i.integration.discovery, 'Discovery').search(ctx, query); } catch (error) { throw explain(error); }
      };
      const releases = await (i.budget ? i.budget.search(priority, { signal, started: followUp }, search) : search());
      return { releases, waitedMs: Math.round(waitedMs) };
    },
    async 'discovery.revision'({ instance }, signal) {
      const i = find(instance);
      return { revision: await i.integration.discovery?.revision?.(context(i, signal)) ?? '' };
    },
    async 'acquisition.check'({ instance, releaseIds, priority }, signal) {
      const i = find(instance);
      return { available: await i.integration.acquisition?.check?.(context(i, signal, priority), releaseIds) ?? [] };
    },
    'acquisition.add'({ instance, ...release }, signal) { const i = find(instance); return need(i.integration.acquisition, 'Acquisition').add(context(i, signal), release); },
    async 'acquisition.status'({ instance, ...release }, signal) {
      const i = find(instance);
      return await i.integration.acquisition?.status?.(context(i, signal, 'background'), release) ?? { state: 'preparing' };
    },
    async 'acquisition.cancel'({ instance, ...release }, signal) {
      const entry = find(instance);
      const acquisition = entry.integration.acquisition;
      await need(acquisition?.cancel, 'Cancellation').call(acquisition, context(entry, signal), release);
      return null;
    },
    async 'hook.run'({ instance, hook, payload }, signal) {
      const i = find(instance);
      const run = i.integration.hooks?.[hook as HookName] as ((ctx: Context, payload: unknown) => unknown) | undefined;
      return await run?.(context(i, signal), payload) ?? null;
    },
    async 'event.emit'({ instance, event, payload }, signal) {
      const i = find(instance);
      const run = i.integration.events?.[event as EventName] as ((ctx: Context, payload: unknown) => unknown) | undefined;
      await run?.(context(i, signal, 'background'), payload);
      return null;
    },
    async 'task.run'({ instance, task }, signal) {
      const i = find(instance);
      const tasks = i.integration.tasks ?? {};
      await need(Object.hasOwn(tasks, task) ? tasks[task] : undefined, 'Task')(context(i, signal, 'background'));
      return null;
    },
    async shutdown() {
      for (const id of [...instances.keys()]) await closeInstance(id);
      await definition.stop?.();
      setImmediate(onShutdown);
      return null;
    },
  };
  const peer = new RpcPeer(transport, handlers as unknown as Record<string, Handler>);
  return peer;
}

/** Entry point of `extension.mjs`. */
export function defineExtension(definition: ExtensionDefinition): ExtensionDefinition {
  // Set by Sphynx when it starts this process. Importing the module in a test does nothing.
  if (process.env.SPHYNX_EXTENSION !== '1') return definition;
  const { stdin, stdout, stderr } = process;
  const write = stdout.write.bind(stdout);
  // Output belongs to the protocol. Send stray console output to the log instead.
  for (const level of ['log', 'info', 'debug', 'warn', 'error'] as const)
    console[level] = (...args: unknown[]) => { stderr.write(format(...args) + '\n'); };
  let listener: (line: string) => void = () => {};
  const split = lineSplitter(line => listener(line), () => process.exit(1));
  stdin.on('data', split);
  // Sphynx is gone. Never outlive it.
  stdin.on('end', () => process.exit(0));
  stdout.on('error', () => process.exit(0));
  serveExtension(definition, {
    send: line => write(line + '\n'),
    onLine: next => { listener = next; },
    drain: () => new Promise(resolve => stdout.once('drain', () => resolve())),
  }, () => process.exit(0));
  return definition;
}
