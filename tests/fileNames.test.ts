import { test } from 'node:test';
import assert from 'node:assert/strict';
import { packLayout, placeEpisodes, reorderedSeasons, titledAs, type EpisodeName } from '../src/catalog/episodePlacement.ts';
import { absoluteLabel, broadcastLengths, coordinates, episodeOrder, episodeTitles, listedNumber, matchesEpisode, placeholderNumbers, plainNumber, verifiedLengths } from '../src/catalog/episodeOrder.ts';
import { alternateSearch } from '../src/discovery/identity.ts';
import { numberedReleases } from '../src/discovery/match.ts';
import { pickReleases } from '../src/discovery/labels.ts';
import { libraryHint } from '../src/catalog/libraryMetadata.ts';
import { titleVariants } from '../src/catalog/titleVariants.ts';
import { episodeMarker, isPackLabel, isSupplement, nonVideoName } from '../src/media/fileInfo.ts';
import type { Season } from '../src/contracts.ts';

// Naming styles seen in real files.
test('episode numbers are read the way files write them, and packs never pass as one episode', () => {
  const read = (name: string) => { const m = episodeMarker(name); return m && [name.slice(0, m.index).trim(), m.season, m.episodes.join()]; };
  for (const [name, title, season, episodes] of [
    ['[SampleSubs] Tower of Glass S2 - 20 (1080p) [1234ABCD].mkv', '[SampleSubs] Tower of Glass', 2, '20'],
    ['[GROUP] Dr. Acorn S02 - 08.mkv', '[GROUP] Dr. Acorn', 2, '8'],
    ['[Sample-Subs] Marble 2nd Season - 01 [1080p][Multiple Subtitle].mkv', '[Sample-Subs] Marble', 2, '1'],
    ['[Group Name] Lantern Keeper (Season 2) - 06 [1080p].mkv', '[Group Name] Lantern Keeper', 2, '6'],
    ['March on Harbor S4 - 05 (64) - Declaration of Tea [1080p].mp4', 'March on Harbor', 4, '5'],
    ['Dark Hills - Temporada 1 [HDTV][Cap 101][Castellano].avi', 'Dark Hills -', 1, '1'],
    ['The Bakers [4k 2160p][Cap 401]', 'The Bakers', 4, '1'],
    ['El Molino - Temporada 1 [HDTV 720p][Cap 101_103].mkv', 'El Molino -', 1, '1,2,3'],
    ['Village Restoration Series 7 10of13 Basket Weave 720p.mp4', 'Village Restoration', 7, '10'],
    ['Solo Gardening (2024) S01EP(05) [1080p].mkv', 'Solo Gardening (2024)', 1, '5'],
    ['Tokyo Bakery S02E01-02-03 WEB-DL 1080p', 'Tokyo Bakery', 2, '1,2,3'],
    ['The Paper Race S30E09-S30E10 720p', 'The Paper Race', 30, '9,10'],
    ['The Clinic S01E13-7-00 P M WEB-DL-2160p', 'The Clinic', 1, '13'],
    ['Pendulum S01E04 E4 The King', 'Pendulum', 1, '4'],
    ['Puzzlemaster S20E01 9x7 1080p', 'Puzzlemaster', 20, '1'],
    ['Roadside Garage S08E08 Daves 4x4 K20 Truck', 'Roadside Garage', 8, '8'],
  ] as const) assert.deepEqual(read(name), [title, season, episodes], name);
  for (const name of ['Taking Bread - Temporada 2 Completa [BluRay Rip][Cap 201_213]', 'HARBOR Season 1 - 7 Complete', 'Ancient Gardens - Season 01 - 11 - 720p', '[Group] Show S2 - 01~12 [1080p]',
    '[Group] Show 3rd Season - 01 ~ 25 [1080p]', 'Show S02 - 24 Hours in London.mkv', 'A Kettle (1998) (FLACx2 2.0x2).mkv'])
    assert.equal(episodeMarker(name), null, name);
  for (const name of ['Lumen S02E01 S02E06-10', 'LAB S02E18_LAB Night Shift S01E09', 'Show S01E05-03'])
    assert.deepEqual(episodeMarker(name)?.episodes, [], name);
  assert.ok(isPackLabel('Orchard (2019) S02EP(01-08)') && !isPackLabel('Beach Rescue S18E08'));
  assert.ok(!isSupplement('Copper Metal S02E09 Extra Large 720p.mkv') && isSupplement('Show S02E09 Extra 720p.mkv') && isSupplement('Nosferatu (1922) - 1080p EXTRA GRP'));
  assert.ok(!nonVideoName('Show.S01E01.1080p.WEB.H.264') && nonVideoName('Show.S01E01.264') && nonVideoName('Show.001'));
});

