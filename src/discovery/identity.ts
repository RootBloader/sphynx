// Date-only releases often use the host's name. These are only valid with a
// verified air date and the corresponding TMDB series ID (Fallon has two shows).
const hosts = new Map([
  [1489, 'Jimmy Kimmel'], [59941, 'Jimmy Fallon'], [61818, 'Seth Meyers'],
  [63770, 'Stephen Colbert'],
]);

export function dailyTitle(series: {tmdb_id:number; title:string; genres_json:string|null}) {
  const host = hosts.get(series.tmdb_id);
  if (host && series.title.includes(host)) return host;
  const genres: number[] = JSON.parse(series.genres_json ?? '[]');
  if (Array.isArray(genres) && (genres.includes(10767) || genres.includes(10763))) return series.title;
}

// Never infer a date from a year, an episode number or a second date in a range.
export function datedLabel(name: string) {
  const dates = name.replaceAll('_',' ').matchAll(/\b(19\d\d|20\d\d)[ ._-](\d\d)[ ._-](\d\d)\b/g);
  const hit = dates.next().value;
  if (!hit || !dates.next().done || !hit.index) return;
  const date = hit.slice(1).join('-');
  if (!Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0,10) !== date) return;
  return { title: name.slice(0,hit.index), date };
}

export function normalize(s: string): string {
  return s.normalize('NFKD').toLowerCase().replace(/(\p{Script=Latin})\p{M}+/gu, '$1').normalize('NFC').replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').trim();
}

export function canonicalTitle(value: string): string {
  return normalize(value.replace(/[&＆]/g, ' and ').replace(/(\p{L})['’ʼ](?=\p{L})/gu, '$1'));
}

// Alternative titles can include franchise labels and taglines. Only keep
// corroborated spelling variants, expansions and regional names for this ID.
export function seriesAliases(title:string, countries:string[], alternatives:string[]) {
  const base = canonicalTitle(title);
  if (!base) return [];
  const aliases = new Set<string>();
  for (const name of alternatives) {
    if (typeof name !== 'string' || name.length > 150) continue;
    const alt = canonicalTitle(name);
    if (!alt || alt === base || alt.length < 3) continue;
    const suffix = alt.startsWith(base + ' ') ? alt.slice(base.length+1) : '';
    if (/^(?:[a-z]{2}|usa|u s|u k)$/.test(suffix)) {
      const code = suffix.replaceAll(' ','').replace(/^usa$/,'us').replace(/^uk$/,'gb');
      if (countries.includes(code.toUpperCase())) aliases.add(alt);
      continue;
    }
    if (alt.replaceAll(' ','') === base.replaceAll(' ','') ||
        (base === 'the ultimate fighter' && alt === 'tuf') ||
        alt === base.replace(/^i am /,'im ') ||
        (base === 'degrassi' && alt === 'degrassi the next generation') ||
        (base === 'thomas and friends' && alt === 'thomas the tank engine and friends'))
      aliases.add(alt);
  }
  return [...aliases].slice(0,24);
}

/** The title in its own language as releases spell it, unless it's the same or too short to tell two titles apart. */
export function originalName(title: string, original: string|null|undefined) {
  const name = canonicalTitle(original ?? '');
  return name.length < 3 || name === canonicalTitle(title) ? undefined : name;
}

/** Whether an index could read the end of a title, such as "Harbor 2049", as the wrong release year. */
export function endsInYear(title: string, year: number|null) {
  const number = /\b(?:19|20)\d\d$/.exec(title)?.[0];
  return !!number && !!year && Number(number) !== year;
}

// These are search terms only. Matching always uses the original title.
export function alternateSearch(title:string, year:number|null, movie:boolean, crowded:boolean) {
  if (movie && year && (crowded || endsInYear(title,year))) return title + ' ' + year;
  const shorter = title.replace(/\s+\d+\.\d+$/, '').split(/, /)[0]!;
  if (shorter !== title && shorter.length >= 5) return shorter;
  const plain = title.normalize('NFKD').replace(/(\p{Script=Latin})\p{M}+/gu,'$1')
    .normalize('NFC').replace(/['’ʼ]/g,'').replace(/[-.:]/g,' ').replace(/\s+/g,' ').trim();
  if (plain && plain !== title) return plain;
}

/** Title and name for a special, or undefined when its name is too vague to search for. */
export function specialSearch(q: {title:string; key:string; specials?:{episodes:{number:number;name:string}[]}}) {
  const name = q.specials?.episodes.find(e => e.number === Number(q.key.split(':')[3]))?.name.trim();
  if (!name || canonicalTitle(name).replace(/\b(?:episode|special|part|ova|\d+)\b/g,'').trim().length < 5) return;
  const full = canonicalTitle(name).startsWith(canonicalTitle(q.title) + ' ') ? name : q.title + ' ' + name;
  return full.replace(/['’ʼ]/g,'').replace(/[^\p{L}\p{N}\p{M}]+/gu,' ').trim();
}
