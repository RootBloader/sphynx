import { setImmediate } from 'node:timers/promises';
import { FULL_VERSION, VERSION } from './version.ts';
import { LongPoll } from './services/longPoll.ts';
import { liveRoutes } from './api/routes/live.ts';
import { browseResponses } from './api/middleware/responses.ts';
import { ScanProgress } from './catalog/scanProgress.ts';
import { matchLibrary, refreshLibraryTitles, nextMatchTime, requeueAfterParserChange } from './catalog/libraryMetadata.ts';
import { Metadata } from './catalog/tmdb.ts';
import { CatalogService } from './catalog/catalog.ts';
import { notificationRoutes } from './api/routes/notifications.ts';
import { WatchlistAlerts } from './notifications/watchlist.ts';
import { catalogRoutes } from './api/routes/catalog.ts';
import { schedule } from './config/schedule.ts';
import { createDiscovery } from './discovery/index.ts';
import Fastify, { LogController, type FastifyInstance } from 'fastify';
import swagger from '@fastify/swagger';
import type { SettingsStore } from './config/store.ts';
import type { AppConfig } from './config/config.ts';
import type { Database } from './database/db.ts';
import { deriveKeys } from './security/crypto.ts';
import { createLogger, type Logger } from './logging.ts';
import { redactUrl } from './security/redact.ts';
import { ConnectionService } from './services/connections/connectionService.ts';
import { LibraryService } from './services/library/libraryService.ts';
import {storagePlayback} from './services/playback/storagePlayback.ts';
import { PlaybackResolver, type PlaybackProvider } from './services/playback/playbackResolver.ts';
import { ProgressService } from './services/progress/progressService.ts';
import { Scheduler } from './jobs/scheduler.ts';
import { registerJobs } from './jobs/jobs.ts';
import { ApiError, errorBody, toApiError } from './api/errors.ts';
import { discoverySource, finders } from './extensions/discovery.ts';
import { enrichTitle } from './extensions/hooks.ts';
import type { ExtensionHost } from './extensions/host.ts';
import { ExtensionStorage } from './extensions/storage.ts';
import { ServiceHealth } from './services/health.ts';
import { systemRoutes } from './api/routes/system.ts';
import { connectionRoutes } from './api/routes/connection.ts';
import { playbackRoutes } from './api/routes/playback.ts';
import { progressRoutes } from './api/routes/progress.ts';

export { VERSION };

export interface Services {
  connections: ConnectionService;
  library: LibraryService;
  playback: PlaybackResolver;
  progress: ProgressService;
  scheduler: Scheduler;
}

export interface AppContext {
  health: ServiceHealth;
  store?: SettingsStore;
  alerts?: WatchlistAlerts;
  catalog?: CatalogService;
  scan: ScanProgress;
  metadata: Metadata;
  discovery: ReturnType<typeof createDiscovery>;
  config: AppConfig;
  db: Database;
  /** Shared by every rebuilt app. It owns the extension processes. */
  host: ExtensionHost;
  storage: ExtensionStorage;
  services: Services;
  tlsFingerprint: string | null;
  version: string;
}

export interface BuildOptions {
  store?: SettingsStore;
  config: AppConfig;
  db: Database;
  tmdbFetch?: typeof fetch;
  host: ExtensionHost;
  playbackProvider?: PlaybackProvider;
  tls?: { key: Buffer; cert: Buffer; fingerprint: string } | null;
  logger?: Logger;
  now?: () => number;
}

