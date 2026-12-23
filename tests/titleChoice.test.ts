import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeCloud, cloudItem } from './cloud.ts';
import { cloud, signIn, testApp } from './helpers.ts';
import { matchLibrary } from '../src/catalog/libraryMetadata.ts';

type Title = { id: number; name: string; year?: number; votes: number; seasons?: string[][]; original?: string; country?: string; also?: string[] };
const movies: Title[] = [
  { id: 1, name: 'Lighthouse', year: 1997, votes: 8279 }, { id: 2, name: 'Lighthouse', year: 1997, votes: 14 },
  { id: 3, name: 'Lanterns', year: 2001, votes: 900 }, { id: 4, name: 'Lanterns', year: 2001, votes: 400 },
  { id: 7, name: 'Grand Voyage the Movie: Beyond the Sea', year: 2011, votes: 300 },
  { id: 20, name: 'Heron', original: 'Drift', year: 2022, votes: 0 }, { id: 21, name: 'Drift', year: 2022, votes: 227 },
  { id: 22, name: 'The Basket', original: 'El Cesto', year: 2026, votes: 1 }, { id: 23, name: 'The Hamper', year: 2026, votes: 2100, also: ['El Cesto'] },
  { id: 24, name: 'The Postcard', year: 2009, votes: 7900, also: ["Lettera d'estate"] },
  { id: 25, name: "The Baker's Double", year: 2011, votes: 640 },
  { id: 26, name: 'Harmonique', year: 2023, votes: 4 }, { id: 27, name: 'Harmonic', year: 2023, votes: 900, also: ['Harmonique'] },
  { id: 30, name: 'Meadow', year: 2019, votes: 20 }, { id: 31, name: 'Meadow', year: 2019, votes: 0 },
  { id: 32, name: 'Surge', year: 2022, votes: 8 }, { id: 33, name: 'Surge!', year: 2022, votes: 0 },
  { id: 34, name: 'Pebble', year: 2020, votes: 3 }, { id: 35, name: 'Pebble', year: 2020, votes: 0 },
  { id: 5, name: 'How to Bake a Cake', year: 2026, votes: 80 }, { id: 6, name: 'Mr. Bright', year: 2016, votes: 1540 }, { id: 8, name: 'Mr. Bright', year: 2015, votes: 15 },
];
const episodes = (n: number) => Array.from({ length: n }, (_, i) => 'Episode ' + (i + 1));
const shows: Title[] = [
  { id: 10, name: 'Island Cops', votes: 169, seasons: [['Low Tide Five', 'Seagulls']] }, { id: 11, name: 'Island Cops', votes: 0, seasons: [episodes(2)] },
  { id: 12, name: 'Bureau', votes: 3000, seasons: [['Pilot', 'Filing Day'], episodes(3)], country: 'US' },
  { id: 13, name: 'Bureau', votes: 2500, seasons: [['Shortlist', 'Tea Break']], country: 'GB' },
  { id: 14, name: 'Grand Voyage', votes: 900, seasons: [episodes(12)] },
  { id: 16, name: 'Garden Wizard', votes: 50, seasons: [episodes(12)], also: ['Niwashi Mahou'] },
  { id: 19, name: 'Odd Picnic', votes: 1700, seasons: [episodes(26), episodes(48)], also: ['River Race: Odd Picnic', 'Fushigi na Ensoku'] },
  { id: 17, name: 'Harbor Nine', votes: 160, seasons: [['Nightwatch', 'Adrift', 'The Box']] },
  { id: 18, name: 'Harbor 9', votes: 2400, seasons: [episodes(3)], also: ['Harbor Nine'] },
  { id: 29, name: 'Radio Patrol', year: 1951, votes: 2, seasons: [['Kite High', 'Miracle Mud']] },
  { id: 15, name: 'Common', votes: 200, seasons: [episodes(3)] },
];

