import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { matchLibrary, nextMatchTime, reconcileVerified } from '../src/catalog/libraryMetadata.ts';
import type { Database } from '../src/database/db.ts';
import { signIn, testApp } from './helpers.ts';

test('native and explicit release links agree, including duplicates, folder hashes and inactive storage', async t => {
  const { ctx, db } = await testApp(t);
  const { connectionId: c } = signIn(ctx);
  db.exec("INSERT INTO storage_instances(id,release_kind) VALUES('store','release')");
  ctx.services.library.store(c, 'store', {
    ref: 'one', kind: 'release', contentId: 'original', name: 'Movie', ready: true,
    files: [{ ref: '1', path: 'Movie.mkv' }],
  });
  const id = db.get<{ id: number }>('SELECT id FROM library_files')!.id;
  const links = () => ctx.services.library.file(c, id)?.releases.sort();
  assert.deepEqual(links(), ['original']);
  db.run("INSERT INTO release_files VALUES(:c,'original',:id),(:c,'second',:id)", { c, id });
  assert.deepEqual(links(), ['original', 'second']);
  db.exec("UPDATE storage_instances SET release_kind=NULL; DELETE FROM release_files WHERE release_id='original'");
  assert.deepEqual(links(), ['second']);
  db.exec('UPDATE storage_instances SET relist=1');
  assert.equal(links(), undefined);
  assert.deepEqual(db.all('SELECT * FROM file_releases'), []);
  db.exec('UPDATE storage_instances SET relist=0,active=0');
  assert.deepEqual(db.all('SELECT * FROM file_releases'), []);
});

test('verified playback needs an exact, unambiguous release before it can identify a file', async t => {
  const { ctx, db } = await testApp(t);
  const { connectionId: c } = signIn(ctx);
  db.exec("INSERT INTO storage_instances(id) VALUES('store')");
  const path = 'Sintel.2010.1080p.mkv';
  ctx.services.library.store(c, 'store', {
    ref: 'one', kind: 'folder', name: 'Movies', ready: true,
    files: [{ ref: '1', path, size: 900_000_000 }],
  });
  const id = db.get<{ id: number }>('SELECT id FROM library_files')!.id;
  db.exec("INSERT INTO titles(id,media_type,tmdb_id,title,year) VALUES(1,'movie',42,'Sintel',2010)");
  db.run(`INSERT INTO play_checks VALUES(:c,1,'movie:42',1,100,'ready'),(:c,1,'movie:43',1,100,'ready')`, { c });
  db.run("INSERT INTO verified_files VALUES(:c,'movie:42',:id,'original',:path)", { c, id, path });
  assert.equal(reconcileVerified(ctx, 10, id), 0);
  db.run("INSERT INTO release_files VALUES(:c,'original',:id)", { c, id });
  db.run("INSERT INTO verified_files VALUES(:c,'movie:43',:id,'original',:path)", { c, id, path });
  assert.equal(reconcileVerified(ctx, 10), 0);
  db.exec("DELETE FROM play_checks WHERE play_key='movie:43'");
  assert.equal(reconcileVerified(ctx, 10, id + 1), 0);
  assert.equal(reconcileVerified(ctx, 10, id), 1);
  assert.equal(reconcileVerified(ctx, 10), 0);
  db.exec('DELETE FROM library_files');
  assert.equal(db.get('SELECT 1 FROM verified_files'), undefined);
});

function addSamples(db: Database, c: string, count: number) {
  db.exec("INSERT INTO storage_instances(id) VALUES('store')");
  // Samples exercise the queue without a metadata lookup.
  db.run(`INSERT INTO library_items(id,connection_id,instance_id,source_kind,ref,name,first_seen_at,synced_at)
          VALUES(1,:c,'store','folder','1','Folder',1,1)`, { c });
  db.run(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<:count)
    INSERT INTO library_files(id,library_item_id,ref,provider_file_id,path,short_name,is_video)
    SELECT n,1,n,n,'sample.mkv','sample.mkv',1 FROM ids`, { count });
}

test('matching prioritizes manual work, new files, then due retries across batches', async t => {
  const { ctx, db } = await testApp(t);
  const { connectionId: c } = signIn(ctx);
  const now = () => 100_000;
  const signal = new AbortController().signal;
  addSamples(db, c, 26);
  db.exec(`INSERT INTO library_metadata(file_id,outcome,next_at,retry_step) VALUES
      (1,'retry',1,1),(2,'retry',200000,1),(3,'matched',1,0),(26,'unmatched',0,0)`);
  const processed = () => db.all<{ id: number }>('SELECT file_id id FROM library_metadata WHERE next_at<0 ORDER BY file_id').map(r => r.id);
  const { nextAfter } = await matchLibrary(ctx, now, signal);
  assert.equal(nextAfter, 22);
  assert.deepEqual(processed(), [...Array.from({ length: 19 }, (_, i) => i + 4), 26]);
  await matchLibrary(ctx, now, signal, { only: [25, 3, 2] });
  assert.deepEqual(processed().slice(-2), [25, 26]);
  assert.equal(nextMatchTime(db, now()), now());
  assert.equal((await matchLibrary(ctx, now, signal, { after: nextAfter })).unmatched, 3);
  assert.equal(nextMatchTime(db, now()), 200000);
  db.exec('UPDATE storage_instances SET indexed=0; DELETE FROM library_metadata WHERE file_id=1');
  assert.ok(nextMatchTime(db, now()) > 200000);
  assert.equal((await matchLibrary(ctx, now, signal)).unmatched, 0);
});

test('a background import gives other requests a turn between cached batches', async t => {
  const { ctx, db } = await testApp(t, { env: { TMDB_READ_TOKEN: 'fixture' } });
  const { connectionId: c } = signIn(ctx);
  addSamples(db, c, 60);
  const scheduler = ctx.services.scheduler;
  scheduler.start();
  assert.ok(scheduler.trigger('library-metadata'));
  await setImmediate();
  const count = db.get<{ n: number }>('SELECT count(*) n FROM library_metadata')!.n;
  assert.ok(count > 0 && count < 60);
  // A change behind the cursor must still be picked up before the job ends.
  db.exec('DELETE FROM library_metadata WHERE file_id=1');
  for (let i = 0; i < 10 && scheduler.activeJobs().includes('library-metadata'); i++) await setImmediate();
  assert.ok(!scheduler.activeJobs().includes('library-metadata'));
  assert.equal(db.get<{ n: number }>('SELECT count(*) n FROM library_metadata')!.n, 60);
});
