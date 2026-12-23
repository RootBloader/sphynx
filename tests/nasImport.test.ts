import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Fetch, Receipt } from '#sdk';
import { connectExtension } from '#sdk/testing';
import { nasImport } from '../extension_examples/nas-import/src/index.ts';
import { importAction } from '../src/admin/imports.ts';
import { integration, signIn, testApp, uploads } from './helpers.ts';

const settings = { catalog: 'https://archive.example/videos.json', root: 'https://nas.example/Films/', username: 'import', password: 'fixture' };
const entry = { releaseId: 'Movie-42', key: 'movie:42', name: 'Sintel 2010.mkv', url: '/video', sizeBytes: 5 };

async function session(t: TestContext, request: Fetch, sizeBytes = entry.sizeBytes) {
  const client = await connectExtension(nasImport(request));
  t.after(async () => { await client.close(); });
  const instance = 'writer';
  await client.configure('reader', 'catalog', { catalog: settings.catalog });
  await client.configure(instance, 'import', settings);
  const { releases } = await client.call('discovery.search', { instance: 'reader',
    query: { mode: 'search', key: entry.key, title: 'Sintel', type: 'movie', year: 2010, limit: 10 } });
  const releaseId = releases[0]!.releaseId;
  assert.deepEqual(releases, [{ key: entry.key, name: entry.name, sizeBytes, releaseId }]);
  return {
    add: () => client.call('acquisition.add', { instance, releaseId, mode: 'import' }),
    cancel: (receipt: Receipt) => client.call('acquisition.cancel', { instance, releaseId, receipt }),
    status: (receipt: Receipt) => client.call('acquisition.status', { instance, releaseId, receipt }),
  };
}

async function waitFor(client: Awaited<ReturnType<typeof session>>, receipt: Receipt, state: string) {
  for (let i = 0; i < 200; i++) {
    const result = await client.status(receipt);
    if (result.state === state) return result;
    if (result.state === 'failed') assert.fail('Transfer failed');
    await delay(10);
  }
  assert.fail('Timed out waiting for ' + state);
}

