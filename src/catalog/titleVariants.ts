const edition = /[\s(\[-]+(?:(?:the )?(?:extended|unrated|uncut|uncensored|theatrical|remastered|imax|final|special|ultimate|collectors?|director'?s|anniversary)(?: (?:extended|unrated|uncut|theatrical|cut|edition|version|remastered))*|version (?:longue|integrale?|intégrale))[)\]]?$/i;
const site = /^(?:\s*(?:\[[^\]]*\]+|【[^】]*】))+[\s.]*(?=\S)/;
const countries: Record<string, string> = { US: 'US', USA: 'US', UK: 'GB', AU: 'AU', NZ: 'NZ', CA: 'CA' };

export interface TitleVariant {
  title: string;
  /** The show must come from here. */
  country?: string;
  /** The rest of the name, which should be another name of the same movie. */
  other?: string;
  /** The split itself is a guess, so `other` has to be. */
  guess?: boolean;
}

/**
 * Ways to read one title, most literal first. Each is only a search term and must still equal
 * a TMDB title exactly, so a wrong reading finds nothing.
 */
export function titleVariants(title: string, series: boolean, year?: number): TitleVariant[] {
  const found = new Map<string, TitleVariant>();
  const add = (text: string, country?: string, other?: string, guess?: boolean) => {
    const clean = text.replace(/[ː꞉∶：]/g, ':').replace(/^[\s\-–|/]+|[\s([\-–|/]+$/g, '').replace(/\s+/g, ' ');
    if (/[\p{L}\p{N}]/u.test(clean) && clean.length <= 150 && !found.has(clean + '|' + country)) found.set(clean + '|' + country, { title: clean, ...(country && { country }), ...(other && { other }), ...(guess && { guess }) });
    return clean;
  };
  add(title);
  // "[HR] Title", "【site】Title" and "Title [BluRay Rip][Castellano".
  let base = title.replace(site, '');
  if (base.search(/\s[[【]/) > 0) base = base.slice(0, base.search(/\s[[【]/));
  base = add(base);
  // "Title 1080p BluRay 2011" puts the year last.
  if (year && /\S\s+(?:2160|1080|720|480)p\b/i.test(base)) base = add(base.replace(/\s+(?:2160|1080|720|480)p\b.*$/i, ''));
  if (series) {
    // "The Office US" and "MasterChef (UK)". TMDB names the country separately.
    const local = /^(.+?)\s+\(?(USA?|UK|AU|NZ|CA)\)?$/.exec(base);
    if (local) add(local[1]!, countries[local[2]!]);
    return [...found.values()];
  }
  for (let next = base.replace(edition, ''); next !== base && !/^(?:the|an?)?$/i.test(next.trim()); next = base.replace(edition, '')) base = add(next);
  // Two names for one movie. Without a year either half could be another movie.
  if (year) {
    const pair = (a: string, b: string, guess?: boolean) => { add(a, undefined, b, guess); add(b, undefined, a, guess); };
    const aka = base.split(/\s+a\.?k\.?a\.?\s+/i);
    if (aka.length === 2) pair(aka[0]!, aka[1]!);
    // "Title (1999) (1999)".
    base = add(base.replace(/\s+\((?:19|20)\d{2}\)?$/, ''));
    const both = /^([^()]{2,})\s+\(([^()]{2,})\)?$/.exec(base);
    // "(Sean Baker, 2008)" leaves the bracket open before the year. That is a director, not a title.
    if (both && base.endsWith(')')) pair(both[1]!, both[2]!);
    else if (both) add(both[1]!);
    // "给阿嬷的情书 Dear You" and "Константин Constantine".
    const latin = /[^\p{Script=Latin}\p{N}\p{P}\s]{2,}[\p{P}\s]*\s((?:(?!\p{L})[^()[\]]|\p{Script=Latin}|\p{M})+)$/u.exec(base);
    if (latin) { const rest = base.slice(0, base.length - latin[1]!.length); add(latin[1]!, undefined, rest); add(rest, undefined, latin[1]!); }
    // "Un uomo tranquillo - The Quiet Man". A subtitle is written the same way.
    const dash = base.split(/\s+-\s*(?=\S)/);
    if (dash.length === 2) pair(dash[0]!, dash[1]!, true);
  }
  return [...found.values()].slice(0, 8);
}
