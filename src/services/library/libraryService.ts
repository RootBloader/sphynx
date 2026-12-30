import { createHash } from 'node:crypto';
import type { Database } from '../../database/db.ts';
import { StorageError } from '../../providers/errors.ts';
import type { StorageItem, StorageProvider, StorageRegistry } from './storage.ts';
import { playableVideo } from '../../media/fileInfo.ts';
import type { Priority } from '../../../sdk/src/protocol.ts';
import { Coalescer } from '../../utils/coalesce.ts';

export interface SyncResult {
  connectionId: string;
  items: number;
  videoFiles: number;
  added: number;
  removed: number;
  /** Libraries that could not be listed. Their last good copy is unchanged. */
  failed: string[];
  durationMs: number;
}

/** A library file joined with what playback resolution needs. */
export interface LibraryFileRef {
  fileId: number;
  path: string;
  connectionId: string;
  /** The library that holds it. */
  instance: string;
  /** Listed regularly, so an older sighting is still trustworthy. */
  indexed: boolean;
  kind: string;
  /** When the file was last known to exist, and how long that stays good. */
  syncedAt: number;
  freshMs: number;
  item: string;
  file: string;
  providerFileId: number;
  contentId: string | null;
  /** Discovered releases known to contain exactly this file. */
  releases: string[];
  downloadPresent: boolean;
  name: string;
  sizeBytes: number | null;
  mimeType: string | null;
}


export function mediaKeyForFile(contentId: string | null, providerFileId: number): string | null {
  if (contentId?.includes(':')) contentId = createHash('sha256').update(contentId).digest('hex');
  if (!contentId || !/^[0-9a-z]{8,64}$/i.test(contentId)) return null;
  return `file:${contentId.toLowerCase()}:${providerFileId}`;
}

/** Saved progress uses `file:contentId:number` keys, so a numeric reference stays its own number. */
export function fileNumber(ref: string): number {
  const number = Number(ref);
  return Number.isSafeInteger(number) && number >= 0 && String(number) === ref
    ? number : parseInt(createHash('sha256').update(ref).digest('hex').slice(0, 12), 16);
}

/** Even a library that reports its own changes is read in full this often. */
const FULL_MS = 12 * 60 * 60_000;

export interface SyncOptions {
  /** Only libraries whose own interval has passed. */
  due?: boolean;
  /** Forget every shortcut. For when someone presses the button. */
  full?: boolean;
}

/**
 * Mirrors storage snapshots into SQLite. A failed scan keeps the last good copy.
 */
export class LibraryService {
  // Files confirmed while an older snapshot is in flight win over that snapshot.
  private readonly touched = new Map<string, Set<Set<string>>>();
  private readonly coalescer = new Coalescer<string, SyncResult>();
  private readonly listings = new Coalescer<string, Listed>();

  private readonly db: Database;
  private readonly now: () => number;
  readonly storage: StorageRegistry;
  onSync?: (instance: string, listed: Listed) => void;

  private readonly active = new Map<string, StorageProvider>();
  /** How long the last complete reading took, for libraries that can't say whether anything changed. */
  private readonly readings = new Map<string, number>();
  /** Progress of the listing in progress for one library. */
  listing(instance: string) {
    const provider = this.active.get(instance);
    return { scanning: !!provider, folders: provider?.visited };
  }
  get syncing() { return this.coalescer.size > 0; }

  constructor(db: Database, storage: StorageRegistry, now: () => number = Date.now) {
    this.db = db;
    this.storage = storage;
    this.now = now;
  }

  acquisition(id: string) { return this.storage.forConnection(id).acquisition; }

  canCheck(id: string) {
    return !!this.db.get(`SELECT 1 FROM account_acquirers a JOIN connections c ON c.id=a.connection_id AND c.credential_status='valid'
      WHERE a.connection_id=:id`, { id });
  }

  sync(connectionId: string, priority: Priority, signal?: AbortSignal, options: SyncOptions = {}): Promise<SyncResult> {
    return this.coalescer.run(connectionId + (options.due ? ':due' : options.full ? ':full' : ''), () => this.runSync(connectionId, priority, signal, options));
  }

