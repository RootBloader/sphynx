import type { Source } from '../src/contracts.ts';
import { orderVersions } from '../src/catalog/versionOrder.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeCloud, cloudItem } from './cloud.ts';
import { cloud, integration, signIn, testApp } from './helpers.ts';
import { CatalogService } from '../src/catalog/catalog.ts';
import { MetadataQueue } from '../src/catalog/metadataQueue.ts';
import { Metadata } from '../src/catalog/tmdb.ts';

const movie = { media_type: 'movie', id: 123, title: 'Sintel', release_date: '2010-01-01', poster_path: '/s.jpg' };
const tv = {
  media_type: 'tv',
  id: 42,
  name: 'Open Séries',
  seasons: [{ season_number: 1, name: 'One', episode_count: 1 }],
};
// One TMDB season of four episodes, which the "Seasons" group splits in two.
const group = 'a'.repeat(24);
const anime = { ...tv, id: 77, name: 'Split Show', genres: [{ id: 16, name: 'Animation' }], seasons: [{ season_number: 1, episode_count: 4 }] };
const part = (n: number) => ({ id: 100 + n, episode_number: n, season_number: 1, order: (n - 1) % 2, name: 'Part ' + n });
const request: typeof fetch = async (url) => {
  const path = new URL(url.toString()).pathname;
  const body = path.endsWith('/multi')
    ? { results: [movie, tv, { media_type: 'person' }], total_pages: 3 }
    : path.endsWith('/77/season/1')
      ? { episodes: [1, 2, 3, 4].map(part) }
    : path.endsWith('/episode_groups')
      ? { results: [{ id: group, name: 'Seasons', type: 6 }] }
    : path.endsWith(group)
      ? { id: group, type: 6, groups: [1, 2].map(order => ({ order, episodes: [order * 2 - 1, order * 2].map(part) })) }
    : path.endsWith('/season/1')
      ? { episodes: [{ episode_number: 1, name: 'Pilot' }] }
      : path.endsWith('/42')
        ? tv
        : path.endsWith('/77')
          ? anime
        : path.endsWith('/123')
          ? movie
          : { results: [path.endsWith('/tv') ? tv : movie], total_pages: 1 };
  return Response.json(body);
};

