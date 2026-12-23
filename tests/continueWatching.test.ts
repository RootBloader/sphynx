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