test('same-named titles are told apart by evidence, and files matched to the wrong episode are corrected', async t => {
  const fake = new FakeCloud(), account = fake.addAccount('fixture-pack-A', 1);
  const paths = {
    'Lighthouse.1997.2160p/Lighthouse.1997.2160p.mkv': 'movie:1',
    'Lanterns.2001.1080p/Lanterns.2001.1080p.mkv': null,
    'How.to.Bake.a.Cake.2026.720p.WEB-DL-GROUP/group-htbac.2026.720p.web.mkv': 'movie:5',
    'Mr.Bright.2015.LIMITED.1080p-STUDIO/std-mrbrightlimited.1080p.bluray.x264.mkv': 'movie:6',
    'Mr.Bright.2015.1080p-OTHER/something-else.1080p.mkv': null,
    'Island.Cops.S01E02.1080p/Island.Cops.S01E02.1080p.mkv': 'episode:10:1:2',
    'Bureau.S01E02.1080p/Bureau.S01E02.1080p.mkv': null,
    'Bureau.S01E02.Tea.Break/Bureau.S01E02.Tea.Break.1080p.mkv': 'episode:13:1:2',
    'Bureau.S02E01.1080p/Bureau.S02E01.1080p.mkv': 'episode:12:2:1',
    'Bureau.US.S01E01.1080p/Bureau.US.S01E01.1080p.mkv': 'episode:12:1:1',
    '[Subs] Grand Voyage - 07 (1080p)/[Subs] Grand Voyage - 07 (1080p) [1950E0AB].mkv': 'episode:14:1:7',
    '[Subs] Bureau - 01 (1080p)/[Subs] Bureau - 01 (1080p).mkv': null,
    'Grand Voyage Season 1-2 COMPLETE/Specials/Grand Voyage S00E01 - Beyond the Sea.1080p.mkv': 'movie:7',
    'Grand Voyage Season 1-2 COMPLETE/Specials/Grand Voyage S00E02 - Unknown Short Film.1080p.mkv': null,
    'Drift.2022.1080p/Drift.2022.1080p.mkv': 'movie:21',
    'El cesto (The Hamper) (2026) [2160p]/El cesto (The Hamper) (2026) [2160p].mkv': 'movie:23',
    "Lettera D'Estate - The Postcard (2009) 1080p/Lettera D'Estate - The Postcard (2009) 1080p.mkv": 'movie:24',
    'The Baker s Double 2011 1080p/The Baker s Double 2011 1080p.mkv': 'movie:25',
    'Harmonique 2023 1080p/Harmonique 2023 1080p.mkv': null,
    '[Subs] Niwashi Mahou - 06 (1080p)/[Subs] Niwashi Mahou - 06 (1080p).mkv': 'episode:16:1:6',
    'River.Race.Odd.Picnic.S01E01.1080p/River.Race.Odd.Picnic.S01E01.1080p.mkv': null,
    'Fushigi.na.Ensoku.S02E05.1080p/Fushigi.na.Ensoku.S02E05.1080p.mkv': 'episode:19:2:5',
    'Harbor.Nine.S01E03.1080p/Harbor.Nine.S01E03.1080p.mkv': null,
    'Harbor.Nine.S01E02.Adrift.1080p/Harbor.Nine.S01E02.Adrift.1080p.mkv': 'episode:17:1:2',
    'Meadow (2019) 1080p/Meadow (2019) 1080p.mkv': 'movie:30',
    'Surge (2022) 1080p/Surge (2022) 1080p.mkv': 'movie:32',
    'Pebble (2020) 1080p/Pebble (2020) 1080p.mkv': null,
    'Radio Patrol (1950) S01E02/Radio Patrol (1950) S01E02 Miracle Mud 480p.mkv': 'episode:29:1:2',
    'Radio Patrol (1950) S01E01/Radio Patrol (1950) S01E01 480p.mkv': null,
    'Radio Patrol (1948) S01E02/Radio Patrol (1948) S01E02 Miracle Mud 480p.mkv': null,
    'Common.S01E03.1080p/Common.S01E03.1080p.mkv': 'episode:15:1:3',
    'Island.Cops.S01E01.Seagulls/Island.Cops.S01E01.Seagulls.1080p.mkv': 'episode:10:1:2',
  };
  Object.keys(paths).forEach((path, i) => account.items.push(cloudItem(i + 1, (i + 16).toString(16).repeat(20), [[0, path, 900000000]])));
  const media = (m: Title, tv: boolean) => ({ id: m.id, ...(tv ? { name: m.name, original_name: m.original, first_air_date: (m.year ?? 2000) + '-01-01', origin_country: m.country ? [m.country] : [],
    seasons: m.seasons!.map((s, i) => ({ season_number: i + 1, episode_count: s.length })) } : { title: m.name, original_title: m.original, release_date: m.year + '-06-01' }), vote_count: m.votes });
  const { ctx, db } = await testApp(t, { fake, env: { TMDB_READ_TOKEN: 'fixture' }, integrations: cloud('fixture-pack-A'), tmdbFetch: async url => {
    const { pathname, searchParams: q } = new URL(url.toString());
    const [, season] = /\/season\/(\d+)$/.exec(pathname) ?? [], [, id] = /\/tv\/(\d+)/.exec(pathname) ?? [];
    const series = shows.find(s => s.id === Number(id)), film = movies.find(m => pathname.endsWith('/movie/' + m.id));
    if (q.get('append_to_response')?.includes('translations')) return Response.json({
      translations: { translations: ((film ?? series)?.also ?? []).map(title => ({ data: film ? { title } : { name: title } })) } });
    if (season) return Response.json({ episodes: series!.seasons![Number(season) - 1]!.map((name, i) => ({ episode_number: i + 1, name, air_date: '2001-01-01' })) });
    if (series) return Response.json(media(series, true));
    const tv = pathname.endsWith('/tv'), year = Number(q.get('year'));
    const wanted = (name: string) => name.replace(/\W/g, '').toLowerCase() === q.get('query')!.replace(/\W/g, '').toLowerCase();
    // TMDB also finds Mr. Bright by the year of its premiere.
    const hits = (tv ? shows : movies).filter(m => [m.name, m.original ?? '', ...m.also ?? []].some(wanted) && (tv || !year || m.year === year || m.id === 6 && year === 2015));
    return Response.json({ results: hits.map(m => media(m, tv)), total_pages: q.get('query') === 'Common' ? 9 : 1 });
  } });
  await ctx.services.library.sync(signIn(ctx).connectionId, 'interactive');
  const run = async () => {
    for (;;) {
      const { matched, unmatched, failed } = await matchLibrary(ctx, Date.now, new AbortController().signal);
      assert.equal(failed, 0);
      if (!matched && !unmatched) return;
    }
  };
  const keys = () => Object.fromEntries(db.all<{ path: string; key: string | null }>(
    'SELECT f.path,m.play_key key FROM library_files f LEFT JOIN library_metadata m ON m.file_id=f.id').map(r => [r.path, r.key]));
  await run();
  assert.deepEqual(keys(), paths);
  // A file matched to the wrong episode is corrected when the parser changes.
  db.run("UPDATE library_metadata SET play_key='episode:10:1:1' WHERE file_id=(SELECT id FROM library_files WHERE path LIKE '%Seagulls%')");
  db.run('UPDATE parser_state SET revision=3');
  await run();
  assert.deepEqual(keys(), paths);
});
