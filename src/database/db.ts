import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

export type Params = Record<string, SQLInputValue | boolean | undefined>;

/**
 * A thin typed layer over node:sqlite. Statements are prepared once and cached.
 * Booleans become 0/1 and undefined becomes NULL, so callers can pass plain objects.
 */
export class Database {
  readonly raw: DatabaseSync;
  readonly file: string;
  private readonly statements = new Map<string, StatementSync>();
  private savepointDepth = 0;

  constructor(file: string) {
    this.file = file;
    if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
    // The wait has to apply from the first statement. A server that is closing locks the file for a moment.
    this.raw = new DatabaseSync(file, { enableForeignKeyConstraints: true, timeout: 5000 });
    this.raw.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -16384;
    `);
  }

  private statement(sql: string): StatementSync {
    let stmt = this.statements.get(sql);
    if (!stmt) {
      stmt = this.raw.prepare(sql);
      this.statements.set(sql, stmt);
    }
    return stmt;
  }

  all<T>(sql: string, params: Params = {}): T[] {
    return this.statement(sql).all(normalize(params)) as T[];
  }

  get<T>(sql: string, params: Params = {}): T | undefined {
    return this.statement(sql).get(normalize(params)) as T | undefined;
  }

  run(sql: string, params: Params = {}): { changes: number; lastInsertRowid: number } {
    const result = this.statement(sql).run(normalize(params));
    return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) };
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  /** Runs fn atomically. Nested calls become savepoints. */
  transaction<T>(fn: () => T): T {
    const name = `sp_${this.savepointDepth}`;
    const outer = this.savepointDepth === 0;
    this.raw.exec(outer ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${name}`);
    this.savepointDepth++;
    try {
      const result = fn();
      this.raw.exec(outer ? 'COMMIT' : `RELEASE ${name}`);
      return result;
    } catch (error) {
      this.raw.exec(outer ? 'ROLLBACK' : `ROLLBACK TO ${name}; RELEASE ${name}`);
      throw error;
    } finally {
      this.savepointDepth--;
    }
  }

  close(): void {
    this.statements.clear();
    if (this.raw.isOpen) this.raw.close();
  }
}

function normalize(params: Params): Record<string, SQLInputValue> {
  const out: Record<string, SQLInputValue> = {};
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) out[key] = null;
    else if (typeof value === 'boolean') out[key] = value ? 1 : 0;
    else out[key] = value;
  }
  return out;
}
