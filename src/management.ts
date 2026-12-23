import type { Settings } from '../sdk/src/protocol.ts';
import type { ReleaseSettings } from './catalog/homeRelease.ts';
import type { Schedule } from './config/schedule.ts';

// Local SQLite searches only. External services have independent budgets.
export const libraryLookupsPerMinute = 3000;
export const adminPasswordMinimum = 8;

/** One configured integration. Its ID is stable and namespaces everything stored for it. */
export interface IntegrationConfig {
  id: string;
  package: string;
  integration: string;
  name: string;
  enabled: boolean;
  /** Storage only. List this library in the background and match its files to titles. */
  indexed?: boolean;
  /** Storage only. Minutes between checks. Each service has its own limits and its own pace. */
  refreshMinutes?: number;
  /** Acquisition only. The storage integration where prepared files appear. */
  destination?: string;
  /** Discovery only. Asked when someone opens a title and the sources before it found nothing to play. */
  backup?: boolean;
  /** Backups only. `false` keeps background checks from asking it about titles on someone's watchlist. */
  watchlist?: boolean;
  /** Includes credentials. Only ever stored inside the encrypted settings. */
  settings: Settings;
}
export interface PackageRecord {
  id: string;
  version: string;
  digest: string;
  enabled: boolean;
  /** `included` packages follow the copy shipped with Sphynx. */
  source: 'included' | 'uploaded';
  /** Kept on disk for a rollback. */
  previous?: { version: string; digest: string };
  /** Rolled back on purpose. Don't update again at the next start. */
  held?: boolean;
}

// Numbers are budgets, timeouts and batch sizes. They never change which media a source returns.
export function integrationRevision({ package: pkg, integration, settings }: IntegrationConfig) {
  const identity = Object.entries(settings).filter(([, value]) => typeof value !== 'number' && value !== '').sort(([a], [b]) => a < b ? -1 : 1);
  return JSON.stringify([pkg, integration, identity]);
}

export interface Preferences extends Partial<Schedule>, ReleaseSettings {
  host: string;
  port: number;
  movies: number;
  series: number;
  discoverySeconds: number;
  metadataHours: number;
  maxJobs: number;
}
export interface StoredSettings extends Preferences {
  format: 2;
  integrations: IntegrationConfig[];
  packages: PackageRecord[];
  tmdb?: string;
  pinHash?: string;
  profileName?: string;
  profiles?: { id: string; name: string; pinHash: string }[];
  adminHash?: string;
}
