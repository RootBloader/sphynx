import { ExtensionError } from '../../sdk/src/errors.ts';
import { ANSWER_MS, Budget, SEARCH_WAIT_MS } from '../../sdk/src/limiter.ts';
import type { DiscoveryQuery as WireQuery } from '../../sdk/src/protocol.ts';
import type { ContentSourceProvider, DiscoveryOptions, DiscoveryQuery } from '../contracts.ts';
import { pickReleases } from '../discovery/labels.ts';
import { integrationRevision } from '../management.ts';
import type { ExtensionHost } from './host.ts';
import type { ActiveIntegration } from './mirror.ts';
import { releases } from './validate.ts';

/** The search ends first, by its signal. This only catches a call without one. */
const CALL_MS = SEARCH_WAIT_MS + ANSWER_MS + 5000;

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

/** A configured discovery source, ready for the registry that caches its searches. */
export interface DiscoverySource {
  provider: ContentSourceProvider;
  /** How many background requests fit now. Extensions keep their own limits and report this. */
  slots: () => number;
  /** Asked only when the others found nothing to play. */
  backup?: boolean;
  /** A backup that background checks may ask about titles on a watchlist. */
  watchlist?: boolean;
  revision: string | (() => Promise<string>);
}

export function discoverySource(
  { config, manifest }: ActiveIntegration, host: ExtensionHost, resolveImdb: DiscoveryOptions['resolveImdb'], now: () => number = Date.now,
): DiscoverySource {
  const { id } = config;
  const discovery = manifest.discovery!;
  const imdb = discovery.ids?.includes('imdb');

  // Packages built before the SDK had limits send whatever they're asked to, so count for them here.
  const chosen = config.settings.requestsPerMinute ?? manifest.settings?.find(f => f.key === 'requestsPerMinute')?.default;
  const older = new Budget(now);
  older.join({ perMinute: typeof chosen === 'number' ? chosen : undefined });

  async function search(q: DiscoveryQuery, query: WireQuery) {
    const { priority, followUp, signal } = q;
    const send = async () => {
      const answer = await host.call('discovery.search', id, { query, priority, ...(followUp && { followUp }) }, { signal, timeoutMs: CALL_MS });
      if (Number.isFinite(answer?.waitedMs)) q.onWaited?.(answer.waitedMs!);
      return pickReleases(releases(answer, discovery.namespace), q, id);
    };
    return host.limitsItself(id) ? send() : older.search(priority, { signal, started: followUp }, async slot => {
      const asked = performance.now();
      await slot();
      q.onWaited?.(performance.now() - asked);
      return send();
    });
  }
  // Title searches feed a matcher that reads only names and IDs. They always follow another search.
  const anything = (title: string, priority: DiscoveryQuery['priority'], signal?: AbortSignal): DiscoveryQuery =>
    ({ connectionId: '', key: 'movie:1', title, year: null, priority, followUp: true, signal });

  const provider: ContentSourceProvider = {
    id, name: config.name, capabilities: ['movie', 'episode', ...(discovery.exact ? ['canonical-key'] : [])],
    async test(signal) {
      if (!host.limitsItself(id)) await older.take('interactive', { signal });
      await host.call('instance.test', id, {}, { signal });
    },
    async search(q) {
      const [type, , season, episode] = q.key.split(':');
      const imdbId = imdb ? await resolveImdb?.(q.key, q.signal).catch(() => {
        q.signal?.throwIfAborted();
        // TMDB didn't answer, so this source was never asked. That says nothing about it.
        throw new ExtensionError('busy', 'The IMDb ID could not be looked up');
      }) : undefined;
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
      titleSearch: (term: string, limit: number, priority: DiscoveryQuery['priority'], signal?: AbortSignal) =>
        search(anything(term, priority, signal), { mode: 'title', type: 'movie', key: 'movie:1', title: term, year: null, limit }),
    }),
  };
  const revision = integrationRevision(config) + (discovery.namespace ? ':' + discovery.namespace : '');
  let known = '';
  return {
    provider, slots: () => host.limitsItself(id) ? host.backgroundSlots(id) : older.backgroundSlots(),
    // A local file can change without its settings changing.
    revision: discovery.revision ? async () => {
      const answer = await host.call('discovery.revision', id, {}, { timeoutMs: 3000 }).catch(() => undefined);
      // Without an answer nothing is known to have changed, so what was found before still counts.
      if (answer) known = String(answer.revision ?? '').slice(0, 500);
      return revision + ':' + known;
    } : revision,
  };
}
