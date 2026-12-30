import type { DiscoveredRelease } from '#sdk';
import type { DiscoveryQuery, PlayKey, ProviderResult } from '../contracts.ts';
import { explicitResolution, parseNameHints, releaseText, unsafeMediaLabel } from '../media/fileInfo.ts';
import { fileNumber } from '../catalog/episodeOrder.ts';
import { match, packReleaseId, validReleaseId } from './match.ts';

const MAX_LABEL = 2048;
const MAX_LABELLED = 100;

/**
 * Turn a release that came with loose text, such as an add-on's description, into a result
 * the matcher can trust. Only normalized technical hints survive: free text, web addresses,
 * credentials and file indices are never kept or reused for file selection.
 */
export function normalizeRelease(release: DiscoveredRelease, q: DiscoveryQuery, provider: string): ProviderResult | null {
  if (typeof release.releaseId !== 'string' || typeof release.name !== 'string') return null;
  const releaseId = validReleaseId(release.releaseId);
  const name = release.name.trim();
  if (!releaseId || !name || /[\\/\u0000-\u001f]/.test(name)) return null;
  const extra = Array.isArray(release.labels)
    ? release.labels.filter((v): v is string => typeof v === 'string' && v.length <= MAX_LABEL).slice(0, 8) : [];
  const texts = [name, ...extra];
  // Never treat a provider's assertion about a requested IMDb ID as a trusted TMDB mapping.
  const checked = match(q, { releaseId, name, authorized: true }, provider);
  if (!checked || checked.confidence < 0.9) {
    // Discard free text. A pack can only trigger a separate storage file check.
    const season = q.key.split(':')[2];
    return season && packReleaseId(q, { releaseId, name, authorized: true })
      ? { releaseId, name: q.title + ' S' + season.padStart(2, '0'), authorized: true } : null;
  }
  const technical = parseNameHints(name);
  if (!technical.resolution) {
    // Add-ons can put the resolution in the display name or a later line.
    // These fields never contribute to identity or file selection.
    const lines = texts.flatMap(v => v.split(/\r?\n/)).filter(line => !unsafeMediaLabel(releaseText(line)));
    technical.resolution = explicitResolution(lines.join(' '));
  }

  const [, , season] = q.key.split(':');
  const suffix = season && q.dated && technical.season == null ? q.dated.date : season ? 'S' + season.padStart(2, '0') +
    // The original name is dropped here, so keep the number it was matched to.
    (q.seasonLengths || q.specials ? [fileNumber(q)] : technical.episodes).map(n => 'E' + String(n).padStart(2, '0')).join('') : q.year;
  const clean = [
    q.title,
    suffix,
    technical.resolution,
    technical.videoCodec,
    ...technical.hdr,
    technical.source,
    ...technical.audio,
  ]
    .filter(Boolean)
    .join(' ');
  const size = release.sizeBytes;
  return {
    releaseId,
    name: clean,
    authorized: true,
    ...(typeof size === 'number' && Number.isSafeInteger(size) && size > 0 ? { sizeBytes: size } : {}),
  };
}

const KEY = /^(?:movie:\d+|episode:\d+:\d+:\d+)$/;

/**
 * Turn what an extension returned into provider results. Rows with labels are normalized
 * and deduplicated by release ID. Plain rows are checked and passed on for the matcher.
 */
export function pickReleases(rows: DiscoveredRelease[], q: DiscoveryQuery, provider: string): ProviderResult[] {
  const plain: ProviderResult[] = [];
  const labelled = new Map<string, ProviderResult>();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    if (Array.isArray(row.labels)) {
      if (labelled.size >= MAX_LABELLED) continue;
      const result = normalizeRelease(row, q, provider);
      // A later row for the same release replaces the first only if it matches this title.
      if (result && (!labelled.has(result.releaseId) || match(q, result, provider))) labelled.set(result.releaseId, result);
      continue;
    }
    const releaseId = typeof row.releaseId === 'string' ? validReleaseId(row.releaseId) : null;
    if (!releaseId || typeof row.name !== 'string' || !row.name.trim() || row.name.length > 512) continue;
    if (unsafeMediaLabel(releaseText(row.name))) continue;
    if (row.key != null && (typeof row.key !== 'string' || !KEY.test(row.key))) continue;
    plain.push({
      releaseId, name: row.name, authorized: true,
      ...(typeof row.sizeBytes === 'number' && Number.isFinite(row.sizeBytes) && { sizeBytes: row.sizeBytes }),
      ...(row.key != null && { key: row.key as PlayKey }),
    });
  }
  return [...plain, ...labelled.values()];
}
