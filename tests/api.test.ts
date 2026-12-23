import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileNumber, mediaKeyForFile } from '../src/services/library/libraryService.ts';
import { FakeCloud, cloudItem } from './cloud.ts';
import { bearer, cloud, signIn, testApp } from './helpers.ts';

const KEY_A = 'cloud-key-account-a-0000000000';
const RELEASE_A = 'a'.repeat(40);

const second = { id: 'second', name: 'Second', pinHash: '' };

test('progress accepts the full file numbers issued by the library', async t => {
  const { app, ctx } = await testApp(t);
  const { headers } = signIn(ctx);
  const post = (mediaKey: string) => app.inject({
    method: 'POST', url: '/v1/progress', headers,
    payload: { updates: [{ mediaKey, positionSeconds: 30, watchedAt: Date.now() }] },
  });
  // A web folder can use an address as its file reference.
  const keys = ['https://media.example.test/videos/clip.mp4', String(Number.MAX_SAFE_INTEGER)]
    .map(ref => mediaKeyForFile(RELEASE_A, fileNumber(ref))!);
  for (const key of keys) assert.equal((await post(key)).statusCode, 200);
  for (const key of [`file:${RELEASE_A}:9007199254740992`, `file:${RELEASE_A}:-1`, 'movie:1000000000'])
    assert.equal((await post(key)).statusCode, 400);
  const page = await app.inject({ url: '/v1/progress?since=0', headers });
  assert.deepEqual(page.json().records.map((row: { mediaKey: string }) => row.mediaKey), keys);
  // An app learns how close to the end counts as finished, and says how much of that it keeps watch over.
  assert.deepEqual(page.json().finishWindow, {
    movie: { fraction: 0.08, minSeconds: 120, maxSeconds: 600 },
    episode: { fraction: 0.05, minSeconds: 120, maxSeconds: 600 },
  });
  const update = { mediaKey: 'movie:5', positionSeconds: 6900, durationSeconds: 7200, watchedAt: Date.now() };
  const send = (extra: object) => app.inject({ method: 'POST', url: '/v1/progress', headers, payload: { updates: [{ ...update, ...extra }] } });
  assert.equal((await send({ finishWindowSeconds: 576 })).statusCode, 200);
  assert.equal((await send({ finishWindowSeconds: 1.5 })).statusCode, 400);
});

function fakeLibrary(): FakeCloud {
  const fake = new FakeCloud();
  const a = fake.addAccount(KEY_A, 5001);
  a.items.push(cloudItem(11, RELEASE_A, [[0, 'Tears of Steel/tears_of_steel_1080p.mkv', 900_000_000], [1, 'Tears of Steel/readme.txt', 100]]));
  a.items.push(cloudItem(12, 'c'.repeat(40), [[0, 'big_buck_bunny_2160p.mp4']]));
  a.items.push(cloudItem(13, 'd'.repeat(40), [[0, 'still-downloading.mkv']], false));
  return fake;
}

test('a device approval delivers a private session once and lets only that viewer take over playback', async t => {
  let now = Date.now();
  const { app, ctx, config, logs } = await testApp(t, { now: () => now });
  ctx.tlsFingerprint = 'fixture';
  config.pairing = { pin: '000001', profiles: [second] };
  const phone = signIn(ctx, 'default', 'Phone').headers;
  const other = signIn(ctx, 'second').headers;
  const create = async () => (await app.inject({ method: 'POST', url: '/v1/connection/requests',
    payload: { deviceName: 'TV' } })).json();
  const { requestId, code, secret } = await create();
  assert.match(code, /^\d{6}$/);
  const url = '/v1/connection/requests/' + requestId + '?wait=2';
  assert.equal((await app.inject({ url, headers: phone })).statusCode, 401);
  const pending = app.inject({ url, headers: bearer(secret) }).then(res => res.json());
  await setImmediate();
  const approve = (code: string) => app.inject({ method: 'POST', url: '/v1/account/devices/approve',
    payload: { code }, headers: phone });
  assert.equal((await approve(code)).statusCode, 200);
  const { status, session } = await pending;
  assert.equal(status, 'approved');
  const tv = bearer(session.sessionToken);
  assert.notDeepEqual(tv, phone);
  assert.equal((await approve(code)).statusCode, 404);
  assert.equal((await app.inject({ url, headers: bearer(secret) })).statusCode, 404);
  assert.ok(!logs.text.includes(secret) && !logs.text.includes(session.sessionToken));

  const presence = '/v1/playback/presence';
  const uuid = randomUUID();
  const report = (state: string) => app.inject({ method: 'POST', url: presence, headers: tv,
    payload: { state, session: uuid, paused: false, positionSeconds: 5, mediaKey: 'movie:42' } });
  const changes = app.inject({ url: '/v1/changes?presence=0&wait=2', headers: phone }).then(res => res.json());
  await setImmediate();
  assert.equal((await report('started')).statusCode, 200);
  const versions = await changes;
  assert.ok(versions.presence > 0);
  assert.equal(versions.progress, 0);
  const takeover = (headers: typeof phone) => app.inject({
    method: 'POST', url: presence + '/' + uuid + '/takeover', headers });
  assert.equal((await takeover(other)).statusCode, 404);
  assert.equal((await takeover(tv)).statusCode, 404);
  now += 3000;
  assert.equal((await takeover(phone)).json().positionSeconds, 8);
  assert.equal((await takeover(phone)).statusCode, 404);
  assert.deepEqual((await report('progress')).json().takenOver, { deviceName: 'Phone' });
  const expired = await create();
  now += 300_001;
  assert.equal((await approve(expired.code)).statusCode, 404);
});

