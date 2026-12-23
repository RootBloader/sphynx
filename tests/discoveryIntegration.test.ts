import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ExtensionError } from '#sdk';
import { FakeCloud, cloudItem } from './cloud.ts';
import { cloud, integration, signIn, testApp } from './helpers.ts';
import { CatalogService } from '../src/catalog/catalog.ts';

const movie = {
  id: 123,
  title: 'Sintel',
  media_type: 'movie',
  release_date: '2010-09-27',
  poster_path: '/poster.jpg',
  backdrop_path: '/wide.jpg',
  overview: 'Open film',
};
const tv = {
  id: 42,
  name: 'Open Show',
  media_type: 'tv',
  seasons: [
    { season_number: 0, episode_count: 1 },
    { season_number: 5, episode_count: 1 },
  ],
};
const fixture: typeof fetch = async (url, init) => {
  init?.signal?.throwIfAborted();
  const path = new URL(String(url)).pathname;
  if (path.endsWith('/external_ids')) return Response.json({ imdb_id: 'tt1727587' });
  if (path.endsWith('/season/5'))
    return Response.json({ episodes: [{ episode_number: 3, name: 'First listed' }] });
  if (path.endsWith('/tv/42')) return Response.json(tv);
  if (path.endsWith('/movie/123')) return Response.json(movie);
  if (path.includes('/season/')) return new Response('', { status: 404 });
  return Response.json({ results: path.endsWith('/tv') ? [tv] : [movie], total_pages: 1 });
};

