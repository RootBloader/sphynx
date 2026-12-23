import { existsSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Database } from './db.ts';

export const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../migrations');

/** New databases start from `schema.sql`, which is this version. The steps before it are gone, so older databases are refused. */
const BASELINE = 36;

export class SchemaError extends Error {}

interface Migration {
  version: number;
  name: string;
  sql: string;
}

export function loadMigrations(dir = MIGRATIONS_DIR): Migration[] {
  return readdirSync(dir)
    .filter((file) => /^\d{3}_[a-z0-9_]+\.sql$/.test(file))
    .sort()
    .map((file) => ({
      version: Number(file.slice(0, 3)),
      name: file.slice(4, -4),
      sql: readFileSync(path.join(dir, file), 'utf8'),
    }));
}

/** The version this copy of Sphynx brings a database to. */
export const latestVersion = () => Math.max(BASELINE, ...loadMigrations().map(m => m.version));

export interface MigrationResult {
  applied: number[];
  backupFile?: string;
}

/**
 * Applies pending migrations in order, each in its own transaction. A new database starts from the baseline.
 * Before touching a database that already holds data, it writes a copy next to it,
 * so a failed upgrade can be undone by putting the copy back.
 */
export function migrate(db: Database, dir = MIGRATIONS_DIR): MigrationResult {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at INTEGER NOT NULL
  )`);
  const done = new Set(db.all<{ version: number }>('SELECT version FROM schema_migrations').map((r) => r.version));
  const schema = path.join(dir, 'schema.sql');
  const squashed = existsSync(schema);
  if (squashed && done.size > 0 && schemaVersion(db) < BASELINE)
    throw new SchemaError(`This database is from an older Sphynx. Schema version ${BASELINE} or later is required. Nothing was changed.`);
  const pending = loadMigrations(dir).filter((m) => !done.has(m.version));
  if (squashed && done.size === 0)
    pending.splice(0, pending.findLastIndex(m => m.version <= BASELINE) + 1, { version: BASELINE, name: 'schema', sql: readFileSync(schema, 'utf8') });
  else if (squashed) pending.splice(0, pending.length, ...pending.filter(m => m.version > schemaVersion(db)));
  if (pending.length === 0) return { applied: [] };

  let backupFile: string | undefined;
  if (done.size > 0 && db.file !== ':memory:') {
    backupFile = `${db.file}.pre-v${pending[0]!.version}.bak`;
    // A copy left by an earlier, failed run already holds the state before this version.
    // Only a finished copy gets the final name, so a start killed mid-copy cannot leave a bad one.
    if (!existsSync(backupFile)) {
      const partial = `${backupFile}.tmp`;
      rmSync(partial, { force: true });
      db.raw.exec(`VACUUM INTO '${partial.replaceAll("'", "''")}'`);
      renameSync(partial, backupFile);
    }
  }

  const applied: number[] = [];
  for (const migration of pending) {
    try {
      db.transaction(() => {
        db.exec(migration.sql);
        db.run('INSERT INTO schema_migrations (version, name, applied_at) VALUES (:v, :n, :t)', {
          v: migration.version,
          n: migration.name,
          t: Date.now(),
        });
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Migration ${migration.version} (${migration.name}) failed: ${reason}`);
    }
    applied.push(migration.version);
  }
  return backupFile ? { applied, backupFile } : { applied };
}

export function schemaVersion(db: Database): number {
  return db.get<{ v: number | null }>('SELECT MAX(version) AS v FROM schema_migrations')?.v ?? 0;
}