test('search, episode, readiness, watchlist and catalog delta, with watchlists kept per profile', async (t) => {
  const fake = new FakeCloud(),
    releaseId = 'f'.repeat(40);
  const account = fake.addAccount('fixture-account-A', 1);
  account.items.push(
    cloudItem(1, releaseId, [[0, 'Sintel.2010.1080p.mkv', 900000000]]),
    cloudItem(2, 'b'.repeat(40), [[1, 'Open.Series.S01E01.mkv', 900000000]]),
    cloudItem(3, 'c'.repeat(40), [[2, 'Split.Show.S02E01.mkv', 900000000]]),
  );
  fake.ready.set(releaseId, { name: 'Sintel', size: 900000000 });
  let now = Date.now(), tmdbDown = false, groupsDown = false;
  const { app, ctx, db, config } = await testApp(t, {
    fake,
    env: { TMDB_READ_TOKEN: 'fixture' },
    integrations: [...cloud('fixture-account-A'), integration('releases', 'finder', 'list', {})],
    search: (_, { key }) => key === 'movie:123' ? [{ releaseId, key, name: 'Sintel.2010.1080p.mkv' }] : [],
    tmdbFetch: async (...args) => {
      if (tmdbDown || (groupsDown && String(args[0]).includes('episode_group'))) throw new TypeError('offline');
      return request(...args);
    },
    now: () => now,
  });
  const { headers: a, connectionId: c } = signIn(ctx);
  const { headers: b } = signIn(ctx, 'second');
  async function get(url: string, headers = a) {
    const res = await app.inject({ url: '/v1/' + url, headers });
    assert.equal(res.statusCode, 200, res.body);
    return res.json();
  }
  await ctx.services.library.sync(c, 'interactive');
  assert.equal((await get('catalog')).items.length, 0);
  assert.equal((await get('content?q=Sintel')).items.length, 2);
  // Searching identifies that title's waiting files at once, and leaves the others in the queue.
  assert.deepEqual((await get('catalog')).items.map((i: { key: string }) => i.key), ['movie:123']);
  assert.equal((await get('content?view=detail&key=tv:42')).seasons[0].episodeCount, 1);
  assert.equal((await get('content?season=1&key=tv:42')).episodes[0].key, 'episode:42:1:1');
  assert.equal((await get('content?view=sources&key=movie:123')).availability, 'ready');
  const limited = await get('content?view=sources&key=movie:123&automatic=true&maxHeight=720&supportsHDR=false');
  // The limit is a preference: with nothing at or below it, the taller version still plays.
  assert.deepEqual(limited.sources.map((s: { height: number }) => s.height), [1080]);
  // Nothing fits a 720 cap with 2160 and 1080 on offer: the closest tier (1080) leads, 2160 stays listed.
  const heights = (cap: number, list: number[]) => orderVersions({
    sources: list.map(height => ({ height, availability: 'ready', libraryFileId: 1 })),
  } as { sources: Source[] }, { automatic: true, maxHeight: cap }).sources.map(s => s.height);
  assert.deepEqual(heights(720, [2160, 1080]), [1080, 2160]);
  assert.deepEqual(heights(720, [2160, 720, 1080]), [720]);
  assert.ok((await get('content?view=sources&key=movie:123&automatic=true&audioLanguage=en&maxHeight=1080')).sources.length > 0);
  assert.equal((await get('content?view=sources&key=episode:42:1:1')).availability, 'ready');
  const first = await get('catalog');
  assert.equal(first.items.length, 2);
  assert.equal((await get('catalog?since=' + first.version)).items.length, 0);
  config.catalog.librarySearchOnly = true;
  assert.deepEqual((await get('content?q=SERIES')).items.map((item: { key: string }) => item.key), ['tv:42']);
  // A show lists only the seasons and episodes that can play.
  const playableSplit = (await get('content?season=1&key=tv:77')).episodes.map((e: { key: string }) => e.key);
  const splitSeasons = (await get('content?view=detail&key=tv:77')).seasons;
  assert.deepEqual(splitSeasons.map((s: { episodeCount: number }) => s.episodeCount), playableSplit.length ? [playableSplit.length] : []);
  assert.ok(playableSplit.length < 4);
  assert.deepEqual((await get('content?season=1&key=tv:42')).episodes.map((e: { key: string }) => e.key), ['episode:42:1:1']);
  config.catalog.librarySearchOnly = false;
  assert.equal((await get('content?season=1&key=tv:77')).episodes.length, 4);
  const cached = await get('content?view=sources&key=movie:123', b);
  assert.equal(cached.availability, 'ready');
  for (const headers of [a, b]) {
    const detail = await get('content?key=movie:123', headers);
    assert.equal(detail.item.availability, 'ready');
    assert.deepEqual(detail.playback, await get('content?view=sources&key=movie:123', headers));
  }
  const versionId = cached.sources[0].id;
  const resolve = (payload: object) => app.inject({ method: 'POST', url: '/v1/playback/resolve', headers: a, payload });
  for (const payload of [{ versionId }, { key: 'movie:123' }])
    assert.equal((await resolve(payload)).statusCode, 400);
  const cacheCalls = () => fake.calls.filter(method => method === 'check').length;
  const beforeBrowse = cacheCalls();
  for (let i = 0; i < 5; i++) {
    await get('content?view=sources&key=movie:123', b);
    await get('catalog', b);
  }
  assert.equal(cacheCalls(), beforeBrowse);
  const otherCatalog=await get('catalog', b);
  assert.deepEqual(otherCatalog.items.map((item:{key:string})=>item.key).sort(),['movie:123','tv:42']);
  assert.ok(!fake.calls.includes('add'));
  assert.equal(
    (
      await app.inject({
        url: '/v1/playback/resolve',
        method: 'POST',
        headers: b,
        payload: { key: 'movie:123', versionId: '0'.repeat(64) },
      })
    ).statusCode,
    409,
  );
  await app.inject({ url: '/v1/watchlist/movie:123', method: 'PUT', headers: a, payload: { saved: true } });
  assert.equal((await get('watchlist')).items.length, 1);
  assert.equal((await get('watchlist', b)).items.length, 0);
  assert.deepEqual((await get('progress?since=0')).watchlistKeys, ['movie:123']);
  assert.deepEqual((await get('progress?since=0', b)).watchlistKeys, []);
  assert.equal((await get('progress?mediaKey=movie:123')).watchlistKeys, undefined);
  // Stale metadata would need TMDB, which removal must not depend on.
  db.run('UPDATE titles SET metadata_expires_at=0');
  tmdbDown = true;
  const removed = await app.inject({ url: '/v1/watchlist/movie:123', method: 'PUT', headers: a, payload: { saved: false } });
  assert.deepEqual([removed.statusCode, removed.json().items.length], [200, 0]);
  db.run('UPDATE titles SET metadata_expires_at=NULL');
  tmdbDown = false;
  // Files count for an hour after they were last seen.
  now += 3500000;
  assert.equal((await get('catalog?since=' + first.version)).removed.length, 0);
  now += 3600000;
  assert.equal((await get('catalog?since=' + first.version)).removed.length, 2);
  now += 23 * 3600000;
  assert.equal((await get('catalog', b)).items.length, 0);

  // The third TMDB episode is filed as S02E01. Scheduled checks keep matching it while
  // TMDB can't confirm the split, and wait instead of recording a miss when it is unknown.
  await ctx.services.library.sync(c, 'interactive');
  const split = 'episode:77:1:3';
  const lengths = async () => (await get('content?view=detail&key=tv:77')).seasonLengths;
  const state = () => db.get<{ state: string }>('SELECT state FROM play_checks WHERE connection_id=:c AND play_key=:split', { c, split })?.state;
  const scheduled = async () => (await new CatalogService(ctx, ctx.discovery, () => now)
    .sources(c, split, { job: AbortSignal.timeout(5000) })).availability;
  assert.deepEqual([(await get('content?view=sources&key=' + split)).availability, await lengths()], ['ready', [2, 2]]);
  db.run('UPDATE episode_orders SET expires_at=0');
  groupsDown = true;
  assert.deepEqual([await lengths(), await scheduled(), state()], [[2, 2], 'ready', 'ready']);
  db.run('DELETE FROM episode_orders');
  assert.deepEqual([await scheduled(), state()], ['temporary_error', 'ready']);
});