test('a title outside the catalog is found by an extension, offered once it is ready and plays the right file', async (t) => {
  const fake = new FakeCloud();
  const account = fake.addAccount('fixture-credentials', 1);
  const releaseId = 'd'.repeat(40);
  fake.ready.set(releaseId, { name: 'Sintel', size: 900000000 });
  const integrations = [
    ...cloud('fixture-credentials'),
    integration('open', 'finder', 'ids', { endpoint: 'https://test.invalid' }),
    integration('offline', 'finder', 'names', { endpoint: 'https://offline.invalid' }),
  ];
  const { db, ctx, app, build } = await testApp(t, {
    fake, integrations, tmdbFetch: fixture,
    env: { TMDB_READ_TOKEN: 'test-token', POOL_MOVIES: '0', POOL_SERIES: '0' },
    search: (instance, { imdbId }) => {
      if (instance === 'offline') throw new ExtensionError('unavailable', 'offline');
      assert.equal(imdbId, 'tt1727587');
      return [{ releaseId, name: 'Sintel.2010.1080p.HDR10+.TrueHD.Atmos.mkv' }];
    },
  });
  // The first listing after the request holds another release. The right one appears in the second.
  let syncs = 0;
  fake.onCall = method => {
    if (!fake.added.length || (method !== 'list' && method !== 'get')) return;
    if (++syncs === 1) account.items.push(cloudItem(5, 'e'.repeat(40), [[0, 'Sintel.2010.480p.mkv', 500000000]]));
    if (syncs === 2) account.items.push(cloudItem(6, releaseId, [[0, 'Sintel.2010.1080p.mkv', 900000000]]));
  };
  const { connectionId: server, headers } = signIn(ctx);
  let current = app;
  const api = async (path: string, payload?: object) => {
    const r = await current.inject({ method: payload ? 'POST' : 'GET', url: '/v1/' + path, headers, payload });
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  };
  await ctx.services.library.sync(server, 'interactive');
  assert.equal(db.get('SELECT 1 FROM library_items'), undefined);
  const title = (await api('content?q=Sintel')).items[0];
  assert.equal(title.key, 'movie:123');
  assert.equal(title.posterPath, '/poster.jpg');
  const found = await api('content?view=sources&key=' + title.key);
  assert.equal(found.availability, 'ready');
  assert.equal('libraryFileId' in found.sources[0], false);
  assert.deepEqual(found.sources[0].formats, ['HDR10+']);
  assert.deepEqual(found.sources[0].audio, ['truehd', 'atmos']);
  assert.equal(fake.added.length, 0);
  const shelf = await api('catalog?since=0');
  assert.equal(shelf.items.length, 1);
  assert.ok(shelf.items[0].availableUntil > Date.now());
  assert.equal(shelf.items[0].availability, 'ready');
  assert.equal(JSON.stringify(shelf).includes(releaseId), false);
  assert.equal((await api('catalog?since=' + shelf.version)).items.length, 0);
  // Turning the add-on off withdraws what only it could find.
  current = (await build(integrations.map(i => i.id === 'open' ? { ...i, enabled: false } : i))).app;
  assert.deepEqual((await api('catalog?since=' + shelf.version)).removed, [title.key]);
  assert.equal((await api('catalog')).items.length, 0);
  current = (await build(integrations)).app;
  db.run('UPDATE release_availability SET expires_at=0');
  assert.equal((await api('catalog')).items.length, 0);
  db.run('UPDATE release_availability SET expires_at=:expiry', { expiry: Date.now() + 60000 });
  const ready = await api('playback/resolve', { key: title.key, versionId: found.sources[0].id });
  assert.deepEqual(fake.added, [releaseId]);
  assert.equal(syncs, 2);
  assert.match(ready.file.name, /1080/);
  assert.equal((await api('catalog')).items[0].availability, 'ready');
  assert.equal((await api('catalog')).items.length, 1);
  assert.equal(db.get('SELECT 1 FROM titles WHERE in_discovery_pool=1'), undefined);
  assert.equal(new URL(ready.url).hostname, 'cdn.cloud.test');
  // A release's only video may have a name that says little. It must still spell this movie.
  const { resolveDiscoveredFiles } = await import('../src/catalog/libraryMetadata.ts');
  const accepts = (names: string[], release = 'Mr.Bright.2015.LIMITED.1080p.BluRay.x264-GROUP[label]', title = 'Mr. Bright') => {
    const pick = 'f'.repeat(40);
    ctx.services.library.store(server, 'cloud', { kind: 'video', ref: '9', name: release, contentId: pick, ready: true,
      files: names.map((name, i) => ({ ref: String(i), path: release + '/' + name, size: 900000000 })) });
    const query = { connectionId: server, priority: 'interactive' as const, key: 'movie:9' as const, title, year: 2016, premiereYears: [2015] };
    return resolveDiscoveredFiles(ctx, query, [{ releaseId: pick, name: release, authorized: true, key: query.key, providers: ['open'],
      confidence: 0.96, height: 1080, hdr: false, codec: null }], () => true)[0]!.libraryFileId != null;
  };
  for (const name of ['grp-mrbrightlimited.1080p.bluray.x264.mkv', 'mr.bright.1080p.mkv', 'mrbright720.mkv'])
    assert.ok(accepts([name]), name);
  for (const name of ['grp-mrbright2.1080p.mkv', 'mr.bright.and.mrs.gloom.1080p.mkv', 'grp-mrbrights.1080p.mkv', 'other.movie.1080p.mkv',
    'grp-mrbright.2009.1080p.mkv', 'grp-mrbright.s01e01.1080p.mkv', 'mrbright.1080p.interview.mkv', 'mrbright.1080p.cd1.mkv', 'Extras/mrbright.1080p.mkv'])
    assert.equal(accepts([name]), false, name);
  assert.equal(accepts(['grp-mrbright.1080p.mkv', 'grp-another.1080p.mkv']), false, 'two videos');
  assert.equal(accepts(['grp-mrbright.1080p.mkv'], 'Mr.Bright.Collection.1080p.BluRay-GROUP'), false, 'no year');
  assert.equal(accepts(['comets.1080p.mkv'], 'Comet.2015.1080p-GRP', 'Comet'), false, 'sequel');

  // A finished listing with no match fails soon instead of polling for ten seconds.
  db.run('DELETE FROM library_items');
  account.items = [cloudItem(6, releaseId, [[0, 'Sintel.2010.1080p/unrelated.mkv', 900000000]])];
  const began = performance.now();
  await assert.rejects(new CatalogService(ctx, ctx.discovery, Date.now).resolveVersion(server, title.key, found.sources[0].id),
    { code: 'FILE_UNMATCHED' });
  assert.ok(performance.now() - began < 5000);

  // A viewer's lookup outlives the scheduled work that started the same TMDB request.
  const job = new AbortController();
  const started = ctx.metadata.title('tv:42', true, job.signal, true).catch(error => error.code);
  const viewer = ctx.metadata.title('tv:42', true, undefined, true);
  job.abort();
  assert.deepEqual([await started, (await viewer).tmdb_id], ['TMDB_UNAVAILABLE', 42]);

  // A backup is contacted only for a person who found nothing elsewhere, and our own limit never stops one.
  const asked = { first: 0, backup: 0 };
  const name = 'Sintel.2010.1080p.mkv';
  let primaryHas = false, refusing = false;
  const roles = [
    ...cloud('fixture-credentials'),
    integration('first', 'finder', 'names', { endpoint: 'https://first.invalid', requestsPerMinute: 1 }),
    { ...integration('spare', 'finder', 'ids', { endpoint: 'https://spare.invalid' }), backup: true },
  ];
  const second = await testApp(t, {
    fake, integrations: roles, tmdbFetch: fixture,
    env: { TMDB_READ_TOKEN: 'test-token', POOL_MOVIES: '0', POOL_SERIES: '0' },
    search: instance => {
      if (instance === 'first') { asked.first++; return primaryHas ? [{ releaseId, name }] : []; }
      asked.backup++;
      if (refusing) throw new ExtensionError('rate_limit', 'Slow down');
      return [{ releaseId, name }];
    },
  });
  account.items = [];
  const person = signIn(second.ctx);
  const open = async (query: string) => (await second.app.inject({ url: '/v1/content?key=movie:123' + query, headers: person.headers })).json();
  await second.ctx.services.library.sync(person.connectionId, 'interactive');
  assert.equal((await open('&view=open')).playback, undefined);
  await new Promise(done => setTimeout(done, 100));
  assert.deepEqual(asked, { first: 0, backup: 0 }, 'loading a page ahead searches nothing');
  const { catalog } = { catalog: new CatalogService(second.ctx, second.ctx.discovery, Date.now) };
  const background = () => catalog.sources(person.connectionId, 'movie:123', { job: AbortSignal.timeout(5000) });
  const forget = () => second.db.exec('DELETE FROM discovery_results; DELETE FROM play_checks; DELETE FROM discovery_misses');
  // The limit of one a minute has room for one background search and its wait for a person comes after it.
  assert.equal((await background()).availability, 'unavailable');
  assert.equal(asked.backup, 0, 'background work leaves the backup alone');
  const before = asked.first;
  assert.equal((await open('&view=sources')).availability, 'ready');
  assert.deepEqual(asked, { first: before, backup: 1 }, 'the saved miss is reused and the backup fills in');
  assert.equal((await open('&view=open')).playback.availability, 'ready', 'and is known from then on');
  assert.equal((await background()).sources.length, 1, 'a background miss keeps what the backup found');
  assert.equal(asked.backup, 1);
  forget(); primaryHas = true;
  assert.equal((await open('&view=sources')).availability, 'ready');
  assert.ok(asked.first > before, 'a person searches past the limit');
  assert.equal(asked.backup, 1, 'a hit in the first source needs no backup');
  forget(); primaryHas = false; refusing = true;
  assert.equal((await open('&view=sources')).availability, 'temporary_error', 'a refusal is not a miss');

  // On a new server, rounds follow each other until every popular title was checked once, then keep the usual interval.
  second.db.exec(`INSERT INTO titles(tmdb_id,media_type,title,release_date,in_discovery_pool,popularity)
    VALUES(9001,'movie','Waiting One','2010-01-01',1,2),(9002,'movie','Waiting Two','2010-01-01',1,1)`);
  const round = async () => (await catalog.refresh(AbortSignal.timeout(5000)) as { againMs?: number }).againMs;
  assert.equal(await round(), 5000, 'our own limit is used up, so it only waits for room');
  second.db.exec(`INSERT INTO play_checks SELECT '${person.connectionId}',id,'movie:'||tmdb_id,0,0,'unavailable' FROM titles WHERE in_discovery_pool=1`);
  assert.equal(await round(), undefined);
});