  /** When the next of the server's libraries should be checked. */
  nextCheck(): number | null {
    const times = this.storage.server.filter(p => p.indexed).map(p => this.dueAt(p));
    return times.length ? Math.min(...times) : null;
  }
  dueAt({ id, busyUntil }: StorageProvider): number {
    const row = this.db.get<{ due: number }>('SELECT coalesce(checked_at+max(refresh_ms,:pause),0) due FROM storage_instances WHERE id=:id', { id, pause: this.pauseMs(id) });
    return Math.max(row?.due ?? 0, busyUntil);
  }
  /** A large folder tree must not be read nonstop, however short its interval. */
  pauseMs(instance: string) { return 10 * (this.readings.get(instance) ?? 0); }
  /** Check these libraries at the next opportunity, reading everything. */
  expire(instance?: string) {
    this.db.run('UPDATE storage_instances SET checked_at=NULL,full_at=NULL WHERE active=1 AND indexed=1 AND (:id IS NULL OR id=:id)', { id: instance ?? null });
  }

  /** Store one item found outside a listing. It never removes siblings or counts as a sync. */
  store(connectionId: string, instance: string, item: StorageItem) {
    this.db.transaction(() => this.upsertItem(connectionId, instance, item, this.now()));
    for (const set of this.touched.get(connectionId + instance) ?? []) set.add(item.kind + '\0' + item.ref);
  }

  private async runSync(connectionId: string, priority: Priority, signal: AbortSignal | undefined, { due, full }: SyncOptions): Promise<SyncResult> {
    const started = this.now();
    const { providers } = this.storage.forConnection(connectionId);
    const result: SyncResult = { connectionId, items: 0, videoFiles: 0, added: 0, removed: 0, failed: [], durationMs: 0 };
    const own = this.storage.server === providers;
    const indexed = providers.filter(p => p.indexed && (!due || !own || this.dueAt(p) <= started));
    if (due && !indexed.length && providers.some(p => p.indexed)) return result;
    let failure: unknown;
    // With nothing to list there is nothing to wait for.
    let synced = !indexed.length;
    for (const provider of indexed) {
      signal?.throwIfAborted();
      try {
        const listed = await this.syncInstance(connectionId, provider, priority, signal, full);
        result.items += listed.items;
        result.videoFiles += listed.videoFiles;
        result.added += listed.added;
        result.removed += listed.removed;
        synced = true;
      } catch (error) {
        signal?.throwIfAborted();
        // One unreachable library must not hold up the others.
        failure = error;
        result.failed.push(provider.id);
      }
    }
    this.db.run(
      `UPDATE connections SET library_sync_error=:error, updated_at=:now,
         library_synced_at=CASE WHEN :synced THEN max(:now,coalesce(library_synced_at,0)+1) ELSE library_synced_at END WHERE id=:id`,
      { id: connectionId, synced, now: this.now(), error: failure ? errorCode(failure) : null });
    if (failure && !synced) throw failure;
    result.durationMs = this.now() - started;
    return result;
  }

  /** The service's own change marker, when it still matches the last complete listing. */
  private async unchanged(provider: StorageProvider, signal?: AbortSignal): Promise<{ same: boolean; revision: string | null }> {
    if (!provider.revision) return { same: false, revision: null };
    const revision = await provider.revision(signal) || null;
    const known = this.db.get<{ revision: string | null; full_at: number | null; relist: number }>(
      'SELECT revision,full_at,relist FROM storage_instances WHERE id=:id', { id: provider.id });
    return { revision, same: !!revision && !!known && known.revision === revision && !known.relist && (known.full_at ?? 0) > this.now() - FULL_MS };
  }

