import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shelves } from '../src/catalog/shelves.ts';
import type { Row } from '../src/catalog/tmdb.ts';
import { signIn, testApp } from './helpers.ts';

const now = Date.UTC(2026, 11, 20);
const date = (days: number) => new Date(now + days * 86400000).toISOString().slice(0, 10);

test('Continue Watching offers the next aired episode, playable or not', async t => {
  const { db, ctx } = await testApp(t);
  const { connectionId: c } = signIn(ctx);
  db.run(`INSERT INTO titles(id,tmdb_id,media_type,title) VALUES(1,900,'tv','Show')`);
  db.run(`INSERT INTO seasons(id,title_id,season_number,episode_count) VALUES(1,1,1,4)`);
  const episode = (n: number, aired: string | null) => db.run(`INSERT INTO episodes(title_id,season_id,season_number,episode_number,air_date)
    VALUES(1,1,1,:n,:aired)`, { n, aired });
  episode(12, date(-14));
  episode(13, date(-7));
  episode(14, date(-1));
  const finish = (n: number, at: number) => db.run(`INSERT INTO playback_progress(connection_id,media_key,position_seconds,completed,watched_at,updated_at)
    VALUES(:c,:key,1200,1,:at,:at)`, { c, key: 'episode:900:1:' + n, at });
  const upNext = (plays: string[] = []) => shelves(db, c, db.all<Row>('SELECT * FROM titles'), now, [], 'default',
    { plays: new Set(plays), ultra: new Set() }).collections.find(s => s.name === 'Continue Watching')?.targets?.map(t => t.playKey);

  finish(12, now - 1000);
  // A missing episode that has aired keeps the show here. Opening it checks for a source again.
  assert.deepEqual(upNext(), ['episode:900:1:13']);
  assert.deepEqual(upNext(['episode:900:1:13']), ['episode:900:1:13']);

  // Nothing comes after the last aired episode until the next one airs.
  finish(13, now - 900);
  finish(14, now - 800);
  episode(15, date(7));
  assert.equal(upNext(), undefined);
  // An episode without an air date is shown only once it can be played.
  db.run(`UPDATE episodes SET air_date=NULL WHERE episode_number=15`);
  assert.equal(upNext(), undefined);
  assert.deepEqual(upNext(['episode:900:1:15']), ['episode:900:1:15']);
});

test('Continue Watching passes over an entry TMDB marks as a duplicate', async t => {
  const { db, ctx } = await testApp(t);
  const { connectionId: c } = signIn(ctx);
  db.run(`INSERT INTO titles(id,tmdb_id,media_type,title) VALUES(1,900,'tv','Show')`);
  db.run(`INSERT INTO seasons(id,title_id,season_number,episode_count) VALUES(1,1,1,4)`);
  for (const [n, name, aired] of [[1, 'Arrival', -9], [2, 'duplicate', -9], [3, 'Harvest', -8], [4, 'Duplicate', -7]] as const)
    db.run(`INSERT INTO episodes(title_id,season_id,season_number,episode_number,name,air_date) VALUES(1,1,1,:n,:name,:aired)`, { n, name, aired: date(aired) });
  const upNext = (n: number, at: number) => {
    db.run(`INSERT INTO playback_progress(connection_id,media_key,position_seconds,completed,watched_at,updated_at)
      VALUES(:c,:key,1200,1,:at,:at)`, { c, key: 'episode:900:1:' + n, at });
    return shelves(db, c, db.all<Row>('SELECT * FROM titles'), now, [], 'default', { plays: new Set(), ultra: new Set() })
      .collections.find(s => s.name === 'Continue Watching')?.targets?.map(t => t.playKey);
  };
  assert.deepEqual(upNext(1, now - 1000), ['episode:900:1:3']);
  // An episode with its own air date is real, whatever it's called.
  assert.deepEqual(upNext(3, now - 900), ['episode:900:1:4']);
});

