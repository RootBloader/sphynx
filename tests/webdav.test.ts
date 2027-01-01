import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewLibrary } from '../src/admin/libraryDiagnostics.ts';
import { errorBody, toApiError } from '../src/api/errors.ts';
import { errorIndex } from '../src/api/errorIndex.ts';
import { matchLibrary } from '../src/catalog/libraryMetadata.ts';
import { createWebDAV } from '../extensions/webdav/src/index.ts';
import { connectExtension } from '../sdk/src/testing.ts';
import { bearer, integration, testApp } from './helpers.ts';

const config = {
  root: 'https://files.example.test/remote.php/dav/files/me/Movies/',
  username: 'me',
  password: 'demo-app-password',
  mode: 'nextcloud' as const,
};
const path = new URL(config.root).pathname;
const movie = {
  id: 123,
  title: 'Sintel',
  media_type: 'movie',
  release_date: '2010-09-27',
  poster_path: '/poster.jpg',
  overview: 'Film',
};
const entry = (p: string, dir = false) => `<d:response><d:href>${p}</d:href><d:propstat><d:prop>
 <d:resourcetype>${dir ? '<d:collection/>' : ''}</d:resourcetype>
 <d:getcontentlength>900000000</d:getcontentlength><oc:fileid>42</oc:fileid>
 </d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
const listing = (items: string) =>
  new Response(
    `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">${items}</d:multistatus>`,
    { status: 207 },
  );

test('WebDAV-only PIN pairing, nested discovery, metadata and distinct untouched URLs per player', async (t) => {
  let issued = 0,
    offline = false,
    empty = false;
  const calls: string[] = [];
  const davFetch: typeof fetch = async (input, init) => {
    const u = new URL(String(input));
    calls.push(u.href);
    assert.equal(u.origin, 'https://files.example.test');
    assert.equal(init?.redirect, 'error');
    assert.ok(new Headers(init?.headers).has('authorization'));
    if (init?.method === 'PROPFIND') {
      if (offline) return new Response(null, { status: 503 });
      if (u.pathname === path) return listing(entry(path, true) + (empty ? '' : entry(path + 'Films/', true)));
      assert.equal(u.pathname, path + 'Films/');
      return listing(entry(u.pathname, true) + entry(u.pathname + 'Sintel%202010.mkv'));
    }
    assert.equal(init?.method, 'POST');
    if (offline) return new Response(null, { status: 503 });
    assert.equal(u.pathname, '/ocs/v2.php/apps/dav/api/v1/direct');
    assert.equal(String(init.body), 'fileId=42');
    return Response.json({
      ocs: { data: { url: 'https://link.example.test/open?sig=a%2Bb%3D&use=' + ++issued } },
    });
  };
  const { app, ctx, db, config: server } = await testApp(t, {
    env: { TMDB_READ_TOKEN: 'fixture' },
    integrations: [integration('webdav', 'webdav', 'folder', config, { name: 'WebDAV', indexed: true })],
    fetch: { webdav: davFetch },
    tmdbFetch: async url => Response.json(new URL(String(url)).pathname.endsWith('/movie/123')
      ? movie : { results: [movie], total_pages: 1 }),
  });
  server.pairing = { pin: '123456' };
  ctx.tlsFingerprint = 'fixture';
  const pair = await app.inject({ method: 'POST', url: '/v1/connection/pair', payload: { pin: '123456' } });
  assert.equal(pair.statusCode, 200, pair.body);
  const { sessionToken, connectionId } = pair.json();
  const api = async (url: string, payload?: object) =>
    app.inject({ method: payload ? 'POST' : 'GET', url: '/v1/' + url, headers: bearer(sessionToken), payload });
  const sync = () => ctx.services.library.sync(connectionId, 'interactive');
  await sync();
  const videos = () => db.all<{ path: string }>('SELECT path FROM library_files WHERE is_video=1').map(file => file.path);
  assert.deepEqual(videos(), ['Films/Sintel 2010.mkv']);
  // A search finds a file the background queue hasn't reached, whatever library it is in.
  const hit = (await api('content?q=Sintel')).json().items[0];
  assert.equal((await matchLibrary(ctx, Date.now, AbortSignal.timeout(3000))).matched, 0);
  const catalog = (await api('catalog')).json();
  assert.equal(catalog.items[0].key, 'movie:123');
  assert.deepEqual(catalog.pages[0].shelves.at(-1).keys, ['movie:123']);
  const [video] = reviewLibrary(ctx, { filter:'all', query:'Sintel' }, Date.now()).items;
  assert.equal(video?.source, 'WebDAV');
  assert.equal(video?.reason, 'ready');
  assert.deepEqual([video?.name, video?.folder], ['Sintel 2010.mkv', 'Films']);
  assert.equal(reviewLibrary(ctx, { filter: 'all', query: 'films/' }, Date.now()).items.length, 1);
  assert.equal(reviewLibrary(ctx, {}, Date.now()).items.length, 0);
  const detail = (await api('content?key=' + hit.key)).json();
  assert.equal(detail.item.availability, 'ready');
  const version = detail.playback.sources[0];
  assert.equal('libraryFileId' in version, false);
  assert.equal(issued, 0);
  const play = () => api('playback/resolve', { key: hit.key, versionId: version.id });
  const [a, b] = await Promise.all([play(), play()]);
  assert.equal(a.statusCode, 200, a.body);
  assert.equal(a.headers['cache-control'], 'no-store');
  assert.notEqual(a.json().url, b.json().url);
  assert.match(a.json().url, /sig=a%2Bb%3D/);
  assert.ok(!a.body.includes(config.password));
  assert.equal(issued, 2);
  assert.ok(calls.every((url) => url.startsWith('https://files.example.test/')));
  const listedAt = () => db.get<{ t: number }>("SELECT listed_at t FROM storage_instances WHERE id='webdav'")!.t;
  const listed = listedAt();
  assert.ok(listed);
  offline = true;
  await assert.rejects(sync);
  const outage = ctx.health.list()[0]!;
  assert.deepEqual([outage.id, outage.kind, outage.title], ['webdav', 'temporary', 'WebDAV couldn’t be reached. Try again shortly.']);
  const blocked = await play();
  assert.deepEqual([blocked.statusCode, blocked.json().error.code], [502, 'STORAGE_UNAVAILABLE']);
  assert.match(blocked.json().error.userMessage, /^WebDAV /);
  // Every indexed error has finished wording, and none names a provider that may be inactive.
  for (const [code, { text }] of Object.entries(errorIndex)) assert.match(text, /^(?!.*webdav).{10,}\.$/i, code);
  const crash = JSON.stringify(errorBody(toApiError(new Error(`${config.root} ${config.password} /srv/app.db`))));
  for (const secret of ['example.test', 'remote.php', 'Films', 'files/me', config.password, '/srv', 'app.db'])
    for (const body of [blocked.body, crash, (await api('account/status')).body])
      assert.ok(!body.includes(secret), 'a private server detail reached the client');
  assert.equal(listedAt(), listed);
  assert.equal(videos().length, 1);
  const stale = reviewLibrary(ctx, {}, Date.now() + 86400000).items;
  assert.equal(stale[0]?.reason, 'stale');
  assert.equal(stale[0]?.retry, undefined);
  offline = false;
  empty = true;
  await sync();
  assert.deepEqual(ctx.health.list(), []);
  assert.ok(listedAt() > listed);
  assert.deepEqual(videos(), []);
  assert.equal((await play()).statusCode, 409);
  assert.equal((await api('catalog')).json().items.length, 0);
});

