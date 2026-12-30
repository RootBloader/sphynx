import { serveExtension, type ExtensionDefinition } from './extension.ts';
import { PROTOCOL, type HostRequests, type Settings } from './protocol.ts';
import { memoryTransports, RpcPeer, type CallOptions } from './rpc.ts';

/**
 * Drive an extension in memory through the real protocol, without Sphynx or a child process.
 * Pass `now` to move the clock its request limits use.
 */
export async function connectExtension(definition: ExtensionDefinition, { now }: { now?: () => number } = {}) {
  const [host, extension] = memoryTransports();
  const state = new Map<string, unknown>();
  const notices: { method: string; params: unknown }[] = [];
  const note = (method: string) => (params: never) => { notices.push({ method, params }); };
  serveExtension(definition, extension, undefined, now);
  const peer = new RpcPeer(host, {
    'state.get': (({ instance, key }: { instance: string; key: string }) => ({ value: state.get(instance + '/' + key) ?? null })) as never,
    'state.set': (({ instance, key, value }: { instance: string; key: string; value: unknown }) => { state.set(instance + '/' + key, value); return null; }) as never,
    'state.delete': (({ instance, key }: { instance: string; key: string }) => { state.delete(instance + '/' + key); return null; }) as never,
    'state.keys': (({ instance }: { instance: string }) => ({ keys: [...state.keys()].filter(k => k.startsWith(instance + '/')).map(k => k.slice(instance.length + 1)) })) as never,
    log: note('log'), 'instance.busy': note('instance.busy'), 'instance.progress': note('instance.progress'), 'instance.changed': note('instance.changed'),
  });
  const call = <M extends keyof HostRequests>(method: M, params: HostRequests[M]['in'], options?: CallOptions) =>
    peer.call<HostRequests[M]['out']>(method, params, options);
  await call('initialize', { protocol: PROTOCOL, server: 'test', extension: { id: 'test', version: '0.0.0' } });
  return {
    call, notices, state,
    configure: (instance: string, integration: string, settings: Settings) => call('instance.configure', { instance, integration, settings }),
    /** Read every page of a listing. */
    async list(instance: string, priority: 'interactive' | 'background' = 'interactive') {
      const items = [], skipped: string[] = [];
      for (let cursor: string | undefined; ;) {
        const page = await call('storage.list', { instance, priority, ...(cursor && { cursor }) });
        items.push(...page.items);
        skipped.push(...page.skipped ?? []);
        if (!(cursor = page.cursor)) return { items, skipped };
      }
    },
    close: () => call('shutdown', {}),
  };
}
