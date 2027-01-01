import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { FakeCloud, cloudItem, type Search } from './cloud.ts';
import { cloud, integration, signIn, testApp } from './helpers.ts';
import { CatalogService } from '../src/catalog/catalog.ts';
import { matchLibrary } from '../src/catalog/libraryMetadata.ts';
import { orderVersions } from '../src/catalog/versionOrder.ts';
import type { PlayKey } from '../src/contracts.ts';

interface Show { id: number; name: string; original_name?: string; alternative_titles?: object; first_air_date?: string; genres?: object[]; seasons: { season_number: number; episode_count: number }[] }
interface Episode { id?: number; name: string; runtime?: number; air_date?: string; season_number?: number; episode_number?: number }

const animation = [{ id: 16, name: 'Animation' }];
const minute = 60_000;

/** One show, what the index answers, and a way to check an episode as a viewer opening it would. */
async function open(t: TestContext, show: Show, seasons: Episode[][], search: Search, groups: { id: string; name: string; type: number; groups: object[] }[] = [], others: Show[] = []) {
  const fake = new FakeCloud();
  const account = fake.addAccount('fixture-credentials', 1);
  let now = Date.now();
  const { ctx, db } = await testApp(t, {
    fake, now: () => now, search,
    integrations: [...cloud('fixture-credentials'), integration('finder', 'finder', 'names', { endpoint: 'https://finder.invalid', requestsPerMinute: 300 })],
    env: { TMDB_READ_TOKEN: 'test-token', POOL_MOVIES: '0', POOL_SERIES: '0' },
    tmdbFetch: async url => {
      const { pathname } = new URL(String(url)), season = /\/season\/(\d+)$/.exec(pathname)?.[1];
      if (season) return Response.json({ episodes: seasons[Number(season) - 1]!.map((e, i) => ({ id: 100 + i + 1, episode_number: i + 1, ...e })) });
      if (pathname.endsWith('/episode_groups')) return Response.json({ results: groups.map(({ id, name, type }) => ({ id, name, type })) });
      const group = groups.find(g => pathname.endsWith(g.id));
      return Response.json(group ?? (pathname.endsWith('/tv/' + show.id) ? show : { results: pathname.endsWith('/tv') ? [show, ...others] : [], total_pages: 1 }));
    },
  });
  const { connectionId: c } = signIn(ctx);
  await ctx.services.library.sync(c, 'interactive');
  const catalog = new CatalogService(ctx, ctx.discovery, () => now);
  const key = (season: number, n: number): PlayKey => `episode:${show.id}:${season}:${n}`;
  return {
    fake, ctx, db, c, account, catalog, key,
    wait: (minutes: number) => { now += minutes * minute; },
    now: () => now,
    check: async (season: number, n: number) => {
      const { availability, sources } = await catalog.sources(c, key(season, n));
      return [availability, ...new Set(sources.map(s => s.name))];
    },
    /** The library file that plays when a viewer picks the first version. */
    play: async (season: number, n: number) => {
      const [first] = (await catalog.sources(c, key(season, n))).sources;
      const { sources, preparedId } = await catalog.sources(c, key(season, n), { register: first!.id });
      return sources.find(source => source.id === preparedId)?.name;
    },
    missed: (season: number, n: number) => !!db.get("SELECT 1 FROM play_checks WHERE play_key=:key AND state='unavailable'", { key: key(season, n) }),
  };
}
const pack = (...names: string[]) => ({ name: 'pack', size: 900_000_000, files: names.map(path => ({ path, size: 400_000_000 })) });
const numbers = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

