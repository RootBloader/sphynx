import path from 'node:path';
import { clearWork, swapIn, type Staged } from './admin/backups.ts';
import { activity, logActivity, logOf } from './admin/events.ts';
import { rollBack } from './admin/packages.ts';
import { resetLibrary } from './admin/resetLibrary.ts';
import { management, type RestoreResult } from './admin/server.ts';
import { addresses } from './admin/state.ts';
import { buildApp, VERSION } from './app.ts';
import { ConfigError } from './config/config.ts';
import { openStore } from './config/store.ts';
import { Database } from './database/db.ts';
import { migrate, SchemaError } from './database/migrations.ts';
import { ExtensionHost } from './extensions/host.ts';
import type { Logger } from './logging.ts';
import type { StoredSettings } from './management.ts';
import { loadTls } from './security/tls.ts';
import { FULL_VERSION } from './version.ts';

export interface ServerOptions {
  dir: string;
  /** Where the dashboard listens. */
  port: number;
  log: Logger;
  /**
   * Opens the data for the console while the server is stopped. The dashboard's routes work, but
   * nothing listens, no job runs and no extension stays running.
   */
  offline?: boolean;
}
type Restore = (staged: Staged, id: string) => void;
type Start = ServerOptions & { restored?: RestoreResult; restore: Restore };

/** Starts everything on the current data. A start that fails closes what it had opened, so another can follow. */
async function serve(options: Start) {
  const closers: (() => unknown)[] = [];
  const close = async () => {
    // One part that fails to stop must not leave the database open.
    for (const step of closers.splice(0).reverse()) try { await step(); } catch { /* stopping anyway */ }
  };
  try { return { ...await start(options, closers), close }; }
  catch (error) { await close(); throw error; }
}

async function start({ dir, port, log, offline = false, restored, restore }: Start, closers: (() => unknown)[]) {
  const began = performance.now();
  const db = new Database(path.join(dir, 'app.db'));
  closers.push(() => db.close());
  logActivity(db, log);
  migrate(db);
  const store = openStore(db, dir);
  const tls = offline ? null : loadTls(store.config());
  const build = (s: StoredSettings) => buildApp({ store, config: store.config(s), db, tls, host, logger: log });
  // Extensions outlive the API around them, so saving a setting never interrupts the others.
  const host = new ExtensionHost({ db, packages: store.packages, version: VERSION, logger: log });
  const run = (s: StoredSettings, strict?: boolean) => host.apply(offline ? { packages: s.packages, integrations: [] } : s, strict);
  closers.push(() => db.exec('PRAGMA wal_checkpoint(TRUNCATE)'), () => host.close());
  for (const id of store.updated) {
    try { await host.check(id, store.read().packages); }
    catch {
      const settings = store.read();
      const { name, version } = rollBack(settings, host, id);
      // Not held back for good: the next start tries again, and so does the next Sphynx version.
      settings.packages.find(p => p.id === id)!.held = false;
      store.write(settings);
      activity(db, 'Extensions', `The update of ${name} didn’t start. It stays on ${version}.`, true);
    }
  }
  // One broken extension must not keep the server from starting. The dashboard shows it.
  await run(store.read(), false);
  let client = await build(store.read());
  closers.push(() => client.app.close(), () => client.ctx.services.scheduler.stop());
  let provisioning: Promise<void> | undefined;
  let provisioner = new AbortController();
  closers.push(() => { provisioner.abort(); return provisioning; });
  /** List libraries that are new or changed, without making anyone wait for it. */
  function provision() {
    if (offline) return;
    const { connections, library } = client.ctx.services;
    const { signal } = provisioner = new AbortController();
    const id = connections.server();
    const due = !db.get('SELECT 1 FROM connections WHERE id=:id AND library_synced_at IS NOT NULL', { id }) ||
      db.get('SELECT 1 FROM storage_instances WHERE active=1 AND indexed=1 AND (listed_at IS NULL OR relist=1) AND id IN (SELECT value FROM json_each(:ids))',
        { ids: JSON.stringify(library.storage.server.map(p => p.id)) });
    const listed = !!due && library.storage.server.some(p => p.indexed);
    provisioning = (async () => {
      if (due) {
        const { failed } = await library.sync(id, 'background', signal, { due: true });
        if (listed) activity(db, 'Library', failed.length ? 'One library could not be listed' : 'Library synced', !!failed.length);
      }
    })().catch(() => { if (!signal.aborted) activity(db, 'Library', 'Library sync failed', true); });
  }
  async function listen({ app, ctx }: typeof client) {
    if (offline) return app.ready();
    const { host, port } = ctx.config;
    // Fastify announces every network address, again after each saved setting. announce() does it once.
    const { level } = app.log;
    app.log.level = 'warn';
    try { await app.listen({ host, port }); } finally { app.log.level = level; }
  }
  const work = () => { if (!offline) client.ctx.services.scheduler.start(); };
  async function apply(next: StoredSettings, operation?: 'reset-library') {
    provisioner.abort();
    await provisioning;
    const previous = store.read();
    // A new extension version must start before anything else changes.
    await run(next);
    let replacement: typeof client;
    try { replacement = await build(next); }
    catch (error) { await run(previous, false); throw error; }
    await client.ctx.services.scheduler.stop();
    await client.app.close();
    try {
      await listen(replacement);
      if (operation === 'reset-library') resetLibrary(db, dir);
      else store.write(next);
      client = replacement;
    } catch {
      await replacement.app.close();
      await run(previous, false);
      client = await build(previous);
      await listen(client);
      throw Error('Could not apply settings');
    } finally {
      work();
    }
    store.packages.prune(next.packages);
    provision();
  }

  const admin = management(port, store, () => client.ctx, apply, { restored, restore });
  closers.push(() => admin.close());
  const configured = () => !!store.read().adminHash;
  if (offline) return { db, admin, configured };
  // Compose publishes this container listener only to the host's loopback interface.
  await admin.listen({ host: process.env.SPHYNX_DOCKER_DASHBOARD === '1' ? '0.0.0.0' : '127.0.0.1', port });
  await listen(client);
  work();
  provision();
  host.emit('server.started', { version: VERSION });
  announce();
  return { db, admin, configured };

  function announce() {
    const { host, port: clientPort } = client.ctx.config, own = host === '0.0.0.0' ? addresses() : [host];
    log.info(`Sphynx ${FULL_VERSION} is ready in ${((performance.now() - began) / 1000).toFixed(1)} seconds`);
    log.info(`Dashboard: http://127.0.0.1:${port}`);
    log.info(own.length ? `Address for Catro: ${own.map(a => `${a}:${clientPort}`).join(' or ')}` : `Devices connect on port ${clientPort}`);
    if (tls) log.info(`Certificate SHA-256: ${tls.fingerprint}`);
    if (!configured()) log.warn('Open the dashboard or run “sphynx setup” to choose an administrator password');
  }
}

