import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { buildShelves, homeChoices, rankLibrary } from '../src/catalog/shelves.ts';
import type { Row } from '../src/catalog/tmdb.ts';
import type { CatalogPage, HomeShelf, Shelf } from '../src/contracts.ts';
import type { Database } from '../src/database/db.ts';
import { signIn, testApp, type TestOptions } from './helpers.ts';

const now = Date.UTC(2026, 11, 20);
const day = 86400000;
const date = (days: number) => new Date(now - days * day).toISOString().slice(0, 10);

interface Seed {
  id: number; kind?: 'movie' | 'tv'; genres?: number[]; popularity?: number; released?: string | null;
  rating?: number | null; votes?: number | null; trending?: number | null; uhd?: boolean;
  /** Days since it was first in the library. */
  added?: number;
}

/** Publish titles the way a library does, through a matched file for each. Their TMDB ID is their ID here. */
function addTitles(db: Database, c: string, titles: Seed[]) {
  db.run("INSERT OR IGNORE INTO storage_instances(id) VALUES('store')");
  db.run(`INSERT OR IGNORE INTO library_items(id,connection_id,instance_id,source_kind,ref,name,download_present,first_seen_at,synced_at)
    VALUES(1,:c,'store','folder','1','Folder',1,1,:now)`, { c, now });
  for (const { id, kind = 'movie', genres = [], popularity = 1000 - id, released = '2001-01-01', rating = 5, votes = 500, trending = null, uhd, added } of titles) {
    db.run(`INSERT INTO titles(id,tmdb_id,media_type,title,popularity,genres_json,release_date,vote_average,vote_count,trending_rank,backdrop_path)
      VALUES(:id,:id,:kind,:title,:popularity,:genres,:released,:rating,:votes,:trending,'/b.jpg')`,
    { id, kind, title: 'Title ' + id, popularity, genres: JSON.stringify(genres), released, rating, votes, trending });
    const name = `Title.${id}.${uhd ? '2160p' : '1080p'}.mkv`;
    db.run(`INSERT INTO library_files(id,library_item_id,ref,provider_file_id,path,short_name,is_video) VALUES(:id,1,:id,:id,:name,:name,1)`, { id, name });
    db.run("INSERT INTO library_metadata(file_id,title_id,play_key,outcome,next_at) VALUES(:id,:id,:key,'matched',1)",
      { id, key: kind === 'movie' ? 'movie:' + id : `episode:${id}:1:1` });
    if (added !== undefined) db.run('INSERT INTO published_titles(connection_id,title_id,revision,visible,first_available_at) VALUES(:c,:id,1,0,:at)',
      { c, id, at: now - added * day });
  }
}

const genreNames: [number, string][] = [[16, 'Animation'], [18, 'Drama'], [27, 'Horror'], [28, 'Action'], [35, 'Comedy'], [53, 'Thriller'],
  [80, 'Crime'], [99, 'Documentary'], [878, 'Science Fiction'], [10751, 'Family'], [10759, 'Action & Adventure'], [10765, 'Sci-Fi & Fantasy'],
  [9648, 'Mystery'], [37, 'Western']];