test('a pack that would be refused leaves other saved misses alone, and a good one still clears them', async t => {
  const show = { id: 81, name: 'Twin Harbor', seasons: [{ season_number: 1, episode_count: 5 }, { season_number: 2, episode_count: 5 }] };
  const parts = numbers(1, 5).map(n => ({ name: 'Part ' + n }));
  const s = await open(t, show, [parts, parts], (_, { mode }) => mode === 'search' ? [{ releaseId: 'a'.repeat(40), name: 'Twin Harbor Season 1 1080p' }] : []);
  // Ten files in a season that has five on TMDB. Its first episode could be any of them.
  s.fake.ready.set('a'.repeat(40), pack(...numbers(1, 10).map(n => `Twin.Harbor.S01E${String(n).padStart(2, '0')}.1080p.mkv`)));
  assert.deepEqual(await s.check(1, 1), ['unavailable']);
  assert.deepEqual(await s.check(1, 2), ['unavailable']);
  assert.ok(s.missed(1, 1), 'the first miss is still saved');
  assert.deepEqual(await s.check(1, 1), ['unavailable']);
  assert.ok(s.missed(1, 2), 'and so is the second');

  // The same release with only TMDB's five files fits, so one check answers for the others.
  s.db.exec('DELETE FROM release_episode_files; DELETE FROM release_availability');
  s.fake.ready.set('a'.repeat(40), pack(...numbers(1, 5).map(n => `Twin.Harbor.S01E0${n}.1080p.mkv`)));
  s.db.run("DELETE FROM play_checks WHERE play_key='episode:81:1:1'");
  assert.equal((await s.check(1, 1))[0], 'account_access_required');
  assert.ok(!s.missed(1, 2), 'the other miss is cleared');
  assert.equal((await s.check(1, 2))[0], 'account_access_required');
});

test('an animated show is also looked up by its plain episode numbers, and not mixed up with a remake', async t => {
  const show = { id: 82, name: 'Long Voyage', first_air_date: '1999-10-20', genres: animation, seasons: [{ season_number: 1, episode_count: 3 }] };
  const plain = '[SampleSubs] Long Voyage - 03 (1080p) [12A34BC5] mkv', dated = '[SampleSubs] Long Voyage (1999) - 02 (1080p) [12A34BC5] mkv';
  let listings = 0;
  const s = await open(t, show, [numbers(1, 3).map(n => ({ name: 'Part ' + n }))], (_, { mode }) => {
    if (mode !== 'title') return [];
    listings++;
    return [{ releaseId: 'b'.repeat(40), name: plain }, { releaseId: 'c'.repeat(40), name: dated }];
  });
  for (const id of ['b', 'c']) s.fake.ready.set(id.repeat(40), { name: 'release', size: 900_000_000 });
  assert.deepEqual(await s.check(1, 3), ['account_access_required', plain]);
  assert.deepEqual(await s.check(1, 2), ['account_access_required', dated]);
  assert.deepEqual([await s.check(1, 1), listings], [['unavailable'], 1], 'one listing serves every episode');

  s.db.run("INSERT INTO titles(media_type,tmdb_id,title,year,genres_json) VALUES('tv',83,'Long Voyage',2024,'[16]')");
  s.db.exec('DELETE FROM play_checks; DELETE FROM discovery_results');
  s.wait(20);
  assert.deepEqual(await s.check(1, 3), ['unavailable']);
  assert.deepEqual(await s.check(1, 2), ['account_access_required', dated]);
});

