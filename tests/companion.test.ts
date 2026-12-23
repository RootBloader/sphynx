import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseManifest, type IntegrationManifest } from '../sdk/src/manifest.ts';
import { addCompanion, editIntegration, removeIntegration } from '../src/admin/integrations.ts';
import type { ExtensionHost } from '../src/extensions/host.ts';
import type { StoredSettings } from '../src/management.ts';
import { cloudManifest } from './cloud.ts';

test('a new library turns on what adds titles to it, which can stay off and leaves with the library', () => {
  const manifest = structuredClone(cloudManifest);
  const host = {
    manifest: () => manifest,
    integration: ({ integration }: { integration: string }): IntegrationManifest | undefined => manifest.integrations.find(i => i.id === integration),
  } as unknown as ExtensionHost;
  const s = { packages: [], integrations: [] } as unknown as StoredSettings;
  const add = (name: string) => {
    const library = editIntegration(s, host, { package: 'cloud', integration: 'library', name, settings: { apiKey: 'fixture' } });
    return [library, addCompanion(s, host, library)] as const;
  };
  const [first, adder] = add('First');
  assert.deepEqual([adder?.name, adder?.enabled, adder?.destination, adder?.settings], ['Add to Cloud', true, first.id, {}]);

  // Turned off stays off, and another library doesn't bring a second one.
  editIntegration(s, host, { id: adder!.id, enabled: false });
  const [second, none] = add('Second');
  assert.equal(none, undefined);
  assert.equal(s.integrations.find(i => i.id === adder!.id)?.enabled, false);

  // With a key of its own it was set up on purpose, so the library can't take it along.
  editIntegration(s, host, { id: adder!.id, settings: { apiKey: 'other' } });
  assert.throws(() => removeIntegration(s, host, first.id), /adds titles to First/);
  editIntegration(s, host, { id: adder!.id, settings: { apiKey: null } });
  removeIntegration(s, host, first.id);
  assert.deepEqual(s.integrations.map(i => i.id), [second.id]);

  // The extension decides. Without its say, the person sets it up.
  delete manifest.integrations[1]!.acquisition!.withLibrary;
  assert.equal(add('Third')[1], undefined);
  // It can't promise that and then need something only a person can fill in.
  manifest.integrations[1]!.acquisition!.withLibrary = true;
  assert.ok(parseManifest(manifest));
  manifest.integrations[1]!.settings![0] = { key: 'apiKey', type: 'secret', label: 'API key', required: true };
  assert.throws(() => parseManifest(manifest), /settings of its own/);
});