test('a number without a season is only read when nothing else explains it', () => {
  for (const [name, title, episode] of [
    ['[SampleSubs] Long Voyage - 1071 (1080p) [12A34BC5].mkv', 'Long Voyage', 1071],
    ['[Sample-Subs] Kaze Monogatari - 11 [480p][Multiple Subtitle][ABC4D3E2].mkv', 'Kaze Monogatari', 11],
    ['[SampleSubs] NEBULA - 05 (1080p) [1950E0AB].mkv', 'NEBULA', 5],
    ['Long.Voyage.E1130.VOSTFR.1080p.mkv', 'Long Voyage', 1130],
    // Some indexes replace every dot with a space.
    ['[SampleSubs] Long Voyage - 1072 (1080p) [12A34BC5] mkv', 'Long Voyage', 1072],
    ['Long Voyage - 1073 mp4', 'Long Voyage', 1073],
  ] as const) assert.deepEqual(absoluteLabel(name), { title, episode }, name);
  for (const name of ['Star Wars Episode 4 1977 1080p.mkv', 'Comet - 13 (1995).mkv', 'Show - 12.5.mkv', 'Show - 01-12 [1080p]',
    'Show E01-E08.mkv', 'Show Episode 5 Part 2.mkv', 'Show OVA - 02.mkv', 'Night Train - 2049.mkv',
    'Show - 12 5 mkv', 'Harbor (2003) BrRip 1080p Dual Audio - 1046 mkv'])
    assert.equal(absoluteLabel(name), undefined, name);
  const seasons = (...counts: number[]): Season[] => counts.map((episodeCount, i) => ({ number: i + 1, episodeCount } as Season));
  assert.equal(plainNumber(seasons(28), 1, 5, 1), 5);
  // TMDB keeps counting through some long shows and restarts most others.
  assert.equal(plainNumber(seasons(61, 16), 2, 62, 62), 62);
  assert.equal(plainNumber(seasons(25, 12), 2, 1, 1), undefined);
  assert.equal(plainNumber(seasons(25, 12), 1, 5, 1), undefined);
});

test('a name gives its title and year without release decoration, links or keys', () => {
  const hint = (name: string) => libraryHint(name, name);
  assert.deepEqual(hint('Am I Actually the Gardener? S01E12 1080p WEB.mkv'), { title: 'Am I Actually the Gardener?', year: undefined, season: 1, episode: 12 });
  assert.deepEqual(hint('Ferry Driver 2025 S03E03 1080p-group@Site.mkv'), { title: 'Ferry Driver', year: 2025, season: 3, episode: 3 });
  assert.deepEqual(hint('[ABC] Taki (2018) - 19 [1080p].mkv'), { title: 'Taki', year: 2018, season: -1, episode: 19 });
  assert.deepEqual(hint('Project Lantern,2024 1080p.mkv'), { title: 'Project Lantern', year: 2024 });
  assert.deepEqual(hint('Winter Garden 1984 - 2020 1080p.mkv'), { title: 'Winter Garden 1984', year: 2020 });
  for (const name of ['Garden Gnome Trilogy (2002-2007).mkv', 'Orchard (2019) S02EP(01-08) 1080p.mkv',
    'Movie 2020 1080p https://host/x.mkv', 'Movie 2020 file?token=secret.mkv']) assert.equal(hint(name), null, name);
  const variants = (title: string, series: boolean, year?: number) => titleVariants(title, series, year).map(v => v.country ? v.title + '@' + v.country : v.title);
  assert.deepEqual(variants('The Bureau US', true), ['The Bureau US', 'The Bureau@US']);
  assert.deepEqual(variants('The Rest of Us', true), ['The Rest of Us']);
  assert.deepEqual(variants('Comet EXTENDED', false, 1979), ['Comet EXTENDED', 'Comet']);
  assert.deepEqual(variants('The Final Cut', false, 2004), ['The Final Cut']);
  assert.deepEqual(variants('Harvest (Jane Doe', false, 1973), ['Harvest (Jane Doe', 'Harvest']);
  assert.ok(variants('Валентин Хранитель маяка Valentine', false, 2005).includes('Valentine'));
});