test('duplicate entries on TMDB no longer point later episodes at the wrong file', async t => {
  const day = (n: number) => `1981-10-${10 + n}`;
  const names = ['Arrival', 'duplicate', 'Harvest', 'duplicate', 'The Ferry', 'Winter'];
  const episodes = names.map((name, i) => ({ name, air_date: day(i < 4 ? i >> 1 : i) }));
  const show = { id: 91, name: 'Lantern Town', first_air_date: day(0), genres: animation, seasons: [{ season_number: 1, episode_count: 6 }] };
  const part = (n: number, order: number) => ({ id: 100 + n, order, season_number: 1, episode_number: n });
  const split = { id: 'd'.repeat(24), name: 'Season Order', type: 1, groups: [[], [1, 2, 3, 4], [5, 6]].map((list, order) => ({ order, episodes: list.map(part) })) };
  const asked: string[] = [];
  const search: Search = (_, { mode, season, episode }) => {
    if (mode !== 'search') return [];
    asked.push(season + 'x' + episode);
    return [{ releaseId: 'e'.repeat(40), name: 'Lantern Town Complete Series 1080p' }];
  };
  const files = pack('Lantern Town - 1x01.mkv', 'Lantern Town - 1x02.mkv', 'Lantern Town - 2x01.mkv', 'Lantern Town - 2x02.mkv');
  const s = await open(t, show, [episodes], search, [split]);
  s.fake.ready.set('e'.repeat(40), files);
  assert.deepEqual(await s.check(1, 6), ['account_access_required', 'Lantern Town - 2x02.mkv']);
  assert.equal(asked[0], '2x2');
  assert.deepEqual(await s.check(1, 5), ['account_access_required', 'Lantern Town - 2x01.mkv']);
  assert.deepEqual(await s.check(1, 3), ['account_access_required', 'Lantern Town - 1x02.mkv']);
  const before = asked.length;
  assert.deepEqual([await s.check(1, 2), asked.length], [['unavailable'], before], 'a duplicate has no file to look for');

  // Without a split, files count straight through.
  const flat = await open(t, show, [episodes], search);
  flat.fake.ready.set('e'.repeat(40), pack(...numbers(1, 4).map(n => `Lantern Town S01E0${n}.mkv`)));
  assert.deepEqual(await flat.check(1, 6), ['account_access_required', 'Lantern Town S01E04.mkv']);
  assert.deepEqual(await flat.check(1, 3), ['account_access_required', 'Lantern Town S01E02.mkv']);

  // Files already in a library are placed the same way.
  flat.account.items.push(cloudItem(7, 'f'.repeat(40), [[0, 'Lantern Town (1981) - 03.mkv', 500_000_000]]), cloudItem(8, '9'.repeat(40), [[0, 'Lantern.Town.S01E04.1080p.mkv', 500_000_000]]));
  await flat.ctx.services.library.sync(flat.c, 'interactive');
  await matchLibrary(flat.ctx, flat.now, new AbortController().signal);
  assert.deepEqual(flat.db.all<{ k: string }>('SELECT play_key k FROM mapped_files ORDER BY 1').map(r => r.k), ['episode:91:1:5', 'episode:91:1:6']);
});

test('a pack in another order opens the file whose title is right', async t => {
  const titles = ['Arrival', 'Harvest', 'The Ferry', 'Winter', 'Harbor Lights'];
  const show = { id: 92, name: 'Copper Bay', seasons: [{ season_number: 1, episode_count: 5 }, { season_number: 2, episode_count: 2 }] };
  const seasons = [titles.map(name => ({ name })), [{ name: 'Homecoming' }, { name: 'Winter' }]];
  const s = await open(t, show, seasons, (_, { mode }) => mode === 'search' ? [{ releaseId: 'a'.repeat(40), name: 'Copper Bay Complete Series 1080p' }] : []);
  const files = ['S01E01 - Arrival', 'S01E02 - The Ferry', 'S01E03 - Winter', 'S01E04 - Harvest', 'S01E05 - Unlisted Name', 'S02E01 - Homecoming'].map(n => `Copper Bay - ${n} - SD DVD.mkv`);
  s.fake.ready.set('a'.repeat(40), pack(...files));
  const found = (n: number, title: string) => ['account_access_required', `Copper Bay - S01E0${n} - ${title} - SD DVD.mkv`];
  assert.deepEqual(await s.check(1, 1), found(1, 'Arrival'));
  assert.deepEqual(await s.check(1, 2), found(2, 'Harvest'));
  assert.deepEqual(await s.check(1, 3), found(3, 'The Ferry'));
  assert.deepEqual(await s.check(1, 5), ['unavailable'], 'the pack is out of order, so a number alone proves nothing');
  // Two episodes are called Winter. The file could be either one.
  await s.check(2, 1);
  s.db.exec('DELETE FROM play_checks');
  assert.deepEqual(await s.check(1, 4), ['unavailable']);

  // Playing it adds the whole pack, and the library picks the same file.
  s.fake.onCall = method => { if (method === 'add') s.account.items.push(cloudItem(9, 'a'.repeat(40), files.map((name, i) => [i, name, 500_000_000]))); };
  assert.equal(await s.play(1, 2), files[3]);
  assert.deepEqual(s.fake.added, ['a'.repeat(40)]);
  await matchLibrary(s.ctx, s.now, new AbortController().signal);
  const placed = s.db.all<{ k: string; name: string }>("SELECT play_key k,short_name name FROM mapped_files WHERE play_key GLOB 'episode:92:1:[123]' ORDER BY 1");
  assert.deepEqual(placed.map(r => [r.k, r.name]), [['episode:92:1:1', files[0]], ['episode:92:1:2', files[3]], ['episode:92:1:3', files[1]]]);
});