test('reject path escapes, credential-bearing URLs, permanent links and password-only endpoints', async () => {
  const open = async (fetch: typeof globalThis.fetch, settings: Partial<Record<keyof typeof config, string>> = {}) => {
    const dav = await connectExtension(createWebDAV({ fetch }));
    await dav.configure('dav', 'folder', { ...config, ...settings });
    return dav;
  };
  const none = async () => listing('');
  await assert.rejects(open(none, { root: 'https://user:pw@example.test/videos' }));
  await assert.rejects(open(none, { username: '' }));
  for (const href of ['https://elsewhere.example/v.mkv', '/outside/v.mkv', '/outside%2fv.mkv', path + 'Sub/v.mkv']) {
    const dav = await open(async () => listing(entry(path + 'Fine.mkv') + entry(href)));
    await assert.rejects(dav.list('dav'));
  }
  // A name that can't be served safely is left out. It can't hide the files beside it or be entered.
  const odd = ['abc%2fdef.mkv', '50%2550.mkv', 'caf%E9.mkv', 'a%5Cb.mkv', 'line%0Abreak.mkv', 'Bad%2fFolder/', 'caf%E9/'];
  const asked: string[] = [];
  const dav = await open(async url => {
    asked.push(new URL(String(url)).pathname);
    return listing(entry(path, true) + odd.map(name => entry(path + name, name.endsWith('/'))).join('') + entry(path + 'Fine%20Film.mkv'));
  });
  const { items } = await dav.list('dav');
  assert.deepEqual([items.map(item => item.files![0]!.path), asked], [['Fine Film.mkv'], [path]]);
  for (const status of [200, 301, 308]) {
    const dav = await open(async () => new Response(null, { status }), { mode: 'redirect' });
    await assert.rejects(dav.call('storage.link', { instance: 'dav', kind: 'webdav', item: '1', file: '0', path: 'A.mkv' }));
  }
});