async function library(t: TestContext, titles: Seed[], options: TestOptions = {}) {
  const { app, ctx, db } = await testApp(t, { now: () => now, ...options });
  const { connectionId: c, headers } = signIn(ctx);
  for (const [id, name] of genreNames) db.run('INSERT INTO genre_names VALUES(:id,:name)', { id, name });
  addTitles(db, c, titles);
  const watch = (key: string, minutesAgo: number, values: { position?: number; completed?: number; hidden?: number; profile?: string } = {}) =>
    db.run(`INSERT INTO playback_progress(connection_id,profile_id,media_key,position_seconds,completed,hidden,watched_at,updated_at)
      VALUES(:c,:profile,:key,:position,:completed,:hidden,:at,:at)`,
    { c, key, at: now - minutesAgo * 60000, position: 1200, completed: 1, hidden: 0, profile: 'default', ...values });
  const get = async (url: string, as = headers) => {
    const response = await app.inject({ url: '/v1/' + url, headers: as });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  return { app, ctx, db, c, headers, watch, get };
}

/** Repeatable, with ties in popularity, ratings & dates, which have to keep their order. */
function mixedTitles(count: number, seed = 7): Seed[] {
  let state = seed;
  const random = (below: number) => (state = state * 48271 % 2147483647) % below;
  return Array.from({ length: count }, (_, i) => {
    const kind = random(4) ? 'movie' : 'tv';
    const genres = new Set(Array.from({ length: 1 + random(4) }, () => genreNames[random(random(2) ? 5 : genreNames.length)]![0]));
    return {
      id: i + 1, kind, genres: [...genres], popularity: random(60), released: random(6) ? `${1970 + random(56)}-05-01` : date(random(240)),
      rating: random(12) ? 4 + random(50) / 10 : null, votes: random(5) ? random(3000) : 40, trending: random(5) ? null : random(1000),
      uhd: !random(4), added: random(3) ? random(90) : undefined,
    };
  });
}

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => 'movie:' + (from + i));
/** movie:12 as m12. */
const short = (keys: string[]) => keys.map(key => key.replace('movie:', 'm').replace('tv:', 't')).join(' ');
const ids = (page?: CatalogPage) => page?.shelves.map(shelf => shelf.id);
const keys = (page: CatalogPage | undefined, id: string) => page?.shelves.find(shelf => shelf.id === id)?.keys;
const slots = ['downloads', 'continue', 'watchlist'];

test('a request for changes still gets every page & Continue Watching in full', async t => {
  const { db, watch, get } = await library(t, mixedTitles(90));
  const series = db.all<{ id: number }>("SELECT id FROM titles WHERE media_type='tv' ORDER BY id").map(title => title.id);
  for (const id of series) {
    db.run('INSERT INTO seasons(id,title_id,season_number,episode_count) VALUES(:id,:id,1,3)', { id });
    for (const n of [1, 2, 3]) db.run("INSERT INTO episodes(title_id,season_id,season_number,episode_number,air_date) VALUES(:id,:id,1,:n,'2001-01-01')", { id, n });
  }
  watch(`episode:${series[0]}:1:1`, 20);
  watch(`episode:${series[1]}:1:2`, 50, { completed: 0 });
  const full = await get('catalog');
  assert.deepEqual(Object.keys(full).sort(), ['continueWatching', 'items', 'pages', 'refresh', 'removed', 'spotlight', 'version']);
  assert.equal(full.items.length, 90);
  assert.deepEqual(full.continueWatching, [
    { key: 'tv:' + series[0], playKey: `episode:${series[0]}:1:2`, watchedAt: now - 20 * 60000, next: true },
    { key: 'tv:' + series[1], playKey: `episode:${series[1]}:1:2`, watchedAt: now - 50 * 60000, next: false },
  ]);
  assert.deepEqual(await get('catalog?since=' + full.version), { ...full, items: [] });
  // A parameter this version doesn't have changes nothing.
  assert.deepEqual(await get('catalog?pages=true&other=1'), full);
});

/** 16 movies & 6 series. Only 4 are westerns, one too few for a shelf. */
const small: Seed[] = [
  ...Array.from({ length: 12 }, (_, i): Seed => ({ id: 1 + i, genres: [18], rating: 8, uhd: i < 5, added: 20 - i,
    ...(i < 6 && { trending: i, released: date(10 + i) }) })),
  ...Array.from({ length: 6 }, (_, i): Seed => ({ id: 21 + i, kind: 'tv', genres: [18, 35], rating: 7.5, trending: 10 + i, released: date(20 + i) })),
  ...Array.from({ length: 4 }, (_, i): Seed => ({ id: 31 + i, genres: [37], rating: 9 })),
];