test('a film whose name ends in a year is searched with its release year as well', async t => {
  const film = { id: 84, title: 'Harbor 2049', media_type: 'movie', release_date: '2017-10-04' };
  const good = 'Harbor.2049.2017.1080p.BluRay.x264.mkv', asked: string[] = [];
  const fake = new FakeCloud();
  fake.addAccount('fixture-credentials', 1);
  fake.ready.set('7'.repeat(40), { name: good, size: 900_000_000 });
  const { ctx } = await testApp(t, {
    fake, integrations: [...cloud('fixture-credentials'), integration('finder', 'finder', 'names', { endpoint: 'https://finder.invalid', requestsPerMinute: 300 })],
    env: { TMDB_READ_TOKEN: 'test-token', POOL_MOVIES: '0', POOL_SERIES: '0' },
    tmdbFetch: async url => Response.json(new URL(String(url)).pathname.endsWith('/movie/84') ? film : { results: [film], total_pages: 1 }),
    search: (_, { title }) => {
      asked.push(title);
      // The index takes the 2049 for the year and answers with only an uncached copy.
      return title === 'Harbor 2049 2017' ? [{ releaseId: '7'.repeat(40), name: good }] : [{ releaseId: '8'.repeat(40), name: 'Harbor.2049.2017.720p.WEB.mkv' }];
    },
  });
  const { connectionId: c } = signIn(ctx);
  await ctx.services.library.sync(c, 'interactive');
  const { availability, sources } = await new CatalogService(ctx, ctx.discovery, Date.now).sources(c, 'movie:84');
  assert.deepEqual([availability, sources.map(s => s.name), asked], ['account_access_required', [good], ['Harbor 2049', 'Harbor 2049 2017']]);
});

test('a show released only under its original title is found by that name', async t => {
  const show = { id: 95, name: 'The Quiet Harbor', original_name: 'El puerto tranquilo', seasons: [{ season_number: 1, episode_count: 2 }] };
  const release = 'El Puerto Tranquilo S01E01 1080p WEB H264', asked: string[] = [];
  const search: Search = (_, { mode, title }) => {
    if (mode !== 'search') return [];
    asked.push(title);
    return title === 'El puerto tranquilo' ? [{ releaseId: 'a'.repeat(40), name: release }] : [{ releaseId: 'b'.repeat(40), name: 'The Quiet S01E01 1080p WEB' }];
  };
  const seasons = [[{ name: 'Arrival' }, { name: 'Winter' }]];
  const run = async (listed: Show, others: Show[] = []) => {
    asked.length = 0;
    const s = await open(t, listed, seasons, search, [], others);
    for (const id of ['a', 'b']) s.fake.ready.set(id.repeat(40), { name: id === 'a' ? release : 'The Quiet S01E01 1080p WEB', size: 900_000_000 });
    return s;
  };
  const found = await run(show);
  assert.deepEqual(await found.check(1, 1), ['account_access_required', release]);
  assert.deepEqual(asked, ['The Quiet Harbor', 'El puerto tranquilo'], 'its usual title comes first');
  assert.deepEqual(await found.check(1, 2), ['unavailable'], 'another episode does not take the file');

  const same = await run({ ...show, original_name: show.name });
  assert.deepEqual([await same.check(1, 1), asked], [['unavailable'], ['The Quiet Harbor']], 'nothing more to search for');

  // TMDB can list it among the alternative titles too.
  const twice = await run({ ...show, name: 'Night Fall', original_name: 'Nightfall', alternative_titles: { results: [{ title: 'Nightfall' }] } });
  await twice.check(1, 1);
  assert.deepEqual(asked, ['Night Fall', 'Nightfall']);

  // The name alone can't tell which of two shows a release belongs to.
  const shared = await run(show, [{ id: 96, name: 'El Puerto Tranquilo', seasons: [] }]);
  assert.deepEqual([await shared.check(1, 1), asked], [['unavailable'], ['The Quiet Harbor']]);

  // Nor does the start of its own title, which can name a whole franchise.
  const franchise = await run({ ...show, original_name: 'The Quiet' });
  assert.deepEqual([await franchise.check(1, 1), asked], [['unavailable'], ['The Quiet Harbor']]);
});

