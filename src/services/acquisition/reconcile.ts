import type { ReleaseFile } from '../../../sdk/src/protocol.ts';

export interface Listed {
  id: number;
  path: string;
  size: number | null;
  /** Groups files that were listed together, such as one folder. */
  item: string;
  /** First seen after the release was requested. */
  fresh: boolean;
}

const parts = (path: string) => path.normalize('NFC').toLowerCase().split(/[\\/]+/).filter(Boolean);
const label = (name: string) => name.normalize('NFC').toLowerCase().replace(/[\s._]+/g, ' ').trim();

/** How many trailing path segments agree, starting with the file name. */
function overlap(a: string[], b: string[]) {
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
  return n;
}

/** The only best candidate, or nothing when two are equally good. */
function unique<T>(values: T[], score: (value: T) => number): T | undefined {
  let best: T | undefined, top = 0, tied = false;
  for (const value of values) {
    const points = score(value);
    if (points > top) [best, top, tied] = [value, points, false];
    else if (points === top && points > 0) tied = true;
  }
  return tied ? undefined : best;
}

/**
 * Find a release's files in a library that names and arranges them its own way. The file name
 * must agree, and so must the size when both sides know it. Anything that could be two
 * different files is left out: a wrong match would play the wrong video.
 */
export function reconcile(expected: readonly ReleaseFile[], listed: readonly Listed[], name?: string | null): Map<number, number> {
  const matches = new Map<number, number>();
  const release = name ? label(name) : undefined;
  if (!expected.length) {
    // Nothing describes the contents. Accept only a single folder with the release's exact name.
    if (!release) return matches;
    const folders = new Map<string, number[]>();
    for (const file of listed) {
      const folder = parts(file.path).slice(0, -1).map(label).lastIndexOf(release);
      if (folder < 0) continue;
      const key = parts(file.path).slice(0, folder + 1).join('/');
      folders.set(key, [...folders.get(key) ?? [], file.id]);
    }
    if (folders.size === 1) [...folders.values()][0]!.forEach((id, i) => matches.set(i, id));
    return matches;
  }
  const index = listed.map(file => ({ file, parts: parts(file.path) }));
  const claims = new Map<number, number[]>();
  expected.forEach((want, i) => {
    const path = parts(want.path);
    const found = unique(index, ({ file, parts: have }) => {
      const depth = overlap(path, have);
      if (!depth) return 0;
      const known = want.size != null && file.size != null;
      if (known && want.size !== file.size) return 0;
      // Without sizes, “Season 1/E01.mkv” could belong to any series. Accept the release's own
      // folder, or a name long enough to identify the video that is new or in the same folder.
      if (!known && !(release && have.slice(0, -1).some(part => label(part) === release))
        && !(label(path.at(-1)!.replace(/\.[^.]+$/, '')).length >= 12 && (file.fresh || depth >= 2))) return 0;
      return depth * 2 + Number(file.fresh);
    });
    if (found) claims.set(found.file.id, [...claims.get(found.file.id) ?? [], i]);
  });
  // One stored file can't be two files of the same release.
  for (const [id, wanted] of claims) if (wanted.length === 1) matches.set(wanted[0]!, id);
  return matches;
}
