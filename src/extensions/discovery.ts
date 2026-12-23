import type { DiscoveryQuery as WireQuery } from '../../sdk/src/protocol.ts';
import type { ContentSourceProvider, DiscoveryOptions, DiscoveryQuery } from '../contracts.ts';
import { pickReleases } from '../discovery/labels.ts';
import { integrationRevision } from '../management.ts';
import type { ExtensionHost } from './host.ts';
import type { ActiveIntegration } from './mirror.ts';
import { releases } from './validate.ts';

/**
 * Finders in the administrator's order, and which of them are backups. Something always has
 * to come first, so while the chosen source is off the first backup takes its place.
 */
export function finders<T extends Pick<ActiveIntegration, 'config' | 'manifest' | 'active'>>(all: readonly T[]): { finder: T; backup: boolean; watchlist: boolean }[] {
  const active = all.filter(i => i.active && i.manifest.discovery);
  const chosen = active.some(i => !i.config.backup);
  return active.map((finder, n) => {
    const backup = !!finder.config.backup && (chosen || n > 0);
    return { finder, backup, watchlist: backup && finder.config.watchlist !== false };
  });
}

/** A configured discovery source, ready for the registry that budgets and caches its searches. */
export interface DiscoverySource {
  provider: ContentSourceProvider;
  perMinute: number;
  remote: boolean;
  /** Asked only when the others found nothing to play. */
  backup?: boolean;
  /** A backup that background checks may ask about titles on a watchlist. */
  watchlist?: boolean;
  revision: string | (() => Promise<string>);
}

export function discoverySource(
  { config, manifest }: ActiveIntegration, host: ExtensionHost, resolveImdb: DiscoveryOptions['resolveImdb'],
): DiscoverySource {
  const { id } = config;
  const discovery = manifest.discovery!;
  const imdb = discovery.ids?.includes('imdb');

  async function search(q: DiscoveryQuery, query: WireQuery) {
    const answer = await host.call('discovery.search', id, { query }, { signal: q.signal });
    return pickReleases(releases(answer, discovery.namespace), q, id);
  }
  // Title searches feed a matcher that reads only names and IDs.
  const anything = (title: string, signal?: AbortSignal): DiscoveryQuery =>
    ({ connectionId: '', key: 'movie:1', title, year: null, priority: 'interactive', signal });

  const provider: ContentSourceProvider = {
    id, name: config.name, capabilities: ['movie', 'episode', ...(discovery.exact ? ['canonical-key'] : [])],
    async test(signal) { await host.call('instance.test', id, {}, { signal }); },
    async search(q) {
      const [type, , season, episode] = q.key.split(':');
      const imdbId = imdb ? await resolveImdb?.(q.key, q.signal) : undefined;
      // Without the ID this source uses there is nothing to ask.
      if (imdb && !imdbId) return [];
      const [s, e] = q.lookup ?? [Number(season), Number(episode)];
      return search(q, {
        mode: 'search', type: type === 'movie' ? 'movie' : 'episode', key: q.key, title: q.title, year: q.year,
        ...(type === 'episode' && { season: s, episode: e, ...(q.episodeName && { episodeName: q.episodeName }) }),
        ...(q.specials && { special: true }), ...(q.text && { text: q.text }), ...(imdbId && { imdbId }),
        limit: q.specials ? 1000 : 100,
      });
    },
    ...(discovery.titleSearch && {
      titleSearch: (term: string, limit: number, signal?: AbortSignal) =>
        search(anything(term, signal), { mode: 'title', type: 'movie', key: 'movie:1', title: term, year: null, limit }),
    }),
  };
  const revision = integrationRevision(config) + (discovery.namespace ? ':' + discovery.namespace : '');
  const { default: usual = 60, max = 3000 } = discovery.requestsPerMinute ?? {};
  const chosen = config.settings.requestsPerMinute;
  return {
    provider, remote: !!discovery.remote,
    perMinute: Math.max(1, Math.min(max, typeof chosen === 'number' ? Math.trunc(chosen) : usual)),
    // A local file can change without its settings changing.
    revision: discovery.revision ? async () => {
      const answer = await host.call('discovery.revision', id, {}, { timeoutMs: 3000 }).catch(() => undefined);
      return revision + ':' + String(answer?.revision ?? '').slice(0, 500);
    } : revision,
  };
}
