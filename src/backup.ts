// Writes a consistent copy of the database while the server keeps running.
//   docker compose exec sphynx node src/backup.ts /data
// The copy lands in DATA_DIR/backups/app-<timestamp>.db. Restore steps: docs/GUIDE.md.
import { pruneBackups } from './database/maintenance.ts';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { dataDirectory } from './config/dataDirectory.ts';
import { DatabaseSync } from 'node:sqlite';

const dataDir = dataDirectory(process.argv[2]);
const keep = Number(process.env.BACKUP_KEEP ?? 0);
const dir = path.join(dataDir, 'backups');
mkdirSync(dir, { recursive: true });

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const target = path.join(dir, `app-${stamp}.db`);
const db = new DatabaseSync(path.join(dataDir, 'app.db'), { readOnly: true });
db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
db.close();

// Normal retention is handled by the scheduled server maintenance job.
const removed = pruneBackups(dataDir, keep, false);
console.log(`Backup written: ${target}${removed ? ` (removed ${removed} older)` : ''}`);