test('each page has its shelves in order, with titles of its own', async t => {
  const { ctx, watch, get } = await library(t, small);
  const pages: CatalogPage[] = (await get('catalog')).pages;
  assert.deepEqual(pages.map(({ shelves, grid, ...page }) => page), [
    { id: 'home', name: 'Home', group: 'main' },
    { id: 'movies', name: 'Movies', icon: 'film', group: 'main' },
    { id: 'tv', name: 'TV', heading: 'Television', icon: 'tv', group: 'main' },
    { id: 'genre:35', name: 'Comedy', group: 'genres' },
    { id: 'genre:18', name: 'Drama', group: 'genres' },
    { id: 'genre:37', name: 'Western', group: 'genres' },
  ]);
  const [home, movies, tv, comedy, drama, western] = pages;
  assert.deepEqual(ids(home), [...slots, 'new', 'trending', 'top-movies', 'top-series', '4k', 'hidden-gems', 'genre:18', 'genre:35', 'popular']);
  assert.deepEqual(ids(movies), ['top-10', 'new', 'trending', 'top-movies', '4k', 'hidden-gems']);
  // Six series are too few for a top 10, & their less popular half for hidden gems.
  assert.deepEqual(ids(tv), ['new', 'trending', 'top-series']);
  assert.deepEqual(ids(comedy), ['trending', 'new', 'top-series']);
  assert.deepEqual(ids(drama), ['trending', 'new', 'top-movies', 'top-series']);
  assert.deepEqual(ids(western), []);
  assert.deepEqual(pages.map(page => page.grid && short(page.grid)), [undefined,
    'm1 m2 m3 m4 m5 m6 m7 m8 m9 m10 m11 m12 m31 m32 m33 m34', 't21 t22 t23 t24 t25 t26', 't21 t22 t23 t24 t25 t26',
    'm1 m2 m3 m4 m5 m6 m7 m8 m9 m10 m11 m12 t21 t22 t23 t24 t25 t26', 'm31 m32 m33 m34']);
  assert.deepEqual(movies!.shelves[0], { id: 'top-10', name: 'Top 10 movies by popularity', style: 'ranked', content: 'titles',
    keys: Array.from({ length: 10 }, (_, i) => 'movie:' + (i + 1)) });
  assert.deepEqual(home!.shelves.slice(0, 3), [
    { id: 'downloads', name: 'Downloads', style: 'posters', content: 'downloads' },
    { id: 'continue', name: 'Continue Watching', style: 'wide', content: 'continue' },
    { id: 'watchlist', name: 'My Watchlist', style: 'posters', content: 'watchlist' },
  ]);

  // History adds the personal shelves, for this profile only.
  watch('movie:1', 5);
  const personal = (pages: CatalogPage[]) => pages.map(page => page.shelves.filter(shelf => shelf.personal).map(shelf => shelf.id));
  const watched: CatalogPage[] = (await get('catalog')).pages;
  assert.deepEqual(ids(watched[0]), [...slots, 'new', 'trending', 'for-you', 'top-movies', 'top-series', 'because', '4k',
    'hidden-gems', 'genre:18', 'genre:35', 'popular']);
  assert.deepEqual(personal(watched), [['for-you', 'because', 'hidden-gems'], ['for-you', 'hidden-gems'], ['for-you'], ['for-you'], ['for-you'], []]);
  assert.equal(watched[0]!.shelves.find(shelf => shelf.id === 'because')!.name, 'Because you watched Title 1');
  assert.ok(!keys(watched[1], 'for-you')!.includes('movie:1'));
  const other = await get('catalog', signIn(ctx, 'second').headers);
  assert.deepEqual(personal(other.pages), [['hidden-gems'], ['hidden-gems'], [], [], [], []]);
  assert.deepEqual(other.pages, pages);
});

test('avoiding repeats never costs a shelf or makes one shorter', async t => {
  for (const titles of [small, mixedTitles(60), mixedTitles(1500)]) {
    const { db, c, watch, get } = await library(t, titles);
    for (const id of [3, 12, 40]) watch('movie:' + id, id);
    // The catalog dates the titles that have no date yet.
    await get('catalog');
    const visible = db.all<Row>('SELECT t.*,p.first_available_at FROM titles t JOIN published_titles p ON p.title_id=t.id ORDER BY popularity DESC');
    const ranked = rankLibrary(db, c, visible, now);
    const size = (shelves: Shelf[]) => shelves.map(({ id, keys }) => [id, keys?.length]);
    const together = buildShelves(ranked, visible, homeChoices);
    // Built alone, a shelf has nothing to avoid.
    assert.deepEqual(size(together), size(homeChoices.flatMap(id => buildShelves(ranked, visible, [id]))));

    const shown = new Set(together.find(shelf => shelf.style === 'ranked')?.keys);
    for (const { id, style, keys = [] } of together) {
      if (style === 'ranked') continue;
      const fresh = keys.filter(key => !shown.has(key));
      assert.deepEqual(keys.slice(0, fresh.length), fresh, id);
      for (const key of keys) shown.add(key);
    }
  }
});