  /**
   * Bring one library up to date. Nothing is removed unless a listing finished.
   * A background check of an unchanged library costs one request and one row.
   */
  async syncInstance(connectionId: string, provider: StorageProvider, priority: Priority, signal?: AbortSignal, full = false): Promise<Listed> {
    const { id: instance } = provider;
    const scope = connectionId + instance;
    const listed = await this.listings.run(scope, async () => {
      const started = this.now();
      const touched = new Set<string>();
      const sets = this.touched.get(scope) ?? new Set();
      this.touched.set(scope, sets.add(touched));
      this.active.set(instance, provider);
      const skipped = new Set<string>();
      const listed: Listed = { items: 0, videoFiles: 0, added: 0, removed: 0 };
      try {
        // Read the marker first. A change during the listing then causes another one, never a miss.
        const { same, revision } = await this.unchanged(provider, signal);
        if (same && !full && priority === 'background') {
          this.db.run('UPDATE storage_instances SET checked_at=:t,confirmed_at=:t,error=NULL WHERE id=:i', { i: instance, t: this.now() });
          return { ...listed, skipped: true };
        }
        // An unchanged revision needs no scan of the previous snapshot.
        const syncedAt = Math.max(started, 1 + (this.db.get<{ t: number | null }>(
          'SELECT max(synced_at) t FROM library_items WHERE connection_id=:c AND instance_id=:i', { c: connectionId, i: instance })?.t ?? 0));
        const last = this.db.get<{ t: number | null }>('SELECT full_at t FROM storage_instances WHERE id=:i', { i: instance })?.t ?? 0;
        const everything = full || last <= this.now() - FULL_MS;
        const began = this.now();
        for await (const page of provider.list(priority, signal, everything)) {
          signal?.throwIfAborted();
          for (const kind of page.skipped) skipped.add(kind);
          this.db.transaction(() => {
            for (const item of page.items) {
              if (touched.has(item.kind + '\0' + item.ref)) continue;
              listed.items++;
              const { videos, added } = this.upsertItem(connectionId, instance, item, syncedAt);
              listed.videoFiles += videos;
              listed.added += added;
            }
          });
        }
        this.readings.set(instance, revision ? 0 : this.now() - began);
        signal?.throwIfAborted();
        this.db.transaction(() => {
          // Items no longer listed are gone. Kinds the service skipped are left alone.
          listed.removed = this.db.run(
            `DELETE FROM library_items WHERE connection_id=:c AND instance_id=:i AND synced_at<:t
               AND source_kind NOT IN (SELECT value FROM json_each(:skipped))
               AND source_kind||char(0)||ref NOT IN (SELECT value FROM json_each(:keep))`,
            { c: connectionId, i: instance, t: syncedAt, skipped: JSON.stringify([...skipped]), keep: JSON.stringify([...touched]) }).changes;
          this.db.run(`UPDATE storage_instances SET listed_at=:t,checked_at=:now,error=NULL,relist=0,revision=:revision,
            full_at=CASE WHEN :everything THEN :now ELSE full_at END WHERE id=:i`,
            { t: syncedAt, now: this.now(), i: instance, everything, revision: skipped.size ? null : revision });
        });
      } catch (error) {
        // A listing that ran out of time waits for its next turn. One stopped with the server starts again.
        if (!signal?.aborted || /^timed out/.test((signal.reason as Error)?.message ?? ''))
          this.db.run('UPDATE storage_instances SET error=:error,checked_at=:now WHERE id=:i', { i: instance, now: this.now(), error: errorCode(error) });
        throw error;
      } finally {
        sets.delete(touched);
        this.active.delete(instance);
      }
      this.onSync?.(instance, listed);
      return listed;
    });
    // Someone asked for a real listing but joined a background check that didn't need one.
    if (listed.skipped && (full || priority === 'interactive')) return this.syncInstance(connectionId, provider, priority, signal, full);
    return listed;
  }

