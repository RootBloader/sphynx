import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyRequest } from 'fastify';
import { minimumVersions, requireCurrentClient } from '../src/api/middleware/clientVersion.ts';
import { bearer, testApp } from './helpers.ts';

const minimum = minimumVersions.Catro;
const [major, minor] = minimum.split('.').map(Number) as [number, number];

test('an app’s version is compared number by number, & needs all three', async () => {
  const check = (agent?: string) => requireCurrentClient({ headers: { 'user-agent': agent } } as FastifyRequest);
  for (const version of [minimum, `${major}.${minor + 9}.0`, `${major + 1}.0.0`, minimum + ' (something)'])
    await assert.doesNotReject(check('Catro/' + version), version);
  await assert.doesNotReject(check('Something/1.0 Catro/' + minimum));
  for (const agent of ['Catro/0.0.9', 'Catro/0.1', 'Catro/0', 'Catro/', 'Catro', 'Catro/abc', 'Catro/0.1 (something)', `Catro/${minimum}x`, 'catro/0.1'])
    await assert.rejects(check(agent), { code: 'UPDATE_REQUIRED' }, agent);
  for (const agent of [undefined, '', 'curl/8.7.1', 'CatroTools/0.0.1', 'Mozilla/5.0 (like Catro)'])
    await assert.doesNotReject(check(agent), agent);
});

test('an old app is told to update before a PIN counts, & stays signed in', async t => {
  const { app, ctx, db, config } = await testApp(t);
  db.run("INSERT INTO titles(id,tmdb_id,media_type,title) VALUES(1,1,'movie','Title')");
  config.pairing = { pin: '123456' };
  ctx.tlsFingerprint = 'fixture';
  const pair = (agent: string | undefined, pin = '123456') =>
    app.inject({ method: 'POST', url: '/v1/connection/pair', headers: { 'user-agent': agent }, payload: { pin } });
  const signedIn = await pair('Catro/' + minimum);
  assert.equal(signedIn.statusCode, 200, signedIn.body);
  const session = bearer(signedIn.json().sessionToken);
  const catalog = (agent: string | undefined, headers: object = session) => app.inject({ url: '/v1/catalog', headers: { ...headers, 'user-agent': agent } });
  const approval = (agent: string | undefined) => app.inject({ method: 'POST', url: '/v1/connection/requests',
    headers: { 'user-agent': agent }, payload: { deviceName: 'Television' } });
  const changes = (agent: string | undefined) => app.inject({ url: '/v1/changes', headers: { ...session, 'user-agent': agent } });
  const resolve = (agent: string | undefined, headers: object = session) => app.inject({ method: 'POST', url: '/v1/playback/resolve',
    headers: { ...headers, 'user-agent': agent }, payload: { key: 'movie:1', versionId: 'a'.repeat(64) } });

  const old = 'Catro/0.1';
  for (const agent of ['Catro/' + minimum, `Catro/${major}.${minor + 9}.0`, 'curl/8.7.1', undefined]) {
    assert.equal((await pair(agent)).statusCode, 200, agent);
    assert.equal((await catalog(agent)).statusCode, 200, agent);
    assert.equal((await approval(agent)).statusCode, 201, agent);
    assert.equal((await changes(agent)).statusCode, 200, agent);
    // Past the check, this version just doesn't exist.
    assert.equal((await resolve(agent)).json().error.code, 'VERSION_UNAVAILABLE', agent);
  }
  const { etag } = (await catalog(undefined)).headers;
  assert.equal((await catalog(undefined, { ...session, 'if-none-match': etag })).statusCode, 304);
  const refused = { error: { code: 'UPDATE_REQUIRED', message: 'Update this app to keep using this server.', retryable: false,
    userMessage: 'Update this app to keep using this server.' } };
  // Also with a saved copy, or a session that ended. A 401 would sign the device out.
  for (const response of [await pair(old), await catalog(old), await catalog(old, { ...session, 'if-none-match': etag }), await catalog(old, {}),
    await resolve(old), await resolve(old, {}), await approval(old), await changes(old)]) {
    assert.equal(response.statusCode, 426);
    assert.deepEqual(response.json(), refused);
  }
  // Five wrong PINs would lock sign-in. These were never looked at.
  for (let i = 0; i < 6; i++) assert.equal((await pair(old, '999999')).statusCode, 426);
  assert.equal((await pair(undefined)).statusCode, 200);

  const headers = { ...session, 'user-agent': old };
  const updates = [{ mediaKey: 'movie:1', positionSeconds: 900, durationSeconds: 6000, watchedAt: Date.now(), hidden: false }];
  assert.equal((await app.inject({ method: 'POST', url: '/v1/progress', headers, payload: { updates } })).statusCode, 200);
  for (const url of ['/v1/progress', '/v1/history', '/v1/account/status']) assert.equal((await app.inject({ url, headers })).statusCode, 200, url);
});
