import { spawn } from 'node:child_process';
import path from 'node:path';
import { dataDirectory } from './config/dataDirectory.ts';
import { parseArgs } from 'node:util';
import { openStore } from './config/store.ts';
import { ConfigError } from './config/config.ts';
import { Database } from './database/db.ts';
import { migrate, SchemaError } from './database/migrations.ts';
import { loadTls } from './security/tls.ts';
import { buildApp, VERSION } from './app.ts';
import { ExtensionHost } from './extensions/host.ts';
import { resetLibrary } from './admin/resetLibrary.ts';
import { rollBack } from './admin/packages.ts';
import { management, type RestoreResult } from './admin/server.ts';
import { clearWork, swapIn, type Staged } from './admin/backups.ts';
import { activity } from './admin/events.ts';
import type { StoredSettings } from './management.ts';

type Restore = (staged: Staged, id: string) => void;
interface Options { dir: string; port: number; open: boolean; restored?: RestoreResult; restore: Restore }

/** Starts everything on the current data. A start that fails closes what it had opened, so another can follow. */
async function serve(options: Options) {
  const closers: (() => unknown)[] = [];
  const close = async () => {
    // One part that fails to stop must not leave the database open.
    for (const step of closers.splice(0).reverse()) try { await step(); } catch { /* stopping anyway */ }
  };
  try { return { ...await start(options, closers), close }; }
  catch (error) { await close(); throw error; }
}

async function start({ dir, port, open, restored, restore }: Options, closers: (() => unknown)[]) {
  const db = new Database(path.join(dir, 'app.db'));
  closers.push(() => db.close());
  migrate(db);
  const store = openStore(db, dir);
  const tls = loadTls(store.config());
  const build = (s: StoredSettings) => buildApp({ store, config: store.config(s), db, tls, host });
  // Extensions outlive the API around them, so saving a setting never interrupts the others.
  const host = new ExtensionHost({ db, packages: store.packages, version: VERSION });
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
  await host.apply(store.read(), false);
  let client = await build(store.read());
  closers.push(() => client.app.close(), () => client.ctx.services.scheduler.stop());
  let provisioning: Promise<void> | undefined;
  let provisioner = new AbortController();
  closers.push(() => { provisioner.abort(); return provisioning; });
  /** List libraries that are new or changed, without making anyone wait for it. */
  function provision() {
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
  async function listen(instance: typeof client) {
    const { host, port } = instance.ctx.config;
    await instance.app.listen({ host, port });
  }
  async function apply(next: StoredSettings, operation?: 'reset-library') {
    provisioner.abort();
    await provisioning;
    const previous = store.read();
    // A new extension version must start before anything else changes.
    await host.apply(next);
    let replacement: typeof client;
    try { replacement = await build(next); }
    catch (error) { await host.apply(previous, false); throw error; }
    await client.ctx.services.scheduler.stop();
    await client.app.close();
    try {
      await listen(replacement);
      if (operation === 'reset-library') resetLibrary(db, dir);
      else store.write(next);
      client = replacement;
    } catch {
      await replacement.app.close();
      await host.apply(previous, false);
      client = await build(previous);
      await listen(client);
      throw Error('Could not apply settings');
    } finally {
      client.ctx.services.scheduler.start();
    }
    store.packages.prune(next.packages);
    provision();
  }

  const admin = management(port, store, () => client.ctx, apply, { restored, restore });
  closers.push(() => admin.close());
  // Compose publishes this container listener only to the host's loopback interface.
  const adminHost = process.env.SPHYNX_DOCKER_DASHBOARD === '1' ? '0.0.0.0' : '127.0.0.1';
  await admin.listen({ host: adminHost, port });
  await listen(client);
  client.ctx.services.scheduler.start();
  provision();
  host.emit('server.started', { version: VERSION });
  const url = 'http://127.0.0.1:' + port;
  console.log('Sphynx Server', client.ctx.version, '· Local management', url);
  if (tls) console.log('Sphynx certificate SHA-256', tls.fingerprint);
  if (!store.read().adminHash) {
    console.log('Open the dashboard to choose an administrator password.');
    if (process.stdout.isTTY && open) {
      const program =
        process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
      spawn(program, [url], { stdio: 'ignore', detached: true })
        .on('error', () => {})
        .unref();
    }
  }
  return { db, configured: () => !!store.read().adminHash };
}

async function main() {
  process.umask(0o077);
  const { values } = parseArgs({
    options: { 'data-dir': { type: 'string' }, 'admin-port': { type: 'string' }, 'no-open': { type: 'boolean' } },
  });
  const dir = dataDirectory(values['data-dir']);
  const port = Number(values['admin-port'] ?? 8788);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError('Invalid dashboard port.');
  clearWork(dir);
  let restoring = Promise.resolve();
  const restore: Restore = (staged, id) => {
    restoring = replaceData(staged, id).catch(error => { report(error); process.exit(1); });
  };
  const options = { dir, port, restore };
  let server = await serve({ ...options, open: !values['no-open'] });

  /** Restart on a restored backup. If it can't start, everything returns to how it was. */
  async function replaceData(staged: Staged, id: string) {
    // A server that was never set up has nothing worth keeping.
    const keep = server.configured();
    await server.close();
    let undo: (() => void) | undefined, failed: unknown;
    try {
      undo = swapIn(dir, staged, keep);
      server = await serve({ ...options, open: false, restored: { id } });
    } catch (error) {
      failed = error;
      undo?.();
      const { code, port: taken } = error as { code?: string; port?: number };
      const reason = error instanceof ConfigError || error instanceof SchemaError ? error.message
        : code === 'EADDRINUSE' ? `The backup uses port ${taken}, which another program on this computer is using.`
        : code === 'EACCES' && taken ? `The backup uses port ${taken}, which Sphynx isn’t allowed to open here.`
        : 'Sphynx couldn’t start with this backup.';
      server = await serve({ ...options, open: false, restored: { id, error: `${reason} Nothing was changed.` } });
    }
    activity(server.db, 'Database', failed ? 'A backup couldn’t be restored. Nothing was changed.' : 'Backup restored', !!failed);
    clearWork(dir);
  }

  let closing = false;
  async function stop() {
    if (closing) return;
    closing = true;
    setTimeout(() => process.exit(1), 25000).unref();
    await restoring;
    await server.close();
    process.exit(0);
  }
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => void stop());
}

function report(error: unknown) {
  console.error(
    error instanceof ConfigError || error instanceof SchemaError ? error.message : 'Server startup failed. Check listener ports, storage and TLS.',
  );
}
main().catch(error => { report(error); process.exit(1); });
