import { schedule, type Schedule } from '../config/schedule.ts';
import { activity } from '../admin/events.ts';
import { StorageError } from '../providers/errors.ts';
import { createHash } from 'node:crypto';
import type {
  Candidate,
  ProviderResult,
  ContentSourceProvider,
  DiscoveryEngine,
  DiscoveryOptions,
  InspectPacks,
  DiscoveryQuery,
} from '../contracts.ts';
import { alternateSearch, canonicalTitle, datedLabel, endsInYear, specialSearch } from './identity.ts';
import { Coalescer, TtlCache, waitFor } from '../utils/coalesce.ts';
import { ANSWER_MS, SEARCH_WAIT_MS } from '../../sdk/src/limiter.ts';
import { libraryProvider } from './providers.ts';
import { coordinates, fileNumber } from '../catalog/episodeOrder.ts';
import { packFiles } from './packFiles.ts';
import { match, merge, numberedReleases, packReleaseId, seriesNames, withoutPrefix } from './match.ts';

interface Entry {
  provider: ContentSourceProvider;
  /** How many background requests fit now. The extension keeps the limit itself. */
  slots: () => number;
  ttlMs: number;
  revision: string | (() => Promise<string>);
  backup: boolean;
  watchlist: boolean;
  failures: number;
  retryAt: number;
  backgroundRetryAt: number;
  /** Background searches in progress. */
  scanning: number;
  lastSuccess: number | null;
}

/** How long sources may take, in milliseconds. */
export interface Waits {
  /** How long a person waits for a slow source while another one can be asked or has found something. */
  soon: number;
  /** How long they wait when there is nothing else. Checking what was found has to fit in the same request. */
  last: number;
  /** How long a source gets to answer. What comes after the person stopped waiting is saved for their next try. */
  answer: number;
}
const WAITS: Waits = { soon: 6500, last: 12_000, answer: ANSWER_MS };

interface Patience {
  /** Fires when it's time to go on without the sources that haven't answered. */
  over: AbortSignal;
  /** The same for a search someone already waited for. It holds nobody up once there is something to play. */
  overdue: AbortSignal;
  found(): void;
  done(): void;
}

/** An answer nobody waited for counts as fresh this long, so trying again doesn't repeat the search. */
const lateAnswerMs = 60_000;

type RegistryOptions = DiscoveryOptions & { timing?: Schedule; waits?: Waits };

/** Our own limit held the request back, which says nothing about the provider. */
const unsent = (error: unknown) => (error as { reason?: unknown } | undefined)?.reason === 'busy';

/** What the log and the dashboard say about a failed search. Never the message itself. */
function problem(error: unknown, late: boolean): string {
  const { status, reason, message } = error as { status?: number; reason?: string; message?: string };
  return reason === 'auth' ? 'login refused' : status ? 'HTTP ' + status
    : late || /\btimed out\b/i.test(message ?? '') ? 'timed out'
    : reason === 'invalid_response' ? 'unexpected response' : 'couldn’t be reached';
}

/** A backup's answer this recent still counts as fresh for an alert, so it isn't asked twice in a row. */
const recentAnswerMs = 10 * 60_000;

export class Registry implements DiscoveryEngine {
  private readonly positiveLifetimeMs: number;
  private readonly entries = new Map<string, Entry>();
  private readonly db: DiscoveryOptions['db'];
  private readonly now: () => number;
  private readonly inflight = new Coalescer<string, Candidate[]>();

  private readonly listings = new Coalescer<string, Map<string,ProviderResult[]>>();
  private readonly dated: TtlCache<string, Map<string,ProviderResult[]>>;
  private readonly waits: Waits;
  private readonly closing = new AbortController();
  /** Searches still running although someone stopped waiting, and the pause each one caused, if any. */
  private readonly late = new Map<string, number>();
  private readonly lateAnswers: TtlCache<string, true>;

  constructor(options: RegistryOptions) {
    this.waits = options.waits ?? WAITS;
    this.positiveLifetimeMs = schedule(options.timing).availabilityMinutes * 60_000;
    this.db = options.db;
    this.now = options.now ?? Date.now;
    this.dated = new TtlCache(16, this.now);
    this.lateAnswers = new TtlCache(256, this.now);
  }

