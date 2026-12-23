import { qualify } from './identity.ts';
import { ExtensionError } from '../../sdk/src/errors.ts';
import type { AcquisitionStatus, AvailableRelease, DiscoveredRelease, Receipt, ReleaseFile, StorageItem, StorageLink } from '../../sdk/src/protocol.ts';

// An extension's answer is input like any other. Check the shape once, here, and drop
// single bad rows. A wrong envelope fails the whole call.
type Obj = Record<string, unknown>;
const object = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const bad = (): never => { throw new ExtensionError('invalid_response', 'Unexpected response from extension'); };
const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max && !v.includes('\0');
const optional = (v: unknown, max: number) => text(v, max) ? v : null;
const bytes = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0 ? v as number : null;
const rows = (v: unknown, max: number): unknown[] => Array.isArray(v) && v.length <= max ? v : bad();

function files(v: unknown): ReleaseFile[] | null {
  return !Array.isArray(v) ? null : v.slice(0, 5000).flatMap(f => object(f) && text(f.path, 4096) ? [{ path: f.path, size: bytes(f.size) }] : []);
}

export function storageItem(v: unknown, kinds: readonly string[], namespace?: string): StorageItem {
  if (!object(v) || !text(v.ref, 512) || !kinds.includes(String(v.kind)) || typeof v.ready !== 'boolean') return bad();
  const list = v.files == null ? null : rows(v.files, 20_000).map(f => {
    if (!object(f) || !text(f.ref, 512) || !text(f.path, 4096)) return bad();
    return { ref: f.ref, path: f.path, name: optional(f.name, 1024), size: bytes(f.size), mime: optional(f.mime, 200), infected: f.infected === true };
  });
  const contentId = typeof v.contentId === 'string' ? qualify(namespace, v.contentId) : null;
  return { ref: v.ref, kind: v.kind as string, name: text(v.name, 4096) ? v.name : v.ref, contentId, size: bytes(v.size), createdAt: optional(v.createdAt, 64), state: optional(v.state, 200), ready: v.ready, files: list };
}

export function storagePage(v: unknown, kinds: readonly string[], namespace?: string) {
  if (!object(v)) return bad();
  if (v.cursor !== undefined && !text(v.cursor, 200)) return bad();
  return {
    items: rows(v.items, 5000).map(item => storageItem(item, kinds, namespace)),
    skipped: rows(v.skipped ?? [], 100).filter((k): k is string => kinds.includes(k as string)),
    cursor: v.cursor as string | undefined,
  };
}

/** Empty means the service can't tell right now. */
export function storageRevision(v: unknown): string {
  if (!object(v) || (v.revision !== '' && !text(v.revision, 200))) return bad();
  return v.revision as string;
}

export function storageLink(v: unknown): StorageLink {
  if (!object(v) || !text(v.url, 16_384) || !Number.isSafeInteger(v.expiresInMs) || (v.expiresInMs as number) <= 0) return bad();
  return { url: v.url, expiresInMs: Math.min(v.expiresInMs as number, 7 * 86_400_000) };
}

export function releases(v: unknown, namespace?: string): DiscoveredRelease[] {
  if (!object(v)) return bad();
  return rows(v.releases, 10_000).flatMap(r => {
    if (!object(r) || !text(r.releaseId, 128) || !text(r.name, 4096)) return [];
    const releaseId = qualify(namespace, r.releaseId);
    if (!releaseId) return [];
    return [{
      releaseId, name: r.name,
      ...(bytes(r.sizeBytes) !== null && { sizeBytes: bytes(r.sizeBytes) }),
      ...(text(r.key, 64) && { key: r.key }),
      ...(Array.isArray(r.labels) && { labels: r.labels.filter((l): l is string => text(l, 4096)).slice(0, 10) }),
    }];
  });
}

/** Only releases that were asked about. */
export function available(v: unknown, asked: readonly string[], namespace?: string): Map<string, AvailableRelease> {
  if (!object(v)) return bad();
  const wanted = new Set(asked);
  return new Map(rows(v.available, 10_000).flatMap(r => {
    const releaseId = object(r) && typeof r.releaseId === 'string' && qualify(namespace, r.releaseId);
    if (!releaseId || !wanted.has(releaseId)) return [];
    return [[releaseId, { releaseId, name: optional(r.name, 4096), files: files(r.files) }] as const];
  }));
}

function item(v: unknown) { return object(v) && text(v.kind, 64) && text(v.ref, 512) ? { item: { kind: v.kind, ref: v.ref } } : {}; }

export function receipt(v: unknown): Receipt {
  if (!object(v)) return bad();
  return { ...item(v.item), ...(text(v.id, 1024) && { id: v.id }), name: optional(v.name, 4096), files: files(v.files) };
}

export function acquisitionStatus(v: unknown): AcquisitionStatus {
  if (!object(v) || typeof v.state !== 'string' ||
      !['queued', 'preparing', 'transferring', 'processing', 'ready', 'failed', 'cancelled'].includes(v.state)) return bad();
  const progress = v.progress;
  if (progress !== undefined && (typeof progress !== 'number' || !Number.isFinite(progress) || progress < 0 || progress > 1)) return bad();
  return { state: v.state as AcquisitionStatus['state'], ...(progress !== undefined && { progress }), ...item(v.item), name: optional(v.name, 4096), files: files(v.files) };
}