test('a pack named after one of its files still opens the right episode', async t => {
  const show = { id: 97, name: 'Amber Coast', seasons: [{ season_number: 1, episode_count: 3 }] };
  const seasons = [[{ name: 'Arrival' }, { name: 'Harvest' }, { name: 'Winter' }]];
  const files = ['1x01 Arrival.mkv', '1x02 Harvest.mkv', '1x03 Lanterns.mkv'];
  const named = { ...pack(...files), name: files[1]! };
  const s = await open(t, show, seasons, (_, { mode }) => mode === 'search' ? [{ releaseId: 'c'.repeat(40), name: 'Amber Coast Season 1 1080p' }] : []);
  s.fake.ready.set('c'.repeat(40), named);
  assert.deepEqual(await s.check(1, 1), ['account_access_required', 'Amber Coast ' + files[0]]);
  assert.deepEqual(await s.check(1, 2), ['account_access_required', 'Amber Coast ' + files[1]]);
  assert.deepEqual(await s.check(1, 3), ['unavailable'], 'its number is right but its title is not');
  s.fake.onCall = method => { if (method === 'add') s.account.items.push({ ...cloudItem(9, 'c'.repeat(40), files.map((name, i) => [i, name, 400_000_000])), name: files[1]! }); };
  assert.equal(await s.play(1, 1), files[0]);

  // Without the show's name on the release, nothing says which show the files are from.
  const unlisted = await open(t, show, seasons, (_, { mode }) => mode === 'search' ? [{ releaseId: 'c'.repeat(40), name: 'Season 1 1080p' }] : []);
  unlisted.fake.ready.set('c'.repeat(40), named);
  assert.deepEqual(await unlisted.check(1, 1), ['unavailable']);
});

test('a movie is found by its original title when the year agrees', async t => {
  const film = { id: 98, title: 'The Salt Road', original_title: 'La ruta de la sal', media_type: 'movie', release_date: '2011-03-04' };
  const good = 'La Ruta de la Sal 2011 1080p BluRay x264.mkv', remake = 'La Ruta de la Sal 2019 1080p BluRay x264.mkv', undated = 'La Ruta de la Sal 1080p BluRay x264.mkv';
  const fake = new FakeCloud(), asked: string[] = [];
  let offline = false, now = Date.now();
  fake.addAccount('fixture-credentials', 1);
  const releases = [good, remake, undated].map((name, i) => ({ releaseId: String(i + 1).repeat(40), name }));
  for (const { releaseId, name } of releases) fake.ready.set(releaseId, { name, size: 900_000_000 });
  const { ctx, db } = await testApp(t, {
    fake, now: () => now, integrations: [...cloud('fixture-credentials'), integration('finder', 'finder', 'names', { endpoint: 'https://finder.invalid', requestsPerMinute: 300 })],
    env: { TMDB_READ_TOKEN: 'test-token', POOL_MOVIES: '0', POOL_SERIES: '0' },
    tmdbFetch: async url => offline ? new Response('', { status: 503 }) :
      Response.json(new URL(String(url)).pathname.endsWith('/movie/98') ? film : { results: [film], total_pages: 1 }),
    search: (_, { title }) => { asked.push(title); return title === 'La ruta de la sal' ? releases : []; },
  });
  const { connectionId: c } = signIn(ctx);
  await ctx.services.library.sync(c, 'interactive');
  await ctx.metadata.title('movie:98', true);
  const { sources } = await new CatalogService(ctx, ctx.discovery, () => now).sources(c, 'movie:98');
  assert.deepEqual([sources.map(s => s.name), asked], [[good], ['The Salt Road', 'La ruta de la sal']]);

  // A title saved by an earlier version learns its original title when it's opened, and opens without TMDB too.
  db.run("DELETE FROM title_aliases WHERE kind='original'");
  db.run('UPDATE titles SET original_title=NULL,detail_at=:now', { now });
  offline = true;
  assert.equal((await ctx.metadata.title('movie:98', true)).title, 'The Salt Road');
  offline = false;
  now += 60 * minute;
  const { id } = await ctx.metadata.title('movie:98', true);
  assert.equal(ctx.metadata.original(id), 'La ruta de la sal');
});