test('library and discovery labels reject links and credentials before they supply names or media hints', () => {
  const query = { connectionId: 'test', key: 'movie:1', priority: 'interactive', title: 'Sintel', year: 2010 } as const;
  const row = { releaseId: 'sintel001', name: 'Sintel 2010' };
  const unsafe = ['magnet:?xt=123', 'https://intranet', 'cloud://server', 'api_key=hidden', 'token=hidden', 'file?sig=hidden'];
  for (const label of unsafe) {
    const name = row.name + ' ' + label;
    assert.deepEqual(pickReleases([{ ...row, name }], query, 'finder'), []);
    assert.equal(libraryHint(name + '.mkv', name + '.mkv'), null);
    const result = pickReleases([{ ...row, labels: [label + ' 2160p\n1080p'] }], query, 'finder');
    assert.equal(result[0]?.name, 'Sintel 2010 1080p');
  }
});

const show = (...seasons: string[][]): EpisodeName[] => seasons.flatMap((names, s) => names.map((name, i) => ({ season: s + 1, number: i + 1, name })));
const numbered = (count: number) => Array.from({ length: count }, (_, i) => 'Episode ' + (i + 1));
const listed = (episodes: EpisodeName[]) => [...Map.groupBy(episodes, e => e.season)].map(([number, list]) => ({ number, episodeCount: list.length } as Season));
const claims = (...counts: number[]) => new Map(counts.map((n, i) => [i + 1, new Set(Array.from({ length: n }, (_, e) => e + 1))]));

test('an episode title outranks its number, but only when it is complete and unique', () => {
  const cartoon = show(['Carousel', 'Garden Gnome Picnic Party of Thunder', 'Kite Dayz', 'The Slow and the Marigold', "Dad's Birthday", "It's Almost Lunch!", 'Home'], ['Echo'], ['Echo']);
  const place = (name: string, number: number, numbers = [number]) => placeEpisodes(name, 1, numbers, cartoon)?.map(p => p.season + 'x' + p.number) ?? null;
  // One file, two stories, in the release's own order.
  assert.deepEqual(place('Show.S01E02.The.Slow.and.the.Marigold.-.Garden.Gnome.Picnic.Party.of.Thunder_.WEB-DL.mkv', 2), ['1x4', '1x2']);
  assert.deepEqual(place('Show.S01E07.It_s.Almost.Lunch_.WEB-DL.mkv', 7), ['1x6']);
  assert.deepEqual(place('Show.S01E03.Kite.Dayz.1080p.mkv', 3), ['1x3']);
  // Part of a title, a translation or no title leaves the number alone.
  assert.deepEqual(place('Show.S01E01.Home.Again.1080p.mkv', 1), ['1x1']);
  assert.deepEqual(place('Show.S01E01.Karussell.1080p.mkv', 1), ['1x1']);
  assert.deepEqual(place('Show.S01E01.PROPER.1080p.mkv', 1), ['1x1']);
  assert.equal(place('Show.S01E05.Echo.1080p.mkv', 5), null);
});

test('a title still places a file when release tags or small wording differences surround it', () => {
  const names: EpisodeName[] = ['Pilot', 'Harbor Lights', "Morris's Party", 'Milk Run', 'Night Ferry (1)', 'Night Ferry (2)', 'Low Tide / High Water', 'The Long Goodbye', 'The Keeper', 'The DVD']
    .map((name, i) => ({ season: 1, number: i + 1, name }));
  const place = (file: string, n: number) => placeEpisodes(`Show S01E${String(n).padStart(2, '0')} ${file}.mkv`, 1, [n], names)?.map(p => p.number) ?? null;
  // Release tags that could also be words of a title.
  for (const tags of ['[R]', '- SD DVD', '(1080-A12)', 'PL 1080p', 'BDRip1080p_rus', '- 1992 - 1080p', '[12A34BC5]'])
    assert.deepEqual(place('Harbor Lights ' + tags, 4), [2], tags);
  assert.deepEqual(place('003 - Harbor Lights', 3), [2]);
  // Possessives, articles and part numbers.
  assert.deepEqual(place("Morris' Party", 5), [3]);
  assert.deepEqual(place('The Milk Run', 5), [4]);
  assert.deepEqual(place('Night Ferry part 2', 9), [6]);
  assert.equal(place('Night Ferry', 9), null, 'either part');
  // Half of an entry is only that entry when the number agrees.
  assert.deepEqual(place('High Water', 7), [7]);
  assert.equal(place('High Water', 8), null);
  assert.deepEqual(place('The Long Goodbye Part 1', 8), [8]);
  assert.equal(place('The Long Goodbye Part 2', 9), null);
  // A title TMDB doesn't list proves nothing.
  assert.deepEqual(place('The One With Another Name', 1), [1]);
  assert.deepEqual(place('Harbor Lights - A Second Story', 2), [2]);
  assert.deepEqual(place('The Keeper - The DVD', 10), [10], 'the last word reads as a release tag');
  // Until the season is known, its titles can't be compared.
  assert.deepEqual(placeEpisodes('Show S02E03 The Milk Run.mkv', 2, [3], names), [{ season: 2, number: 3 }]);

  // One file listed under two names is still one contradiction.
  assert.deepEqual([...reorderedSeasons(['Show S01E04 Harbor Lights.mkv', 'Show (2019) S01E04 Harbor Lights.mkv'], names)], []);

  assert.ok(titledAs('Show S01E04 Harbor Lights.mkv', { season: 1, number: 2 }, names));
  assert.ok(!titledAs('Show S01E02 Harbor Lights.mkv', { season: 1, number: 2 }, names), 'numbered the same');
  assert.ok(!titledAs('Show S01E05 The Milk Run.mkv', { season: 1, number: 4 }, names), 'worded differently');
});