  /** Stop searches nobody is waiting for. */
  close() { this.closing.abort(new Error('Closed')); }

  /** After a failure, leave the source alone for a second, then twice as long each time up to a minute. */
  private holdOff(e: Entry, penalty = 0, counted = false) {
    if (!counted) e.failures++;
    e.retryAt = Math.max(e.retryAt, this.now() + Math.max(penalty, Math.min(60_000, 1000 * 2 ** Math.min(6, Math.max(0, e.failures - 1)))));
  }

  /** How long a person waits for sources that are slow. */
  private patience(): Patience {
    const over = new AbortController(), overdue = new AbortController();
    const { soon, last } = this.waits, spare = this.backups() > 0;
    const stop = () => { over.abort(); overdue.abort(); };
    let found = false, late = false;
    const timers = [setTimeout(() => { late = true; if (spare || found) stop(); }, soon), setTimeout(stop, last)];
    return {
      over: over.signal, overdue: overdue.signal,
      found() { found = true; overdue.abort(); if (late) stop(); },
      done() { timers.forEach(clearTimeout); },
    };
  }

  register(provider: ContentSourceProvider, ttlMs: number, { revision = '1', slots = () => Infinity, backup = false, watchlist = false }:
    Partial<Pick<Entry, 'revision' | 'slots' | 'backup' | 'watchlist'>> = {}) {
    if (
      !/^[a-z0-9_-]{1,50}$/.test(provider.id) ||
      this.entries.has(provider.id) ||
      !Number.isSafeInteger(ttlMs) ||
      ttlMs < 0
    )
      throw Error('Invalid or duplicate discovery provider');
    this.entries.set(provider.id, {
      provider,
      slots,
      ttlMs,
      revision,
      backup,
      watchlist: backup && watchlist,
      failures: 0,
      retryAt: 0,
      backgroundRetryAt: 0,
      scanning: 0,
      lastSuccess: null,
    });
    return this;
  }

  backgroundSlots(): number {
    const active = [...this.entries.values()].filter(e => e.provider.id !== 'library' && !e.backup);
    if (!active.length) return Infinity;
    return Math.max(0, ...active.map(e => Math.max(e.retryAt, e.backgroundRetryAt) > this.now() ? 0 : e.slots()));
  }

  /** Every source used in the background asked for a pause, which is not the same as our own pacing. */
  backgroundPaused(): boolean {
    const active = [...this.entries.values()].filter(e => e.provider.id !== 'library' && !e.backup);
    return !!active.length && active.every(e => Math.max(e.retryAt, e.backgroundRetryAt) > this.now());
  }

  /** Every source used in the background has answered since then and isn't pausing or out of requests. */
  answeredSince(at: number): boolean {
    return [...this.entries.values()].filter(e => e.provider.id !== 'library' && !e.backup).every(e =>
      (e.lastSuccess ?? 0) > at && e.backgroundRetryAt <= this.now() && e.slots() > 0);
  }

  backups() { return [...this.entries.values()].filter(e => e.backup).length; }

  watchlistBackups() { return [...this.entries.values()].filter(e => e.watchlist).length; }

  /** A backup replaces this when it answers, so what is left was found earlier and not asked about since. */
  backupFound(account: string, key: string) {
    return [...this.entries.values()].some(e => e.backup && !!this.db.get(
      `SELECT 1 FROM discovery_evidence WHERE connection_id=:account AND media_key=:key AND provider=:id AND available_until>:now LIMIT 1`,
      { account, key, id: e.provider.id, now: this.now() }));
  }

  watchlistBackupReady(turn: number) {
    const e = [...this.entries.values()].filter(e => e.watchlist)[turn - 1];
    return !!e && Math.max(e.retryAt, e.backgroundRetryAt) <= this.now() && e.slots() > 0;
  }

  retryAfterSeconds() {
    const now = this.now();
    const remaining = [...this.entries.values()].filter(e => e.provider.id !== 'library' && e.retryAt > now)
      .map(e => e.retryAt - now);
    return remaining.length ? Math.ceil(Math.min(...remaining) / 1000) : undefined;
  }

