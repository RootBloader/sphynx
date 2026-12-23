import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { AcquisitionStatus, AvailableRelease, Receipt, ReleaseFile } from '../../../sdk/src/protocol.ts';
import { summarize } from '../../admin/events.ts';
import { ApiError } from '../../api/errors.ts';
import { AvailabilityBatch, type CheckAvailability, type Hits } from '../../catalog/availabilityBatch.ts';
import { episodeFileLabel } from '../../catalog/libraryMetadata.ts';
import type { Schedule } from '../../config/schedule.ts';
import type { Candidate, PlayKey, Preparation } from '../../contracts.ts';
import type { Database } from '../../database/db.ts';
import { nonVideoName, playableVideo } from '../../media/fileInfo.ts';
import { StorageError } from '../../providers/errors.ts';
import type { TtlCache } from '../../utils/coalesce.ts';
import type { LibraryService } from '../library/libraryService.ts';
import { unplayableReleaseIds, type AcquisitionAccess, type Prepare, type StorageProvider } from '../library/storage.ts';
import { reconcile } from './reconcile.ts';

const MINUTE = 60_000;
const GIVE_UP_MS = 24 * 60 * MINUTE;
const IMPORT_LIMIT_MS = 7 * GIVE_UP_MS;
const RETRIES = [15, 30, 60, 120, 300, 600];

/** A configured service that can check releases and add them to one library. */
export interface Acquirer {
  readonly id: string;
  /** Availability answers are stored under this name. */
  readonly scope: string;
  readonly name: string;
  readonly batch: number;
  readonly destination: StorageProvider;
  /** The destination lists a release under the reference in its receipt, or by its release ID. */
  readonly native: boolean;
  readonly instant: boolean;
  readonly requests: boolean;
  accepts(releaseId: string): boolean;
  cancel?(releaseId: string, receipt: Receipt, signal: AbortSignal): Promise<void>;
  readonly busy: boolean;
  check(releaseIds: string[], background: boolean, signal: AbortSignal): Promise<Map<string, AvailableRelease>>;
  add(releaseId: string, name: string | undefined, signal: AbortSignal, mode: 'playback' | 'import'): Promise<Receipt>;
  status(releaseId: string, receipt: Receipt, signal: AbortSignal): Promise<AcquisitionStatus>;
}

interface Options {
  db: Database;
  /** The account this belongs to. */
  connection: string;
  /** In the administrator's order. Earlier services are asked first. */
  acquirers: readonly Acquirer[];
  library: () => LibraryService;
  timers: Schedule;
  /** Requests in progress. Shared across rebuilt instances of this object. */
  registrations: TtlCache<string, Promise<Receipt>>;
  now: () => number;
  onRequested?: () => void;
  onReady?: (acquirer: string, key: PlayKey) => void;
}

interface Pending {
  request_id: string | null; title: string | null; phase: AcquisitionStatus['state'] | null; progress: number | null;
  instance_id: string; destination_id: string; releaseId: string; media_key: PlayKey; name: string | null;
  receipt: string; files: string | null; state: 'pending' | 'ready' | 'failed'; started_at: number; attempts: number;
}