  /** Returns how many video files the item has, and whether it is new. */
  private upsertItem(connectionId: string, instance: string, item: StorageItem, syncedAt: number): { videos: number; added: number } {
    const row = this.db.get<{ id: number; added: number }>(
      `INSERT INTO library_items (connection_id, instance_id, source_kind, ref, release_id, name, size_bytes,
          download_state, download_present, provider_created_at, first_seen_at, synced_at)
       VALUES (:c, :i, :k, :ref, :contentId, :name, :size, :state, :present, :created, :now, :now)
       ON CONFLICT (connection_id, instance_id, source_kind, ref) DO UPDATE SET
         release_id = excluded.release_id, name = excluded.name, size_bytes = excluded.size_bytes,
         download_state = excluded.download_state, download_present = excluded.download_present,
         provider_created_at = excluded.provider_created_at, synced_at = max(synced_at, excluded.synced_at)
       RETURNING id, first_seen_at=:now added`,
      {
        c: connectionId,
        i: instance,
        k: item.kind,
        ref: item.ref,
        contentId: item.contentId ?? null,
        name: item.name,
        size: item.size ?? null,
        state: item.state ?? null,
        present: item.ready,
        created: item.createdAt ?? null,
        now: syncedAt,
      },
    )!;

    let videos = 0;
    const seen: string[] = [];
    for (const file of item.files ?? []) {
      const name = file.name || file.path.split('/').pop() || file.path;
      const video = playableVideo({ name: file.path, short_name: name, size: file.size, mimetype: file.mime, infected: file.infected });
      if (video) videos++;
      seen.push(file.ref);
      this.db.run(
        `INSERT INTO library_files (library_item_id, ref, provider_file_id, path, short_name, size_bytes, mime_type, is_video)
         VALUES (:item, :ref, :number, :path, :short, :size, :mime, :video)
         ON CONFLICT (library_item_id, ref) DO UPDATE SET
           path = excluded.path, short_name = excluded.short_name, size_bytes = excluded.size_bytes,
           mime_type = excluded.mime_type, is_video = excluded.is_video
         WHERE path IS NOT excluded.path OR short_name IS NOT excluded.short_name OR size_bytes IS NOT excluded.size_bytes
            OR mime_type IS NOT excluded.mime_type OR is_video IS NOT excluded.is_video`,
        { item: row.id, ref: file.ref, number: fileNumber(file.ref), path: file.path, short: name, size: file.size ?? null, mime: file.mime ?? null, video },
      );
    }
    // Files are unknown until a download finishes. Only prune when storage gave us a list.
    if (item.files) {
      this.db.run(
        `DELETE FROM library_files WHERE library_item_id = :item
         AND ref NOT IN (SELECT value FROM json_each(:refs))`,
        { item: row.id, refs: JSON.stringify(seen) },
      );
    }
    return { videos, added: row.added };
  }

  /** A file that belongs to this connection, or undefined. Ownership is part of the query. */
  file(connectionId: string, fileId: number): LibraryFileRef | undefined {
    const r = this.db.get<{
      file_id: number;
      path: string;
      connection_id: string;
      source_kind: string;
      synced_at: number;
      fresh_ms: number;
      instance_id: string;
      indexed: number;
      item_ref: string;
      file_ref: string;
      releases: string;
      provider_file_id: number;
      release_id: string | null;
      download_present: number;
      short_name: string;
      size_bytes: number | null;
      mime_type: string | null;
    }>(
      `SELECT f.id AS file_id, f.path, i.connection_id, i.source_kind, max(i.synced_at,coalesce(s.confirmed_at,0)) synced_at, s.fresh_ms, i.instance_id, s.indexed, i.ref AS item_ref, f.ref AS file_ref, f.provider_file_id, i.release_id,
              (SELECT json_group_array(release_id) FROM file_releases r WHERE r.file_id = :f AND r.connection_id = :c) AS releases, i.download_present, f.short_name, f.size_bytes, f.mime_type
       FROM library_files f JOIN library_items i ON i.id = f.library_item_id
       JOIN storage_instances s ON s.id = i.instance_id AND s.active = 1 AND s.relist = 0
       WHERE f.id = :f AND f.is_video = 1 AND i.connection_id = :c`,
      { f: fileId, c: connectionId },
    );
    if (!r || !playableVideo({ name: r.path, short_name: r.short_name, size: r.size_bytes, mimetype: r.mime_type }))
      return undefined;
    return {
      fileId: r.file_id,
      path: r.path,
      connectionId: r.connection_id,
      kind: r.source_kind,
      syncedAt: r.synced_at,
      freshMs: r.fresh_ms,
      instance: r.instance_id,
      indexed: r.indexed === 1,
      item: r.item_ref,
      file: r.file_ref,
      releases: JSON.parse(r.releases),
      providerFileId: r.provider_file_id,
      contentId: r.release_id,
      downloadPresent: r.download_present === 1,
      name: r.short_name,
      sizeBytes: r.size_bytes,
      mimeType: r.mime_type,
    };
  }
}

export interface Listed { items: number; videoFiles: number; added: number; removed: number; /** Nothing changed, so nothing was listed. */ skipped?: true }

const errorCode = (error: unknown) => error instanceof StorageError ? error.info.code : 'SYNC_FAILED';
