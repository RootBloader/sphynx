import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FailureBackoff } from '../src/catalog/failureBackoff.ts';
import { Registry } from '../src/discovery/index.ts';
import { PriorityRateLimiter } from '../src/utils/rateLimiter.ts';

const MINUTE = 60_000;

test('a title that keeps failing waits longer, but an outage never lengthens the wait', () => {
  let now = 1_000_000;
  const backoff = new FailureBackoff(() => now);
  const fail = (key: string, working: boolean) => {
    const wait = backoff.next(key, 5 * MINUTE, () => working);
    now += wait;
    return wait / MINUTE;
  };
  assert.deepEqual([1, 2, 3, 4, 5].map(() => fail('stuck', true)), [5, 15, 60, 360, 360]);
  backoff.clear('stuck');
  assert.equal(fail('stuck', true), 5, 'a success starts over');
  assert.deepEqual([1, 2, 3, 4].map(() => fail('outage', false)), [5, 5, 5, 5]);
  assert.equal(fail('outage', true), 15, 'and the outage itself counted for nothing');
  let since = 0;
  backoff.next('outage', MINUTE, at => { since = at; return true; });
  assert.ok(since > 0 && since < now, 'services must have answered since the last failure');
  assert.equal(new FailureBackoff(() => now).next('slow', 60 * MINUTE, () => true), 60 * MINUTE);
});

test('a finder counts as working only once it has answered and has room', () => {
  const registry = new Registry({ db: {} as never, now: () => 100 });
  const provider = (id: string) => ({ id, capabilities: [], search: async () => [] });
  registry.register(provider('library'), 60, 0);
  registry.register(provider('one'), 60, 0).register(provider('spare'), 60, 0, '1', false, true);
  assert.equal(registry.answeredSince(50), false);
  const entries = (registry as unknown as { entries: Map<string, { lastSuccess: number; limiter: PriorityRateLimiter }> }).entries;
  entries.get('one')!.lastSuccess = 60;
  assert.equal(registry.answeredSince(50), true, 'a silent backup says nothing');
  assert.equal(registry.answeredSince(60), false);
  entries.get('one')!.limiter.penalize(1000);
  assert.equal(registry.answeredSince(50), false, 'a pause is not the title’s fault');
});
