import type { Database } from '../database/db.ts';
import { connectionIdFor, type DerivedKeys } from '../security/crypto.ts';

/** The account that every paired device and profile belongs to. Created once, before any storage has to exist. */
export function serverAccount(db: Database, keys: DerivedKeys, now = Date.now()): string {
  const found = db.get<{ id: string }>('SELECT connection_id id FROM server_account');
  if (found) return found.id;
  const id = connectionIdFor('server', 'default', keys.connectionIdKey);
  db.transaction(() => {
    db.run(`INSERT OR IGNORE INTO connections(id,created_at,updated_at)
      VALUES(:id,:now,:now)`, { id, now });
    db.run('INSERT INTO server_account(id,connection_id) VALUES(1,:id)', { id });
  });
  return id;
}
