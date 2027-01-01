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

  // Episodes watched out of order come up again, as they do with autoplay.
  start();
  watch(1, 1, 3, 2);
  assert.equal(target(), '1:3 next');

  // The rest of a combined file finished with the replay, even if its credits play on.
  start();
  watch(1, 1, 2, 3);
  report(1, 1, 20);
  report(1, 1, length - 60, { stopped: true, throughEpisode: 2 });
  report(1, 1, length, { completed: true, throughEpisode: 2 });
  assert.equal(target(), '1:3 next');
});

test('marks keep a place in Continue Watching, and a rewatch goes through what was seen', async t => {
  const { db, ctx } = await testApp(t);
  const { connectionId: c } = signIn(ctx);
  const { progress } = ctx.services;
  const minute = 60_000, length = 2700, all = [1, 2, 3, 4, 5, 6];
  let show = 900, clock = 0;
  // Every case gets its own series: three seasons of six aired episodes.
  const start = (days = 30) => {
    show++;
    clock = now - days * 86400000;
    db.run(`INSERT INTO titles(id,tmdb_id,media_type,title) VALUES(:show,:show,'tv','Show')`, { show });
    for (const season of [1, 2, 3]) {
      const { id } = db.get<{ id: number }>(`INSERT INTO seasons(title_id,season_number,episode_count)
        VALUES(:show,:season,6) RETURNING id`, { show, season })!;
      for (const n of all) db.run(`INSERT INTO episodes(title_id,season_id,season_number,episode_number,air_date)
        VALUES(:show,:id,:season,:n,'2020-01-01')`, { show, id, season, n });
    }
  };
  const report = (season: number, n: number, positionSeconds: number, rest = {}) => progress.apply(c, {
    mediaKey: `episode:${show}:${season}:${n}`, positionSeconds, durationSeconds: length, watchedAt: clock += 40 * minute, ...rest });
  const online = (season: number, ...episodes: number[]) => {
    for (const n of episodes) { report(season, n, 20); report(season, n, length, { completed: true }); }
  };
  // A device keeps one unsent update per episode, so a viewing without a connection arrives as its end.
  const offline = (season: number, ...episodes: number[]) => {
    for (const n of episodes) report(season, n, length, { completed: true });
  };
  const mark = (season: number, episodes: number[], completed: boolean) => {
    clock += 5 * minute;
    for (const n of episodes) progress.apply(c, { mediaKey: `episode:${show}:${season}:${n}`, positionSeconds: 0,
      durationSeconds: length, watchedAt: ++clock, completed, hidden: false });
  };
  const is = (expected: string | undefined, message: string) => {
    const found = shelves(db, c, db.all<Row>('SELECT * FROM titles WHERE id=:show', { show }), now, [], 'default',
      { plays: new Set(), ultra: new Set() }).collections.find(s => s.name === 'Continue Watching')?.targets?.[0];
    assert.equal(found && found.playKey.split(':').slice(2).join(':') + (found.next ? ' next' : ' resume'), expected, message);
  };
  // Partway through the fourth episode of season 3.
  const third = () => { start(); online(1, ...all); online(2, ...all); online(3, 1, 2, 3); report(3, 4, 900, { stopped: true }); };

  third();
  mark(1, all, false);
  is('3:4 resume', 'season 1 marked as unplayed');
  mark(1, all, true);
  is('3:4 resume', 'season 1 marked as unplayed, then played');
  assert.equal(progress.history(c, 500).filter(h => h.mediaKey === `episode:${show}:1:6`).length, 1);
  mark(1, all, true);
  is('3:4 resume', 'season 1 marked as played again');
  mark(1, [3], false);
  mark(1, [3], true);
  is('3:4 resume', 'one episode marked as unplayed, then played');
  mark(3, [4], true);
  is('3:5 next', 'the episode the viewer is on marked as played');
  mark(3, [4], false);
  is('3:4 next', 'and as unplayed again');
  mark(3, all, true);
  is(undefined, 'the last season marked as played');

  start();
  online(3, 1, 2, 3);
  report(3, 4, 900);
  mark(1, all, true);
  is('3:4 resume', 'season 1 marked as played, season 2 never seen');

  start();
  online(1, 1);
  report(3, 4, 900);
  mark(3, [4], true);
  is('3:5 next', 'the episode the viewer jumped to marked as played');

  third();
  report(3, 4, 900, { hidden: true });
  mark(1, all, true);
  is(undefined, 'a mark does not bring back a removed show');

  start(200);
  online(1, 1, 2, 3);
  clock = now - 86400000;
  mark(1, [1], true);
  is(undefined, 'or one that was last played 200 days ago');

  start();
  mark(1, all, true);
  is('2:1 next', 'marks decide where nothing was played');
  mark(3, [1], true);
  mark(2, all, true);
  is('3:2 next', 'in any order');

  // Marking as unplayed also forgets a look back at an earlier episode.
  for (const episodes of [[2], all]) {
    third();
    online(1, 1);
    report(1, 2, 900, { stopped: true });
    is('1:2 resume', 'partway through an episode of season 1 again');
    mark(1, [1, ...episodes], false);
    is('3:4 resume', 'then marked as unplayed');
    mark(1, [1, ...episodes], true);
    is('3:4 resume', 'and as played');
  }

  for (const [how, play] of [['online', online], ['offline', offline]] as const) {
    // Only part of a season or an episode again.
    third();
    play(1, 4);
    is('1:5 next', `one episode from the middle of season 1, ${how}`);
    report(1, 5, 900, { stopped: true });
    is('1:5 resume', `then half of the next one, ${how}`);
    play(1, 6);
    is('2:1 next', `then past it to the end, ${how}`);
    report(3, 4, 1500);
    is('3:4 resume', `and back to season 3, ${how}`);
    play(3, 4);
    is('3:5 next', `which goes on from there, ${how}`);

    start();
    play(1, ...all);
    mark(2, all, true);
    is('3:1 next', `season 2 marked as played after season 1, ${how}`);

    start();
    play(1, 1, 2, 3);
    mark(2, all, true);
    is('1:4 next', `season 2 marked as played during season 1, ${how}`);
    play(1, 4, 5, 6);
    is('3:1 next', `then season 1 finished, ${how}`);

    // Autoplay ran on into season 2 while nobody was watching.
    start();
    online(1, ...all);
    online(2, 1, 2);
    report(2, 3, 900);
    play(1, 2);
    is('1:3 next', `back to an episode of season 1, ${how}`);
    play(1, 6);
    is('2:1 next', `back to the end of season 1, ${how}`);

    start();
    for (const season of [1, 2, 3]) online(season, ...all);
    play(1, ...all);
    is('2:1 next', `season 1 of a finished series again, ${how}`);
    play(2, ...all);
    is('3:1 next', `then season 2, ${how}`);

    start();
    online(1, 1, 2, 3, 4, 5);
    online(2, ...all);
    play(1, ...all);
    is('2:1 next', `season 1 again with the finale it missed the first time, ${how}`);

    third();
    play(1, 1, 2);
    report(1, 3, 300);
    mark(1, [3], true);
    is('1:4 next', `season 1 again, one episode cut short by marking it, ${how}`);

    start();
    mark(1, all, true);
    mark(2, all, true);
    play(1, 1);
    is('1:2 next', `a series that was only marked, from the start, ${how}`);
    play(1, 2, 3, 4, 5, 6);
    is('2:1 next', `then the rest of season 1, ${how}`);
  }

  // Marks leave a removed show alone, whichever episode they're on.
  for (const mine of [[2], all]) for (const completed of [true, false]) {
    start();
    report(1, 1, 900, { stopped: true });
    report(1, 2, 900, { stopped: true });
    report(1, 2, 900, { hidden: true });
    mark(1, mine, completed);
    is(undefined, `removed, then marked as ${completed ? 'played' : 'unplayed'}`);
    online(1, 3);
    is('1:4 next', 'and back once something plays');
  }
  start();
  mark(1, [1], true);
  report(1, 1, 0, { completed: true, hidden: true });
  mark(1, [2], true);
  is(undefined, 'a removed show that was only ever marked');

  start(97);
  report(1, 2, 900);
  clock = now - 86400000;
  mark(1, [2], true);
  is(undefined, 'the episode someone left 97 days ago marked as played');

  // Removing a suggestion is no viewing.
  start();
  online(1, 1, 2, 3, 4, 5, 6);
  mark(2, all, true);
  const viewings = progress.history(c, 500).length;
  report(1, 6, length, { completed: true, hidden: true });
  assert.equal(progress.history(c, 500).length, viewings);
  assert.equal(progress.list(c, { mediaKeys: [`episode:${show}:1:6`], limit: 1 }).records[0]!.rewatch, false);

  // One file with episodes 1 and 2, which a second viewing doesn't offer again.
  start();
  for (const time of ['once', 'twice']) {
    report(1, 1, 20, { throughEpisode: 2 });
    report(1, 1, length - 5, { throughEpisode: 2 });
    report(1, 1, length, { completed: true, throughEpisode: 2, watchedAt: clock += 5000 });
    is('1:3 next', `a combined file watched ${time}`);
  }

  // Leaving in the credits finishes an episode, also when only that report arrives.
  start();
  for (const season of [1, 2]) mark(season, all, true);
  report(1, 1, length - 60, { stopped: true });
  is('1:2 next', 'a marked series from the start, left in the credits without a connection');

  // Going back to the opening doesn't end a rewatch.
  report(1, 2, 20);
  report(1, 2, 3);
  online(1, 2);
  is('1:3 next', 'the next one, started over');

  // Marked, then played before the device connected. Only the viewing arrives.
  start();
  mark(1, [2, 3, 4, 5, 6], true);
  report(1, 1, length, { completed: true, stopped: true, rewatch: true });
  is('1:2 next', 'season 1 marked, then started over without a connection');
  mark(1, [1], false);
  online(1, 1);
  is('2:1 next', 'and watched from scratch');

  // Marking an episode as unplayed partway through a rewatch ends it.
  start();
  mark(1, all, true);
  report(1, 1, 900, { stopped: true });
  mark(1, [1], false);
  online(1, 1);
  is('2:1 next', 'season 1 marked, then its first episode watched from scratch');

  start();
  mark(1, all, true);
  mark(1, all, false);
  mark(2, all, true);
  online(1, ...all);
  is('3:1 next', 'season 1 marked by mistake before it was watched');

  third();
  const earlier = clock - 100 * minute;
  report(3, 5, 900);
  report(1, 2, length, { completed: true, watchedAt: earlier });
  is('3:5 resume', 'an older viewing that syncs late');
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

test('a removed show returns when its next episode is marked as unplayed', async t => {
  let clock = now;
  const { db, ctx, app } = await testApp(t, { now: () => clock });
  const { connectionId: c, headers } = signIn(ctx);
  db.run(`INSERT INTO titles(id,tmdb_id,media_type,title) VALUES(1,900,'tv','Show')`);
  for (const season of [1, 2, 3]) {
    db.run('INSERT INTO seasons(id,title_id,season_number,episode_count,episodes_at) VALUES(:season,1,:season,2,1)', { season });
    for (const n of [1, 2]) db.run(`INSERT INTO episodes(title_id,season_id,season_number,episode_number,air_date) VALUES(1,:season,:season,:n,'2020-01-01')`, { season, n });
  }
  const send = async (key: string, positionSeconds: number, rest: object = {}) => {
    clock += 60000;
    const payload = { updates: [{ mediaKey: 'episode:900:' + key, positionSeconds, durationSeconds: 2700, watchedAt: clock, hidden: false, ...rest }] };
    assert.equal((await app.inject({ method: 'POST', url: '/v1/progress', headers, payload })).statusCode, 200);
  };
  const upNext = () => shelves(db, c, db.all<Row>('SELECT * FROM titles'), clock, [], 'default', { plays: new Set(), ultra: new Set() })
    .collections.find(s => s.name === 'Continue Watching')?.targets?.map(target => target.playKey.slice(12));

  await send('1:2', 2700, { completed: true });
  for (const key of ['2:1', '2:2']) await send(key, 0, { completed: true });
  assert.deepEqual(upNext(), ['3:1']);
  await send('1:2', 2700, { completed: true, hidden: true });
  assert.deepEqual(upNext() ?? [], []);
  for (const key of ['1:1', '3:2']) await send(key, 0, { completed: false });
  assert.deepEqual(upNext() ?? [], [], 'another episode');
  await send('3:1', 0, { completed: false });
  assert.deepEqual(upNext(), ['3:1'], 'the next one');
});
