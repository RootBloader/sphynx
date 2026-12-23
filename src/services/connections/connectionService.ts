import type { Database } from '../../database/db.ts';
import {
  hashToken,
  newSessionToken,
  type DerivedKeys,
} from '../../security/crypto.ts';
import { serverAccount } from '../../config/account.ts';
import { ApiError } from '../../api/errors.ts';

export interface AuthContext {
  connectionId: string;
  sessionId: number;
  profileId: string;
}

export interface DeviceInfo {
  profileId?: string;
  deviceName?: string | undefined;
  platform?: string | undefined;
}

const DAY = 86_400_000;
const IDLE_MS = 30 * DAY;
const LIFETIME_MS = 180 * DAY;
export const ACTIVE = 'revoked_at IS NULL AND last_seen_at > :idle AND created_at > :oldest';

export function sessionWindow(now: number) {
  return { idle: now - IDLE_MS, oldest: now - LIFETIME_MS };
}

const MAX_SESSIONS_PER_CONNECTION = 25;
const LAST_SEEN_WRITE_INTERVAL_MS = 60_000;

/**
 * A connection is an account: it owns device sessions, profiles' history and library rows. The
 * server has exactly one, which no provider credential can change or sign out.
 */
export class ConnectionService {
  private readonly db: Database;
  private readonly keys: DerivedKeys;
  private readonly now: () => number;

  constructor(db: Database, keys: DerivedKeys, now: () => number = Date.now) {
    this.db = db;
    this.keys = keys;
    this.now = now;
  }

  private serverId() { return this.db.get<{ id: string }>('SELECT connection_id id FROM server_account')?.id; }

  server(): string { return serverAccount(this.db, this.keys, this.now()); }
  isServer(id: string) { return id === this.serverId(); }

  /** Sign a device in to the server's account. Works even while every library is unreachable. */
  pair(device: DeviceInfo) {
    return this.save(this.server(), device);
  }

  /** Throws unless this account may use its storage. */
  requireValid(id: string) {
    if (!this.db.get("SELECT 1 FROM connections WHERE id=:id AND credential_status='valid'", { id }))
      throw new ApiError('STORAGE_MISCONFIGURED', { status: 409, text: 'The server’s storage isn’t ready. Check the Sphynx dashboard for details.' });
  }

  private save(connectionId: string, device: DeviceInfo) {
    const sessionToken = newSessionToken();
    const now = this.now();

    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO connections (id, credential_status, created_at, updated_at) VALUES (:id, 'valid', :now, :now)
         ON CONFLICT (id) DO UPDATE SET credential_status = 'valid', updated_at = excluded.updated_at`,
        { id: connectionId, now },
      );
      this.insertSession(connectionId, device, sessionToken, now);
    });

    return { connectionId, sessionToken };
  }

  /** An already authenticated viewer can enroll a device without sharing storage credentials. */
  enroll(auth: AuthContext, deviceName: string) {
    const { connectionId, profileId } = auth;
    const sessionToken = newSessionToken();
    this.requireValid(connectionId);
    this.db.transaction(() => {
      this.insertSession(connectionId, { profileId, deviceName, platform: 'tvos' }, sessionToken, this.now());
    });
    return { sessionToken };
  }

  private insertSession(connectionId: string, device: DeviceInfo, sessionToken: string, now: number) {
    this.db.run(
      `INSERT INTO device_sessions (connection_id, profile_id, token_hash, device_name, platform, created_at, last_seen_at)
       VALUES (:id, :profile, :hash, :name, :platform, :now, :now)`,
      {
        id: connectionId,
        profile: device.profileId ?? 'default',
        hash: hashToken(sessionToken),
        name: device.deviceName?.slice(0, 80),
        platform: device.platform?.slice(0, 20),
        now,
      },
    );
    // Keep the newest sessions only; an abandoned device should not hold access forever.
    this.db.run(
      `UPDATE device_sessions SET revoked_at = :now
       WHERE connection_id = :id AND profile_id=:profile AND revoked_at IS NULL AND id NOT IN (
         SELECT id FROM device_sessions WHERE connection_id = :id AND profile_id=:profile AND revoked_at IS NULL
         ORDER BY last_seen_at DESC, id DESC LIMIT :keep)`,
      { id: connectionId, profile: device.profileId ?? 'default', now, keep: MAX_SESSIONS_PER_CONNECTION },
    );
  }

  /** Resolves a bearer token to its connection, or null. */
  authenticate(token: string): AuthContext | null {
    if (!token.startsWith('sst_') || token.length > 100) return null;
    const now = this.now();
    const row = this.db.get<{ id: number; connection_id: string; profile_id: string; last_seen_at: number }>(
      `SELECT s.id, s.connection_id, s.profile_id, s.last_seen_at FROM device_sessions s
       JOIN connections c ON c.id = s.connection_id
       WHERE s.token_hash = :hash AND s.revoked_at IS NULL
         AND s.last_seen_at > :idle AND s.created_at > :oldest AND c.credential_status != 'removed'`,
      { hash: hashToken(token), ...sessionWindow(now) },
    );
    if (!row) return null;
    if (now - row.last_seen_at > LAST_SEEN_WRITE_INTERVAL_MS) {
      this.db.run('UPDATE device_sessions SET last_seen_at = :now WHERE id = :id', { now, id: row.id });
    }
    return { connectionId: row.connection_id, profileId: row.profile_id, sessionId: row.id };
  }

  /** Signs this device out. Watch progress stays, so signing in again brings it back. */
  disconnect(ctx: AuthContext): void {
    this.db.run('UPDATE device_sessions SET revoked_at = :now WHERE id = :id', { now: this.now(), id: ctx.sessionId });
  }

  pruneSessions(olderThanMs: number): number {
    const now = this.now();
    return this.db.run(
      `DELETE FROM device_sessions WHERE revoked_at < :cutoff OR (revoked_at IS NULL AND NOT (${ACTIVE}))`,
      { cutoff: now - olderThanMs, ...sessionWindow(now) },
    ).changes;
  }
}