/** Stop waiting when this caller gives up. The shared work continues for the others. */
function within<T>(work: Promise<T>, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export class Acquisition implements AcquisitionAccess {
  readonly #o: Options;
  constructor(options: Options) { this.#o = options; }

  get importers() { return this.#o.acquirers.filter(a => a.requests); }

  eligible(releaseId: string, importing: boolean) {
    if (this.#o.acquirers.some(a => (importing ? a.requests : a.instant) && a.accepts(releaseId))) return true;
    // Once a transfer is done its storage files are playable even if the
    // original importer never offers instant playback.
    return !importing && !!this.#o.db.get(
      'SELECT 1 FROM file_releases WHERE connection_id=:c AND release_id=:id LIMIT 1',
      { c: this.#o.connection, id: releaseId });
  }

  /** Dashboard data never includes the provider receipt, source URL or internal release ID. */
  #summary(row: Pending) {
    const service = this.importers.find(a => a.id === row.instance_id && a.destination.id === row.destination_id);
    const state = row.state === 'pending' ? row.phase ?? 'preparing' : row.phase === 'cancelled' ? 'cancelled' : row.state;
    return {
      id: row.request_id!, key: row.media_key, title: row.title!, name: row.name ?? row.title!, state,
      createdAt: row.started_at, canCancel: row.state === 'pending' && row.phase !== 'processing' && !!service?.cancel,
      ...(row.state === 'pending' && row.progress != null && { progress: row.progress }),
    };
  }

  /** Whether an import is unfinished, even one whose service is off. */
  get waiting() {
    const { db, connection } = this.#o;
    return !!db.get("SELECT 1 FROM acquisitions WHERE connection_id=:c AND state='pending' AND request_id IS NOT NULL LIMIT 1", { c: connection });
  }

  imports() {
    const { db, connection } = this.#o;
    return db.all<Pending>(`SELECT * FROM acquisitions WHERE connection_id=:c AND request_id IS NOT NULL
      ORDER BY state='pending' DESC,started_at DESC LIMIT 100`, { c: connection }).map(row => this.#summary(row));
  }

  /** Read only the oldest active dashboard import for this play key. Only the scheduler contacts the provider. */
  preparation(connection: string, key: PlayKey): Preparation | undefined {
    if (connection !== this.#o.connection) return;
    // An import whose service is turned off makes no progress, so it isn't shown to viewers.
    const row = this.#o.db.get<Pick<Pending, 'phase' | 'progress'>>(
      `SELECT phase, progress FROM acquisitions
        WHERE connection_id=:connection AND media_key=:key AND state='pending' AND request_id IS NOT NULL
          AND instance_id IN (SELECT value FROM json_each(:services))
        ORDER BY started_at, request_id LIMIT 1`, { connection, key, services: JSON.stringify(this.importers.map(a => a.id)) });
    if (!row) return;
    const { phase, progress } = row;
    const state = phase === 'queued' || phase === 'transferring' || phase === 'processing' ? phase : 'preparing';
    return { state, ...(progress != null && { progress }) };
  }

  async startImport(service: Acquirer, key: PlayKey, title: string, release: Candidate) {
    const { releaseId, name } = release;
    if (!this.importers.includes(service) || !service.accepts(releaseId) || release.libraryFileId)
      throw new ApiError('RELEASE_UNAVAILABLE');
    const prior = this.#pending(service, releaseId);
    if (prior?.state === 'pending') {
      if (prior.destination_id !== service.destination.id || !prior.request_id) throw new ApiError('FILE_PENDING');
      return this.#summary(prior);
    }
    if (prior?.state === 'ready' && this.#linked(releaseId, service.destination.id))
      throw new ApiError('INVALID_REQUEST', { text: 'This version is already in your library.' });
    if (prior?.state === 'failed')
      this.#forget(service.id, releaseId);
    await this.#request(service, { key, releaseId, name, signal: AbortSignal.timeout(65_000) }, title);
    const row = this.#pending(service, releaseId);
    if (!row?.request_id) throw new ApiError('FILE_PENDING');
    return this.#summary(row);
  }

  async cancelImport(id: string) {
    const { db, connection } = this.#o;
    const row = db.get<Pending>('SELECT *,release_id releaseId FROM acquisitions WHERE request_id=:id AND connection_id=:c', { id, c: connection });
    if (!row) throw new ApiError('NOT_FOUND');
    if (row.state !== 'pending') return this.#summary(row);
    const service = this.importers.find(a => a.id === row.instance_id && a.destination.id === row.destination_id);
    if (!service?.cancel || row.phase === 'processing') throw new ApiError('INVALID_REQUEST', { text: 'This service cannot cancel imports.' });
    await service.cancel(row.releaseId, JSON.parse(row.receipt), AbortSignal.timeout(30_000));
    return this.forgetImport(id);
  }

  /** Stop following an import without asking its service, which may be off, unreachable or unable to cancel. */
  forgetImport(id: string) {
    const { db, connection } = this.#o;
    const find = () => db.get<Pending>('SELECT *,release_id releaseId FROM acquisitions WHERE request_id=:id AND connection_id=:c', { id, c: connection });
    const row = find();
    if (!row) throw new ApiError('NOT_FOUND');
    if (row.state === 'pending') {
      db.run("UPDATE acquisitions SET state='failed',phase='cancelled',error='CANCELLED' WHERE request_id=:id AND state='pending'", { id });
      this.#forget(row.instance_id, row.releaseId);
    }
    return this.#summary(find()!);
  }

  /** The next request must reach the service instead of reusing the receipt of one that ended. */
  #forget(instance: string, releaseId: string) {
    this.#o.registrations.delete([this.#o.connection, instance, releaseId].join(':'));
  }

  canCheckInBackground() { return this.#o.acquirers.some(a => a.instant && !a.busy); }

  batch(signal: AbortSignal) {
    return new AvailabilityBatch(Math.min(...this.#o.acquirers.map(a => a.batch)), releaseIds => this.#check(releaseIds, signal, true));
  }

  /** A service-wide hit cannot make an unfinished personal transfer playable.
   * Other versions and other services are still eligible. */
  #importing() {
    const { db, connection, acquirers } = this.#o;
    if (!acquirers.some(a => a.instant && a.requests)) return;
    const rows = db.all<{ instance_id: string; release_id: string }>(
      `SELECT instance_id, release_id FROM acquisitions
        WHERE state='pending' AND request_id IS NOT NULL AND connection_id=:connection`, { connection });
    return rows.length ? new Set(rows.map(r => r.instance_id + ':' + r.release_id)) : undefined;
  }

  /** Ask each service in order, only about what the earlier ones could not confirm. */
  async #check(releaseIds: string[], signal: AbortSignal, background: boolean, force = false): Promise<Hits> {
    const { db, now, acquirers, timers } = this.#o;
    signal.throwIfAborted();
    const found: Hits = new Set();
    const unknown = new Set<string>();
    const importing = this.#importing();
    let failure: unknown;
    for (const acquirer of acquirers) {
      if (!acquirer.instant) continue;
      let wanted = releaseIds.filter(id => acquirer.accepts(id) && !found.has(id) && !importing?.has(acquirer.id + ':' + id));
      if (background && !force && wanted.length) {
        // A player may have checked a pending release while this batch was filling.
        for (const { release_id } of db.all<{ release_id: string }>(
          `SELECT release_id FROM release_availability WHERE acquirer=:scope AND state='ready' AND expires_at>:cutoff
             AND release_id IN (SELECT value FROM json_each(:releaseIds))`,
          { scope: acquirer.scope, releaseIds: JSON.stringify(wanted), cutoff: now() + timers.recheckMinutes * MINUTE })) found.add(release_id);
        wanted = wanted.filter(releaseId => !found.has(releaseId));
      }
      for (let start = 0; start < wanted.length; start += acquirer.batch) {
        const chunk = wanted.slice(start, start + acquirer.batch);
        try {
          const hits = await acquirer.check(chunk, background, signal);
          for (const [releaseId, { name, files }] of hits)
            if (files?.length ? !files.some(f => playableVideo({ name: f.path, size: f.size })) : name && nonVideoName(name)) hits.delete(releaseId);
          signal.throwIfAborted();
          this.#save(acquirer.scope, chunk, hits);
          for (const releaseId of hits.keys()) found.add(releaseId);
        } catch (error) {
          signal.throwIfAborted();
          // A failed request is unknown, never a negative answer.
          failure = error;
          for (const releaseId of chunk) unknown.add(releaseId);
        }
      }
    }
    for (const releaseId of found) unknown.delete(releaseId);
    if (failure && unknown.size === releaseIds.length) throw failure;
    if (unknown.size) found.unknown = unknown;
    return found;
  }

  #save(scope: string, releaseIds: string[], hits: Map<string, AvailableRelease>) {
    const { db, now, timers } = this.#o;
    db.transaction(() => {
      // Retire old file inventories in bounded chunks with their observations.
      db.run(`DELETE FROM release_availability WHERE (release_id,acquirer) IN (
        SELECT release_id,acquirer FROM release_availability WHERE expires_at<:cutoff ORDER BY expires_at LIMIT 32
      )`, { cutoff: now() - 7 * 24 * 60 * MINUTE });
      for (const releaseId of releaseIds) {
        const hit = hits.get(releaseId);
        db.run('INSERT OR IGNORE INTO releases(release_id,first_seen_at,last_seen_at) VALUES(:releaseId,:now,:now)', { releaseId, now: now() });
        db.run(`INSERT INTO release_availability(release_id,acquirer,state,checked_at,last_success_at,expires_at)
          VALUES(:releaseId,:scope,:state,:now,:now,:expiry)
          ON CONFLICT(release_id,acquirer) DO UPDATE SET state=excluded.state,checked_at=excluded.checked_at,
            last_success_at=excluded.last_success_at,expires_at=excluded.expires_at,error=NULL`, {
          releaseId, scope, state: hit ? 'ready' : 'unavailable', now: now(),
          expiry: now() + (hit ? timers.availabilityMinutes : Math.min(timers.availabilityMinutes, timers.unavailableMinutes)) * MINUTE,
        });
        for (const file of hit?.files ?? []) {
          if (!playableVideo({ name: file.path, size: file.size })) continue;
          const label = episodeFileLabel(file.path, hit!.name ?? '');
          if (label) db.run(`INSERT OR IGNORE INTO release_episode_files(release_id,season,episode,name,bytes)
            VALUES(:releaseId,:season,:episode,:name,:bytes)`, { releaseId, ...label, bytes: file.size ?? null });
        }
      }
    });
    summarize(db, 'Availability', { releaseIds: releaseIds.length, immediate: hits.size }, now());
  }

  /** One answer per release: ready if any service says so, missing only if every service does. */
  #observed(releaseId: string, soon: number, importing?: ReadonlySet<string>) {
    const { db, acquirers, now } = this.#o;
    const scopes = [...new Set(acquirers.filter(a => a.instant && a.accepts(releaseId) &&
      !importing?.has(a.id + ':' + releaseId)).map(a => a.scope))];
    // A local-only lookup must not wait on a provider we already know cannot play this release.
    if (!scopes.length) return null;
    const rows = db.all<{ state: string; checked_at: number; expires_at: number }>(
      `SELECT state,checked_at,expires_at FROM release_availability WHERE release_id=:releaseId AND expires_at>:now
         AND acquirer IN (SELECT value FROM json_each(:scopes)) ORDER BY expires_at DESC`,
      { releaseId, now: now(), scopes: JSON.stringify(scopes) });
    const ready = rows.find(r => r.state === 'ready');
    if (ready) return ready.expires_at > soon ? ready : undefined;
    return rows.length < scopes.length ? undefined : rows.reduce((a, b) => a.checked_at < b.checked_at ? a : b);
  }

  async verify(matches: Candidate[], signal: AbortSignal, background: boolean, selectedId?: string, lookup?: CheckAvailability, refresh = false, packs: string[] = [], missMinutes = this.#o.timers.unavailableMinutes, renew = !!lookup) {
    const { db, connection, now, timers } = this.#o;
    const excluded = new Set(db.all<{ release_id: string }>(unplayableReleaseIds, { c: connection }).map(row => row.release_id));
    const missing: string[] = [];
    const immediate = new Set<string>();
    const importing = this.#importing();
    const releaseIds = new Set(matches.filter(m => !m.libraryFileId).map(m => m.releaseId));
    for (const releaseId of packs) releaseIds.add(releaseId);
    for (const releaseId of releaseIds) {
      if (excluded.has(releaseId)) continue;
      const entry = this.#observed(releaseId, now() + (background && renew ? timers.recheckMinutes * MINUTE : 0), importing);
      if (entry === null) continue;
      // Browsing reuses persisted checks across launches. Revalidate only the chosen
      // file before a write when its last positive observation is older than five minutes.
      const oldListing = entry?.state === 'ready' && packs.includes(releaseId) &&
        refresh && !db.get('SELECT 1 FROM release_episode_files WHERE release_id=:releaseId LIMIT 1', { releaseId });
      if ((refresh && background && renew) || !entry || oldListing || (entry.state !== 'ready' && (refresh || entry.checked_at <= now() - missMinutes * MINUTE)) || (releaseId === selectedId && entry.state === 'ready' && entry.checked_at <= now() - 5 * MINUTE))
        missing.push(releaseId);
      else if (entry.state === 'ready') immediate.add(releaseId);
    }
    if (missing.length) {
      const hits = await (lookup ? lookup(missing) : this.#check(missing, signal, background, refresh && renew));
      for (const releaseId of missing) if (hits.has(releaseId)) immediate.add(releaseId);
      // Unanswered is not the same as missing. Report it unless something else can be offered.
      if (hits.unknown?.size && !immediate.size) throw new Error('Availability unknown');
    }
    return immediate;
  }

  async prepare<T>(request: Prepare<T>): Promise<T> {
    const { db, acquirers, now } = this.#o;
    const { releaseId, signal } = request;
    signal.throwIfAborted();
    const ready = new Set(db.all<{ acquirer: string }>(
      "SELECT acquirer FROM release_availability WHERE release_id=:releaseId AND state='ready' AND expires_at>:now", { releaseId, now: now() }).map(r => r.acquirer));
    // A dashboard import owns its receipt. Playback must never submit it again or
    // drive its status handler. An independent service can still play this version.
    const candidates = acquirers.filter(a => a.instant && a.accepts(releaseId)).map(service => ({
      service, prior: this.#pending(service, releaseId),
    }));
    const choices = candidates.filter(({ service, prior }) => ready.has(service.scope) && prior?.state !== 'pending')
      .map(({ service }) => service);
    const started = candidates.find(({ service, prior }) => prior?.state === 'pending' &&
      !prior.request_id && prior.destination_id === service.destination.id)?.service;
    if (!choices.length && !started) throw new ApiError('RELEASE_UNAVAILABLE');
    let failure: unknown;
    for (const acquirer of started ? [started] : choices) {
      let receipt: Receipt | undefined;
      try {
        receipt = acquirer.native ? await this.#register(acquirer, request) : undefined;
        if (!acquirer.native) await this.#request(acquirer, request);
      } catch (error) {
        signal.throwIfAborted();
        // After a clear refusal another service may still have it. A lost answer is not a refusal:
        // the release may be on its way, and asking elsewhere could add it twice.
        if (!(error instanceof StorageError) || ['unavailable', 'invalid_response'].includes(error.reason)) throw error;
        failure = error;
        continue;
      }
      return receipt ? await this.#native(acquirer, receipt, request) : await this.#elsewhere(acquirer, request);
    }
    throw failure;
  }

  /**
   * A slow listing or repeated tap must not repeat the account write. The write has its own
   * deadline, so one caller giving up neither cancels nor fails it for the next. A failure is
   * forgotten, and the next tap asks again.
   */
  #register(acquirer: Acquirer, { releaseId, name, signal }: Pick<Prepare<unknown>, 'releaseId' | 'name' | 'signal'>, mode: 'playback' | 'import' = 'playback'): Promise<Receipt> {
    const { registrations, connection } = this.#o;
    const id = [connection, acquirer.id, releaseId].join(':');
    let pending = registrations.get(id);
    if (!pending) {
      const shared: Promise<Receipt> = acquirer.add(releaseId, name, AbortSignal.timeout(60_000), mode).catch(error => {
        if (registrations.get(id) === shared) registrations.delete(id);
        throw error;
      });
      registrations.set(id, pending = shared, MINUTE);
    }
    return within(pending, signal);
  }

  /** The destination belongs to the same service, so it can be asked for exactly this release. */
  async #native<T>(acquirer: Acquirer, receipt: Receipt, { releaseId, signal, find }: Prepare<T>): Promise<T> {
    const { db, connection, library } = this.#o;
    const { destination } = acquirer;
    for (let wait = 0; ; wait = Math.min(2000, wait + 900)) {
      if (wait) await delay(wait, undefined, { signal });
      signal.throwIfAborted();
      // A Play tap must never wait for a listing of the whole library.
      const item = await destination.get({ ...(receipt.item ?? { kind: destination.releaseKind ?? destination.kinds[0]! }), contentId: releaseId }, signal);
      if (!item?.files?.length || !item.ready || item.contentId !== releaseId) continue;
      library().store(connection, destination.id, item);
      signal.throwIfAborted();
      if (db.get(`SELECT 1 WHERE :releaseId IN (${unplayableReleaseIds})`, { c: connection, releaseId }))
        throw new ApiError('RELEASE_UNAVAILABLE', { text: 'This version has no playable video. Choose another version.' });
      const listed = item.files.reduce((sum, file) => sum + (file.size ?? 0), 0);
      const result = await find(!!item.size && listed >= item.size);
      if (result !== undefined) return result;
    }
  }

  // ---- A destination that belongs to a different service

  #pending(acquirer: Acquirer, releaseId: string) {
    return this.#o.db.get<Pending>(
      `SELECT *,release_id releaseId FROM acquisitions WHERE connection_id=:c AND instance_id=:i AND release_id=:releaseId`,
      { c: this.#o.connection, i: acquirer.id, releaseId });
  }

  #linked(releaseId: string, destination: string) {
    return this.#o.db.all<{ id: number }>(
      `SELECT r.file_id id FROM release_files r JOIN library_files f ON f.id=r.file_id JOIN library_items i ON i.id=f.library_item_id
       WHERE r.connection_id=:c AND r.release_id=:releaseId AND i.instance_id=:d`, { c: this.#o.connection, releaseId, d: destination }).length;
  }

  /** Ask for a release once, and remember it until its files appear. */
  async #request(acquirer: Acquirer, request: Pick<Prepare<unknown>, 'key' | 'releaseId' | 'name' | 'signal'>, title?: string) {
    const { db, connection, now } = this.#o;
    const { releaseId, key, name, signal } = request;
    const known = this.#pending(acquirer, releaseId);
    if (known?.state === 'pending' || (known?.state === 'ready' && this.#linked(releaseId, acquirer.destination.id))) return;
    const receipt = await this.#register(acquirer, request, title ? 'import' : 'playback');
    // Knowing what to look for makes the difference between a match and a guess.
    const files = receipt.files ?? (title ? null : (await acquirer.check([releaseId], false, signal).catch(() => undefined))?.get(releaseId)?.files ?? null);
    db.run(`INSERT INTO acquisitions(connection_id,instance_id,destination_id,release_id,media_key,name,receipt,files,state,started_at,next_at,request_id,title,phase)
      VALUES(:c,:i,:d,:releaseId,:key,:name,:receipt,:files,'pending',:now,:next,:requestId,:title,:phase)
      ON CONFLICT(connection_id,instance_id,release_id) DO UPDATE SET destination_id=excluded.destination_id,media_key=excluded.media_key,
        name=excluded.name,receipt=excluded.receipt,files=excluded.files,state='pending',started_at=excluded.started_at,
        next_at=excluded.next_at,attempts=0,error=NULL,request_id=excluded.request_id,title=excluded.title,phase=excluded.phase,progress=NULL
      WHERE state!='pending'`, {
      c: connection, i: acquirer.id, d: acquirer.destination.id, releaseId, key, name: receipt.name ?? name ?? null,
      requestId: title ? randomUUID() : null, title, phase: title ? 'queued' : null,
      receipt: JSON.stringify(receipt), files: files && JSON.stringify(files), now: now(), next: now() + (title ? 1000 : RETRIES[0]! * 1000),
    });
    this.#o.onRequested?.();
  }

  async #elsewhere<T>(acquirer: Acquirer, { releaseId, signal, find }: Prepare<T>): Promise<T> {
    for (let wait = 0; ; wait = 3000) {
      if (wait) await delay(wait, undefined, { signal });
      const state = await this.#advance(acquirer, this.#pending(acquirer, releaseId)!, signal, 'interactive');
      if (state === 'failed') throw new ApiError('RELEASE_UNAVAILABLE', { text: 'This version couldn’t be prepared. Choose another version.' });
      if (!this.#linked(releaseId, acquirer.destination.id)) continue;
      const result = await find(state === 'ready');
      if (result !== undefined) return result;
    }
  }

  /** One bounded step: ask the service, list the destination, then match what appeared. */
  async #advance(acquirer: Acquirer, row: Pending, signal: AbortSignal, priority: 'interactive' | 'background'): Promise<Pending['state']> {
    const { db, connection, library, now } = this.#o;
    const { destination } = acquirer;
    const receipt = JSON.parse(row.receipt) as Receipt;
    // A cancellation or retry can finish while a status or library request is in flight.
    const current = () => !row.request_id || !!db.get("SELECT 1 FROM acquisitions WHERE request_id=:id AND state='pending'", { id: row.request_id });
    const set = (values: { state: Pending['state']; phase?: AcquisitionStatus['state']; progress?: number; error?: string; files?: string | null; name?: string | null }) => {
      db.run(`UPDATE acquisitions SET state=:state,phase=:phase,progress=:progress,error=:error,files=coalesce(:files,files),name=coalesce(:name,name)
        WHERE connection_id=:c AND instance_id=:i AND release_id=:releaseId AND request_id IS :request AND state='pending'`, {
        request: row.request_id, phase: null, progress: null, error: null, files: null, name: null, ...values, c: connection, i: row.instance_id, releaseId: row.releaseId });
      if (values.state === 'failed') this.#forget(row.instance_id, row.releaseId);
      return values.state;
    };
    if (row.state !== 'pending') return row.state;
    if (!current()) return 'failed';
    const status = await acquirer.status(row.releaseId, receipt, signal);
    if (!current()) return 'failed';
    if (status.state === 'failed' || status.state === 'cancelled') return set({ state: 'failed', phase: status.state, error: 'SERVICE' });
    // Do not scan a NAS repeatedly while the service is still transferring a file.
    if (row.request_id && status.state !== 'ready') {
      // Only a finished transfer that still can't be found is checked less often.
      db.run("UPDATE acquisitions SET attempts=0 WHERE request_id=:id AND state='pending'", { id: row.request_id });
      return set({
        state: 'pending', phase: status.state, progress: status.progress,
        files: status.files ? JSON.stringify(status.files) : null, name: status.name,
      });
    }
    if (acquirer.native) {
      const item = await destination.get({ ...(status.item ?? receipt.item ?? { kind: destination.releaseKind! }), contentId: row.releaseId }, signal);
      if (!current()) return 'failed';
      if (!item?.ready || !item.files?.length || item.contentId !== row.releaseId) return set({ state: 'pending', phase: 'processing' });
      library().store(connection, destination.id, item);
      if (db.get(`SELECT 1 WHERE :id IN (${unplayableReleaseIds})`, { c: connection, id: row.releaseId }))
        return set({ state: 'failed', error: 'NO_VIDEO' });
      db.run('DELETE FROM play_checks WHERE connection_id=:c AND play_key=:key', { c: connection, key: row.media_key });
      set({ state: 'ready' });
      this.#o.onReady?.(acquirer.id, row.media_key);
      return 'ready';
    }
    const files = status.files ?? (row.files ? JSON.parse(row.files) as ReleaseFile[] : null);
    const name = status.name ?? row.name;
    await library().syncInstance(connection, destination, priority, signal);
    signal.throwIfAborted();
    if (!current()) return 'failed';
    const expected = (files ?? []).filter(f => playableVideo({ name: f.path, size: f.size }));
    const names = expected.map(f => f.path.split(/[\\/]/).pop()!);
    const listed = db.all<{ id: number; path: string; size: number | null; item: string; seen: number }>(
      `SELECT f.id,f.path,f.size_bytes size,i.ref item,i.first_seen_at seen FROM library_files f JOIN library_items i ON i.id=f.library_item_id
       WHERE i.connection_id=:c AND i.instance_id=:d AND i.download_present=1 AND f.is_video=1
         AND (:any OR f.size_bytes IN (SELECT value FROM json_each(:sizes)) OR f.short_name IN (SELECT value FROM json_each(:names)))`,
      { c: connection, d: destination.id, any: !expected.length, names: JSON.stringify(names), sizes: JSON.stringify(expected.flatMap(f => f.size ?? [])) })
      .map(f => ({ ...f, fresh: f.seen >= row.started_at }));
    const matches = reconcile(expected, listed, name);
    db.transaction(() => {
      for (const file of matches.values())
        db.run('INSERT OR IGNORE INTO release_files(connection_id,release_id,file_id) VALUES(:c,:releaseId,:file)', { c: connection, releaseId: row.releaseId, file });
    });
    const linked = this.#linked(row.releaseId, destination.id);
    // Without a file list there is no way to know how many more to expect.
    const complete = linked > 0 && linked >= expected.length;
    const expired = now() - row.started_at > (row.request_id ? IMPORT_LIMIT_MS : GIVE_UP_MS);
    const state = complete || (expired && linked) ? 'ready' : expired ? 'failed' : 'pending';
    set({ state, phase: 'processing', files: files && JSON.stringify(files), name, ...(state === 'failed' && { error: 'NOT_FOUND' }) });
    if (matches.size) {
      // The next visit should offer the new file instead of an older answer.
      db.run('DELETE FROM play_checks WHERE connection_id=:c AND play_key=:key', { c: connection, key: row.media_key });
      if (state === 'ready') this.#o.onReady?.(acquirer.id, row.media_key);
    }
    return state;
  }

  async resume(signal: AbortSignal) {
    const { db, connection, acquirers, now } = this.#o;
    const result = { ready: [] as PlayKey[], pending: 0, failed: 0 };
    for (const row of db.all<Pending>(
      "SELECT *,release_id releaseId FROM acquisitions WHERE connection_id=:c AND state='pending' AND next_at<=:now ORDER BY next_at LIMIT 5", { c: connection, now: now() })) {
      signal.throwIfAborted();
      const acquirer = acquirers.find(a => a.id === row.instance_id && a.destination.id === row.destination_id && a.accepts(row.releaseId) && (row.request_id ? a.requests : !a.native));
      // Count the attempt before any request, so a crash can't repeat it forever.
      db.run('UPDATE acquisitions SET attempts=attempts+1,next_at=:next WHERE connection_id=:c AND instance_id=:i AND release_id=:releaseId', {
        c: connection, i: row.instance_id, releaseId: row.releaseId, next: now() + RETRIES[Math.min(row.attempts + (row.request_id ? 0 : 1), RETRIES.length - 1)]! * 1000 });
      let state: Pending['state'] = 'pending';
      if (acquirer) try { state = await this.#advance(acquirer, row, signal, 'background'); }
      catch (error) { signal.throwIfAborted(); if (!(error instanceof StorageError)) throw error; }
      if (state === 'pending' && now() - row.started_at > (row.request_id ? IMPORT_LIMIT_MS : GIVE_UP_MS)) {
        db.run("UPDATE acquisitions SET state='failed',error='NOT_FOUND' WHERE connection_id=:c AND instance_id=:i AND release_id=:releaseId AND request_id IS :request AND state='pending'", { c: connection, i: row.instance_id, releaseId: row.releaseId, request: row.request_id });
        state = 'failed';
      }
      if (state === 'ready') result.ready.push(row.media_key);
      else result[state]++;
    }
    return result;
  }
}
