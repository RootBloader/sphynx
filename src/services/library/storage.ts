import type { Priority, StorageItem } from '../../../sdk/src/protocol.ts';
import type { AvailabilityBatch, CheckAvailability } from '../../catalog/availabilityBatch.ts';
import type { Candidate, PlayKey } from '../../contracts.ts';
import type { ProviderProfile } from '../../providers/errors.ts';
import type { PlaybackProvider } from '../playback/playbackResolver.ts';
import type { LibraryFileRef } from './libraryService.ts';

export type { StorageItem } from '../../../sdk/src/protocol.ts';
export type PlaybackTicket = Pick<NonNullable<ReturnType<PlaybackProvider['lookup']>>, 'identity' | 'issue'> & { singleUse: boolean };
export interface StoragePage { items: StorageItem[]; skipped: string[] }

/** One configured library. Everything it lists is stored under its own ID. */
export interface StorageProvider {
  readonly id: string;
  readonly name: string;
  /** Names this library in errors and dashboard alerts. */
  readonly profile: ProviderProfile;
  readonly kinds: readonly string[];
  /** The kind whose `contentId` is also a release ID. Missing if releases are only matched by file. */
  readonly releaseKind?: string | undefined;
  /** Listed in the background and matched to titles. */
  readonly indexed: boolean;
  /** Folders or pages visited by the listing in progress. */
  readonly visited?: number | undefined;
  /** Ends normally only after the whole library was listed. */
  list(priority: Priority, signal?: AbortSignal, full?: boolean): AsyncIterable<StoragePage>;
  /** One cheap request that tells whether anything changed since the last listing. */
  revision?(signal?: AbortSignal): Promise<string>;
  /** The service asked for a pause until then (Unix ms). */
  readonly busyUntil: number;
  get(item: { kind: string; ref?: string; contentId?: string }, signal: AbortSignal): Promise<StorageItem | null>;
  playback(file: LibraryFileRef, clientIp: string | undefined, now: () => number): PlaybackTicket | null;
}

export interface Prepare<T> {
  releaseId: string;
  key: PlayKey;
  name?: string;
  signal: AbortSignal;
  /** Look for the file after new contents were stored. `complete` means no more files will appear. */
  find: (complete: boolean) => Promise<T | undefined>;
}

/** Turns discovered releases into library files. Only accounts with an acquisition service have one. */
export interface AcquisitionAccess {
  canCheckInBackground(): boolean;
  batch(signal: AbortSignal): AvailabilityBatch;
  verify(matches: Candidate[], signal: AbortSignal, background: boolean, selectedId?: string, lookup?: CheckAvailability, refresh?: boolean, packs?: string[], missMinutes?: number, renew?: boolean): Promise<Set<string>>;
  prepare<T>(request: Prepare<T>): Promise<T>;
  /** Continue releases that have not fully appeared yet. */
  resume(signal: AbortSignal): Promise<{ ready: PlayKey[]; pending: number; failed: number }>;
}

export interface AccountStorage {
  providers: readonly StorageProvider[];
  acquisition?: AcquisitionAccess;
}
export interface StorageRegistry {
  readonly server: readonly StorageProvider[];
  forConnection(id: string): AccountStorage;
}

// A completed account listing is stronger evidence than an availability check.
// Empty or pending listings may still be populating. Keep mixed packs.
export const unplayableReleaseIds = `SELECT i.release_id FROM library_items i
  JOIN library_files f ON f.library_item_id=i.id
  JOIN storage_instances s ON s.id=i.instance_id AND s.release_kind=i.source_kind
  WHERE i.connection_id=:c AND i.download_present=1 AND i.release_id IS NOT NULL
  GROUP BY i.release_id HAVING MAX(f.is_video)=0`;