test('Continue Watching follows a replay in episode order', async t => {
  const { db, ctx } = await testApp(t);
  const { connectionId: c } = signIn(ctx);
  const { progress } = ctx.services;
  const minute = 60_000, length = 2700;
  let show = 900, clock = now - 30 * 86400000;
  // Every case gets its own series: two seasons of six aired episodes.
  const start = () => {
    show++;
    db.run(`INSERT INTO titles(id,tmdb_id,media_type,title) VALUES(:show,:show,'tv','Show')`, { show });
    for (const season of [1, 2]) {
      const { id } = db.get<{ id: number }>(`INSERT INTO seasons(title_id,season_number,episode_count)
        VALUES(:show,:season,6) RETURNING id`, { show, season })!;
      for (let n = 1; n <= 6; n++) db.run(`INSERT INTO episodes(title_id,season_id,season_number,episode_number,air_date)
        VALUES(:show,:id,:season,:n,'2020-01-01')`, { show, id, season, n });
    }
  };
  const report = (season: number, n: number, positionSeconds: number, rest = {}) => progress.apply(c, {
    mediaKey: `episode:${show}:${season}:${n}`, positionSeconds, durationSeconds: length, watchedAt: clock += 40 * minute, ...rest });
  const watch = (season: number, ...episodes: number[]) => {
    for (const n of episodes) { report(season, n, 20); report(season, n, length, { completed: true }); }
  };
  const target = () => {
    const found = shelves(db, c, db.all<Row>('SELECT * FROM titles WHERE id=:show', { show }), now, [], 'default',
      { plays: new Set(), ultra: new Set() }).collections.find(s => s.name === 'Continue Watching')?.targets?.[0];
    return found && found.playKey.split(':').slice(2).join(':') + (found.next ? ' next' : ' resume');
  };

  // Autoplay ran on to the middle of episode 5, then the viewer went back to episode 2.
  start();
  watch(1, 1, 2, 3, 4);
  report(1, 5, 900, { stopped: true });
  assert.equal(target(), '1:5 resume');
  watch(1, 2);
  assert.equal(target(), '1:3 next');
  // Leaving episode 3 in its first 10 seconds keeps it next. After that it resumes.
  report(1, 3, 6);
  assert.equal(target(), '1:3 next');
  report(1, 3, 300, { stopped: true });
  assert.equal(target(), '1:3 resume');
  watch(1, 3);
  assert.equal(target(), '1:4 next');
  watch(1, 4);
  assert.equal(target(), '1:5 next');

  // A finished series starts over, including from one season to the next.
  start();
  watch(1, 1, 2, 3, 4, 5, 6);
  watch(2, 1, 2, 3, 4, 5, 6);
  assert.equal(target(), undefined);
  watch(1, 1);
  assert.equal(target(), '1:2 next');
  watch(1, 6);
  assert.equal(target(), '2:1 next');

  // Filling a gap for the first time still skips what was already seen.
  start();
  watch(1, 1, 3, 2);
  assert.equal(target(), '1:4 next');

  // The rest of a combined file finished with the replay, even if its credits play on.
  start();
  watch(1, 1, 2, 3);
  report(1, 1, 20);
  report(1, 1, length - 60, { stopped: true, throughEpisode: 2 });
  report(1, 1, length, { completed: true, throughEpisode: 2 });
  assert.equal(target(), '1:3 next');
});

test('a removal from Continue Watching ends with newer viewing', async t => {
  const { db, ctx } = await testApp(t);
  const { connectionId: c } = signIn(ctx);
  db.run(`INSERT INTO titles(id,tmdb_id,media_type,title) VALUES(1,900,'tv','Show')`);
  db.run(`INSERT INTO seasons(id,title_id,season_number,episode_count) VALUES(1,1,1,4)`);
  for (let n = 1; n <= 4; n++) db.run(`INSERT INTO episodes(title_id,season_id,season_number,episode_number,air_date)
    VALUES(1,1,1,:n,'2020-01-01')`, { n });
  let clock = now - 86400000;
  const report = (n: number, positionSeconds: number, rest = {}) => ctx.services.progress.apply(c, {
    mediaKey: 'episode:900:1:' + n, positionSeconds, durationSeconds: 2700, watchedAt: clock += 40 * 60_000, ...rest });
  const targets = () => shelves(db, c, db.all<Row>('SELECT * FROM titles'), now, [], 'default',
    { plays: new Set(), ultra: new Set() }).collections.find(s => s.name === 'Continue Watching')?.targets?.map(t => t.playKey);

  report(3, 900, { stopped: true });
  report(3, 900, { hidden: true });
  assert.equal(targets(), undefined);
  report(2, 2700, { completed: true });
  assert.deepEqual(targets(), ['episode:900:1:3']);
  // Removing the suggestion hides the episode it came from.
  report(2, 2700, { completed: true, hidden: true });
  assert.equal(targets(), undefined);
});