  health() {
    return [...this.entries.values()].map((e) => ({
      id: e.provider.id,
      capabilities: e.provider.capabilities,
      failures: e.failures,
      retryAt: e.retryAt,
      lastSuccess: e.lastSuccess,
      // The service asked for a pause. Reaching the administrator's own limit is only pacing.
      paused: e.backgroundRetryAt > this.now(),
      // A backup that never searches in the background has nothing to pace.
      pacing: (!e.backup || e.watchlist) && e.slots() === 0,
    }));
  }

  private record(
    entry: Entry,
    started: number,
    failed: boolean,
    found = 0,
    matched = 0,
    test = false,
    reason = 'request failed',
  ) {
    const now = this.now();
    this.db.run(
      `INSERT INTO provider_metrics(id,last_run,last_success,latency,discovered,matched,errors,failed)
      VALUES(:id,:run,:success,:latency,:found,:matched,:failed,:failed)
      ON CONFLICT(id) DO UPDATE SET last_run=COALESCE(:run,last_run),last_success=COALESCE(:success,last_success),
      latency=:latency,discovered=discovered+:found,matched=matched+:matched,errors=errors+:failed,failed=:failed`,
      {
        id: entry.provider.id,
        run: test ? null : now,
        success: failed ? null : now,
        latency: Math.max(0, now - started),
        found,
        matched,
        failed,
      },
    );
    if (failed) activity(this.db, 'Discovery', `${entry.provider.name ?? entry.provider.id}: ${reason}`, true);
  }

  async test(id: string) {
    const e = this.entries.get(id);
    if (!e) throw Error('Disabled');
    const signal = AbortSignal.timeout(this.waits.answer);
    const start = this.now();
    try {
      if (e.provider.test) await e.provider.test(signal);
      else
        await e.provider.search({
          connectionId: '',
          key: 'movie:1',
          title: 'Sintel',
          year: 2010,
          priority: 'interactive',
          signal,
        });
      e.lastSuccess = this.now();
      this.record(e, start, false, 0, 0, true);
    } catch {
      this.record(e, start, true, 0, 0, true);
      throw Error('Provider unavailable');
    }
  }

  // Date-named releases are found by title. Share one bounded listing
  // between the pool probe and individual episode checks.
  private byDate(e: Entry, account: string, title: string, priority: DiscoveryQuery['priority'],
                 signal: AbortSignal, refresh = false) {
    return this.byTitle(e, [account,title], title, priority, signal, refresh, rows => {
      const groups = new Map<string,ProviderResult[]>();
      const expected = canonicalTitle(title);
      for (const row of rows) {
        const label = datedLabel(row.name);
        if (!label || canonicalTitle(withoutPrefix(label.title,null,true)) !== expected) continue;
        const group = groups.get(label.date) ?? [];
        if (group.length < 50) group.push(row);
        groups.set(label.date,group);
      }
      return groups;
    });
  }

  // "Show - 1071" names no season, so an index that filters by season leaves it out.
  private async byNumber(e: Entry, q: DiscoveryQuery, signal: AbortSignal) {
    const listing = await this.byTitle(e, [q.connectionId,q.title,q.year,q.numbered,seriesNames(q)], q.title, q.priority, signal,
      q.refresh || q.notification, rows => numberedReleases(rows, q));
    return listing?.get(String(q.absolute ?? fileNumber(q))) ?? [];
  }

  private async byTitle(e: Entry, id: unknown[], title: string, priority: DiscoveryQuery['priority'], signal: AbortSignal,
                        refresh: boolean | undefined, group: (rows: ProviderResult[]) => Map<string,ProviderResult[]>) {
    const key = JSON.stringify([e.provider.id,...id]);
    const saved = this.dated.get(key);
    if (saved && !refresh) return saved;
    if (!e.provider.titleSearch || e.retryAt > this.now() ||
        (priority === 'background' && (e.backgroundRetryAt > this.now() || !e.slots()))) return;
    return this.listings.run(key, async () => {
      const groups = group(await e.provider.titleSearch!(title,1000,priority,signal));
      this.dated.set(key,groups,Math.min(15*60000,e.ttlMs));
      return groups;
    });
  }

