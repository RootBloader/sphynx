import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alerts } from '../src/admin/alerts.ts';

test('the overview mentions new titles only when an extension for them is waiting to be set up', () => {
  const finder = { discovery: {} }, adder = { acquisition: {} };
  const part = (id: string, manifest: object, enabled = true) => ({ config: { id, name: id, enabled }, manifest, active: enabled });
  const check = (extension: 'none' | 'on' | 'off', ...parts: object[]) => {
    const ctx = {
      storage: { integrations: [part('library', { storage: {} }), ...parts] }, tlsFingerprint: 'fixture', health: { list: () => [] }, db: { all: () => [] },
      host: { instanceError: () => undefined, installed: () => true, status: () => ({ state: 'running' }), manifest: (id: string) => ({ id, name: id, integrations: [id === 'finder' ? finder : adder] }) },
    };
    const packages = [{ id: 'cloud', enabled: true }, ...(extension === 'none' ? [] : [{ id: 'finder', enabled: extension === 'on' }])];
    const facts = { ctx, settings: { tmdb: 'x', pinHash: 'x', packages, integrations: [] }, databaseHealthy: true };
    return alerts(facts as unknown as Parameters<typeof alerts>[0]).filter(a => a.id.startsWith('no-')).map(a => [a.id, a.route]);
  };
  assert.deepEqual(check('none', part('adder', adder)), []);
  assert.deepEqual(check('off', part('adder', adder)), []);
  for (const parts of [[], [part('adder', adder)]]) assert.deepEqual(check('on', ...parts), [['no-finder', '/extensions/finder']]);
  assert.deepEqual(check('on', part('finder', finder, false), part('adder', adder)), []);
  assert.deepEqual(check('on', part('finder', finder), part('adder', adder)), []);
  assert.deepEqual(check('on', part('finder', finder)), [['no-adder', '/extensions']]);
});

test('the overview says so when every library is turned off', () => {
  const check = (...on: boolean[]) => {
    const part = (id: string, manifest: object, active = true) => ({ config: { id, name: id, enabled: active, destination: 'one' }, manifest, active });
    const ctx = {
      storage: { integrations: [...on.map((active, n) => part(['one', 'two'][n]!, { storage: {} }, active)), part('finder', { discovery: {} }), part('adder', { acquisition: { check: true } })] },
      tlsFingerprint: 'fixture', health: { list: () => [] }, db: { all: () => [] }, host: { instanceError: () => undefined },
    };
    return alerts({ ctx, settings: { tmdb: 'x', pinHash: 'x', packages: [], integrations: [] }, databaseHealthy: true } as unknown as Parameters<typeof alerts>[0]).map(a => [a.id, a.route]);
  };
  assert.deepEqual(check(false), [['libraries-off:one', '/sources/one']]);
  assert.deepEqual(check(false, false), [['libraries-off', '/sources']]);
  // Another library still works, so only what depended on this one is mentioned.
  assert.deepEqual(check(false, true), [['destination:adder', '/sources/adder']]);
  assert.deepEqual(check(true, false), []);
});