test('background rounds leave a title that keeps failing alone for longer each time', async (t) => {
  const fake = new FakeCloud();
  fake.addAccount('fixture-credentials', 1);
  let now = Date.now();
  const { db, ctx } = await testApp(t, {
    fake, now: () => now, tmdbFetch: async url => {
      const id = Number(new URL(String(url)).pathname.split('/').pop());
      return Response.json(id ? { ...movie, id, title: id === 9001 ? 'Broken' : `Fine ${id}` } : { results: [], total_pages: 1 });
    },
    integrations: [...cloud('fixture-credentials'),
      integration('finder', 'finder', 'names', { endpoint: 'https://finder.invalid', requestsPerMinute: 300 })],
    env: { TMDB_READ_TOKEN: 'test-token', POOL_MOVIES: '0', POOL_SERIES: '0' },
    search: (_, { title }) => {
      if (title === 'Broken') throw new ExtensionError('unavailable', 'broken');
      return [];
    },
  });
  const { connectionId } = signIn(ctx);
  await ctx.services.library.sync(connectionId, 'interactive');
  const catalog = new CatalogService(ctx, ctx.discovery, () => now);
  const add = (id: number, popularity: number) => db.run(`INSERT INTO titles(tmdb_id,media_type,title,release_date,in_discovery_pool,popularity)
    VALUES(:id,'movie',:title,'2010-01-01',1,:popularity)`, { id, title: id === 9001 ? 'Broken' : `Fine ${id}`, popularity });
  const next = () => db.get<{ at: number }>("SELECT next_at at FROM pool_visits JOIN titles t ON t.id=title_id WHERE t.tmdb_id=9001")!.at;
  add(9001, 1);
  const waits: number[] = [];
  for (let round = 0; round < 5; round++) {
    // Something else is found in the same round, before the broken title is tried again.
    add(9100 + round, 100 - round);
    await catalog.refresh(AbortSignal.timeout(20_000));
    // A failure pauses the finder briefly, so the next title may need another round.
    now += 61_000;
    await catalog.refresh(AbortSignal.timeout(20_000));
    waits.push(Math.round((next() - now + 61_000) / 60_000));
    now = next() + 1000;
  }
  assert.deepEqual(waits, [5, 15, 60, 360, 360]);
});