  async indexedDates(account: string, title: string, signal: AbortSignal) {
    const entries = [...this.entries.values()].filter(e => e.provider.titleSearch && !e.backup);
    // A failed optional probe must not block ordinary numbered discovery.
    const listings = await Promise.all(entries.map(e => this.byDate(e,account,title,'background',signal).catch(() => undefined)));
    signal.throwIfAborted();
    const known = listings.filter(groups => groups !== undefined);
    if (known.length) return new Set(known.flatMap(groups => [...groups.keys()]));
  }

  async discover(q: DiscoveryQuery, inspect?: InspectPacks): Promise<Candidate[]> {
    q.signal?.throwIfAborted();
    const leadsToCheck = new Set<string>();
    const recheck: Array<() => Candidate[]> = [];
    const entries = [...this.entries.values()].filter(e => !q.libraryOnly || e.provider.id === 'library');
    // Backups take part in every lookup with what they already found, and are contacted only when it's their turn.
    const turn = q.backups ?? 0;
    let backup = 0;
    // Keep the provider cache independent of the caller. Only eligible versions
    // should compete for a place in the combined list.
    const eligible = (item: Candidate) => item.libraryFileId != null || !q.acceptsRelease || q.acceptsRelease(item.releaseId);
    const patience = q.priority === 'interactive' && !q.known ? this.patience() : undefined;
    const ask = async (e: Entry, query: DiscoveryQuery, again: boolean) => {
      const found = await this.search(e, query, leadsToCheck, recheck, patience, again);
      if (found?.some(r => r.authorized && r.confidence >= 0.9 && eligible(r))) patience?.found();
      return found;
    };
    const groups = await Promise.all(entries.map(async e => {
      if (!e.backup) return ask(e, turn ? { ...q, refresh: false } : q, turn > 0);
      const position = q.priority === 'interactive' || e.watchlist ? ++backup : Infinity, asked = position <= turn;
      const found = await ask(e, { ...q, known: q.known || !asked, refresh: q.refresh && position === turn }, position < turn);
      // Another title may have taken the last search, or the backup didn't answer.
      if (!found && asked) q.onUnanswered?.();
      return found ?? (asked || q.known ? null : []);
    })).finally(() => patience?.done());
    q.signal?.throwIfAborted();
    let results = merge(groups.flatMap(g => g ?? []).filter(eligible));
    // A single storage batch must cover both direct releases and pack leads.
    if (inspect && leadsToCheck.size) {
      await inspect([...leadsToCheck].filter(id => !q.acceptsRelease || q.acceptsRelease(id)).slice(0, 50), results);
      q.signal?.throwIfAborted();
      results = merge(recheck.flatMap(read => read()).filter(eligible));
    }
    // An empty personal library cannot turn an upstream outage into a definitive miss.
    if (groups.includes(null) && !results.some((r) => r.authorized && r.confidence >= 0.9))
      throw Error('Discovery providers unavailable');
    return results;
  }

