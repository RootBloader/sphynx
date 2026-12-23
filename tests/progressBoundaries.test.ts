import assert from 'node:assert/strict';
import { test } from 'node:test';
import { finishWindowSeconds, ProgressService } from '../src/services/progress/progressService.ts';
import { memoryDb } from './helpers.ts';

test('a lost player finishes only after its last near-end checkpoint expires, even across restart', t => {
  const db = memoryDb();
  t.after(() => db.close());
  db.exec("INSERT INTO connections(id,created_at,updated_at) VALUES('a',1,1)");
  let now = 1000;
  const first = new ProgressService(db, () => now);
  const mediaKey = 'episode:42:1:3';
  const report = (positionSeconds: number) => first.apply('a', {
    mediaKey, durationSeconds: 1320, watchedAt: now, positionSeconds, completed: false, finishWindowSeconds: 120,
  }, 'viewer').record;
  report(1199.9);
  assert.equal(first.nextIdleDelay(), undefined);
  now++;
  report(1200);
  assert.equal(first.nextIdleDelay(), 35_000);
  now += 10_000;
  const last = report(1210);
  now += 15_000;
  first.keepAlive('a', 'viewer', mediaKey, last.watchedAt - 1);
  assert.equal(first.nextIdleDelay(), 20_000);
  first.keepAlive('a', 'viewer', mediaKey, last.watchedAt);
  assert.equal(first.nextIdleDelay(), 35_000);
  assert.equal(first.list('a', { since: last.updatedAt, limit: 10 }, 'viewer').records.length, 0);
  const restarted = new ProgressService(db, () => now);
  now += 34_999;
  assert.equal(restarted.finishIdle().length, 0);
  now++;
  assert.equal(restarted.finishIdle().length, 1);
  assert.equal(restarted.finishIdle().length, 0);
  const page = restarted.list('a', { since: last.updatedAt, limit: 10 }, 'viewer');
  assert.equal(page.records[0]?.completed, true);
  assert.equal(page.records[0]?.watchedAt, last.watchedAt);
  assert.equal(restarted.history('a', 10, 'viewer').length, 1);
  assert.equal(restarted.history('a', 10).length, 0);
  assert.equal(restarted.apply('a', { ...last, completed: false }, 'viewer').applied, false);
  assert.equal(restarted.apply('a', { ...last, watchedAt: now, positionSeconds: 0 }, 'viewer').record.completed, false);

  // A device clock five minutes ahead keeps sending its own timestamp, not the clamped one.
  const ahead = now + 300_000;
  const fast = (hidden?: boolean) => restarted.apply('a', {
    mediaKey: 'movie:7', durationSeconds: 7200, watchedAt: ahead, positionSeconds: 7100, hidden, finishWindowSeconds: 576 }, 'viewer');
  const clamped = fast().record;
  assert.equal(clamped.watchedAt, clamped.updatedAt + 120_000);
  // Its batch applies in order, so hiding at the same position isn't a lost tie.
  assert.equal(fast(true).applied, true);
  assert.equal(fast(false).record.watchedAt, clamped.watchedAt + 2);
  for (let beat = 0; beat < 3; beat++) {
    now += 15_000;
    restarted.keepAlive('a', 'viewer', 'movie:7', ahead);
    assert.equal(restarted.finishIdle().length, 0);
  }
  assert.equal(restarted.nextIdleDelay(), 35_000);
});

test('duplicate finish reports and offline retries create one history entry per viewing', (t) => {
  const db = memoryDb();
  t.after(() => db.close());
  db.exec("INSERT INTO connections(id,created_at,updated_at) VALUES('a',1,1)");
  let now = 10_000;
  const progress = new ProgressService(db, () => now);
  const report = (positionSeconds: number, watchedAt: number, completed: boolean) =>
    progress.apply('a', { mediaKey: 'movie:1', positionSeconds, durationSeconds: 7200, watchedAt, completed });

  // The client explicitly preserves long movies with over ten seconds left.
  assert.equal(report(7189, 1, false).record.completed, false);
  report(7190, 2, true);
  report(7200, 3, true);
  assert.equal(report(7200, 3, true).applied, false);
  assert.equal(report(600, 1, false).applied, false);
  assert.equal(progress.history('a', 10).length, 1);
  const reset = report(3, 4, false);
  assert.equal(reset.record.completed, false);
  report(7200, 125_000, true);
  assert.deepEqual(progress.history('a', 10).map((entry) => entry.watchedAt), [125_000, 2]);

  // Two devices play one film at different positions. The row follows whichever reported
  // last, every change moves the sync cursor, and the device that watches last settles it.
  now = 1_000_000;
  const play = (positionSeconds: number, watchedAt: number, extra: { stopped?: boolean; completed?: boolean } = {}) =>
    progress.apply('a', { mediaKey: 'movie:2', positionSeconds, durationSeconds: 7200, watchedAt, ...extra });
  let cursor = progress.cursor('a', 'default');
  for (let beat = 0; beat < 3; beat++) {
    const tv = play(3000 + beat * 10, now + beat * 10_000).record;
    const phone = play(600 + beat * 10, now + 5000 + beat * 10_000).record;
    assert.deepEqual([tv.positionSeconds, phone.positionSeconds], [3000 + beat * 10, 600 + beat * 10]);
    assert.ok(tv.updatedAt > cursor && phone.updatedAt > tv.updatedAt);
    cursor = phone.updatedAt;
  }
  // The television pauses and stays open while the phone watches on and stops.
  const paused = play(3025, now + 26_000).record.watchedAt;
  assert.equal(play(650, now + 40_000, { stopped: true }).record.completed, false);
  // Closing the paused player later reports where it already was, under the time it got
  // there. Alone that would be accepted. Here the phone's position stands.
  const closed = play(3025, paused + 1, { stopped: true });
  assert.equal(closed.applied, false);
  assert.equal(closed.record.positionSeconds, 650);
  assert.equal(progress.cursor('a', 'default'), closed.record.updatedAt);
  // Watching on from there is new viewing and wins.
  assert.equal(play(3040, now + 60_000, { stopped: true }).record.positionSeconds, 3040);

  // One device reaches the end while the other is partway through. The film is finished
  // once, then follows the device still playing.
  play(7195, now + 70_000);
  assert.equal(play(660, now + 71_000).record.completed, false);
  assert.equal(play(7200, now + 75_000, { completed: true }).record.completed, true);
  const after = play(670, now + 76_000).record;
  assert.deepEqual([after.completed, after.positionSeconds], [false, 670]);
  assert.equal(progress.history('a', 10).filter(entry => entry.mediaKey === 'movie:2').length, 1);
});