test('a pack that splits its seasons differently is translated only when every boundary proves it', () => {
  // The discs join TMDB's first two seasons.
  const tmdb = show(numbered(7), numbered(16), numbered(19), numbered(16), numbered(20));
  const layout = packLayout(claims(23, 19, 16, 20), listed(tmdb))!;
  assert.deepEqual([layout(1, 7), layout(1, 8), layout(2, 1), layout(4, 20)],
    [{ season: 1, number: 7 }, { season: 2, number: 1 }, { season: 3, number: 1 }, { season: 5, number: 20 }]);
  assert.equal(packLayout(claims(7, 16, 19), listed(tmdb)), undefined);
  // Overflowing without agreeing boundaries places nothing.
  assert.equal(packLayout(claims(22, 18, 17, 20), listed(tmdb))!(2, 1), null);
  // A finale counted as two episodes doesn't move the rest of the show.
  assert.deepEqual(packLayout(claims(7, 17, 19), listed(tmdb))!(3, 4), { season: 3, number: 4 });
  const names = show(['Alpha One', 'Bravo Two', 'Charlie Three', 'Delta Four']);
  const reordered = reorderedSeasons(['S01E01 Bravo Two.mkv', 'S01E02 Charlie Three.mkv', 'S01E03 Unknown Name.mkv'].map(n => 'Show ' + n), names);
  assert.deepEqual([...reordered], [1]);
  assert.equal(placeEpisodes('Show S01E03 Unknown Name.mkv', 1, [3], names, packLayout(claims(3), listed(names), reordered)), null);
});

test('a number inside an episode title is not a second episode number', () => {
  const query = { key: 'episode:9001:1:39' as const, seasonLengths: [24, 23, 12], episodeTitles: new Map([['ripples 2', [39]], ['ripples', [38]]]) };
  assert.ok(matchesEpisode(query, 'Juniper Kitchen - S02E15 - Ripples (2) - 2160p.mkv'));
  assert.ok(matchesEpisode(query, '[SampleSubs] Juniper Kitchen S2 - 15 (1080p).mkv'));
  assert.ok(!matchesEpisode(query, 'Juniper Kitchen - S02E15 - Ripples (3) - 2160p.mkv'));
  assert.ok(!matchesEpisode(query, 'Juniper Kitchen - S02E15 (14) - 2160p.mkv'));
});

test('audio channels are not a half episode', () => {
  const query = { key: 'episode:9001:1:39' as const, seasonLengths: [24, 23, 12] };
  for (const tags of ['1080p WEB-DL DDP5.1 H.264', '1080p WEB-DL AAC2.0 H.264', '1080p.DUAL.DDP2.0.x265', 'DTS-HD.MA.5.1', 'EAC3.2.0', 'TrueHD.7.1.4', 'Opus 2.0', 'DD+5.1'])
    assert.ok(matchesEpisode(query, `Juniper Kitchen S02E15 ${tags}.mkv`), tags);
  for (const name of ['S02E15.5 1080p DDP5.1', 'S02E15 v1.5 1080p', 'S02E15 Reboot 2.0 1080p', 'S02E15 OVA AAC2.0'])
    assert.ok(!matchesEpisode(query, `Juniper Kitchen ${name}.mkv`), name);
});