/** A season whose first episode is a double one on TMDB, & what a viewer is offered for it. */
async function openDouble(t: TestContext, releases: Record<string, string[] | undefined>, first: Episode = { name: 'The Lighthouse Affair', runtime: 104 }) {
  const show = { id: 93, name: 'Inspector Vale', seasons: [{ season_number: 1, episode_count: 5 }] };
  const season = [first, ...['The Quiet Guest', 'A Borrowed Coat', 'Low Water', 'The Last Ferry'].map(name => ({ name, runtime: 52 }))];
  const s = await open(t, show, [season], (_, { mode }) => mode === 'search' ? Object.keys(releases).map(id => ({ releaseId: id.repeat(40), name: 'Inspector Vale S01 1080p BluRay' })) : []);
  for (const [id, files] of Object.entries(releases)) if (files) s.fake.ready.set(id.repeat(40), { name: 'pack', size: 4_000_000_000, files: files.map((path, i) => ({ path, size: 2_000_000_000 + i })) });
  const versions = async (n = 1, prefs = { automatic: true }) => orderVersions(await s.catalog.sources(s.c, s.key(1, n)), prefs).sources;
  return { ...s, versions,
    /** Each version's file, its part & the file its next part is in. */
    listed: async (n = 1) => {
      const list = await versions(n);
      return list.map(v => [v.name, v.part, list.find(x => x.id === v.nextPart)?.name]);
    } };
}
const vale = (rest: string) => `Inspector.Vale.${rest}.1080p.BluRay.x264-GRP.mkv`;
const rest = [vale('S01E02'), vale('S01E03'), vale('S01E04'), vale('S01E05')];

test('a double episode kept in two files lists both halves, and each one plays its own file', async t => {
  const halves = [vale('S01E01.PART1'), vale('S01E01.PART2')] as const;
  const s = await openDouble(t, { a: [...halves, ...rest] });
  // The second half is a byte larger, which used to make it the whole episode.
  const offered = [[halves[0], 1, halves[1]], [halves[1], 2, undefined]];
  assert.deepEqual(await s.listed(), offered);
  assert.deepEqual(await s.listed(2), [[rest[0], undefined, undefined]]);

  const [first, second] = await s.versions();
  s.fake.onCall = method => { if (method === 'add') s.account.items.push(cloudItem(9, 'a'.repeat(40), [...halves, ...rest].map((name, i) => [i, name, 2_000_000_000 + i]))); };
  const file = (id: number) => s.ctx.services.library.file(s.c, id)?.name;
  assert.equal(file(await s.catalog.resolveVersion(s.c, s.key(1, 1), first!.id)), halves[0]);
  // A player still holds the ID it was given before the release was in the library.
  assert.equal(file(await s.catalog.resolveVersion(s.c, s.key(1, 1), first!.nextPart!)), halves[1]);
  assert.equal(second!.id, first!.nextPart);
  assert.deepEqual(s.fake.added, ['a'.repeat(40)]);
  const owned = await s.versions();
  assert.deepEqual([await s.listed(), owned.map(v => v.availability)], [offered, ['ready', 'ready']]);
  assert.equal(file(await s.catalog.resolveVersion(s.c, s.key(1, 1), owned[0]!.nextPart!)), halves[1]);

  await matchLibrary(s.ctx, s.now, new AbortController().signal);
  assert.deepEqual(await s.listed(), offered, 'and the same once the library has matched them');
});

test('the second half of a double episode can be chosen first', async t => {
  const files = [vale('S01E01.Part.One'), vale('S01E01.Part.Two'), ...rest];
  const s = await openDouble(t, { a: files });
  s.fake.onCall = method => { if (method === 'add') s.account.items.push(cloudItem(9, 'a'.repeat(40), files.map((name, i) => [i, name, 2_000_000_000 - i]))); };
  const second = (await s.versions()).find(v => v.part === 2);
  assert.equal(s.ctx.services.library.file(s.c, await s.catalog.resolveVersion(s.c, s.key(1, 1), second!.id))?.name, files[1]);
});

