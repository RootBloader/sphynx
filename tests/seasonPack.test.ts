import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeCloud, cloudItem } from './cloud.ts';
import { cloud, signIn, testApp } from './helpers.ts';
import { matchLibrary } from '../src/catalog/libraryMetadata.ts';
import { CatalogService } from '../src/catalog/catalog.ts';

test('verified season pack maps real files only and exposes combined files at their first episode, with specials by name', async (t) => {
  const fake = new FakeCloud();
  const account = fake.addAccount('fixture-pack-A', 1);
  const folder = 'Open.Show.2024.S01/';
  account.items.push(
    cloudItem(1, 'a'.repeat(40), [
      [0, folder + 'Open.Show.2024.S01E03-E04.mkv', 700000000],
      [1, folder + 'Open Show (2024) - S01E01 - 24 Hours.mkv', 500000000],
      [2, folder + 'S01E06.mkv', 500000000],
      [3, folder + 'Open.Show.2024.S01E07E09.mkv', 700000000],
      [4, folder + 'Open.Show.2024.S01E09-E11.mkv', 700000000],
      [5, folder + 'Open.Show.2024.S01E01.sample.mkv', 1000000],
      [6, folder + 'Open.Show.2024.S01E02.mkv', 500000000],
      [7, folder + 'Different.Show.2024.S01E07.mkv', 500000000],
      [8, folder + 'Open.Show.2024.S01.Complete.mkv', 500000000],
      // Releases often number specials differently, so the name decides.
      [9, folder + 'Specials/Open.Show.2024.S00E09.The.Long.Night.mkv', 500000000],
      [10, folder + 'Season 1/Specials/Open.Show.2024.S00E02.Making.the.Show.mkv', 500000000],
      [11, folder + 'Open.Show.2024.S01E00.Harvest.Festival.mkv', 500000000],
      [12, folder + 'Open.Show.2024.S00E04.Unrelated.Interview.mkv', 500000000],
    ]),
  );
  const series = {
    id: 42,
    name: 'Open Show',
    first_air_date: '2024-01-01',
    seasons: [
      { season_number: 0, episode_count: 4 },
      { season_number: 1, episode_count: 7 },
    ],
  };
  let lookups = 0;
  const { ctx, db } = await testApp(t, {
    fake,
    env: { TMDB_READ_TOKEN: 'fixture' },
    integrations: cloud('fixture-pack-A'),
    tmdbFetch: async (url) => {
      lookups++;
      const path = new URL(url.toString()).pathname;
      if (path.endsWith('/season/0'))
        return Response.json({
          episodes: ['The Long Night', 'Making the Show', 'Harvest Festival', 'Reunion Concert'].map((name, i) => ({
            episode_number: i + 1,
            name,
          })),
        });
      if (path.endsWith('/season/1'))
        return Response.json({
          episodes: [1, 3, 4, 6, 7, 9, 11].map((n) => ({ episode_number: n, name: 'E' + n })),
        });
      if (path.endsWith('/tv/42')) return Response.json(series);
      return Response.json({ results: path.endsWith('/tv') ? [series] : [], total_pages: 1 });
    },
  });
  const { connectionId: c } = signIn(ctx);
  const sync = () => ctx.services.library.sync(c, 'interactive');
  await sync();
  const run = (days = 0) => matchLibrary(ctx, () => Date.now() + days * 86400000, new AbortController().signal);
  assert.equal((await run()).matched, 6);
  const keys = () =>
    db.all<{ play_key: string }>('SELECT play_key FROM mapped_files ORDER BY play_key').map((x) => x.play_key);
  assert.deepEqual(keys(), ['episode:42:0:1', 'episode:42:0:2', 'episode:42:0:3', 'episode:42:1:1', 'episode:42:1:3', 'episode:42:1:6']);
  assert.equal((await run()).matched, 0);
  // An identified file is left alone for good, until its name or contents change.
  lookups = 0;
  assert.deepEqual([(await run(60)).matched, lookups], [0, 0]);
  const [, first, sixth] = account.items[0]!.files!;
  Object.assign(sixth!, { path: folder + 'S01E11.mkv' });
  first!.size = 550000000;
  await sync();
  assert.deepEqual(keys().filter(k => k.includes(':1:')), ['episode:42:1:1', 'episode:42:1:3']);
  assert.equal((await run()).matched, 2);
  assert.deepEqual(keys().filter(k => k.includes(':1:')), ['episode:42:1:1', 'episode:42:1:11', 'episode:42:1:3']);
  const catalog = new CatalogService(ctx, ctx.discovery, Date.now);
  const choice = await catalog.sources(c, 'episode:42:1:3');
  assert.equal(choice.sources.length, 1);
  assert.equal(choice.sources[0]?.availability, 'ready');
  assert.deepEqual(choice.sources[0]?.episodes, [3, 4]);
  assert.equal((await catalog.sources(c, 'episode:42:1:4')).sources.length, 0);
  assert.equal((await catalog.sources(c, 'episode:42:1:9')).sources.length, 0);
  assert.ok(!fake.calls.includes('add'));
  account.items = [];
  await sync();
  assert.deepEqual(keys(), []);
});