test("words from an episode's own title are not a second claim", () => {
  const titles = episodeTitles([{ number: 38, name: 'The Long Night - A Lost Key' }, { number: 39, name: 'Farewell Special - Shine!' }]);
  const query = { key: 'episode:9001:1:39' as const, seasonLengths: [24, 23, 12], episodeTitles: titles };
  for (const title of ['Goodbye Special! Shine', 'The Part-Time Job'])
    assert.ok(matchesEpisode(query, `Juniper Kitchen - 2x15 - ${title}.mkv`), title);
  for (const title of ['Special 2', 'Harvest OVA', 'Harvest Part 2', 'The Long Night and a Lost Key'])
    assert.ok(!matchesEpisode(query, `Juniper Kitchen - 2x15 - ${title}.mkv`), title);
  assert.ok(!matchesEpisode({ ...query, episodeTitles: episodeTitles([{ number: 39, name: 'Farewell' }]) }, 'Juniper Kitchen - 2x15 - Goodbye Special.mkv'));
});

test('entries TMDB marks as duplicates do not shift the numbers of real files', () => {
  const day = (n: number) => `1981-10-${10 + n}`;
  const rows = ['Arrival', 'duplicate', 'Harvest', 'Duplicate ', 'The Ferry', 'Winter']
    .map((name, i) => ({ season: 1, number: i + 1, name, airDate: day(i < 4 ? i >> 1 : i) }));
  assert.deepEqual(placeholderNumbers(rows), [2, 4]);
  // An episode really called that has its own date.
  assert.deepEqual(placeholderNumbers(rows.map(r => ({ ...r, airDate: day(r.number) }))), []);
  assert.deepEqual([1, 2, 3, 4].map(n => listedNumber([2, 4], n)), [1, 3, 5, 6]);
  // Autoplay goes on to the next real episode.
  assert.deepEqual([...episodeOrder(rows, 1, []).values()], [{ episode: 3 }, { episode: 3 }, { episode: 5 }, { episode: 5 }, { episode: 6 }, {}]);
  const place = (name: string, n: number) => placeEpisodes(name, 1, [n], rows)?.map(p => p.number);
  assert.deepEqual([place('Lantern Town S01E04.mkv', 4), place('Lantern Town S01E02 Harvest.mkv', 2), place('Lantern Town S01E02 Winter.mkv', 2)], [[6], [3], [6]]);
  // A split keeps TMDB's own numbers, and files count without the duplicates in each season.
  const entry = (n: number, order: number) => ({ order, id: 100 + n, season_number: 1, episode_number: n });
  const split = (...parts: number[][]) => [{ id: 'a', type: 1, groups: parts.map((numbers, order) => ({ order, episodes: numbers.map(entry) })) }];
  const ids = rows.map(r => 100 + r.number);
  assert.deepEqual(verifiedLengths(ids, split([], [1, 2, 3, 4], [5, 6])), [4, 2]);
  assert.equal(verifiedLengths(ids, split([], [1, 3], [5, 6])), undefined);
  const query = { key: 'episode:91:1:6' as const, seasonLengths: broadcastLengths([4, 2], [2, 4]), placeholders: [2, 4] };
  assert.deepEqual([query.seasonLengths, coordinates(query)], [[2, 2], [[1, 4], [-1, 4], [2, 2], [2, 4]]]);
  assert.ok(matchesEpisode(query, 'Lantern Town S02E02.mkv') && !matchesEpisode(query, 'Lantern Town S01E06.mkv'));
});

test('a search says which film or show it means when the name alone does not', () => {
  assert.equal(alternateSearch('Harbor 2049', 2017, true, false), 'Harbor 2049 2017');
  assert.equal(alternateSearch('Harbor 2017', 2017, true, false), undefined);
  assert.equal(alternateSearch('Harbor', 2017, true, false), undefined);
  const rows = ['[SampleSubs] Long Voyage - 05 (1080p) mkv', 'Long Voyage (1999) - 05 [1080p].mkv', 'Long Voyage (2024) - 05 [1080p].mkv', 'Long Voyage Home - 05.mkv']
    .map((name, i) => ({ releaseId: String(i), name, authorized: true }));
  const found = (numbered: 'any' | 'year') => numberedReleases(rows, { connectionId: 'c', key: 'episode:9:1:5', title: 'Long Voyage', year: 1999, priority: 'background', numbered })
    .get('5')?.map(r => r.releaseId);
  assert.deepEqual([found('any'), found('year')], [['0', '1'], ['1']]);
});