test('a page fills its shelves from all its titles, not from what Home shows', async t => {
  const trending = (id: number, rest: Partial<Seed> = {}): Seed => ({ id, trending: id, rating: 9 - id / 100, genres: [28], ...rest });
  const { get } = await library(t, [
    ...Array.from({ length: 30 }, (_, i) => trending(1 + i)),
    ...Array.from({ length: 6 }, (_, i) => trending(41 + i, { kind: 'tv', genres: [99] })),
  ]);
  const { pages } = await get('catalog');
  const [home, movies, tv, action, documentary] = pages as CatalogPage[];
  assert.ok(keys(home, 'trending')!.every(key => key.startsWith('movie:')));
  assert.equal(short(keys(tv, 'trending')!), 't41 t42 t43 t44 t45 t46');
  assert.equal(short(keys(documentary, 'trending')!), 't41 t42 t43 t44 t45 t46');
  // The top 10 already has the first ones, so they only fill the end.
  assert.deepEqual(keys(movies, 'trending'), [...range(11, 30), ...range(1, 4)]);
  assert.equal(keys(action, 'trending')!.length, 24);
});

test('shelf IDs are unique within a page, & titles belong to it', async t => {
  const { watch, get } = await library(t, mixedTitles(300));
  for (const id of [3, 12, 40]) watch('movie:' + id, id);
  const pages: CatalogPage[] = (await get('catalog')).pages;
  assert.equal(new Set(pages.map(page => page.id)).size, pages.length);
  assert.equal(pages.length, 3 + genreNames.length);
  assert.equal(pages[0]!.shelves.filter(shelf => shelf.id.startsWith('genre:')).length, 12);
  for (const { id, grid, shelves } of pages) {
    assert.equal(new Set(shelves.map(shelf => shelf.id)).size, shelves.length, id);
    // Every title has a genre here, so Home is the two tabs together.
    const own = new Set(grid ?? [...pages[1]!.grid!, ...pages[2]!.grid!]);
    for (const shelf of shelves.filter(shelf => shelf.content === 'titles')) {
      assert.equal(new Set(shelf.keys).size, shelf.keys!.length, shelf.id);
      assert.ok(shelf.keys!.length >= 5 && shelf.keys!.length <= 24, `${id} ${shelf.id}`);
      assert.ok(shelf.keys!.every(key => own.has(key)), `${id} ${shelf.id}`);
    }
    assert.ok(!shelves.some(shelf => shelf.id === 'recent'));
  }
});

test('a small library still has something on Home, & an empty one its slots', async t => {
  const { db, c, get } = await library(t, []);
  const empty = await get('catalog');
  assert.deepEqual([empty.pages.map((page: CatalogPage) => page.id), ids(empty.pages[0]), empty.continueWatching], [['home'], slots, []]);
  addTitles(db, c, [{ id: 2 }, { id: 1 }, { id: 3, kind: 'tv' }]);
  const { pages } = await get('catalog');
  assert.deepEqual(pages.map((page: CatalogPage) => [page.id, ids(page)]), [['home', [...slots, 'available']], ['movies', []], ['tv', []]]);
  assert.deepEqual(pages[0].shelves.at(-1), { id: 'available', name: 'Available now', style: 'posters', content: 'titles', keys: ['movie:1', 'movie:2', 'tv:3'] });
});

test('a shelf leads with titles that aren’t on another one', async t => {
  const { get } = await library(t, Array.from({ length: 30 }, (_, i): Seed => ({ id: 1 + i, genres: [18, 35], votes: 10 })));
  const [home] = (await get('catalog')).pages as CatalogPage[];
  assert.deepEqual(ids(home), [...slots, 'genre:18', 'genre:35', 'popular']);
  assert.deepEqual(keys(home, 'genre:18'), range(1, 24));
  assert.deepEqual(keys(home, 'genre:35'), [...range(25, 30), ...range(1, 18)]);
  assert.deepEqual(keys(home, 'popular'), range(1, 24));
});

