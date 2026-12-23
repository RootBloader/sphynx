import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomInt, randomBytes } from 'node:crypto';
import { FakeCloud } from './cloud.ts';
import { bearer, cloud, testApp, testConfig } from './helpers.ts';

const pin = String(randomInt(100000)).padStart(6, '0');
const key = randomBytes(20).toString('hex');

test('pairing is opt-in over TLS, selects only the server’s account, issues private sessions and limits failures globally', async t => {
  assert.equal(testConfig().pairing, undefined);
  const settings = { PAIRING_PIN: pin, TLS_MODE: 'self-signed' };
  assert.deepEqual(testConfig(settings).pairing, { pin });
  for (const override of [{ PAIRING_PIN: '1234' }, { TLS_MODE: 'off' }])
    assert.throws(() => testConfig({ ...settings, ...override }), /PIN pairing requires/);
  const fake = new FakeCloud();
  fake.addAccount(key, 111);
  let ahead = 0;
  const { app, config, logs, ctx, build } = await testApp(t, { fake, integrations: cloud(key), now: () => Date.now() + ahead });
  const pair = (code: string, remoteAddress = '127.0.0.1') =>
    app.inject({ method: 'POST', url: '/v1/connection/pair', remoteAddress, payload: { pin: code } });
  assert.equal((await pair(pin)).statusCode, 409);
  config.pairing = { pin };
  assert.equal((await pair(pin)).statusCode, 409);
  ctx.tlsFingerprint = 'fixture';
  const { connections, library } = ctx.services;
  const response = await pair(pin);
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.headers['cache-control'], 'no-store');
  const { sessionToken, connectionId } = response.json();
  assert.equal(connectionId, connections.server());
  const status = await app.inject({ url: '/v1/account/status', headers: bearer(sessionToken) });
  assert.equal(status.json().connectionId, connectionId);
  assert.ok(!response.body.includes(key));
  await library.sync(connectionId, 'interactive');
  // A rejected server key is raised on the dashboard. It signs nobody out and keeps nobody out.
  fake.accounts.delete(key);
  await assert.rejects(library.sync(connectionId, 'interactive'));
  assert.deepEqual(ctx.health.list().map(p => [p.id, p.kind]), [['cloud', 'action']]);
  assert.match(ctx.health.list()[0]!.title, /Cloud rejected/);
  assert.equal((await pair(pin)).statusCode, 200);
  for (let i = 1; i <= 4; ++i) {
    assert.equal((await pair('999999', '192.168.0.' + i)).statusCode, 401);
  }
  // A correct PIN returns only its own attempt. It must not clear the earlier misses.
  assert.equal((await pair(pin)).statusCode, 200);
  assert.equal((await pair('999999', '192.168.0.5')).statusCode, 401);
  const locked = await pair(pin);
  assert.equal(locked.statusCode, 429);
  assert.match(locked.json().error.userMessage, /Try again in 2[45] minutes\.$/);
  // Saving settings rebuilds the app. The lockout stays with the database.
  const rebuilt = await build(config.integrations);
  rebuilt.ctx.tlsFingerprint = 'fixture';
  const again = await rebuilt.app.inject({ method: 'POST', url: '/v1/connection/pair', payload: { pin } });
  assert.equal(again.statusCode, 429);
  // The lockout holds for the whole 25-minute window, then the right PIN works again.
  ahead = 24 * 60_000;
  assert.equal((await pair(pin)).statusCode, 429);
  ahead = 26 * 60_000;
  assert.equal((await pair(pin)).statusCode, 200);
  for (const secret of [pin, key, sessionToken]) assert.ok(!logs.text.includes(secret));
});
