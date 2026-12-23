import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shelves } from '../src/catalog/shelves.ts';
import type { Row } from '../src/catalog/tmdb.ts';
import { signIn, testApp } from './helpers.ts';

const now = Date.UTC(2026, 11, 20);
const date = (days: number) => new Date(now - days * 86400000).toISOString().slice(0, 10);

const day = Math.floor(now / 86400000);
/** Undo the daily turn, to compare the mix itself. */
const mix = ({ day, keys }: { day: number; keys: string[] }) => {
  const start = keys.length ? keys.length - day % keys.length : 0;
  return [...keys.slice(start), ...keys.slice(0, start)];
};

test('Spotlight mixes trending, well-rated new and personal titles', async t => {
  const { db, ctx } = await testApp(t);
  const { connectionId } = signIn(ctx);
  const add = (id: number, values: Partial<Row>) => {
    const row = { release_date: '2001-01-01', backdrop_path: '/b.jpg', logo_path: '/l.png', genres_json: '[]',
      popularity: 1000 - id, vote_average: 5, vote_count: 500, trending_rank: null, ...values };
    db.run(`INSERT INTO titles(id,tmdb_id,media_type,title,release_date,backdrop_path,logo_path,genres_json,popularity,vote_average,vote_count,trending_rank)
      VALUES(:id,:id,:kind,:title,:release_date,:backdrop_path,:logo_path,:genres_json,:popularity,:vote_average,:vote_count,:trending_rank)`, {
      id, kind: id >= 900 ? 'tv' : 'movie', title: 'Title ' + id, release_date: row.release_date, backdrop_path: row.backdrop_path,
      logo_path: row.logo_path, genres_json: row.genres_json, popularity: row.popularity, vote_average: row.vote_average,
      vote_count: row.vote_count, trending_rank: row.trending_rank });
  };
  const watch = (key: string, position: number, completed = 0, hidden = 0, profile = 'default') =>
    db.run(`INSERT INTO playback_progress(connection_id,profile_id,media_key,position_seconds,completed,hidden,watched_at,updated_at)
      VALUES(:c,:profile,:key,:position,:completed,:hidden,:now,:now)`, { c: connectionId, profile, key, position, completed, hidden, now: now - 1000 });
  const build = (profile = 'default', at = now) => shelves(db, connectionId,
    db.all<Row>('SELECT * FROM titles ORDER BY popularity DESC,id'), at, [], profile);

  assert.deepEqual(build(), { collections: [], spotlight: { day, keys: [] } });
  for (let i = 0; i < 8; i++) {
    add(100 + i, { trending_rank: i });
    add(200 + i, { release_date: date(i + 1), vote_average: 8 });
    add(300 + i, { genres_json: '[18]' });
    add(400 + i, {});
  }
  add(210, { release_date: date(0), vote_average: 4 });                       // New, but poorly rated.
  add(211, { release_date: date(0), vote_average: 9, vote_count: 3 });        // Too few votes to tell.
  add(212, { release_date: date(0), vote_average: 9, backdrop_path: null });  // Nothing to show.
  add(500, { genres_json: '[18]' });
  add(900, { trending_rank: -1 });
  watch('movie:500', 100, 1);
  watch('movie:100', 600, 0, 1);      // Removed from Continue Watching.
  watch('episode:900:1:1', 1200, 1);
  watch('movie:101', 5);              // Opened by accident.

  const { spotlight, collections } = build();
  assert.deepEqual(mix(spotlight), [
    'movie:101', 'movie:200', 'movie:300', 'movie:102', 'movie:201', 'movie:301',
    'movie:103', 'movie:202', 'movie:302', 'movie:104', 'movie:203', 'movie:105',
  ]);
  assert.equal(collections.some(c => c.name === 'Spotlight'), false);

  // The next day starts one title further on.
  const next = build('default', now + 86400000).spotlight;
  assert.equal(next.day, day + 1);
  assert.deepEqual(next.keys, [...spotlight.keys.slice(1), spotlight.keys[0]]);

  // Another profile has its own history. Without any, the other sources share the space.
  assert.deepEqual(mix(build('other').spotlight), [
    'tv:900', 'movie:200', 'movie:100', 'movie:201', 'movie:101', 'movie:202',
    'movie:102', 'movie:203', 'movie:103', 'movie:104', 'movie:204', 'movie:105',
  ]);

  // Titles with a logo lead, and popular titles fill what is left.
  db.exec("UPDATE titles SET trending_rank=NULL; UPDATE titles SET release_date='2001-01-01'");
  db.exec("UPDATE titles SET logo_path=NULL WHERE id=300; DELETE FROM titles WHERE id BETWEEN 304 AND 499");
  const sparse = mix(build().spotlight);
  assert.deepEqual(sparse.slice(0, 5), ['movie:301', 'movie:302', 'movie:303', 'movie:300', 'movie:101']);
  assert.equal(sparse.length, 12);
  assert.equal(new Set(sparse).size, 12);
});

test('For you weighs taste with rating, popularity and release date', async t => {
  const { db, ctx } = await testApp(t);
  const { connectionId } = signIn(ctx);
  const add = (id: number, popularity: number, genres: number[], year: number, rating: number, votes = 1000) =>
    db.run(`INSERT INTO titles(id,tmdb_id,media_type,title,popularity,genres_json,release_date,vote_average,vote_count)
      VALUES(:id,:id,'movie','Title',:popularity,:genres,:released,:rating,:votes)`,
    { id, popularity, genres: JSON.stringify(genres), released: year + '-01-01', rating, votes });
  add(1, 50, [18], 2020, 7);
  add(2, 40, [18], 2024, 8.2);                          // Good, recent and to their taste.
  add(3, 90, [18], 1975, 4.5);                          // Popular, but old and badly rated.
  add(4, 30, [18], 2024, 10, 2);                        // Two votes don't make a masterpiece.
  add(5, 20, [18, 28, 35, 80, 99, 14], 2024, 8.2);      // Tagged with everything.
  add(6, 99, [27], 2026, 9);                            // Not their taste.
  add(7, 10, [18], 1960, 5);                            // Their taste, but old, unpopular and badly rated.
  db.run(`INSERT INTO playback_progress(connection_id,media_key,position_seconds,completed,watched_at,updated_at)
    VALUES(:c,'movie:1',100,1,:now,:now)`, { c: connectionId, now: now - 1000 });
  const { collections } = shelves(db, connectionId, db.all<Row>('SELECT * FROM titles ORDER BY popularity DESC,id'), now);
  assert.deepEqual(collections.find(c => c.name === 'For you')?.keys, ['movie:2', 'movie:4', 'movie:3', 'movie:7', 'movie:5']);
});