test('a profile arranges its own Home', async t => {
  const { app, ctx, db, c, headers, get } = await library(t, small);
  const url = '/v1/account/home';
  const send = async (method: 'PUT' | 'DELETE', shelves?: object[], as: Record<string, string> = headers) => {
    const response = await app.inject({ method, url, headers: as, ...(shelves && { payload: { shelves } }) });
    return { status: response.statusCode, body: response.json() };
  };
  const on = (id: string) => ({ id, shown: true }), off = (id: string) => ({ id, shown: false });
  const list = (home: { shelves: HomeShelf[] }) => home.shelves.map(({ id, shown }) => (shown ? '' : '-') + id).join(' ');
  const standard = 'downloads continue watchlist new trending for-you top-movies top-series because 4k hidden-gems genres popular -recent -top-10';

  const before = await get('account/home');
  assert.equal(before.custom, false);
  assert.equal(list(before), standard);
  assert.deepEqual(before.shelves.find((shelf: HomeShelf) => shelf.id === 'genres'),
    { id: 'genres', name: 'Genres', note: 'A shelf each for the 12 largest', shown: true });
  assert.deepEqual(before.shelves.at(-2), { id: 'recent', name: 'Recently added', shown: false });
  const first = await get('catalog');
  assert.ok(!('homeVersion' in first));

  // Whatever is left out goes last, turned off.
  const saved = await send('PUT', [on('recent'), off('continue'), on('watchlist'), on('top-10')]);
  assert.equal(saved.status, 200);
  assert.equal(saved.body.custom, true);
  assert.equal(list(saved.body), 'recent -continue watchlist top-10 -downloads -new -trending -for-you -top-movies -top-series -because -4k -hidden-gems -genres -popular');
  assert.deepEqual(await get('account/home'), saved.body);
  const arranged = await get('catalog?since=' + first.version);
  assert.deepEqual(ids(arranged.pages[0]), ['recent', 'watchlist', 'top-10']);
  // The numbered list keeps its order, so Recently added puts its ten last.
  assert.equal(short(keys(arranged.pages[0], 'top-10')!), 'm1 m2 m3 m4 m5 m6 m7 m8 m9 m10');
  assert.equal(short(keys(arranged.pages[0], 'recent')!), 'm34 m33 m32 m31 t26 t25 t24 t23 t22 t21 m12 m11 m10 m9 m8 m7 m6 m5 m4 m3 m2 m1');
  assert.equal(arranged.pages[0].shelves[0].hidesWatched, true);
  // The other pages & profiles keep theirs.
  assert.deepEqual(arranged.pages.slice(1), first.pages.slice(1));
  const second = signIn(ctx, 'second').headers;
  assert.deepEqual((await get('catalog', second)).pages, first.pages);
  assert.equal((await get('account/home', second)).custom, false);

  // The profile's other devices hear of it & can tell that Home changed.
  const waiting = await get('changes');
  assert.equal((await get('progress?since=0')).homeVersion, arranged.homeVersion);
  assert.equal((await send('PUT', [on('new')])).status, 200);
  assert.ok((await get('changes?progress=' + waiting.progress)).progress > waiting.progress);
  const { homeVersion } = await get('progress?since=0');
  assert.ok(homeVersion > arranged.homeVersion);
  assert.equal((await get('catalog')).homeVersion, homeVersion);

  // Nothing at all is a choice too. Only shelves that came up empty get a replacement.
  await send('PUT', []);
  assert.deepEqual(ids((await get('catalog')).pages[0]), []);
  await send('PUT', [on('because')]);
  assert.deepEqual(ids((await get('catalog')).pages[0]), ['available']);

  for (const shelves of [[on('new'), off('new')], [on('available')], [on('genre:18')], [{ id: 'new' }]])
    assert.equal((await send('PUT', shelves)).status, 400, JSON.stringify(shelves));
  assert.equal((await app.inject({ url })).statusCode, 401);

  // A shelf from another version of Sphynx is skipped.
  db.run('UPDATE home_shelves SET shelves=:shelves WHERE connection_id=:c', { c, shelves: JSON.stringify([on('later'), on('popular')]) });
  assert.match(list(await get('account/home')), /^popular -downloads /);

  const standardAgain = await send('DELETE');
  assert.deepEqual([standardAgain.status, standardAgain.body], [200, before]);
  const last = await get('catalog');
  assert.deepEqual(last.pages, first.pages);
  assert.ok(last.homeVersion > homeVersion);

  // Hiding watched titles & the shelves are saved apart from each other.
  const choose = async (payload: object) => {
    const response = await app.inject({ method: 'PUT', url, headers, payload });
    assert.equal(response.statusCode, 200);
    return response.json();
  };
  assert.ok(!('hideWatched' in before));
  assert.deepEqual(await choose({ hideWatched: true }), { ...before, hideWatched: true });
  assert.ok((await get('progress?since=0')).homeVersion > last.homeVersion);
  const arrangedAgain = await choose({ shelves: [on('new')] });
  assert.deepEqual([arrangedAgain.custom, arrangedAgain.hideWatched, arrangedAgain.shelves[0].id], [true, true, 'new']);
  assert.deepEqual(await choose({ hideWatched: false }), { ...arrangedAgain, hideWatched: false });
  assert.deepEqual((await send('DELETE')).body, { ...before, hideWatched: false });
  assert.equal((await app.inject({ method: 'PUT', url, headers, payload: {} })).statusCode, 400);

  // A reset brings the standard shelves back, & a device that hasn't heard of it can't undo that.
  await send('PUT', [on('new')]);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/account/reset', headers, payload: { confirm: true, generation: 0 } })).statusCode, 200);
  assert.deepEqual(await get('account/home'), before);
  for (const method of ['PUT', 'DELETE'] as const) {
    const stale = await send(method, method === 'PUT' ? [on('new')] : undefined);
    assert.deepEqual([stale.status, stale.body.error.code], [409, 'PROFILE_RESET']);
  }
  assert.equal((await send('PUT', [on('new')], { ...headers, 'x-profile-generation': '1' })).status, 200);
});

