// Rebuilds src/films.ts from Wikidata: node extension_examples/archive-org/update-films.ts
import { writeFileSync } from 'node:fs';
import { isEdited } from './src/text.ts';

/** Films up to this year are listed ahead of time. Each year becomes available on January 1. */
const LAST_YEAR = new Date().getUTCFullYear() - 96 + 5;

// Reasons that exist only in United States copyright law: not renewed, no notice, a faulty
// notice, no notice or registration, and work of the federal government. A bare “public
// domain” is not enough, because it can be true in Indonesia or France alone.
const REASONS = ['Q29941035', 'Q47012574', 'Q61062601', 'Q112166410', 'Q60671452'].map(id => 'wd:' + id).join(' ');

type Row = Record<string, { value: string } | undefined>;
async function query(where: string, having: string): Promise<Row[]> {
  const sparql = `SELECT ?t (MIN(YEAR(?d)) AS ?y) (SAMPLE(?l) AS ?name) (GROUP_CONCAT(DISTINCT ?ia; separator="|") AS ?ids) WHERE {
    ?f wdt:P4947 ?t ; wdt:P577 ?d . ${where}
    OPTIONAL { ?f rdfs:label ?l FILTER(LANG(?l) = "en") }
  } GROUP BY ?t HAVING(${having})`;
  const response = await fetch('https://query.wikidata.org/sparql?query=' + encodeURIComponent(sparql),
    { headers: { accept: 'application/sparql-results+json', 'user-agent': 'film-list-builder/1.0' }, signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw Error(`Wikidata answered with HTTP ${response.status}`);
  return (await response.json() as { results: { bindings: Row[] } }).results.bindings;
}

const [old, reasoned, referenced] = await Promise.all([
  query('?f wdt:P724 ?ia .', `MIN(YEAR(?d)) <= ${LAST_YEAR}`),
  query(`?f p:P6216 ?s . ?s ps:P6216 wd:Q19652 ; pq:P459 ?reason . VALUES ?reason { ${REASONS} } OPTIONAL { ?f wdt:P724 ?ia }`, 'MIN(YEAR(?d)) > 1930'),
  // Without a reason, believe it only for an American film when the claim has a source and
  // someone linked a copy on archive.org. Claims without a source include Disney cartoons
  // that are still protected. Copyrights from 1978 on didn't need a renewal.
  query(`?f wdt:P724 ?ia ; wdt:P495 wd:Q30 ; p:P6216 ?s . ?s ps:P6216 wd:Q19652 ; prov:wasDerivedFrom ?source .
    FILTER NOT EXISTS { ?s pq:P459 ?reason } FILTER NOT EXISTS { ?s pq:P1001 ?country }`, 'MIN(YEAR(?d)) > 1930 && MIN(YEAR(?d)) < 1978'),
]);
// Wikidata can answer with part of a long result, so a short list means a failed query.
if (old.length < 2000 || reasoned.length < 80 || referenced.length < 80)
  throw Error(`Only ${old.length}, ${reasoned.length} and ${referenced.length} films. Nothing was written.`);
const later = [...reasoned, ...referenced];

const films = new Map<number, [number, number, string, string[]]>();
for (const { t, y, name, ids } of [...old, ...later]) {
  const tmdb = Number(t?.value), year = Number(y?.value);
  const usable = (ids?.value ?? '').split('|').filter(id => /^[A-Za-z0-9._-]{1,128}$/.test(id) && !isEdited(id)).sort();
  if (Number.isSafeInteger(tmdb) && usable.length) films.set(tmdb, [tmdb, year, name?.value ?? '', usable]);
}
const listed = [...new Set(later.map(row => Number(row.t?.value)))].filter(Number.isSafeInteger).sort((a, b) => a - b);
const rows = [...films.values()].sort((a, b) => a[0] - b[0]).map(row => JSON.stringify(row) + ',').join('\n');
writeFileSync(new URL('src/films.ts', import.meta.url), `// Made by update-films.ts from Wikidata, whose data is CC0. Don't edit by hand.

/** TMDB ID, year of first release, English title and archive.org IDs. Being listed here says nothing about copyright. */
export const films: [tmdb: number, year: number, title: string, ids: string[]][] = [
${rows}
];

/** TMDB IDs of later films in the public domain in the United States, going by Wikidata. */
export const publicDomain: number[] = ${JSON.stringify(listed)};
`);
console.log(`${films.size} films with archive.org IDs, ${listed.length} public domain films from after 1930`);