  private async search(e: Entry, q: DiscoveryQuery, leadsToCheck: Set<string>, recheck: Array<() => Candidate[]>, patience?: Patience, again = false): Promise<Candidate[] | null> {
    const id = e.provider.id;
    const source = typeof e.revision === 'string' ? e.revision : await e.revision();
    const revision = createHash('sha256')
      .update(JSON.stringify(q.key.startsWith('episode:') ? [q.title, q.year, source, q.seasonLengths ?? 5, q.specials, q.aliases, q.dated, q.absolute, ...q.placeholders ? [q.placeholders] : [], ...q.numbered ? [q.numbered] : []] : [q.title, q.year, source, 5, q.premiereYears, ...q.original ? [q.original] : []]))
      .digest('hex');
    // Packs found for a regular season can hold its specials too.
    const regular = q.specials ? createHash('sha256')
      .update(JSON.stringify([q.title, q.year, source, 5, undefined, q.aliases, undefined, undefined])).digest('hex') : revision;
    const params = { account: q.connectionId, key: q.key, id, revision };
    const run = JSON.stringify(params), background = q.priority === 'background';
    const cached = this.db.get<{ candidates: string; checked_at: number }>(
      `SELECT candidates,checked_at FROM discovery_results WHERE connection_id=:account AND media_key=:key
       AND provider=:id AND revision=:revision AND expires_at>:now`,
      { ...params, now: this.now() },
    );
    const allowPacks = q.key.startsWith('episode:') && id !== 'library' && !e.provider.capabilities.includes('canonical-key');
    const withPack = (direct: Candidate[], collect = true): Candidate[] => {
      if (!allowPacks) {
        if (collect) recheck.push(() => direct);
        return direct;
      }
      const original = direct.filter(m => !m.packFile);
      if (collect) recheck.push(() => withPack(direct, false));
      if (collect) {
        const pattern = q.specials ? q.key.split(':', 2).join(':') + ':*' : q.key.slice(0, q.key.lastIndexOf(':') + 1) + '*';
        const leads = this.db.all<{releaseId: string}>(
          `SELECT DISTINCT p.release_id releaseId FROM discovery_packs p
           JOIN discovery_results r USING(connection_id,media_key,provider)
           WHERE p.connection_id=:account AND p.provider=:id AND p.media_key GLOB :pattern
             AND r.revision IN (:revision,:regular) AND r.expires_at>:now
           ORDER BY p.media_key=:key DESC LIMIT 50`, {...params, regular, pattern, now:this.now()});
        for (const row of leads) leadsToCheck.add(row.releaseId);
      }
      const siblings = packFiles(this.db, q, id, revision, this.now(), regular);
      // Never overwrite a provider's own evidence for the same release.
      const releaseIds = new Set(original.map(m => m.releaseId));
      const results = [...original, ...siblings.filter(m => !releaseIds.has(m.releaseId))];
      // Keep the catalog projection in sync without resetting the provider clock.
      if (results.some(m => m.packFile) || original.length !== direct.length) {
        const json = JSON.stringify(results);
        if (json !== JSON.stringify(direct)) this.db.run(
          `UPDATE discovery_results SET candidates=:json WHERE connection_id=:account
           AND media_key=:key AND provider=:id AND revision=:revision`, {...params, json});
      }
      return results;
    };
    // A throttled source cannot invalidate an independently verified file.
    const fallback = () => {
      // Alerts require a fresh provider response even if browsing can reuse older evidence.
      if (q.notification && id !== 'library') return null;
      const results = withPack(cached ? JSON.parse(cached.candidates) : []);
      return results.some(m => m.authorized && m.confidence >= 0.9) ? results : null;
    };
    // A search can find versions even when none can play immediately.
    // Let either kind of miss reach the index again when the retry is due.
    const negative = cached && q.missMinutes && (cached.candidates === '[]' ||
      this.db.get("SELECT 1 FROM play_checks WHERE connection_id=:c AND play_key=:key AND state='unavailable'",
        {c:q.connectionId, key:q.key}));
    // Nothing looks for backup results in the background, so their misses are forgotten quickly.
    const ttl = negative ? Math.min(e.ttlMs, (e.backup ? Math.min(5, q.missMinutes!) : q.missMinutes!) * 60000) : e.ttlMs;
    if (q.notification && e.backup && cached && cached.checked_at > this.now() - recentAnswerMs)
      return withPack(JSON.parse(cached.candidates));
    if (q.known && id !== 'library') {
      // Alerts need a fresh answer, and an old miss says nothing about now.
      if (q.notification || negative && cached.checked_at <= this.now() - ttl) return null;
      const results = withPack(cached ? JSON.parse(cached.candidates) : []);
      return cached || results.length ? results : null;
    }
    if (cached && (!q.refresh || !background && this.lateAnswers.get(run))) {
      const results: Candidate[] = JSON.parse(cached.candidates);
      if (cached.checked_at > this.now() - ttl) return withPack(results);
      // A newer verified pack can satisfy an old empty search. Do not spend
      // another provider request or renew its clock just to retrieve that file.
      if (allowPacks && (negative || results.every(m => m.packFile)) &&
          packFiles(this.db, q, id, revision, this.now(), regular).length) return withPack(results);
    }
    if (background && (e.backgroundRetryAt > this.now() || !e.slots() || e.scanning >= 8)) return fallback();
    const running = this.inflight.joins(run, !background);
    // The turn before this one already waited for it.
    if (running ? patience && again : e.retryAt > this.now() || this.inflight.size >= 64) return fallback();
    const over = running && this.late.has(run) ? patience?.overdue : patience?.over;
    try {
      // A background search can be waiting for its turn, so a person never joins one.
      const searching = this.inflight.run(run, async () => {
        // Optional second searches never take background work past the limit.
        const room = () => !background || e.slots() > 0;
        // A background search first waits for its turn. The extension gives up on that by itself
        // and says so, because until then the provider has not been asked.
        const timeout = AbortSignal.timeout(this.waits.answer + (background ? SEARCH_WAIT_MS : 0));
        // Only the job behind a background search can call it off. A person may leave, but what was
        // asked for them is saved.
        const dropped = background && q.signal ? AbortSignal.any([q.signal, this.closing.signal]) : this.closing.signal;
        const signal = AbortSignal.any([dropped, timeout]);
        const late = () => !background && this.late.has(run);
        let started = this.now();
        const onWaited = (ms: number) => { started += ms; };
        if (background) e.scanning++;
        try {
          const lookup = allowPacks && q.seasonLengths
            ? coordinates(q).find(([s]) => s > 1) : undefined;
          // Files count broadcasts where TMDB lists placeholders, so ask for the number they carry.
          const numbered = allowPacks && q.placeholders?.length ? { ...q, lookup: [Number(q.key.split(':')[2]), fileNumber(q)] as [number,number] } : q;
          const rows = await e.provider.search({ ...numbered, signal, onWaited, ...(lookup && { lookup }) });
          // One bounded fallback, counted against the same limit. Keep both
          // sets under the canonical key and never transfer the provider key.
          if (lookup && !rows.some(r => match(q,r,id)) && room()) {
            const canonical = await e.provider.search({...numbered,signal,followUp:true});
            rows.push(...canonical);
          }
          // Fallbacks are optional and charged to the same budget.
          // Never turn a successful primary lookup into a failure.
          const movie = q.key.startsWith('movie:');
          const packs = new Set<string>();
          const found: Candidate[] = [];
          const collect = (batch: ProviderResult[], query = q) => {
            for (const row of batch.slice(0,10000)) {
              const candidate = match(query,row,id);
              if (candidate) found.push(candidate);
              else if (allowPacks && packs.size < 50) {
                const releaseId = packReleaseId(q,row);
                if (releaseId) packs.add(releaseId);
              }
            }
          };
          signal.throwIfAborted();
          collect(rows);
          if (e.provider.titleSearch && !lookup) {
            const hits = found.filter(c => c.authorized && c.confidence >= 0.9).length;
            const crowded = movie && rows.length >= 100 && hits < 5;
            let extra: ProviderResult[] = [];
            try {
              if (q.specials) {
                // Many specials are released under their name alone, as if they were films.
                const text = specialSearch(q);
                if (text && (!hits || q.priority === 'interactive') && room()) {
                  extra = await e.provider.search({...q,text,signal,followUp:true});
                }
              } else if (!hits && q.dated) {
                const listing = await this.byDate(e,q.connectionId,q.dated.title,q.priority,signal,q.refresh || q.notification);
                extra = listing?.get(q.dated.date) ?? [];
              } else if ((!hits || crowded || movie && endsInYear(q.title,q.year)) && room()) {
                const term = alternateSearch(q.title,q.year,movie,crowded);
                if (term) {
                  extra = await e.provider.search({...numbered,title:term,signal,followUp:true});
                }
              }
            } catch (error) {
              if (!rows.length) throw error;
            }
            collect(extra);
            rows.push(...extra);
          }
          // Releases from a title's own country often carry only its original title.
          if (q.original && e.provider.titleSearch && !found.some(c => c.authorized && c.confidence >= 0.9) && room()) {
            const extra = await e.provider.search({...numbered,...(lookup && {lookup}),title:q.original,signal,followUp:true})
              .catch(error => { if (!rows.length) throw error; return []; });
            dropped.throwIfAborted();
            collect(extra);
            rows.push(...extra);
          }
          if (q.numbered && allowPacks && e.provider.titleSearch && !found.some(c => c.authorized && c.confidence >= 0.9)) {
            // This is an extra chance. If it fails, the searches above still stand.
            const extra = await this.byNumber(e,q,signal).catch(() => []);
            dropped.throwIfAborted();
            collect(extra);
            rows.push(...extra);
          }
          // Only ask TMDB about an otherwise exact match with an earlier year.
          // Recheck using the documented dates before accepting any result.
          if (movie && q.year && q.loadPremieres && !q.premiereYears?.length && id !== 'library' &&
              !found.some(c => c.authorized && c.confidence >= 0.9)) {
            const years = [q.year-1,q.year-2];
            const earlier = rows.filter(r => r.authorized && years.some(y => r.name.includes(String(y))) &&
              (match({...q,premiereYears:years},r,id)?.confidence ?? 0) >= 0.9);
            if (earlier.length) collect(earlier,{...q,premiereYears:await q.loadPremieres()});
          }
          dropped.throwIfAborted();
          const candidates = merge(found);
          // It was only slow, so a pause for that reason ends here. One the service asked for doesn't.
          if (e.retryAt <= this.now() || late() && e.retryAt === this.late.get(run)) e.failures = e.retryAt = 0;
          const now = this.now();
          e.lastSuccess = now;
          this.db.transaction(() => {
            this.db.run('DELETE FROM discovery_results WHERE expires_at <= :now', { now });
            this.db.run(
              `INSERT OR REPLACE INTO discovery_results(connection_id,media_key,provider,revision,checked_at,expires_at,candidates)
               SELECT :account,:key,:id,:revision,:now,:expires,:matches FROM connections
               WHERE id=:account AND credential_status='valid'`,
              {
                ...params,
                now,
                expires: now + ((candidates.length || packs.size) && id !== 'library' ? Math.max(this.positiveLifetimeMs, e.ttlMs) : e.ttlMs),
                matches: JSON.stringify(candidates),
              },
            );
            if (packs.size) this.db.run(
              `INSERT INTO discovery_packs(connection_id,media_key,provider,release_id)
               SELECT connection_id,media_key,provider,j.value FROM discovery_results, json_each(:packs) j
               WHERE connection_id=:account AND media_key=:key AND provider=:id AND revision=:revision`,
              {...params, packs: JSON.stringify([...packs])});
          });
          this.record(
            e,
            started,
            false,
            rows.length,
            candidates.filter((c) => c.authorized && c.confidence >= 0.9).length,
          );
          if (late()) {
            this.lateAnswers.set(run, true, lateAnswerMs);
            activity(this.db, 'Discovery', `${e.provider.name ?? id}: took ${Math.round((now - started) / 1000)} seconds to answer`);
          }
          return candidates;
        } catch (err) {
          if (!dropped.aborted && !unsent(err)) {
            this.record(e, started, true, 0, 0, false, problem(err, timeout.aborted));
            const penalty = err instanceof StorageError && err.reason === 'rate_limit' ? Math.max(1000, err.retryAfterMs ?? 60000) : 0;
            if (penalty) {
              // Give manual browsing the first chance after the upstream pause.
              e.backgroundRetryAt = Math.max(e.backgroundRetryAt, this.now() + Math.max(penalty, 5 * 60_000));
            }
            this.holdOff(e, penalty, late());
          }
          throw Error('Discovery provider unavailable');
        } finally {
          if (background) e.scanning--;
          else this.late.delete(run);
        }
      }, !background);
      return withPack(await (over ? waitFor(searching, q.signal ? AbortSignal.any([q.signal, over]) : over) : searching));
    } catch {
      // Too slow for this person. Spare others the same wait, as after a failure, until it answers.
      if (over?.aborted && !this.late.has(run) && this.inflight.joins(run, true)) {
        const before = e.retryAt;
        this.holdOff(e);
        this.late.set(run, e.retryAt > before ? e.retryAt : 0);
      }
      return fallback();
    }
  }
}

/** The library is always searched. Everything else comes from an extension. */
export function createDiscovery(options: RegistryOptions): Registry {
  const timing = schedule(options.timing);
  const ttlMs = Math.min(timing.providerCacheMinutes, timing.recheckMinutes) * 60_000;
  const registry = new Registry(options).register(libraryProvider(options.db), ttlMs);
  for (const { provider, ...source } of options.sources ?? []) registry.register(provider, ttlMs, source);
  return registry;
}