test('how close to the end a stop finishes a video follows its length, and silence counts only where the device keeps watch', t => {
  const db = memoryDb();
  t.after(() => db.close());
  db.exec("INSERT INTO connections(id,created_at,updated_at) VALUES('a',1,1)");
  let now = 1_000_000;
  const progress = new ProgressService(db, () => now);
  const hour = 3600;
  const film = (id: number) => `movie:${id}`, episode = (id: number) => `episode:${id}:1:1`;

  // Films get the last 8%, anything else the last 5%. Never under two minutes or over ten.
  assert.deepEqual(
    [[film(1), 2 * hour], [film(1), 3 * hour], [film(1), 20 * 60], [episode(1), hour], [episode(1), 22 * 60],
      [episode(1), 4 * hour], ['file:' + 'a'.repeat(40) + ':7', hour]].map(([key, length]) => finishWindowSeconds(key as string, length as number)),
    [576, 600, 120, 180, 120, 600, 180]);

  let id = 0;
  const report = (mediaKey: string, durationSeconds: number, left: number, extra: { stopped?: boolean; finishWindowSeconds?: number } = {}) => {
    now += 1000;
    return progress.apply('a', { mediaKey, durationSeconds, positionSeconds: durationSeconds - left, watchedAt: now, ...extra }).record;
  };
  const stopped = (mediaKey: string, durationSeconds: number, left: number) => report(mediaKey, durationSeconds, left, { stopped: true }).completed;
  // A two-hour film is finished from 9 minutes 36 seconds before its end, an hour-long episode from 3 minutes.
  assert.deepEqual([577, 576].map(left => stopped(film(++id), 2 * hour, left)), [false, true]);
  assert.deepEqual([181, 180].map(left => stopped(episode(++id), hour, left)), [false, true]);
  assert.deepEqual([121, 120].map(left => stopped(episode(++id), 22 * 60, left)), [false, true]);
  // Two minutes or less is too short to have an ending to leave early.
  assert.equal(stopped(film(++id), 120, 60), false);
  // Playing or pausing there finishes nothing. Only leaving does.
  assert.equal(report(film(++id), 2 * hour, 300).completed, false);

  // An app that doesn't say it keeps a paused player alive is never taken for lost.
  const quiet = film(++id);
  report(quiet, 2 * hour, 60);
  assert.equal(progress.nextIdleDelay(), undefined);
  // Closing it there is still a stop.
  assert.equal(stopped(quiet, 2 * hour, 299), true);

  // An app that keeps watch over the whole window is finished by silence anywhere inside it.
  const current = film(++id);
  report(current, 2 * hour, 577, { finishWindowSeconds: 576 });
  assert.equal(progress.nextIdleDelay(), undefined);
  report(current, 2 * hour, 576, { finishWindowSeconds: 576 });
  assert.equal(progress.nextIdleDelay(), 35_000);
  report(current, 2 * hour, 577, { finishWindowSeconds: 576 });
  assert.equal(progress.nextIdleDelay(), undefined, 'seeking back out clears the deadline');
  const last = report(current, 2 * hour, 300, { finishWindowSeconds: 576 });
  assert.equal(progress.nextIdleDelay(), 35_000);
  now += 20_000;
  progress.keepAlive('a', 'default', current, last.watchedAt);
  now += 34_999;
  assert.equal(progress.finishIdle().length, 0, 'a paused player that keeps answering is still there');
  now++;
  assert.deepEqual(progress.finishIdle().map(row => row.media_key), [current]);
  assert.equal(progress.list('a', { mediaKeys: [current], limit: 1 }).records[0]?.completed, true);
  // Claiming more than the rule allows adds nothing.
  report(episode(++id), hour, 300, { finishWindowSeconds: 5000 });
  assert.equal(progress.nextIdleDelay(), undefined);
});