test('a backup allowed to scan watchlists finds an episode in the background and its alert arrives', async (t) => {
  const fake = new FakeCloud();
  fake.addAccount('fixture-credentials', 1);
  let now = Date.now();
  const day = 86_400_000, date = (at: number) => new Date(at).toISOString().slice(0, 10);
  const releaseId = 'a'.repeat(40), notReady = 'b'.repeat(40), key = 'episode:77:1:2';
  fake.ready.set(releaseId, { name: 'Late.Show.S01E02.1080p.WEB.h264.mkv', size: 900000000 });
  const asked = { first: 0, backup: 0 };
  const roles = (watchlist?: false) => [...cloud('fixture-credentials'),
    integration('first', 'finder', 'names', { endpoint: 'https://first.invalid', requestsPerMinute: 300 }),
    { ...integration('spare', 'finder', 'ids', { endpoint: 'https://spare.invalid', requestsPerMinute: 1 }), backup: true, ...(watchlist === false && { watchlist }) }];
  const show = { id: 77, name: 'Late Show', first_air_date: date(now - 8 * day), status: 'Returning Series', seasons: [{ season_number: 1, episode_count: 2 }] };
  const { ctx, db, build } = await testApp(t, {
    fake, now: () => now, integrations: roles(false),
    env: { TMDB_READ_TOKEN: 'test-token', POOL_MOVIES: '0', POOL_SERIES: '0' },
    tmdbFetch: async url => {
      const { pathname } = new URL(String(url));
      if (pathname.endsWith('/external_ids')) return Response.json({ imdb_id: 'tt0000077' });
      if (pathname.endsWith('/season/1')) return Response.json({ episodes: [
        { id: 1, episode_number: 1, name: 'One', air_date: date(now - 8 * day) }, { id: 2, episode_number: 2, name: 'Two', air_date: date(now - day) }] });
      return Response.json(pathname.endsWith('/tv/77') ? show : { results: [], total_pages: 1 });
    },
    search: (instance, { season, episode }) => {
      if (instance === 'first') {
        asked.first++;
        // Something to look up that isn't ready, so the backup's answer needs a second lookup in the same batch.
        return [{ releaseId: notReady, name: 'Late.Show.S01E02.720p.WEB.h264.mkv' }, { releaseId: 'c'.repeat(40), name: 'Late.Show.S01E01.720p.WEB.h264.mkv' }];
      }
      asked.backup++;
      return season === 1 && episode === 2 ? [{ releaseId, name: 'Late.Show.S01E02.1080p.WEB.h264.mkv' }] : [];
    },
  });
  const { connectionId: c, headers } = signIn(ctx);
  await ctx.services.library.sync(c, 'interactive');
  const state = () => db.get<{ state: string }>('SELECT state FROM play_checks WHERE play_key=:key', { key })?.state;
  const open = (current: typeof ctx) => new CatalogService(current, current.discovery, () => now);
  const check = (current: typeof ctx) => open(current).sources(c, key, { job: AbortSignal.timeout(5000) });
  const scan = async (current: typeof ctx) => {
    const batch = current.services.library.acquisition(c)!.batch(AbortSignal.timeout(5000));
    let found: string | undefined;
    await batch.stage(async lookup => { found = (await open(current).sources(c, key, { job: AbortSignal.timeout(5000), lookup })).availability; });
    await batch.finish();
    return found;
  };
  const alerts = async (current: typeof ctx) => { now += 1000; return (await current.alerts!.run(AbortSignal.timeout(5000))).sent; };

  // Turned off: background checks never contact the backup.
  await check(ctx);
  const put = async (current: Awaited<ReturnType<typeof build>>['app'], url: string, payload: object) => {
    const r = await current.inject({ method: 'PUT', url: '/v1/' + url, headers, payload });
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  };
  const enabled = await build(roles());
  // On by default, but not on a watchlist: still never.
  await check(enabled.ctx);
  assert.equal(asked.backup, 0);
  assert.equal(state(), 'unavailable');

  await put(enabled.app, 'watchlist/tv:77', { saved: true });
  await put(enabled.app, 'account/notifications/inbox', { timeZone: 'UTC', acknowledged: [] });
  // Forget that the first source's release isn't ready, so the batch has to look up both answers in turn.
  db.exec('UPDATE play_checks SET expires_at=0; DELETE FROM release_availability');
  assert.equal(await scan(enabled.ctx), 'account_access_required', 'the scan finds it in the backup');
  assert.equal(asked.backup, 1);
  // One search a minute is already used up. The answer from a moment ago is fresh enough.
  assert.equal(await alerts(enabled.ctx), 1);
  assert.equal(asked.backup, 1);
  const { items } = await put(enabled.app, 'account/notifications/inbox', { timeZone: 'UTC', acknowledged: [] });
  assert.deepEqual(items.map((i: { playKey: string }) => i.playKey), [key]);

  // With no room left, the episode waits without being called missing.
  db.exec('DELETE FROM discovery_results; DELETE FROM play_checks; DELETE FROM notification_receipts');
  assert.equal((await check(enabled.ctx)).unplaced, true);
  assert.equal(state(), undefined);

  // Two episodes in one batch see the same last search. Neither may be called missing without an answer.
  now += 5 * 60_000;
  db.exec('DELETE FROM discovery_results; DELETE FROM play_checks; DELETE FROM release_availability');
  const pacing = (current: typeof ctx) => current.discovery.health().find(h => h.id === 'spare')!.pacing;
  assert.equal(pacing(enabled.ctx), false);
  const batch = enabled.ctx.services.library.acquisition(c)!.batch(AbortSignal.timeout(5000)), both = open(enabled.ctx);
  const found: (boolean | undefined)[] = [];
  for (const k of ['episode:77:1:1', key] as const)
    await batch.stage(async lookup => { found.push((await both.sources(c, k, { job: AbortSignal.timeout(5000), lookup })).unplaced); });
  await batch.finish();
  assert.equal(asked.backup, 2, 'only one search fits');
  assert.deepEqual(found.toSorted(), [true, undefined], 'the other one is tried again');
  assert.equal(db.all('SELECT 1 FROM play_checks').length, 1);
  assert.equal(pacing(enabled.ctx), true, 'a backup that scans watchlists shows that it is pacing');
  db.exec('DELETE FROM discovery_results; DELETE FROM play_checks');

  // Turned off again: what someone found by opening the title survives an alert check that may not ask the backup.
  const off = await build(roles(false));
  const person = () => open(off.ctx).sources(c, key);
  assert.equal((await person()).sources.length, 1);
  assert.equal(asked.backup, 3);
  assert.equal(pacing(off.ctx), false, 'one that never scans has nothing to pace');
  now += 20 * 60_000;
  assert.equal(await alerts(off.ctx), 0);
  assert.equal(state(), 'account_access_required', 'not asking is not a miss');
  assert.equal(asked.backup, 3);
});

