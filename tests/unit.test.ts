import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Database } from '../src/database/db.ts';
import { migrate, schemaVersion } from '../src/database/migrations.ts';

test('a failed commit rolls back and leaves the next transaction able to nest', t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE parent (id INTEGER PRIMARY KEY);
    CREATE TABLE child (id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
  `);
  // The INSERT succeeds. Only COMMIT detects the missing parent.
  assert.throws(() => db.transaction(() => db.run('INSERT INTO child VALUES (1)')), /FOREIGN KEY/);
  assert.equal(db.get('SELECT * FROM child'), undefined);
  db.transaction(() => {
    db.run('INSERT INTO parent VALUES (2)');
    db.transaction(() => db.run('INSERT INTO child VALUES (2)'));
  });
  assert.equal(db.get<{ id: number }>('SELECT id FROM child')?.id, 2);
});

describe('database migrations', () => {
  test('upgrading a database with data writes a backup first, and a failed migration rolls back', t => {
    const dir = mkdtempSync(path.join(tmpdir(), 'mig-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const migrations = path.join(dir, 'migrations');
    mkdirSync(migrations);
    writeFileSync(path.join(migrations, '001_one.sql'), 'CREATE TABLE a (x INTEGER);');
    const db = new Database(path.join(dir, 'app.db'));
    assert.equal(db.get<{ journal_mode: string }>('PRAGMA journal_mode')?.journal_mode, 'wal');
    migrate(db, migrations);
    db.run('INSERT INTO a (x) VALUES (1)');
    writeFileSync(path.join(migrations, '002_bad.sql'), 'CREATE TABLE b (y INTEGER); INSERT INTO nope VALUES (1);');
    assert.throws(() => migrate(db, migrations), /Migration 2/);
    assert.ok(existsSync(path.join(dir, 'app.db.pre-v2.bak')));
    // The next start reaches the migration again instead of stopping at the backup it already has.
    assert.throws(() => migrate(db, migrations), /Migration 2/);
    const tables = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").map((r) => r.name);
    assert.ok(!tables.includes('b'), 'half-applied migration was rolled back');
    assert.equal(schemaVersion(db), 1);
    db.close();
  });
});

test('non-video files cannot be admitted by a misleading MIME type or double extension', async () => {
  const { playableVideo, nonVideoName } = await import('../src/media/fileInfo.ts');
  for (const ext of 'zip zipx rar 7z tar gz tgz bz2 xz r00 001 iso img dmg nrg torrent nzb strm m3u8 mpd srt sub ass ssa vtt idx sup txt nfo png jpg gif mp3 flac m4a dts aac mka exe lnk part'.split(' ')) {
    const name = 'Series.S01E03.mkv.' + ext.toUpperCase();
    assert.ok(nonVideoName(name), name);
    assert.equal(playableVideo({ name, mimetype:'video/mp4' }), false, name);
  }
  for (const file of [
    { name:'Movie.mkv', size:0 }, { name:'Movie.mp4', infected:true },
    { name:'Movie.mkv', mimetype:'application/zip' }, { name:'Movie.mkv', mimetype:'audio/mp4' },
    { name:'Movie.zip', short_name:'Movie.mp4' }, { name:'Movie.mkv', short_name:'Movie.zip' },
    { name:'movie.sample.mp4' }, { name:'movie.trailer.mkv' },
  ]) assert.equal(playableVideo(file), false, file.name);
  for (const ext of 'mkv mp4 m4v mov avi ts m2ts mts webm wmv mpg mpeg flv ogv vob asf 3gp 3g2 rm rmvb'.split(' '))
    assert.ok(playableVideo({name:'Season 1/Series.S01E03.' + ext}), ext);

  // A title can contain a supplement word or "Season". An episode title, a codec
  // or a disc tag is not another episode or resolution.
  for (const name of ['Trailer.Town.Band.S01E01.720p.mkv', 'Extras.S01E01.1080p.mkv', 'Bonus.Garden.S02E03.mkv', 'Extra Sunshine (2019) 1080p.mkv'])
    assert.ok(playableVideo({ name }), name);
  for (const name of ['Movie.2019.Trailer.mkv', 'Show.S01.Bonus.Featurette.mkv', 'Trailer.mkv', 'Movie Trailer (2019).mkv', 'Extras.S01E01.Extras.mkv'])
    assert.equal(playableVideo({ name }), false, name);
  const { episodeMarker, explicitResolution } = await import('../src/media/fileInfo.ts');
  for (const [name, episodes] of [
    ['Show - S01E02 - 24 Hours.mkv', [2]], ['Harbor Nine-Nine - S05E09 - 99 WEBDL-1080p.mkv', [9]],
    ['36 - S01E01 - 12:00 A.M. - 1:00 A.M..mkv', [1]], ['Show.S01E02.24.Hours.1080p.mkv', [2]],
    ['Show.S01E01-03.mkv', [1, 2, 3]], ['Show - S01E01 - E03.mkv', [1, 2, 3]], ['Show.S01E01E02.mkv', [1, 2]],
    ['Show.S01E05-1080p.mkv', [5]], ['Show.S01E12v2.1080p.mkv', [12]], ['Show.1x05.mkv', [5]],
    ['Show.S01E02.1080p.BluRay.DD5.1x264-GRP.mkv', [2]],
  ] as const) assert.deepEqual(episodeMarker(name)?.episodes, episodes, name);
  assert.equal(episodeMarker('Movie.2019.1080p.BluRay.DD5.1x264-GRP'), null);
  assert.equal(explicitResolution('Meridian.2016.1080p.UHD.BluRay.DDP7.1.HDR.x265-GRP'), '1080p');
  assert.equal(explicitResolution('Meridian.2016.UHD.BluRay.x265-GRP'), '2160p');
  assert.equal(explicitResolution('Meridian.2016.1080p.720p.BluRay'), null);
  const { match } = await import('../src/discovery/match.ts');
  const found = (title: string, year: number, name: string) => match(
    { connectionId: 'c', priority: 'interactive', key: 'movie:1', title, year }, { releaseId: 'a'.repeat(39) + '1', name, authorized: true }, 'finder');
  assert.equal(found('Quiet Season', 2006, 'Quiet.Season.2006.1080p.BluRay.DD5.1x264-GRP')?.height, 1080);
  assert.ok(found('Quiet Season 2', 2008, 'Quiet.Season.2.2008.1080p.BluRay.x264-GRP'));
  for (const name of ['Quiet.Season.2.2008.1080p.BluRay.x264-GRP', 'Quiet.Season.S02.1080p.WEB-DL', 'Quiet.Season.2006.Season.1.1080p', 'Quiet.Season.2006.S01E01.1080p'])
    assert.equal(found('Quiet Season', 2006, name), null, name);
  // A site or group in front is decoration whoever it is, but a region is not.
  const episode = (name: string, releaseId = 'release0042') => match(
    { connectionId: 'c', priority: 'interactive', key: 'episode:1:1:2', title: 'Open Show', year: 2010 }, { releaseId, name, authorized: true }, 'list');
  for (const name of ['[Some-Group] Open Show - S01E02 [1080p].mkv', '[ABC] Open Show S01E02.mkv', 'www.Some-Site.xyz - Open Show S01E02 1080p.mkv', 'www.Some-Site.org - Open.Show.S01E02.mkv', '[ www.site.com ] Open Show S01E02.mkv'])
    assert.equal(episode(name)?.releaseId, 'release0042', name);
  assert.equal(episode('[UK] Open Show S01E02.mkv'), null);
  // Release IDs are the extension's own. Only their length and characters matter.
  for (const id of ['short', 'has space 1', '0'.repeat(40), 'a'.repeat(65)]) assert.equal(episode('Open Show S01E02.mkv', id), null, id);
});
