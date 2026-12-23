import { Check } from 'typebox/value';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { AppContext } from '../app.ts';
import { PlayKeySchema } from '../api/schemas/common.ts';
import { titleKey } from '../catalog/tmdb.ts';
import type { PlayKey } from '../contracts.ts';
import type { Database } from '../database/db.ts';
import { integrationRevision, type StoredSettings } from '../management.ts';
import { invalid } from './integrations.ts';

/** Only the signed-in dashboard can launch a slow transfer. Recheck the exact offer on submit. */
export async function importAction(ctx: AppContext, action: string, body: Record<string, unknown>) {
  const service = ctx.storage.imports;
  if (!service || !ctx.catalog) return invalid('Set up an import service and a destination library first.');
  if (action === 'import-search') {
    const query = typeof body.query === 'string' && body.query.trim();
    if (!query || query.length > 200) return invalid('Enter a movie or series name.');
    const { rows } = await ctx.metadata.search(query, 1);
    return { items: rows.map(row => ({ key: titleKey(row), title: row.title, year: row.year })) };
  }
  if (action === 'import-cancel') {
    if (typeof body.id !== 'string' || body.id.length !== 36) return invalid('Choose an import.');
    return { request: await service.cancelImport(body.id) };
  }
  if (action === 'import-forget') {
    if (typeof body.id !== 'string' || body.id.length !== 36) return invalid('Choose an import.');
    return { request: service.forgetImport(body.id) };
  }
  if (action !== 'import-options' && action !== 'import-start') return invalid('Unknown action.');
  if (typeof body.key !== 'string' || !Check(PlayKeySchema, body.key)) return invalid('Choose a movie or an episode.');
  const key = body.key as PlayKey;
  const connection = ctx.services.connections.server();
  const { imports } = await ctx.catalog.sources(connection, key, { imports: true });
  const options = (imports?.releases ?? []).flatMap(release =>
    service.importers.filter(a => a.accepts(release.releaseId)).map(provider => ({
      release, provider,
      id: createHash('sha256').update(JSON.stringify([connection, key, release.releaseId, provider.id, provider.destination.id])).digest('hex'),
    })));
  if (action === 'import-options') return {
    options: options.map(({ id, release, provider }) => ({
      id, name: release.name, service: provider.name, destination: provider.destination.name, sizeBytes: release.sizeBytes ?? null,
    })),
  };
  const selected = options.find(o => o.id === body.optionId);
  if (!selected || !imports) return invalid('This version is no longer available. Find versions again.');
  return { request: await service.startImport(selected.provider, key, imports.title, selected.release) };
}

/** A saved receipt belongs to the original service and destination, including their credentials. */
export function checkImportChanges(db: Database, before: StoredSettings, after: StoredSettings) {
  const pending = db.all<{ instance_id: string; destination_id: string }>(
    "SELECT DISTINCT instance_id,destination_id FROM acquisitions WHERE request_id IS NOT NULL AND state='pending'");
  const used = new Set(pending.flatMap(r => [r.instance_id, r.destination_id]));
  const importers = new Set(pending.map(r => r.instance_id));
  for (const old of before.integrations) {
    if (!used.has(old.id)) continue;
    const next = after.integrations.find(i => i.id === old.id);
    if (!next || next.destination !== old.destination || integrationRevision(old) !== integrationRevision(next) ||
        // Any new setting restarts the importer, and with it a transfer it is running.
        (importers.has(old.id) && !isDeepStrictEqual({ ...old.settings }, { ...next.settings })))
      invalid(`Wait for the import to finish, or stop it under Library imports, before changing ${old.name}.`);
  }
}
