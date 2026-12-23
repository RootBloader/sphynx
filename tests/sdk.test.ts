import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectExtension } from '#sdk/testing';
import { parseManifest } from '../sdk/src/manifest.ts';

const manifest = (protocol: number, acquisition: object) => ({
  manifestVersion: 1, id: 'fixture', name: 'Fixture', version: '1.0.0', description: 'Fixture', protocol, entry: 'extension.mjs',
  integrations: [{ id: 'importer', name: 'Importer', description: 'Fixture', acquisition }],
});

test('a request-only provider can declare a namespace and cancellation without promising immediate playback', () => {
  const acquisition = { requests: true, cancel: true, namespace: 'archive.v2', availabilityScope: 'archive' };
  assert.deepEqual(parseManifest(manifest(2, acquisition)).integrations[0]!.acquisition, acquisition);
  for (const value of [{ cancel: true }, { requests: 1 }, { cacheScope: 'archive' }, { namespace: 'a:b' }, { namespace: 'x'.repeat(65) }])
    assert.throws(() => parseManifest(manifest(2, value)));
  for (const protocol of [1, 3]) assert.throws(() => parseManifest(manifest(protocol, {})), /supports protocol 2/);
});

test('a background import opt-in must be a local toggle that starts off', () => {
  const acquisition = { check: true, requests: 'allow', cancel: true };
  const toggle = { key: 'allow', type: 'toggle', label: 'Allow imports' };
  const parse = (settings: object[]) => {
    const pkg = manifest(2, acquisition);
    return parseManifest({ ...pkg, integrations: [
      { ...pkg.integrations[0], settings },
      { id: 'different', name: 'Other', description: 'Fixture', settings: [toggle], discovery: {} },
    ] });
  };
  for (const setting of [toggle, { ...toggle, default: false }])
    assert.deepEqual(parse([setting]).integrations[0]!.acquisition, acquisition);
  for (const fields of [[], [{ ...toggle, type: 'text' }], [{ ...toggle, default: true }], [{ ...toggle, inherit: true }]])
    assert.throws(() => parse(fields), /toggle/);
});

test('the SDK passes release IDs, progress and receipts through to a background job and its cancellation', async t => {
  const releaseId = 'Case-Sensitive_42';
  const instance = 'importer';
  const receipt = { id: 'order-42', files: [{ path: 'Sintel.mkv', size: 100_000_000 }] };
  const job = { releaseId, receipt };
  let cancelled = false;
  const session = await connectExtension({ integrations: {
    importer: {
      acquisition: {
        add: (_ctx, request) => { assert.deepEqual(request, { releaseId, mode: 'import' }); return receipt; },
        status(ctx, request) {
          assert.equal(ctx.priority, 'background');
          assert.deepEqual(request, job);
          return cancelled ? { state: 'cancelled' } : { state: 'transferring', progress: 0.4 };
        },
        cancel(ctx, request) {
          assert.equal(ctx.instance, instance);
          assert.deepEqual(request, job);
          cancelled = true;
        },
      },
    },
  } });
  t.after(async () => { await session.close(); });
  await session.configure(instance, instance, {});
  assert.deepEqual(await session.call('acquisition.add', { instance, releaseId, mode: 'import' }), receipt);
  const status = () => session.call('acquisition.status', { instance, ...job });
  assert.deepEqual(await status(), { state: 'transferring', progress: 0.4 });
  assert.equal(await session.call('acquisition.cancel', { instance, ...job }), null);
  assert.deepEqual(await status(), { state: 'cancelled' });
});