export async function buildApp(options: BuildOptions): Promise<{ app: FastifyInstance; ctx: AppContext }> {
  const { config, db } = options;
  const now = options.now ?? Date.now;
  const { host } = options;
  const keys = deriveKeys(config.masterKey);
  const health = new ServiceHealth(now);
  const connections = new ConnectionService(db, keys, now);
  const storage = new ExtensionStorage({ db, host, config, connections, health, now });
  const library = storage.library = new LibraryService(db, storage, now);
  const playback = new PlaybackResolver(options.playbackProvider ?? storagePlayback(library, now), now);
  const progress = new ProgressService(db, now);

  const app = Fastify({
    loggerInstance: (options.logger ?? createLogger({ level: config.logLevel })).child({ source: 'API' }),
    // One line per finished request below, instead of two for each.
    logController: new LogController({ disableRequestLogging: true }),
    // A reverse proxy on this computer or private network may pass on the viewer's address, which
    // storage uses to pick a server nearby. Never rely on it for security: Docker can make outside
    // visitors look local, so PIN attempts are counted for the whole server.
    trustProxy: config.trustProxy || ['loopback', 'linklocal', 'uniquelocal'],
    bodyLimit: 256 * 1024,
    requestTimeout: 30_000,
    ...(options.tls ? { https: { key: options.tls.key, cert: options.tls.cert, minVersion: 'TLSv1.2' as const } } : {}),
  });

  const scheduler = new Scheduler(db, app.log, config.jobs.maxConcurrentJobs, now);
  registerJobs(scheduler, { config, db, connections, library });
  progress.onStop = update => host.emit('progress.updated', update);

  const metadata = new Metadata(db, config.catalog, now, options.tmdbFetch, health);
  metadata.enrich = (title, signal) => enrichTitle(host, title, signal);
  const timing = schedule(config.catalog);
  const discovery = createDiscovery({
    timing,
    sources: finders(storage.integrations)
      .map(({ finder, backup, watchlist }) => ({ ...discoverySource(finder, host, (key, signal) => metadata.imdb(key, signal), now), backup, watchlist })),
    db, now,
  });
  const ctx: AppContext = {
    health,
    store: options.store,
    scan: new ScanProgress(),
    discovery, metadata,
    config,
    db,
    host, storage,
    services: { connections, library, playback, progress, scheduler },
    tlsFingerprint: options.tls?.fingerprint ?? null,
    version: FULL_VERSION,
  };

  const catalog = ctx.catalog = new CatalogService(ctx,discovery,now);
  const alerts = ctx.alerts = new WatchlistAlerts(ctx,catalog,now);
  scheduler.register({name:'watchlist-alerts', intervalMs:60000, initialDelayMs:30000,
    timeoutMs:55000, run:({signal})=>alerts.run(signal)});
  library.onSync = (instance, { items, removed }) => {
    host.emit('library.synced', { instance, items, removed });
    if (nextMatchTime(db, now()) <= now()) scheduler.wake('library-metadata');
  };
  host.onChanged = instance => {
    library.expire(instance);
    scheduler.wake('library-sync');
  };
  storage.onRequested = () => scheduler.wake('acquisitions');
  scheduler.register({
    name: 'acquisitions', intervalMs: 15_000, initialDelayMs: 5000, timeoutMs: 5 * 60_000,
    nextDue: at => db.get<{ due: number | null }>("SELECT min(next_at) due FROM acquisitions WHERE state='pending'")?.due ?? at + 86_400_000,
    async run({ signal }) {
      const total = { ready: 0, pending: 0, failed: 0 };
      for (const { id } of db.all<{ id: string }>("SELECT DISTINCT connection_id id FROM acquisitions WHERE state='pending'")) {
        const acquisition = connections.isServer(id) ? storage.forConnection(id).acquisition : undefined;
        const result = await acquisition?.resume(signal);
        if (!result) continue;
        for (const key of result.ready) await catalog.sources(id, key, { job: signal }).catch(() => signal.throwIfAborted());
        if (result.ready.length) catalog.publish(id);
        total.ready += result.ready.length;
        total.pending += result.pending;
        total.failed += result.failed;
      }
      return total;
    },
  });
  for (const { config: { id }, manifest, active } of storage.integrations) if (active) for (const task of manifest.tasks ?? [])
    scheduler.register({
      name: `extension:${id}:${task.id}`, intervalMs: task.everyMinutes * 60_000, initialDelayMs: 60_000, timeoutMs: 10 * 60_000,
      run: async ({ signal }) => { await host.call('task.run', id, { task: task.id }, { signal, timeoutMs: 10 * 60_000 }); },
    });
  const heldTitles = new Map<number, number>();
  // Popular titles are only worth loading when a source can look for them.
  const findsTitles = discovery.health().length > 1;
  if (config.catalog.token) {
    scheduler.register({name:'library-metadata',nextDue: at => Math.min(nextMatchTime(db, at), at + 3_600_000),initialDelayMs:1000,intervalMs:timing.libraryMetadataSeconds * 1000,timeoutMs:180000,
      run:async({signal})=>{
        const total = { matched: 0, unmatched: 0, failed: 0 };
        // Work through a large import in one go. The TMDB limit sets the pace, and titles appear along the way.
        const until = now() + 120_000;
        let after = 0;
        let caughtUp = false;
        do {
          const result = await matchLibrary(ctx, now, signal, { after });
          if (result.matched) catalog.publish(connections.server());
          total.matched += result.matched; total.unmatched += result.unmatched; total.failed += result.failed;
          if (result.failed) {
            caughtUp = nextMatchTime(db, now()) > now();
            break;
          }
          // Cached matches may complete without I/O. Give playback and cancellation a turn.
          await setImmediate();
          signal.throwIfAborted();
          // Recheck from the beginning at the end of a pass. A file behind
          // the cursor may have changed while an earlier lookup was in flight.
          after = result.nextAfter ?? 0;
          if (result.nextAfter == null) caughtUp = nextMatchTime(db, now()) > now();
        } while (!caughtUp && now() < until);
        if (caughtUp) await refreshLibraryTitles(ctx, now(), signal, heldTitles);
        return total;
      }});
    // The job keeps its saved due time, so wake it when a parser change queued a recheck.
    if (requeueAfterParserChange(ctx)) scheduler.wake('library-metadata');
    scheduler.register({name:'tmdb-pool',initialDelayMs:3000,intervalMs:(config.jobs.metadataHours ?? 24)*3600000,timeoutMs:1800000,
      run:({signal})=>catalog.metadata.pool(signal, findsTitles)});
    if (findsTitles && !db.get('SELECT 1 FROM titles WHERE in_discovery_pool=1')) scheduler.wake('tmdb-pool');
    scheduler.register({name:'tmdb-trending', initialDelayMs:6000, intervalMs:timing.trendingMinutes*60000,
      timeoutMs:60000, run:({signal})=>catalog.metadata.trending(signal)});
    scheduler.register({name:'title-details', initialDelayMs:30000, intervalMs:5*60000,
      timeoutMs:120000, run:({signal})=>catalog.metadata.complete(signal)});
    scheduler.register({name:'catalog-refresh',fixedCadence:true,initialDelayMs:15000,intervalMs:(config.jobs.discoverySeconds ?? 30)*1000,timeoutMs:90000,
      run:async ({signal})=>{
        const result = await catalog.refresh(signal);
        ctx.scan.record(db, now(), config.catalog);
        return result;
      }});
  }

  app.decorateRequest('auth', null);

  const failures = new WeakMap<object, string>();
  app.addHook('onResponse', async (req, reply) => {
    const { statusCode } = reply;
    // Every device asks for something several times a minute, so what worked is only worth a line while debugging.
    const level = statusCode >= 500 ? 'error' : [401, 403, 429].includes(statusCode) ? 'warn' : 'debug';
    req.log[level]({ code: failures.get(req), from: req.ip, ms: Math.round(reply.elapsedTime) }, `${req.method} ${redactUrl(req.url)} ${statusCode}`);
  });

  app.setErrorHandler((error, request, reply) => {
    const validation = (error as { validation?: unknown }).validation;
    if (validation) {
      return reply.code(400).send(errorBody(new ApiError('INVALID_REQUEST', { detail: (error as Error).message })));
    }
    // Fastify parser errors can include excerpts of the submitted payload.
    const status = (error as { statusCode?: number }).statusCode;
    if (status && [400, 413, 415].includes(status) && (error as Error).name !== 'ApiError') {
      return reply.code(status).send(errorBody(new ApiError('INVALID_REQUEST', { detail: 'Invalid request body.' })));
    }
    const apiError = toApiError(error);
    failures.set(request, apiError.code);
    // An error nobody expected. Its message may hold a request or an address, so it only shows while debugging.
    if (apiError.code === 'INTERNAL') request.log.debug({ err: error }, 'Unexpected error');
    if (apiError.retryAfterSeconds) reply.header('retry-after', String(apiError.retryAfterSeconds));
    return reply.code(apiError.statusCode).send(errorBody(apiError));
  });

  app.setNotFoundHandler((_req, reply) =>
    reply.code(404).send(errorBody(new ApiError('NOT_FOUND', { detail: 'No such endpoint' }))),
  );

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Sphynx Server',
        version: VERSION,
        description:
          'Catalog, availability and playback-resolution API for Catro. Video never passes through this server.',
      },
      components: {
        securitySchemes: {
          requestSecret: { type: 'http', scheme: 'bearer', description: 'One-time request secret from /v1/connection/requests' },
          session: { type: 'http', scheme: 'bearer', description: 'Device session token from /v1/connection/pair' },
        },
      },
    },
  });

  const polls = new LongPoll();
  app.addHook('preClose', async () => polls.close());
  app.addHook('onClose', async () => discovery.close());
  await app.register(async (scope) => {
    await liveRoutes(scope, ctx, catalog, polls, now);
    browseResponses(scope);
    await systemRoutes(scope, ctx);
    await connectionRoutes(scope, ctx, polls, now);
    await playbackRoutes(scope, ctx, catalog);
    await progressRoutes(scope, ctx, catalog);
    await catalogRoutes(scope,ctx,catalog);
    await notificationRoutes(scope,ctx,alerts);
  });

  app.get('/openapi.json', { schema: { hide: true } }, async () => app.swagger());

  return { app, ctx };
}
