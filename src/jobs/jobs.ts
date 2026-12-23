import { pruneBackups, pruneCatalog } from '../database/maintenance.ts';
import { schedule } from '../config/schedule.ts';
import type { Database } from '../database/db.ts';
import type { AppConfig } from '../config/config.ts';
import type { ConnectionService } from '../services/connections/connectionService.ts';
import type { LibraryService } from '../services/library/libraryService.ts';
import type { Scheduler } from './scheduler.ts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** Work that doesn't depend on the catalog. */
export function registerJobs(
  scheduler: Scheduler,
  deps: { config: AppConfig; db: Database; connections: ConnectionService; library: LibraryService },
): void {
  // Every library keeps its own interval. This only visits the ones that are due.
  scheduler.register({
    name: 'library-sync',
    intervalMs: 15_000,
    nextDue: now => deps.library.nextCheck() ?? now + DAY,
    // A very large folder tree can take this long. Other libraries wait, but playback never does.
    timeoutMs: 60 * MINUTE,
    initialDelayMs: 20_000,
    async run({ signal }) {
      // At background priority: playback requests always go first.
      try {
        const { added, removed, failed } = await deps.library.sync(deps.connections.server(), 'background', signal, { due: true });
        return { added, removed, failed: failed.length };
      } catch {
        return { added: 0, removed: 0, failed: 1 };
      }
    },
  });

  scheduler.register({
    name: 'session-cleanup',
    intervalMs: schedule(deps.config.catalog).cleanupHours * 60 * MINUTE,
    timeoutMs: MINUTE,
    initialDelayMs: 5 * MINUTE,
    async run() {
      return { removed: deps.connections.pruneSessions(30 * DAY) };
    },
  });

  scheduler.register({
    name: 'database-maintenance',
    intervalMs: schedule(deps.config.catalog).maintenanceHours * 60 * MINUTE,
    timeoutMs: 5 * MINUTE,
    initialDelayMs: 10 * MINUTE,
    async run({ signal }) {
      // Nothing lists these libraries regularly, so forget files remembered from playback.
      deps.db.run(`DELETE FROM library_items WHERE synced_at<:cutoff
        AND instance_id IN (SELECT id FROM storage_instances WHERE indexed=0)`, { cutoff: Date.now() - DAY });
      const removed = { observations: 0, releaseIds: 0, retired: 0 };
      // Clear the whole backlog in small batches, so requests waiting in line go in between.
      for (let more = true; more;) {
        const batch = pruneCatalog(deps.db, Date.now(), deps.config.catalog.restrictPool);
        removed.observations += batch.observations;
        removed.releaseIds += batch.releaseIds;
        removed.retired += batch.retired;
        more = batch.more;
        await new Promise(resolve => setImmediate(resolve));
        signal.throwIfAborted();
      }
      const backups = deps.db.file === ':memory:' ? 0 :
        pruneBackups(deps.config.dataDir, schedule(deps.config.catalog).backupKeep);
      deps.db.exec('PRAGMA optimize');
      deps.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      return {...removed, backups};
    },
  });
}