test('an episode that was out before its show was saved alerts only after a check saw it missing', async (t) => {
  const fake = new FakeCloud();
  fake.addAccount('fixture-credentials', 1);
  let now = Date.now();
  const day = 86_400_000, date = (at: number) => new Date(at).toISOString().slice(0, 10);
  const release = (n: number) => `Quiet.Show.S01E0${n}.1080p.WEB.h264.mkv`, releaseId = (n: number) => String(n).repeat(40);
  for (const n of [1, 2, 3]) fake.ready.set(releaseId(n), { name: release(n), size: 900000000 });
  // The second episode aired but no release of it exists yet. The third airs after the show is saved.
  const out = new Set([2]), aired = [now - 8 * day, now - 3 * day, now + day];
  const show = { id: 78, name: 'Quiet Show', first_air_date: date(aired[0]!), status: 'Returning Series', seasons: [{ season_number: 1, episode_count: 3 }] };
  const { ctx, db, app } = await testApp(t, {
    fake, now: () => now,
    integrations: [...cloud('fixture-credentials'),
      integration('finder', 'finder', 'ids', { endpoint: 'https://finder.invalid', requestsPerMinute: 300 })],
    env: { TMDB_READ_TOKEN: 'test-token', POOL_MOVIES: '0', POOL_SERIES: '0' },
    tmdbFetch: async url => {
      const { pathname } = new URL(String(url));
      if (pathname.endsWith('/external_ids')) return Response.json({ imdb_id: 'tt0000078' });
      if (pathname.endsWith('/season/1')) return Response.json({ episodes: aired.map((at, i) => (
        { id: i + 1, episode_number: i + 1, name: `Part ${i + 1}`, air_date: date(at) })) });
      return Response.json(pathname.endsWith('/tv/78') ? show : { results: [], total_pages: 1 });
    },
    search: (_, { episode: n }) => n && !out.has(n) ? [{ releaseId: releaseId(n), name: release(n) }] : [],
  });
  const { connectionId: c, headers } = signIn(ctx);
  await ctx.services.library.sync(c, 'interactive');
  const put = async (url: string, payload: object) => {
    const r = await app.inject({ method: 'PUT', url: '/v1/' + url, headers, payload });
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  };
  // A background check that has forgotten every earlier answer.
  const scan = async (n: number) => {
    db.exec('UPDATE play_checks SET expires_at=0; DELETE FROM discovery_results; DELETE FROM release_availability');
    const catalog = new CatalogService(ctx, ctx.discovery, () => now);
    const batch = ctx.services.library.acquisition(c)!.batch(AbortSignal.timeout(5000));
    let found: string | undefined;
    await batch.stage(async lookup => {
      found = (await catalog.sources(c, `episode:78:1:${n}`, { job: AbortSignal.timeout(5000), lookup })).availability;
    });
    await batch.finish();
    return found;
  };
  const alerts = async () => { now += 1000; return (await ctx.alerts!.run(AbortSignal.timeout(5000))).sent; };
  const inbox = async () => (await put('account/notifications/inbox', { timeZone: 'UTC', acknowledged: [] }))
    .items.map((i: { playKey: string }) => i.playKey);

  await put('watchlist/tv:78', { saved: true });
  await inbox();

  // Nothing had looked at the first episode yet. Finding it now does not make it new.
  assert.equal(await scan(1), 'account_access_required');
  assert.equal(await alerts(), 0, 'an episode that was already out stays quiet');

  // The second one is seen missing, so it is new when it turns up.
  assert.equal(await scan(2), 'unavailable');
  assert.equal(await alerts(), 0);
  out.delete(2);
  assert.equal(await scan(2), 'account_access_required');
  assert.equal(await alerts(), 1, 'a late release alerts');
  assert.deepEqual(await inbox(), ['episode:78:1:2']);

  // A release that goes away and comes back was never new, alerted or not.
  for (const n of [1, 2]) {
    out.add(n);
    assert.equal(await scan(n), 'unavailable');
    out.delete(n);
    assert.equal(await scan(n), 'account_access_required');
  }
  assert.equal(await alerts(), 0, 'a release that returns stays quiet');

  // An episode that airs after the show was saved needs no miss first.
  now += 2 * day;
  assert.equal(await scan(3), 'account_access_required');
  assert.equal(await alerts(), 1, 'a new episode alerts');
  assert.deepEqual(await inbox(), ['episode:78:1:2', 'episode:78:1:3']);
});