test('a playable file gets a direct link, and only for signed-in devices', async t => {
  const { app, ctx, logs } = await testApp(t, { fake: fakeLibrary(), integrations: cloud(KEY_A) });
  const { connectionId, token } = signIn(ctx);
  await ctx.services.library.sync(connectionId, 'interactive');
  const videos = ctx.db.all<{ id: number; name: string }>(`SELECT f.id,f.short_name name FROM library_files f
    JOIN library_items i ON i.id=f.library_item_id WHERE f.is_video=1 AND i.download_present=1 ORDER BY f.short_name`);
  assert.deepEqual(videos.map(file => file.name), ['big_buck_bunny_2160p.mp4', 'tears_of_steel_1080p.mkv']);

  ctx.db.exec("INSERT INTO titles(id,media_type,tmdb_id,title) VALUES(1,'movie',133701,'Tears of Steel')");
  ctx.db.run("INSERT INTO library_metadata(file_id,title_id,play_key,outcome,next_at) VALUES(:id,1,'movie:133701','matched',1)", { id: videos[1]!.id });
  const key = 'movie:133701';
  const versions = (await app.inject({ url: `/v1/content?key=${key}&view=sources`, headers: bearer(token) })).json();
  const resolve = (token: string) => app.inject({ method: 'POST', url: '/v1/playback/resolve?audioLanguage=en-GB',
    headers: bearer(token), payload: { key, versionId: versions.sources[0].id } });
  const res = await resolve(token);
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  assert.equal(body.url, 'https://cdn.cloud.test/11/0?sig=secret-signature-1');
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(body.mediaKey, `file:${RELEASE_A}:0`);
  assert.ok(body.expiresAt > Date.now());
  assert.ok(!logs.text.includes('secret-signature'), 'playback URL query appeared in logs');

  assert.ok(!logs.text.includes(KEY_A) && !logs.text.includes(token), 'a credential appeared in logs');
  assert.equal((await resolve('sst_unknown')).statusCode, 401);
});

test('watch progress syncs between devices of one profile and stays private, and signing one out leaves the other', async t => {
  const { app, ctx, config } = await testApp(t);
  config.pairing = { pin: '000001', profiles: [second] };
  const phone = signIn(ctx, 'default', 'iPhone');
  const tv = signIn(ctx, 'default', 'Apple TV');
  const other = signIn(ctx, 'second');
  const mediaKey = `file:${RELEASE_A}:0`;
  const post = (token: string, positionSeconds: number, watchedAt: number) =>
    app.inject({ method: 'POST', url: '/v1/progress', headers: bearer(token), payload: { updates: [{ mediaKey, positionSeconds, durationSeconds: 734, watchedAt }] } });

  const now = Date.now();
  assert.equal((await post(phone.token, 300, now)).json().results[0].applied, true);
  const onTv = await app.inject({ method: 'GET', url: `/v1/progress?mediaKey=${encodeURIComponent(mediaKey)}`, headers: bearer(tv.token) });
  assert.equal(onTv.json().records[0].positionSeconds, 300);
  const onOther = await app.inject({ method: 'GET', url: '/v1/progress', headers: bearer(other.token) });
  assert.equal(onOther.json().records.length, 0);

  // An older report from a device that was offline does not overwrite the newer one.
  const stale = (await post(tv.token, 100, now - 60_000)).json().results[0];
  assert.equal(stale.applied, false);
  assert.equal(stale.record.positionSeconds, 300);

  // Incremental sync by cursor.
  const first = (await app.inject({ method: 'GET', url: '/v1/progress?since=0', headers: bearer(tv.token) })).json();
  await post(phone.token, 724, now + 1000);
  const next = (await app.inject({ method: 'GET', url: `/v1/progress?since=${first.cursor}`, headers: bearer(tv.token) })).json();
  assert.equal(next.records.length, 1);
  assert.equal(next.records[0].completed, true, '724 of 734 seconds counts as finished');
  const history = (await app.inject({ method: 'GET', url: '/v1/history', headers: bearer(tv.token) })).json();
  assert.equal(history.items[0].mediaKey, mediaKey);

  assert.equal((await app.inject({ method: 'DELETE', url: '/v1/connection', headers: bearer(phone.token) })).statusCode, 204);
  assert.equal((await app.inject({ method: 'GET', url: '/v1/account/status', headers: bearer(phone.token) })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: '/v1/account/status', headers: bearer(tv.token) })).statusCode, 200);
});
