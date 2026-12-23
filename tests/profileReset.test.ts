import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { ProgressService } from '../src/services/progress/progressService.ts';
import { signIn, testApp } from './helpers.ts';

async function fixture(t: TestContext) {
  const { app, db, ctx } = await testApp(t);
  const { headers, connectionId } = signIn(ctx);
  db.exec("INSERT INTO titles(id,media_type,tmdb_id,title) VALUES(1,'movie',42,'Film')");
  const url = '/v1/account/reset';
  const payload = { confirm: true, generation: 0 };
  const reset = () => app.inject({ method: 'POST', url, headers, payload });
  return { app, db, ctx, headers, connectionId, url, payload, reset };
}

test('reset requires explicit confirmation and rolls back the entire change on failure', async t => {
  const { app, db, headers, url, payload, reset } = await fixture(t);
  assert.equal((await app.inject({ method: 'POST', url, payload })).statusCode, 401);
  for (const body of [
    {}, { confirm: true }, { ...payload, profileId: 'other' }, { ...payload, generation: null },
    { ...payload, confirm: false }, { ...payload, confirm: 1 }, { ...payload, confirm: 'true' },
  ]) {
    const res = await app.inject({ method: 'POST', url, headers, payload: body });
    assert.equal(res.statusCode, 400, res.body);
  }
  assert.equal((await app.inject({ method: 'POST', url: url + '?profileId=other', headers, payload })).statusCode, 400);
  db.exec(`INSERT INTO watchlist SELECT id,1,1,'default' FROM connections;
    INSERT INTO playback_progress(connection_id,media_key,position_seconds,watched_at,updated_at)
      SELECT id,'movie:42',50,1,1 FROM connections;
    CREATE TRIGGER fixture_failure BEFORE INSERT ON profile_resets BEGIN SELECT raise(ABORT,'fixture'); END;`);
  assert.equal((await reset()).statusCode, 500);
  assert.ok(db.get('SELECT 1 FROM watchlist'));
  assert.ok(db.get('SELECT 1 FROM playback_progress'));
  assert.equal(db.get('SELECT 1 FROM profile_resets'), undefined);
});

test('concurrent resets, replay, stale writes and a delayed watchlist lookup cannot restore old state', async t => {
  const { app, db, ctx, headers, connectionId, reset } = await fixture(t);
  const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const title = ctx.metadata.title.bind(ctx.metadata);
  t.mock.method(ctx.metadata, 'title', async (...args: Parameters<typeof title>) => {
    started.resolve();
    await resume.promise;
    return title(...args);
  });
  const saved = { method: 'PUT', url: '/v1/watchlist/movie:42', payload: { saved: true } } as const;
  const delayed = app.inject({ ...saved, headers }).then(r => r);
  await started.promise;
  const responses = await Promise.all([reset(), reset()]);
  assert.deepEqual(responses.map(r => r.statusCode).sort(), [200, 409]);
  resume.resolve();
  assert.equal((await delayed).statusCode, 409);
  assert.equal(db.get('SELECT 1 FROM watchlist'), undefined);
  assert.equal(new ProgressService(db).generation(connectionId, 'default'), 1);
  const updates = [{ mediaKey: 'movie:42', positionSeconds: 50, watchedAt: Date.now() + 120000 }];
  const progress = { method: 'POST', url: '/v1/progress', payload: { updates } } as const;
  const settings = { method: 'PUT', url: '/v1/account/notifications', payload: { enabled: false, minHeight: 720, months: 1 } } as const;
  for (const request of [progress, settings, saved]) {
    const stale = await app.inject({ ...request, headers });
    assert.equal(stale.statusCode, 409, stale.body);
    assert.equal(stale.json().error.code, 'PROFILE_RESET');
    const fresh = await app.inject({ ...request, headers: { ...headers, 'x-profile-generation': '1' } });
    assert.equal(fresh.statusCode, 200, fresh.body);
  }
  assert.equal((await reset()).statusCode, 409);
  assert.ok(db.get('SELECT 1 FROM playback_progress'));
  assert.ok(db.get('SELECT 1 FROM watchlist'));
});