test('halves that take two episode numbers stay together, and the episode after them keeps its own file', async t => {
  const files = ['S01E01.The.Lighthouse.Affair.Part.1', 'S01E02.The.Lighthouse.Affair.Part.2', 'S01E03.The.Quiet.Guest', 'S01E04.A.Borrowed.Coat', 'S01E05.Low.Water', 'S01E06.The.Last.Ferry'].map(vale);
  const s = await openDouble(t, { a: files });
  assert.deepEqual(await s.listed(), [[files[0], 1, files[1]], [files[1], 2, undefined]]);
  s.fake.onCall = method => { if (method === 'add') s.account.items.push(cloudItem(9, 'a'.repeat(40), files.map((name, i) => [i, name, 2_000_000_000]))); };
  assert.equal(await s.play(1, 2), files[2]);
  assert.deepEqual(await s.listed(), [[files[0], 1, files[1]], [files[1], 2, undefined]], 'the same from the library');
});

test('a file with the whole double episode comes before any half, even at a lower quality', async t => {
  const whole = 'Inspector.Vale.S01E01.720p.WEB-DL.H.264-ABC.mkv', lone = vale('S01E01.Pt.2');
  const halves = [vale('S01E01.PART1'), vale('S01E01.PART2')] as const;
  const s = await openDouble(t, { a: [lone, ...rest], b: [...halves, ...rest], c: [whole] });
  assert.deepEqual(await s.listed(), [[whole, undefined, undefined], [halves[0], 1, halves[1]], [halves[1], 2, undefined], [lone, 2, undefined]]);
  // A quality limit still prefers the whole episode to half of it.
  const sources = await s.versions();
  const capped = orderVersions({ sources: sources.map(v => v.part ? { ...v, height: 480 } : v) }, { automatic: true, maxHeight: 480 }).sources;
  assert.equal(capped[0]?.name, whole);
  const unsorted = orderVersions({ sources: sources.toReversed() }, {}).sources;
  assert.deepEqual(unsorted.map(v => v.part), [undefined, 1, 2, 2]);
});

test('a part number means nothing unless TMDB has one long episode there', async t => {
  const twice = [vale('S01E01.PART1'), vale('S01E01.PART2'), ...rest];
  const parts = async (first: Episode | undefined, files: string[]) => (await (await openDouble(t, { a: files }, first)).listed()).map(([, part]) => part);
  assert.deepEqual(await parts(undefined, twice), [1, 2]);
  assert.deepEqual(await parts({ name: 'The Lighthouse Affair', runtime: 54 }, twice), [undefined]);
  assert.deepEqual(await parts({ name: 'The Lighthouse Affair' }, twice), [undefined]);
  assert.deepEqual(await parts({ name: 'The Lighthouse Affair (1)', runtime: 104 }, twice), [undefined]);
  for (const name of ['Part 1 & 2', 'Part.1-2', 'Part 1 and Part 2', 'Part 1  2', 'Parts 1 + 2'])
    assert.deepEqual(await parts(undefined, [vale('S01E01.The.Lighthouse.Affair.' + name), ...rest]), [undefined], name);
  assert.deepEqual(await parts(undefined, [vale('S01E01.Part.1.of.2'), ...rest]), [1]);
});

test('halves that a library stores as separate files are linked inside one folder', async t => {
  const folder = 'Shows/Inspector Vale/Season 1/', other = 'Shows/Other copy/';
  const s = await openDouble(t, {});
  const paths = [folder + vale('S01E01.PART1'), folder + vale('S01E01.PART2'), folder + 'Inspector.Vale.S01E01.PART2.720p.WEB-XYZ.mkv', other + vale('S01E01.PART1')];
  s.account.items.push(...paths.map((path, i) => cloudItem(20 + i, String(i + 1).repeat(40), [[0, path, 2_000_000_000 - i]])));
  await s.ctx.services.library.sync(s.c, 'interactive');
  await matchLibrary(s.ctx, s.now, new AbortController().signal);
  const list = await s.versions(), path = (id?: string) => {
    const file = list.find(v => v.id === id)?.libraryFileId;
    return file ? s.ctx.services.library.file(s.c, file)?.path : undefined;
  };
  assert.deepEqual(list.map(v => [path(v.id), v.part, path(v.nextPart)]), [
    [paths[0], 1, paths[1]], [paths[3], 1, undefined], [paths[1], 2, undefined], [paths[2], 2, undefined]]);
  assert.ok(list.every(v => v.availability === 'ready'));
});
