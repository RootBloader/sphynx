import {
  ExtensionError,
  type AcquisitionStatus, type Context, type DiscoveredRelease, type DiscoveryQuery, type ExtensionDefinition, type Integration, type ReleaseFile, type StorageItem,
} from '#sdk';
import type { Manifest } from '../sdk/src/manifest.ts';

// Made-up services for tests. Nothing in Sphynx may depend on a real provider.
const base = { manifestVersion: 1, version: '1.0.0', description: 'Fixture', protocol: 2, entry: 'extension.mjs' } as const;

/** A library, and what adds releases to it. */
export const cloudManifest: Manifest = {
  ...base, id: 'cloud', name: 'Cloud',
  integrations: [
    {
      id: 'library', name: 'Cloud Library', service: 'Cloud', description: 'Fixture',
      storage: { kinds: ['video'], links: 'reusable', delivery: 'Direct link', clientIp: true },
      settings: [{ key: 'apiKey', type: 'secret', label: 'API key', required: true }],
    },
    {
      id: 'add', name: 'Add to Cloud', service: 'Cloud', description: 'Fixture',
      acquisition: { check: true, requests: 'allowImports', batch: 100, availabilityScope: 'cloud', destinations: ['library'], withLibrary: true },
      settings: [
        { key: 'apiKey', type: 'secret', label: 'Separate API key', inherit: true },
        { key: 'allowImports', type: 'toggle', label: 'Allow background imports', default: false },
      ],
    },
  ],
};

const address: NonNullable<Manifest['integrations'][number]['settings']> = [
  { key: 'endpoint', type: 'url', label: 'Address', required: true },
  { key: 'apiKey', type: 'secret', label: 'API key' },
];
const pace = (value: number) => ({ key: 'requestsPerMinute', type: 'number', label: 'Searches per minute', default: value, min: 1, max: 300 }) as const;

/** Sources that find releases by IMDb ID, by name or in an exact local list. */
export const finderManifest: Manifest = {
  ...base, id: 'finder', name: 'Finder',
  integrations: [
    { id: 'ids', name: 'By ID', description: 'Fixture', settings: [...address, pace(1)],
      discovery: { ids: ['imdb'], remote: true, requestsPerMinute: { default: 1, max: 300 } } },
    { id: 'names', name: 'By name', description: 'Fixture', settings: [...address, pace(30)],
      discovery: { titleSearch: true, remote: true, requestsPerMinute: { default: 30, max: 300 } } },
    { id: 'list', name: 'List', description: 'Fixture',
      discovery: { exact: true, revision: true, requestsPerMinute: { default: 3000, max: 3000 } } },
  ],
};

export type Search = (instance: string, query: DiscoveryQuery) => DiscoveredRelease[] | Promise<DiscoveredRelease[]>;

export const createFinder = (search: Search = () => []): ExtensionDefinition => {
  const discovery = { search: (ctx: Context, query: DiscoveryQuery) => search(ctx.instance, query) };
  const remote: Integration = {
    configure({ settings }) {
      if (!/^https:\/\/[a-z]/.test(String(settings.endpoint))) throw new ExtensionError('configuration', 'Invalid endpoint');
    },
    discovery,
  };
  return { integrations: { ids: remote, names: remote, list: { discovery: { ...discovery, revision: () => '1' } } } };
};

export interface CloudAccount { id: number; items: StorageItem[] }

export class FakeCloud {
  readonly accounts = new Map<string, CloudAccount>();
  /** Releases that can be added and played at once. */
  readonly ready = new Map<string, { name: string; size: number; files?: ReleaseFile[] }>();
  /** Every method that was called, in order. */
  readonly calls: string[] = [];
  /** Releases added to an account, in order. */
  readonly added: string[] = [];
  /** Runs before each answer, so a test can change what the service holds in between. */
  onCall?: (method: string) => void;
  /** What a background import reports. */
  transfer: AcquisitionStatus = { state: 'queued' };
  private links = 0;

  addAccount(apiKey: string, id: number): CloudAccount {
    const account: CloudAccount = { id, items: [] };
    this.accounts.set(apiKey, account);
    return account;
  }

  private account(ctx: Context, method: string) {
    this.calls.push(method);
    this.onCall?.(method);
    const account = this.accounts.get(String(ctx.settings.apiKey));
    if (!account) throw new ExtensionError('auth', 'Unknown API key');
    return account;
  }

  readonly definition = (): ExtensionDefinition => {
    const open = (ctx: Context, method: string) => this.account(ctx, method);
    const shared: Integration = {
      test: ctx => { open(ctx, 'test'); },
      describe: ctx => ({ id: String(open(ctx, 'describe').id) }),
    };
    return { integrations: {
      library: { ...shared, storage: {
        async *list(ctx) { yield structuredClone(open(ctx, 'list').items); },
        get: (ctx, { ref, contentId }) => structuredClone(open(ctx, 'get').items
          .find(item => ref !== undefined ? item.ref === ref : item.ready && item.contentId === contentId) ?? null),
        link: (ctx, { item, file }) => {
          if (!open(ctx, 'link').items.find(i => i.ref === item)?.files?.some(f => f.ref === file)) throw new ExtensionError('not_found', 'No such file');
          return { url: `https://cdn.cloud.test/${item}/${file}?sig=secret-signature-${++this.links}`, expiresInMs: 3_600_000 };
        },
      } },
      add: { ...shared, acquisition: {
        check: (ctx, ids) => {
          open(ctx, 'check');
          return ids.flatMap(releaseId => { const hit = this.ready.get(releaseId); return hit ? [{ releaseId, name: hit.name, files: hit.files }] : []; });
        },
        add: (ctx, { releaseId, mode }) => {
          open(ctx, 'add');
          if (mode === 'playback' ? !this.ready.has(releaseId) : ctx.settings.allowImports !== true) throw new ExtensionError('request', 'Not allowed');
          this.added.push(releaseId);
          return {};
        },
        status: ctx => { open(ctx, 'status'); return this.transfer; },
      } },
    } };
  };
}

export function cloudItem(id: number, contentId: string, files: [ref: number, path: string, size?: number][], ready = true): StorageItem {
  return {
    ref: String(id), kind: 'video', name: files[0]?.[1].split('/')[0] ?? `item ${id}`, contentId, ready,
    size: files.reduce((n, f) => n + (f[2] ?? 1_000_000), 0),
    createdAt: new Date(1_700_000_000_000 + id * 1000).toISOString(),
    files: ready ? files.map(([ref, path, size]) => ({ ref: String(ref), path, size: size ?? 1_000_000 })) : null,
  };
}
