import { alerts, dashboardText } from './alerts.ts';
import { publicProfiles } from '../config/profiles.ts';
import { releaseParams, releaseRegions, releaseSettings, waitingForHome, type ReleaseSettings } from '../catalog/homeRelease.ts';
import { poolSummary } from '../catalog/scanProgress.ts';
import { household, parserCounts } from './libraryDiagnostics.ts';
import { unplayableReleaseIds } from '../services/library/storage.ts';
import { preferenceBounds, schedule, scheduleBounds, scheduleFields } from '../config/schedule.ts';
import { statSync } from 'node:fs';
import type { AppContext } from '../app.ts';
import type { Preferences, StoredSettings } from '../management.ts';
import { networkInterfaces } from 'node:os';
import { describePackage } from './packages.ts';
import { finders } from '../extensions/discovery.ts';
import { listBackups } from './backups.ts';
import { refreshMinutes, usualRefresh } from '../extensions/mirror.ts';
import { publicValues } from './integrations.ts';

export const fields = [
  'host',
  'port',
  'movies',
  'series',
  'discoverySeconds',
  'metadataHours',
  'maxJobs',
  'restrictPool',
  'librarySearchOnly',
  'continueWatchingDays',
  'notifyEpisodes', 'notifyUpgrades',
  'includeUnknownSources', 'requireNotificationSource',
  'waitForHomeRelease',
  'homeReleaseDays',
  'releaseRegion',
  ...scheduleFields,
] as const satisfies readonly (keyof Preferences)[];
/** Where devices on the same network find this server. Inside a container, nobody else can reach these. */
export const addresses = () => process.env.SPHYNX_DOCKER_DASHBOARD === '1' ? [] :
  Object.values(networkInterfaces()).flatMap(list => list ?? []).filter(a => a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')).map(a => a.address);
export type TestResult = {
  status: string;
  lastSuccess: number | null;
};

// Process each discovery response once. The dashboard also needs distinct
// release totals, which can be much larger than the number of TMDB titles.
export function discoveryCounts(db: AppContext['db'], external: ReadonlySet<string>, now: number, settings: ReleaseSettings = {}) {
  const totals = db.get<{ movies: number; series: number; published: number }>(
    `SELECT count(*) FILTER (WHERE media_type='movie') movies,
            count(*) FILTER (WHERE media_type='tv') series,
            count(*) FILTER (WHERE id IN (SELECT title_id FROM published_titles WHERE visible=1)) published
     FROM titles WHERE in_discovery_pool=1`,
  )!;
  const immediate = db.get<{ n: number }>(
    "SELECT count(DISTINCT release_id) n FROM release_availability WHERE state='ready' AND expires_at>:now", { now },
  )!.n;
  const stored = new Set<string>(), access = new Set<string>();
  const matched = new Set<number>(), movies = new Set<number>(), series = new Set<number>();
  const held = new Set(db.all<{id:number}>(`SELECT t.id FROM titles t WHERE t.in_discovery_pool=1
    AND t.id NOT IN (SELECT title_id FROM published_titles WHERE visible=1) AND ${waitingForHome}`,
    releaseParams(settings, now)).map(row => row.id));
  const results = db.raw.prepare(`
    SELECT r.provider, d.release_id releaseId, d.available_until, p.state, t.id, t.media_type
    FROM discovery_results r JOIN discovery_evidence d USING (connection_id,media_key,provider)
    LEFT JOIN play_checks p ON p.connection_id=r.connection_id AND p.play_key=r.media_key AND p.expires_at>:now
    LEFT JOIN titles t ON t.id=p.title_id AND t.in_discovery_pool=1
    WHERE r.connection_id=:c AND r.expires_at>:now`);
  for (const {id: c} of db.all<{id: string}>("SELECT id FROM connections WHERE credential_status='valid'")) {
    const excluded = new Set(db.all<{release_id: string}>(unplayableReleaseIds, { c }).map(r => r.release_id));
    for (const row of results.iterate({ c, now })) {
      const positive = row.state === 'ready' || row.state === 'account_access_required';
      const releaseId = String(row.releaseId);
      stored.add(releaseId);
      if (held.has(Number(row.id)) || !external.has(String(row.provider)) || !row.state || row.state === 'temporary_error' || row.state === 'stale') continue;
      if (typeof row.id === 'number') matched.add(row.id);
      if (!positive || Number(row.available_until) <= now || excluded.has(releaseId)) continue;
      if (row.state === 'account_access_required') access.add(releaseId);
      if (typeof row.id === 'number') (row.media_type === 'movie' ? movies : series).add(row.id);
    }
  }
  return {
    stored: stored.size, access: access.size, immediate,
    poolProgress: { ...totals, matched: matched.size, immediate: movies.size + series.size,
      immediateMovies: movies.size, immediateSeries: series.size },
  };
}

// quick_check scans the database. Share its result across dashboard tabs.
const health = new WeakMap<AppContext['db'], { until: number; ok: boolean }>();
function databaseHealthy(db: AppContext['db'], now: number) {
  const last = health.get(db);
  if (last && last.until > now) return last.ok;
  const ok = db.get<{ quick_check: string }>('PRAGMA quick_check(1)')?.quick_check === 'ok';
  health.set(db, { ok, until: now + (ok ? 300_000 : 30_000) });
  return ok;
}

export function snapshot(ctx: AppContext, s: StoredSettings, tests: Map<string, TestResult>) {
  const db = ctx.db;
  const now = Date.now();
  const n = (sql: string) => db.get<{ n: number }>('SELECT COUNT(*) n FROM ' + sql)!.n;
  const jobs = db.all<{
    name: string;
    status: string;
    lastSuccess: number | null;
    next: number | null;
    failures: number;
  }>(
    'SELECT name,status,last_success_at AS lastSuccess,next_run_at AS next,failure_count AS failures FROM job_state ORDER BY name',
  );
  if (!s.tmdb) {
    for (const job of jobs.filter((j) => ['catalog-refresh', 'tmdb-pool', 'tmdb-trending', 'title-details'].includes(j.name)))
      jobs.splice(jobs.indexOf(job), 1);
  }
  const owner = household(ctx);
  const { integrations } = ctx.storage;
  const libraries = integrations.filter(i => i.active && i.manifest.storage);
  const canAdd = ctx.services.library.canCheck(owner);
  const unused = new Set([
    ...(libraries.some(i => i.config.indexed) ? [] : ['library-sync', 'library-metadata']),
    ...(s.tmdb ? [] : ['library-metadata']), ...(canAdd ? [] : ['catalog-refresh']),
    // Leftovers of removed sources.
    ...jobs.filter(j => j.name.startsWith('extension:') && !integrations.some(i => i.active && j.name.startsWith(`extension:${i.config.id}:`))).map(j => j.name),
    ...(db.get("SELECT 1 FROM acquisitions WHERE state='pending'") ? [] : ['acquisitions']),
  ]);
  for (const name of unused) {
    const i = jobs.findIndex(j => j.name === name);
    if (i >= 0) jobs.splice(i, 1);
  }
  const latest = jobs.find((j) => j.name === 'tmdb-pool');
  const visible = db.get<{ movies: number; series: number; onDemand: number }>(
    `SELECT count(*) FILTER (WHERE t.media_type='movie') movies,
      count(*) FILTER (WHERE t.media_type='tv') series,
      count(*) FILTER (WHERE p.discovery_key IS NOT NULL) onDemand
      FROM published_titles p JOIN titles t ON t.id=p.title_id
      WHERE p.visible=1 AND p.connection_id=:owner`, { owner })!;
  const service = (id: string, configured: boolean, lastSuccess: number | null, failed: boolean) => {
    if (!configured) return { status: 'unconfigured', lastSuccess: null };
    const test = tests.get(id);
    if (test && (!lastSuccess || (test.lastSuccess ?? 0) > lastSuccess || test.status === 'error')) return test;
    return { status: failed ? 'error' : lastSuccess ? 'online' : 'untested', lastSuccess };
  };
  const parsed = parserCounts(db, now, owner);
  const sources = describeIntegrations(ctx, s, now, parsed.byInstance);
  const external = new Set(integrations.filter(i => i.active && i.manifest.discovery).map(i => i.config.id));
  const devices = db.all<{ id: number; profileId: string; name: string; platform: string; lastSeen: number }>(
    `SELECT id,profile_id profileId,COALESCE(NULLIF(device_name,''),'Catro device') name,platform,last_seen_at lastSeen
    FROM device_sessions WHERE revoked_at IS NULL AND last_seen_at>:idle AND created_at>:oldest ORDER BY last_seen_at DESC`,
    { idle: now - 30 * 86400000, oldest: now - 180 * 86400000 },
  );
  const bytes = (file: string) => statSync(file, { throwIfNoEntry: false })?.size ?? 0;
  const count = (sql: string) => db.get<{ n: number }>(sql, { now })!.n;
  // Metadata is shared. Check activity is per account and records only the
  // latest check for each key, not every underlying provider request.
  const discovery = jobs.find(j => j.name === 'catalog-refresh');
  const { poolProgress, stored, immediate, access } = discoveryCounts(db, external, now, s);
  const { total, unchecked, fresh, ...missing } = poolSummary(db, now, s);
  const checked = total - unchecked - missing.held;
  const connected = db.get(`SELECT 1 FROM connections c WHERE credential_status='valid'
    AND EXISTS (SELECT 1 FROM account_acquirers a WHERE a.connection_id=c.id) AND (library_synced_at IS NOT NULL OR library_sync_error IS NOT NULL)`);
  const coverage = {
    loadingTitles: ctx.metadata.loadingTitles,
    missing,
    etaMinutes: ctx.scan.minutes(now, total - missing.held, checked),
    poolProgress,
    seasons: n('seasons WHERE season_number>0 AND episode_count>0'),
    loadedSeasons: n('seasons WHERE season_number>0 AND episode_count>0 AND episodes_at IS NOT NULL'),
    specials: n('seasons WHERE season_number=0 AND episode_count>0'),
    loadedSpecials: n('seasons WHERE season_number=0 AND episode_count>0 AND episodes_at IS NOT NULL'),
    expectedEpisodes: db.get<{n:number}>('SELECT coalesce(sum(episode_count),0) n FROM seasons')!.n,
    datedEpisodes: n('episodes WHERE air_date IS NOT NULL'),
    rated: n('titles WHERE vote_count>0 AND vote_average IS NOT NULL'),
    freshPool: fresh,
    freshEpisodes: count(`SELECT count(DISTINCT play_key) n FROM play_checks WHERE play_key LIKE 'episode:%'
      AND expires_at>:now AND state NOT IN ('temporary_error','stale')`),
    episodeHits: count(`SELECT count(DISTINCT play_key) n FROM play_checks WHERE play_key LIKE 'episode:%'
      AND expires_at>:now AND state IN ('ready','account_access_required')`),
    freshErrors: count("SELECT count(*) n FROM play_checks WHERE state='temporary_error' AND expires_at>:now"),
    recentKeys: count('SELECT count(*) n FROM play_checks WHERE checked_at>:now-900000'),
    due: db.get<{n:number}>(`SELECT count(*) n FROM titles t CROSS JOIN connections c
      LEFT JOIN pool_visits v ON v.title_id=t.id AND v.connection_id=c.id
      WHERE (t.in_discovery_pool=1 OR t.trending_rank IS NOT NULL) AND c.credential_status='valid' AND EXISTS (SELECT 1 FROM account_acquirers a WHERE a.connection_id=c.id)
      AND (c.library_synced_at IS NOT NULL OR c.library_sync_error IS NOT NULL) AND (v.next_at IS NULL OR v.next_at<=:now)
      AND NOT ${waitingForHome}`, {now, ...releaseParams(s,now)})!.n,
    lagSeconds: discovery?.next && discovery.status !== 'running'
      ? Math.max(0, Math.floor((now - discovery.next) / 1000)) : 0,
    lastDurationMs: db.get<{ms:number|null}>(
      "SELECT last_duration_ms ms FROM job_state WHERE name='catalog-refresh'",
    )?.ms ?? null,
  };
  const scanStatus = !s.tmdb ? 'Connect TMDB'
    : !canAdd ? (!libraries.length ? 'Add a library'
      : !jobs.some(j => j.name === 'library-metadata') ? 'Nothing to check'
      : jobs.some(j => j.name === 'library-metadata' && j.status === 'running') ? 'Identifying videos'
      : jobs.some(j => j.name === 'library-sync' && j.status === 'running') ? 'Checking libraries' : 'Library only')
    : !external.size ? 'Add a source'
    : !total && latest?.status === 'running' ? 'Loading titles'
    : !total && latest?.status === 'failed' ? 'Title sync failed'
    : !total ? 'Waiting for titles'
    : !connected ? 'Waiting for storage'
    : discovery?.status === 'failed' ? 'Scan failed'
    : discovery?.status === 'running' ? 'Scanning'
    : !ctx.discovery.backgroundSlots() ? (sources.some(p => p.pausedByService && p.search === 'first') ? 'Waiting, because a source asked Sphynx to slow down'
      : sources.some(p => p.metrics?.retrying) ? 'Retrying sources' : 'Pacing searches to stay within your limit')
    : unchecked && !coverage.due ? 'Waiting for title details'
    : unchecked || coverage.due || missing.retry || missing.expired || missing.pending ? 'Waiting for next batch'
    : 'Up to date';
  const stats = {
    scanStatus,
    coverage,
    movies: n("titles WHERE media_type='movie'"),
    series: n("titles WHERE media_type='tv'"),
    episodes: n('episodes'),
    pool: total,
    checked,
    candidates: sources.reduce((sum, p) => sum + (p.metrics?.discovered ?? 0), 0),
    matched: sources.reduce((sum, p) => sum + (p.metrics?.matched ?? 0), 0),
    stored, immediate, access,
    checks: n('release_availability'),
    ready: count('SELECT COUNT(DISTINCT title_id) n FROM playable_checks WHERE expires_at>:now'),
    onDemand: n('(SELECT DISTINCT title_id FROM published_titles WHERE visible=1 AND discovery_key IS NOT NULL)'),
    published: n('(SELECT DISTINCT title_id FROM published_titles WHERE visible=1)'),
    library: db.get<{ n: number }>('SELECT count(*) n FROM library_items WHERE connection_id=:owner', { owner })!.n,
    ...parsed,
    unknown: unchecked,
    deferred: count("SELECT COUNT(*) n FROM release_availability WHERE state='unavailable' AND expires_at>:now"),
    stale: count("SELECT COUNT(*) n FROM play_checks WHERE expires_at<=:now OR state='stale'"),
    errors: n("play_checks WHERE state='temporary_error'"),
    unavailable: n("play_checks WHERE state='unavailable'"),
  };
  const backups = listBackups(ctx.config.dataDir);
  const activity = db.all<{ time: number; kind: string; message: string; status: string }>('SELECT time,kind,message,status FROM activity ORDER BY time DESC,id DESC LIMIT 100');
  return {
    uptime: Math.floor(process.uptime()),
    version: ctx.version,
    dbBytes: bytes(db.file) + bytes(db.file + '-wal'),
    healthy: databaseHealthy(db, now),
    alerts: alerts({ ctx, settings: s, databaseHealthy: databaseHealthy(db, now) }),
    scheduleBounds: { ...preferenceBounds, ...scheduleBounds }, releaseRegions,
    catalog: visible,
    network: {
      fingerprint: ctx.tlsFingerprint, port: ctx.config.port,
      addresses: addresses(),
      docker: process.env.SPHYNX_DOCKER_DASHBOARD === '1',
    },
    backups, lastBackup: backups[0]?.at ?? null,
    packages: describePackages(ctx, s),
    integrations: sources,
    settings: { ...Object.fromEntries(fields.map((f) => [f, s[f]])), ...schedule(s), ...releaseSettings(s) },
    profiles: publicProfiles(s),
    tmdb: { connected: !!s.tmdb, ...service('tmdb', !!s.tmdb, latest?.lastSuccess ?? null, !!latest?.failures) },
    stats,
    devices,
    jobs,
    activity,
  };
}

/** Installed extensions and what they can do. The dashboard builds its forms from this. */
function describePackages(ctx: AppContext, s: StoredSettings) {
  const { host } = ctx;
  return s.packages.map(record => {
    const manifest = host.manifest(record.id, s.packages);
    const included = host.packages.included.get(record.id);
    const { state, startedAt, restarts, lastError, retryAt } = host.status(record.id);
    const used = s.integrations.some(i => i.package === record.id && i.enabled);
    return {
      ...(manifest ? describePackage(manifest) : { id: record.id, name: record.id, description: '', version: record.version, author: null, homepage: null, readsFiles: false }),
      builtIn: !!included, source: record.source, enabled: record.enabled, digest: record.digest, missing: !manifest,
      // Extensions run only while something uses them.
      state: !record.enabled ? 'off' : !used ? 'idle' : state, startedAt, restarts, lastError, retryAt,
      previous: record.previous?.version ?? null,
      update: included && included.digest !== record.digest ? included.manifest.version : null,
      integrations: (manifest?.integrations ?? []).map(i => ({
        id: i.id, name: i.name, service: i.service ?? i.name, description: i.description,
        storage: !!i.storage, refresh: { default: usualRefresh(i), min: i.storage?.refresh?.min ?? 1 }, reportsChanges: !!i.storage?.revision, delivery: i.storage?.delivery ?? null, discovery: !!i.discovery,
        acquisition: !!i.acquisition, withLibrary: !!i.acquisition?.withLibrary, destinations: i.acquisition?.destinations ?? null, checks: !!i.acquisition?.check, requests: i.acquisition?.requests ?? false, single: !!i.single,
        settings: i.settings ?? [], actions: i.actions ?? [],
      })),
    };
  });
}

type Status = 'ok' | 'busy' | 'warn' | 'bad' | 'off' | 'wait';

function describeIntegrations(ctx: AppContext, s: StoredSettings, now: number, parsed: ReturnType<typeof parserCounts>['byInstance']) {
  const { db, host } = ctx;
  const discovery = new Map(ctx.discovery.health().map(h => [h.id, h]));
  const problems = new Map(ctx.health.list().map(p => [p.id, p]));
  const roles = new Map(finders(ctx.storage.integrations).map(({ finder, backup }) => [finder.config.id, backup ? 'backup' : 'first']));
  return s.integrations.map(config => {
    const manifest = host.integration(config, s.packages);
    const pkg = s.packages.find(p => p.id === config.package);
    const { state } = host.status(config.package);
    const stored = manifest?.storage ? db.get<{ revision: string | null; listed_at: number | null; checked_at: number | null; next: number | null; error: string | null; relist: number }>(
      'SELECT revision,listed_at,checked_at,checked_at+max(refresh_ms,:pause) next,error,relist FROM storage_instances WHERE id=:id', { id: config.id, pause: ctx.services.library.pauseMs(config.id) }) : undefined;
    const listing = ctx.services.library.listing(config.id);
    const source = discovery.get(config.id);
    const metrics = manifest?.discovery ? db.get<{ lastRun: number | null; lastSuccess: number | null; discovered: number; matched: number; errors: number; failed: number; latency: number | null }>(
      'SELECT last_run lastRun,last_success lastSuccess,discovered,matched,errors,failed,latency FROM provider_metrics WHERE id=:id', { id: config.id }) : undefined;
    const rejected = host.instanceError(config);
    const found = problems.get(config.id) ?? (rejected && { title: rejected.userMessage, fix: rejected.fix, kind: 'action' as const, since: undefined });
    const secretField = manifest?.settings?.find(f => f.type === 'secret')?.key;
    const [status, label]: [Status, string] =
      !manifest ? ['bad', 'Extension missing']
      : !config.enabled || !pkg?.enabled ? ['off', config.enabled ? 'Extension turned off' : 'Turned off']
      : state === 'failed' || state === 'restarting' ? ['bad', 'Extension stopped']
      : found ? [found.kind === 'action' ? 'bad' : 'warn', found.kind === 'action' ? 'Not connecting' : 'Trying again']
      : listing.scanning ? ['busy', 'Checking']
      : source?.paused ? ['wait', 'Asked to slow down'] : source?.pacing ? ['ok', 'Pacing its searches'] : source && source.retryAt > now ? ['warn', 'Trying again']
      : metrics?.failed ? ['warn', 'Last check failed']
      : stored?.error ? ['warn', 'Last check failed']
      : stored && config.indexed && !stored.listed_at ? ['wait', 'Not checked yet'] : ['ok', 'Connected'];
    const items = manifest?.storage ? db.get<{ items: number; videos: number }>(
      `SELECT count(DISTINCT i.id) items, count(f.id) FILTER (WHERE f.is_video=1) videos FROM library_items i LEFT JOIN library_files f ON f.library_item_id=i.id
       WHERE i.instance_id=:id`, { id: config.id })! : null;
    return {
      id: config.id, package: config.package, integration: config.integration, name: config.name,
      enabled: config.enabled, indexed: config.indexed ?? null, destination: config.destination ?? null,
      importsEnabled: !!ctx.storage.imports?.importers.some(i => i.id === config.id),
      refreshMinutes: manifest?.storage ? refreshMinutes(config, manifest) : null,
      values: publicValues(manifest, config.settings),
      status, label,
      problem: found && status !== 'off' ? { title: dashboardText(found.title, manifest?.service ?? manifest?.name, config.name), fix: found.fix, since: found.since ?? null, field: rejected?.reason === 'auth' || /credentials|key/.test(found.fix) ? secretField ?? null : null } : null,
      library: items && { ...items, ...(parsed[config.id] ?? { reviewed: 0, matched: 0 }), listedAt: stored?.listed_at ?? null, checkedAt: stored?.checked_at ?? null, nextAt: config.indexed && config.enabled ? stored?.next ?? now : null,
        scanning: listing.scanning, folders: listing.folders ?? null, relist: !!stored?.relist, reportsChanges: !!stored?.revision },
      // Who is asked first. A source that is off has no turn.
      search: roles.get(config.id) ?? null, watchlist: config.watchlist !== false, pacing: !!source?.pacing, pausedByService: !!source?.paused, perMinute: manifest?.discovery ? config.settings.requestsPerMinute ?? manifest.settings?.find(f => f.key === 'requestsPerMinute')?.default ?? 60 : null,
      metrics: metrics ? { ...metrics, retrying: !!source && source.retryAt > now } : null,
      pending: manifest?.acquisition ? db.get<{ n: number }>("SELECT count(*) n FROM acquisitions WHERE instance_id=:id AND state='pending'", { id: config.id })!.n : 0,
    };
  });
}
