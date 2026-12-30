import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Closing a database releases its lock, and so does collecting one that nothing refers to.
const held = new Set<DatabaseSync>();

/**
 * Two programs on one data folder would overwrite each other's settings, so whoever changes it
 * holds a lock on a small file beside the database. The system drops the lock when the program
 * ends, even after a crash, and it also works between containers that share a volume.
 *
 * Returns how to let go, or who has the folder: a server and its dashboard port, or a console.
 */
export function claimFolder(dir: string, port: number | null, waitMs = 0): { release: () => void } | { port: number | null } {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(dir, 'server.lock'), { timeout: waitMs });
  try {
    db.exec('BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS owner (port INTEGER); DELETE FROM owner');
    db.prepare('INSERT INTO owner VALUES (?)').run(port);
    // The port has to be saved for others to read it. Taking the lock again keeps them out.
    db.exec('COMMIT; BEGIN IMMEDIATE');
    held.add(db);
    return { release: () => { if (held.delete(db)) db.close(); } };
  } catch (error) {
    try {
      // 5 is SQLITE_BUSY.
      if ((error as { errcode?: number }).errcode !== 5) throw error;
      try { return { port: (db.prepare('SELECT port FROM owner').get() as { port: number | null } | undefined)?.port ?? null }; }
      // Its owner is only just saving the port.
      catch { return { port: null }; }
    } finally { db.close(); }
  }
}