test('a movie that was out before it was saved alerts only after a check saw it missing', async (t) => {
  const fake = new FakeCloud();
  fake.addAccount('fixture-credentials', 1);
  let now = Date.now();
  const day = 86_400_000, date = (at: number) => new Date(at).toISOString().slice(0, 10);
  // The first two came out long ago. The third reaches home release the day after it is saved.
  const films = [
    { id: 201, title: 'Old Film', release_date: '2010-01-01' },
    { id: 202, title: 'Lost Film', release_date: '2010-01-01' },
    { id: 203, title: 'Next Film', release_date: date(now - 44 * day) },
  ].map(f => ({ ...f, media_type: 'movie', release: `${f.title.replace(' ', '.')}.${f.release_date.slice(0, 4)}.1080p.WEB.h264.mkv`, releaseId: String(f.id % 10).repeat(40) }));
  for (const f of films) fake.ready.set(f.releaseId, { name: f.release, size: 900000000 });
  const out = new Set([202]);
  const { ctx, db, app } = await testApp(t, {
    fake, now: () => now,
    integrations: [...cloud('fixture-credentials'),
      integration('finder', 'finder', 'ids', { endpoint: 'https://finder.invalid', requestsPerMinute: 300 })],
    env: { TMDB_READ_TOKEN: 'test-token', POOL_MOVIES: '0', POOL_SERIES: '0' },
    tmdbFetch: async url => {
      const [, id, rest] = /\/movie\/(\d+)(\/external_ids)?$/.exec(new URL(String(url)).pathname) ?? [];
      const film = films.find(f => f.id === Number(id));
      if (!film) return Response.json({ results: [], total_pages: 1 });
      return Response.json(rest ? { imdb_id: 'tt0000' + film.id } : { id: film.id, title: film.title, media_type: 'movie', release_date: film.release_date });
    },
    search: (_, { key }) => {
      const film = films.find(f => key === 'movie:' + f.id);
      return film && !out.has(film.id) ? [{ releaseId: film.releaseId, name: film.release }] : [];
    },
  });
  const { connectionId: c, headers } = signIn(ctx);
  await ctx.services.library.sync(c, 'interactive');
  const put = async (url: string, payload: object) => {
    const r = await app.inject({ method: 'PUT', url: '/v1/' + url, headers, payload });
    assert.equal(r.statusCode, 200, r.body);
    return r.json();
  };
  // A background check that has forgotten every earlier answer.
  const scan = async (id: number) => {
    db.exec('UPDATE play_checks SET expires_at=0; DELETE FROM discovery_results; DELETE FROM release_availability');
    const catalog = new CatalogService(ctx, ctx.discovery, () => now);
    const batch = ctx.services.library.acquisition(c)!.batch(AbortSignal.timeout(5000));
    let found: string | undefined;
    await batch.stage(async lookup => {
      found = (await catalog.sources(c, `movie:${id}`, { job: AbortSignal.timeout(5000), lookup })).availability;
    });
    await batch.finish();
    return found;
  };
  const alerts = async () => { now += 1000; return (await ctx.alerts!.run(AbortSignal.timeout(5000))).sent; };
  const inbox = async () => (await put('account/notifications/inbox', { timeZone: 'UTC', acknowledged: [] }))
    .items.map((i: { playKey: string }) => i.playKey);

  await inbox();
  for (const f of films) await put(`watchlist/movie:${f.id}`, { saved: true });

  // Nothing had looked at the first movie yet. Finding it now does not make it new.
  assert.equal(await scan(201), 'account_access_required');
  assert.equal(await alerts(), 0, 'a movie that was already out stays quiet');

  // The second one is seen missing, so it is new when it turns up.
  assert.equal(await scan(202), 'unavailable');
  assert.equal(await alerts(), 0);
  out.delete(202);
  assert.equal(await scan(202), 'account_access_required');
  assert.equal(await alerts(), 1, 'a late release alerts');
  assert.deepEqual(await inbox(), ['movie:202']);

  // A release that goes away and comes back was never new, alerted or not.
  for (const id of [201, 202]) {
    out.add(id);
    assert.equal(await scan(id), 'unavailable');
    out.delete(id);
    assert.equal(await scan(id), 'account_access_required');
  }
  assert.equal(await alerts(), 0, 'a release that returns stays quiet');

  // A movie that comes out after it was saved needs no miss first.
  now += 2 * day;
  assert.equal(await scan(203), 'account_access_required');
  assert.equal(await alerts(), 1, 'a new release alerts');
  assert.deepEqual(await inbox(), ['movie:202', 'movie:203']);
});