test('similar titles are TMDB’s recommendations from this library, then those that share genres', async t => {
  const asked: string[] = [];
  let offline = false;
  const { app, db, headers, get } = await library(t, [
    { id: 1, genres: [18, 80] },
    ...Array.from({ length: 9 }, (_, i) => ({ id: 2 + i, genres: [18] })),
    { id: 20, genres: [18, 80], rating: 8 },
    { id: 21, genres: [18, 80], rating: 6 },
    { id: 22, genres: [18, 80, 27, 28, 35, 99], rating: 8 },
    { id: 30, genres: [27] },
    { id: 31, kind: 'tv', genres: [99] },
  ], {
    env: { TMDB_READ_TOKEN: 'fixture' },
    tmdbFetch: async url => {
      const { pathname } = new URL(String(url));
      asked.push(pathname.slice(3));
      if (offline) throw new TypeError('offline');
      if (!pathname.endsWith('/recommendations')) return new Response('{}', { status: 404 });
      return Response.json({ total_pages: 1, results: [{ id: 777, media_type: 'movie' }, { id: 31, media_type: 'tv' }, { id: 1, media_type: 'movie' },
        { id: 30, media_type: 'movie' }, { id: 31, media_type: 'tv' }, { id: 31, media_type: 'movie' }] });
    },
  });
  const similar = async (key: string) => (await get('similar/' + key)).items.map((item: { key: string }) => item.key);

  const found = await similar('movie:1');
  assert.deepEqual(found.slice(0, 4), ['tv:31', 'movie:30', 'movie:20', 'movie:21']);
  assert.equal(found.length, 12);
  assert.equal(new Set(found).size, 12);
  assert.ok(!found.includes('movie:1'));
  assert.deepEqual(await similar('movie:1'), found);
  assert.deepEqual(asked, ['movie/1/recommendations']);
  const [item] = (await get('similar/movie:1')).items;
  assert.deepEqual(item, (await get('catalog')).items.find((other: { key: string }) => other.key === item.key));

  // Without TMDB, the genres decide alone. A title doesn't have to be in the library itself.
  offline = true;
  assert.deepEqual((await similar('movie:20')).slice(0, 2), ['movie:1', 'movie:21']);
  db.run("INSERT INTO titles(tmdb_id,media_type,title,genres_json) VALUES(500,'movie','Elsewhere','[99]')");
  assert.deepEqual(await similar('movie:500'), ['tv:31', 'movie:22']);

  offline = false;
  const unknown = await app.inject({ url: '/v1/similar/movie:4040', headers });
  assert.deepEqual([unknown.statusCode, unknown.json().error.code], [404, 'NOT_FOUND']);
  assert.equal((await app.inject({ url: '/v1/similar/episode:1:1:1', headers })).statusCode, 400);
  assert.equal((await app.inject({ url: '/v1/similar/movie:1' })).statusCode, 401);
});