// Run fetch with a real streaming request body. Only the test transport remaps the two HTTPS origins to loopback.
for (const cancel of [false, true]) test('NAS import ' + (cancel ? 'can stop halfway' : 'publishes only complete files and survives a restart'), async t => {
  const finish = Promise.withResolvers<void>();
  const calls: string[] = [], auth: boolean[] = [];
  let exists = false, bytes = '', destination: string | undefined, overwrite: string | undefined;
  const server = createServer(async (req, res) => {
    const authHeader = req.headers.authorization;
    const source = req.url!.startsWith('/archive.example/');
    auth.push(source ? !authHeader : authHeader === 'Basic ' + Buffer.from('import:fixture').toString('base64'));
    calls.push(req.method + ' ' + req.url);
    if (req.url === '/archive.example/videos.json') res.end(JSON.stringify([entry]));
    else if (req.url === '/archive.example/video') {
      res.writeHead(200, { 'content-length': '5' });
      res.write('ab');
      await finish.promise;
      res.end('cde');
    } else if (req.method === 'HEAD') {
      res.writeHead(exists ? 200 : 404, { 'content-length': '5' }).end();
    } else if (req.method === 'PUT') {
      req.on('data', chunk => { bytes += chunk; });
      req.on('end', () => res.writeHead(201).end());
      req.on('error', () => {});
    } else if (req.method === 'MOVE') {
      destination = req.headers.destination as string;
      overwrite = req.headers.overwrite as string;
      exists = true;
      res.writeHead(201).end();
    } else if (req.method === 'DELETE') res.writeHead(204).end();
    else res.writeHead(400).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { finish.resolve(); server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const request: Fetch = (input, init) => {
    const url = new URL(String(input));
    assert.ok(init?.redirect === 'error' || init?.redirect === 'manual');
    return fetch('http://127.0.0.1:' + address.port + '/' + url.host + url.pathname, init);
  };
  const client = await session(t, request);
  const queued = await client.add();
  await client.cancel(queued);
  assert.equal((await client.status(queued)).state, 'cancelled');
  const receipt = await client.add();
  assert.equal(calls.some(call => call.startsWith('PUT')), false);
  const progress = await waitFor(client, receipt, 'transferring');
  assert.equal(progress.progress, 0.4);
  assert.equal(exists, false);
  if (cancel) {
    await client.cancel(receipt);
    assert.equal((await client.status(receipt)).state, 'cancelled');
    assert.equal(exists, false);
    assert.ok(calls.some(call => call.startsWith('DELETE ') && call.endsWith('.part')));
  } else {
    finish.resolve();
    await waitFor(client, receipt, 'ready');
    assert.equal(bytes, 'abcde');
    assert.equal(destination, settings.root + 'Sintel%202010.mkv');
    assert.equal(overwrite, 'F');
    await assert.rejects(client.cancel(receipt), { reason: 'request' });
    const next = await session(t, request);
    await waitFor(next, receipt, 'ready');
    await assert.rejects(next.add(), { reason: 'request' });
    assert.equal(calls.filter(call => call.startsWith('PUT ') && call.endsWith('.part')).length, 1);
  }
  assert.ok(auth.every(Boolean));
});

test('NAS import rejects unsafe catalog paths, foreign origins and oversized or interrupted videos', async t => {
  for (const change of [{ name: '../movie.mp4' }, { name: 'folder%2fmovie.mp4' }, { url: '//foreign.example/video' }, { url: 'http://archive.example/file' }]) {
    await assert.rejects(session(t, async () => Response.json([{ ...entry, ...change }])), { reason: 'invalid_response' });
  }
  const large = await session(t, async () => Response.json([{ ...entry, sizeBytes: 21 * 2 ** 30 }]), 21 * 2 ** 30);
  await assert.rejects(large.add(), { reason: 'request' });

  const methods: string[] = [];
  const client = await session(t, async (url, init) => {
    const method = init?.method ?? 'GET';
    methods.push(method);
    if (String(url) === settings.catalog) return Response.json([entry]);
    if (method === 'HEAD') return new Response(null, { status: 404 });
    if (method === 'GET') return new Response('ab');
    if (method === 'PUT') await new Response(init!.body).text();
    return new Response(null);
  });
  const receipt = await client.add();
  await waitFor(client, receipt, 'failed');
  assert.ok(methods.includes('DELETE') && !methods.includes('MOVE'));
});

test('an administrator can import into a separate Nextcloud library before a player can see the version', async t => {
  const root = 'https://nas.example/remote.php/dav/files/import/Films/';
  let published = false, now = Date.now();
  const path = new URL(root).pathname;
  const fetch: Fetch = async (url, init) => {
    if (String(url) === settings.catalog) return Response.json([entry]);
    if (String(url) === 'https://archive.example/video') return new Response('abcde');
    switch (init?.method) {
      case 'HEAD': return new Response(null, { status: 404 });
      case 'PUT': assert.equal(await new Response(init.body).text(), 'abcde'); return new Response(null, { status: 201 });
      case 'MOVE': published = true; return new Response(null, { status: 201 });
      case 'POST': return Response.json({ ocs: { data: { url: 'https://link.example/movie' } } });
      case 'PROPFIND': {
        const row = (file = '') => `<d:response><d:href>${path + file}</d:href><d:propstat><d:prop>
          <d:resourcetype>${file ? '' : '<d:collection/>'}</d:resourcetype>
          <d:getcontentlength>5</d:getcontentlength><oc:fileid>42</oc:fileid>
          </d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
        return new Response(`<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">
          ${row()}${published ? row('Sintel%202010.mkv') : ''}</d:multistatus>`, { status: 207 });
      }
      default: throw new Error('Unexpected request');
    }
  };
  uploads.set('nas-import', readFileSync(new URL('../extension_examples/nas-import.sphynx', import.meta.url)));
  t.after(() => { uploads.delete('nas-import'); });
  const film = { id: 42, title: 'Sintel', media_type: 'movie', release_date: '2010-09-27', overview: 'Film' };
  const { ctx, app } = await testApp(t, {
    now: () => now, env: { TMDB_READ_TOKEN: 'fixture' },
    integrations: [
      integration('nas', 'webdav', 'folder', { ...settings, root, mode: 'nextcloud' }, { indexed: true }),
      integration('reader', 'nas-import', 'catalog', { catalog: settings.catalog }),
      integration('writer', 'nas-import', 'import', { ...settings, root }, { destination: 'nas' }),
    ],
    definitions: { 'nas-import': () => nasImport(fetch) }, fetch: { webdav: fetch },
    tmdbFetch: async url => Response.json(new URL(String(url)).pathname.endsWith('/movie/42')
      ? film : { results: [film], total_pages: 1 }),
  });
  const { headers } = signIn(ctx);
  const versions = async () => (await app.inject({ url: '/v1/content?view=sources&key=movie:42', headers })).json().sources;
  const key = entry.key;
  const search = await importAction(ctx, 'import-search', { query: film.title });
  assert.equal(search.items?.[0]?.key, key);
  assert.deepEqual(await versions(), []);
  const { options } = await importAction(ctx, 'import-options', { key });
  assert.equal(options?.length, 1);
  assert.equal(published, false);
  const { request } = await importAction(ctx, 'import-start', { key, optionId: options![0]!.id });
  assert.equal(request?.state, 'queued');
  const imports = ctx.storage.imports!;
  const step = () => { now += 30_000; return imports.resume(AbortSignal.timeout(5000)); };
  assert.equal((await step()).pending, 1);
  await delay(5);
  assert.deepEqual((await step()).ready, [key]);
  const [version] = await versions();
  assert.ok(version);
  const result = await app.inject({ method: 'POST', url: '/v1/playback/resolve', headers, payload: { key, versionId: version.id } });
  assert.equal(result.json().url, 'https://link.example/movie');
});