/** Why Sphynx can't start, for someone who can fix it. */
export function startProblem(error: unknown, dashboardPort: number): string {
  if (error instanceof ConfigError || error instanceof SchemaError) return error.message;
  const { code, port, errcode } = error as { code?: string; port?: number; errcode?: number };
  // 5 is SQLITE_BUSY.
  if (errcode === 5) return 'Another program is using the database in the data folder.';
  if (port && (code === 'EADDRINUSE' || code === 'EACCES')) {
    const why = code === 'EACCES' ? `Sphynx isn’t allowed to open port ${port} here.` : `Another program is using port ${port}.`;
    return `${why} Choose another one with ${port === dashboardPort ? '“npm start -- --admin-port 8789”' : '“./sphynx set port 8787”'}.`;
  }
  return 'Sphynx couldn’t start. Check its storage and certificate.';
}

/** Sphynx on one data folder. After a restore, it starts again on the new data. */
export async function openServer(options: ServerOptions) {
  const { dir, port, log } = options;
  clearWork(dir);
  const { promise: broken, reject: fail } = Promise.withResolvers<never>();
  broken.catch(() => {});
  let restoring = Promise.resolve();
  const restore: Restore = (staged, id) => { restoring = replaceData(staged, id).catch(fail); };
  let server = await serve({ ...options, restore });

  /** Restart on a restored backup. If it can't start, everything returns to how it was. */
  async function replaceData(staged: Staged, id: string) {
    log.info('Restarting with the restored backup');
    // A server that was never set up has nothing worth keeping.
    const keep = server.configured();
    await server.close();
    let undo: (() => void) | undefined, failed = false;
    try {
      undo = swapIn(dir, staged, keep);
      server = await serve({ ...options, restore, restored: { id } });
    } catch (error) {
      failed = true;
      undo?.();
      const { code, port: taken } = error as { code?: string; port?: number };
      const reason = error instanceof ConfigError || error instanceof SchemaError ? error.message
        : code === 'EADDRINUSE' ? `The backup uses port ${taken}, which another program on this computer is using.`
        : code === 'EACCES' && taken ? `The backup uses port ${taken}, which Sphynx isn’t allowed to open here.`
        : 'Sphynx couldn’t start with this backup.';
      server = await serve({ ...options, restore, restored: { id, error: `${reason} Nothing was changed.` } });
    }
    activity(server.db, 'Database', failed ? 'A backup couldn’t be restored. Nothing was changed.' : 'Backup restored', failed);
    clearWork(dir);
  }

  return {
    port,
    get admin() { return server.admin; },
    configured: () => server.configured(),
    /** Rejects when Sphynx could start with neither the restored data nor the old. */
    broken,
    /** Settles once a restore that was asked for is over. */
    restored: () => restoring,
    async close() { await restoring; await server.close(); },
  };
}