test('scheduled work publishes verified files, completes titles with their logos and drops deleted files', async (t) => {
  const fake = new FakeCloud();
  const account = fake.addAccount('fixture-library', 5);
  account.items.push(cloudItem(5, 'd'.repeat(40), [[0, 'Sintel.2010.1080p.mkv', 900000000]]));
  const { app, ctx } = await testApp(t, { fake, env: { TMDB_READ_TOKEN: 'fixture' }, tmdbFetch: request, integrations: cloud('fixture-library') });
  const { scheduler } = ctx.services;
  const { db, config } = ctx;
  const job = (name: string) => db.get<{ status: string; last_success_at: number | null; last_error: string | null }>(
    'SELECT status,last_success_at,last_error FROM job_state WHERE name=:name', { name });
  const { connectionId, headers } = signIn(ctx);
  await ctx.services.library.sync(connectionId, 'interactive');
  scheduler.start();
  for (const name of ['tmdb-pool', 'library-metadata', 'catalog-refresh']) {
    assert.equal(scheduler.trigger(name), true);
    const state = () => job(name);
    for (let i = 0; i < 800 && state()?.status === 'running'; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(state()?.last_success_at, String(state()?.last_error));
  }
  const catalog = (await app.inject({ url: '/v1/catalog', headers })).json();
  assert.deepEqual(catalog.items.map((i: {key:string}) => i.key), ['movie:123']);
  account.items = [];
  await ctx.services.library.sync(connectionId, 'interactive');
  const delta = (await app.inject({ url: '/v1/catalog?since=' + catalog.version, headers })).json();
  assert.deepEqual(delta.removed, ['movie:123']);

  // Logos come with the details. An answer without a logo list is never saved as "no logo".
  const asked: string[] = [];
  const logos = [{ iso_639_1: null, file_path: '/plain.png', width: 900 }, { iso_639_1: 'en', file_path: '/english.png', width: 600 }];
  let images: object | undefined = { logos }, down = false, large = false;
  let at = Date.now();
  const metadata = new Metadata(db, config.catalog, () => at, async url => {
    const { pathname, search } = new URL(String(url));
    asked.push(pathname.slice(3));
    if (pathname.endsWith('/images')) return down ? new Response('', { status: 500 }) : Response.json({ logos: [] });
    if (large && search.includes('images')) return new Response('x'.repeat(4_000_001));
    return Response.json({ ...movie, images: search.includes('images') ? images : undefined });
  });
  const logo = () => db.get<{ logo_path: string | null }>("SELECT logo_path FROM titles WHERE media_type='movie'")!.logo_path;
  const signal = AbortSignal.timeout(20_000);
  db.run('UPDATE titles SET detail_at=NULL,logo_path=NULL,in_discovery_pool=1');
  assert.equal((await metadata.complete(signal)).completed, 1);
  assert.deepEqual([asked.splice(0), logo()], [['movie/123'], '/english.png']);
  assert.equal((await metadata.complete(signal)).completed + asked.length, 0);
  // Really having no logo is remembered.
  images = { logos: [] };
  db.run('UPDATE titles SET detail_at=NULL,logo_path=NULL');
  await metadata.complete(signal);
  assert.equal(logo(), '');
  // A page never waits for the long image list.
  large = true;
  asked.length = 0;
  await metadata.title('movie:123', true, undefined, true);
  assert.deepEqual([asked.splice(0), logo()], [['movie/123'], null]);
  // Too large with images: the details still arrive, and the separate lookup stays open.
  down = true;
  db.run('UPDATE titles SET detail_at=NULL');
  await metadata.complete(signal);
  assert.equal(asked.length, 3);
  const row = await metadata.title('movie:123', true);
  assert.deepEqual([row.title, row.logo_path, (await metadata.withLogo(row)).logo_path, logo()], ['Sintel', null, null, null]);
  // A failed lookup isn't repeated on every run.
  await metadata.complete(signal);
  asked.length = 0;
  await metadata.complete(signal);
  assert.deepEqual(asked, []);
  at += 16 * 60000;
  down = false;
  assert.equal((await metadata.complete(signal)).completed, 1);
  assert.deepEqual([asked, logo()], [['movie/123/images'], '']);

  // One cleanup run clears every unused search result. A title Catro once showed stays as an
  // empty record, which a collection or person page must fill in again.
  db.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<250)
    INSERT INTO titles(media_type,tmdb_id,title,overview,metadata_fetched_at) SELECT 'movie',9000+i,'Old','Plot',0 FROM n`);
  db.run(`INSERT INTO published_titles(connection_id,title_id,revision,visible)
    SELECT connection_id,(SELECT id FROM titles WHERE tmdb_id=9001),99,0 FROM server_account`);
  assert.equal(scheduler.trigger('database-maintenance'), true);
  const tidy = () => job('database-maintenance');
  for (let i = 0; i < 800 && tidy()?.status === 'running'; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(tidy()?.last_success_at, String(tidy()?.last_error));
  assert.deepEqual(db.all('SELECT tmdb_id,overview FROM titles WHERE tmdb_id>9000').map(row => ({ ...row as object })), [{ tmdb_id: 9001, overview: null }]);
  const old = { id: 9001, title: 'Old', overview: 'Plot', poster_path: '/old.jpg', media_type: 'movie' };
  const pages = new Metadata(db, config.catalog, Date.now, async url => Response.json(String(url).includes('/person/')
    ? { id: 7, name: 'Someone', combined_credits: { cast: [old] } } : { id: 8, parts: [old] }));
  for (const load of [async () => (await pages.collection(8))[0], async () => (await pages.person(7, 1)).credits[0]?.row]) {
    db.run('UPDATE titles SET metadata_expires_at=0,overview=NULL,poster_path=NULL WHERE tmdb_id=9001');
    assert.equal((await load())?.overview, 'Plot');
  }

  // A screenful of logos is served in order, behind viewers and scans, instead of being refused.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: at });
  const queue = new MetadataQueue(600);
  const served: string[] = [];
  const wait = (name: string, priority: 'viewer' | 'scan' | 'logo') =>
    void queue.acquire(priority, () => true).then(() => served.push(name), () => served.push('refused ' + name));
  for (let i = 0; i < 26; i++) wait('logo' + i, 'logo');
  wait('scan', 'scan');
  wait('viewer', 'viewer');
  for (let i = 0; i < 1000; i++) {
    t.mock.timers.tick(10);
    await Promise.resolve();
  }
  assert.deepEqual(served, ['logo0', 'refused logo25', 'viewer', 'scan', ...Array.from({ length: 24 }, (_, i) => 'logo' + (i + 1))]);
});
