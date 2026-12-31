import { createHash } from 'node:crypto';
import type { Context, StorageItem } from '#sdk';
import type { Video } from './files.ts';
import { fileTitle } from './text.ts';

/** A copy on archive.org, and when its files were last read. */
export interface Checked { id: string; checkedAt: number }
/** One film in the library. */
export interface Film extends Video, Checked { title: string; year: number | null }
/** `rejected` holds copies that can't be featured, so they aren't read again every day. */
interface Lists { added: Film; featured: Film; rejected: Checked }

/** Sphynx accepts 64 KB per saved value, so a list is split over several. */
const PIECE = 48_000;
/** Far more than people add by hand, and well within what Sphynx saves for one library. */
const MOST_ADDED = 5000;

export const fileName = ({ title, year, height, file }: Pick<Film, 'title' | 'year' | 'height' | 'file'>) =>
  `${fileTitle(title)}${year ? ` (${year})` : ''}${height ? ` ${height}p` : ''}${/\.[a-z0-9]+$/i.exec(file)?.[0].toLowerCase() ?? ''}`;

export function toItem(film: Film): StorageItem {
  const name = fileName(film), folder = fileTitle(film.title) + (film.year ? ` (${film.year})` : '');
  return {
    ref: film.id, kind: 'film', name: folder, contentId: film.id, size: film.size, ready: true,
    files: [{ ref: film.file, path: `${folder}/${name}`, name, size: film.size }],
  };
}

async function read<L extends keyof Lists>(ctx: Context, list: L): Promise<Lists[L][]> {
  const pieces = await ctx.state.get<number>(list) ?? 0;
  return (await Promise.all(Array.from({ length: pieces }, (_, n) => ctx.state.get<Lists[L][]>(`${list}.${n}`)))).flatMap(piece => piece ?? []);
}

async function write<L extends keyof Lists>(ctx: Context, list: L, entries: Lists[L][]) {
  const pieces: Lists[L][][] = [[]];
  let size = 0;
  for (const entry of entries) {
    const length = JSON.stringify(entry).length + 1;
    if (size + length > PIECE) { pieces.push([]); size = 0; }
    pieces.at(-1)!.push(entry);
    size += length;
  }
  const before = await ctx.state.get<number>(list) ?? 0;
  for (const [n, piece] of pieces.entries()) await ctx.state.set(`${list}.${n}`, piece);
  await ctx.state.set(list, pieces.length);
  for (let n = pieces.length; n < before; n++) await ctx.state.delete(`${list}.${n}`);
}

/**
 * The films in the library, saved by Sphynx. Search adds to it from an instance of its own, so
 * this keeps the library's context from `configure`. Changes run one at a time.
 */
export class Shelf {
  readonly #libraries = new Map<string, Context>();
  #queue: Promise<unknown> = Promise.resolve();

  open(ctx: Context) { this.#libraries.set(ctx.instance, ctx); }
  close(instance: string) { this.#libraries.delete(instance); }

  async films(ctx: Context): Promise<Film[]> {
    const [added, featured] = [await read(ctx, 'added'), await read(ctx, 'featured')];
    return [...new Map([...featured, ...added].map(film => [film.id, film])).values()];
  }

  async find(ctx: Context, id: string) { return (await this.films(ctx)).find(film => film.id === id); }

  /** Look in every open library, for an instance that has none of its own. */
  async findAnywhere(id: string) {
    for (const ctx of this.#libraries.values()) {
      const film = await this.find(ctx, id);
      if (film) return film;
    }
  }

  async revision(ctx: Context) {
    return createHash('sha256').update(JSON.stringify((await this.films(ctx)).map(f => [f.id, f.file, f.title, f.year]))).digest('hex');
  }

  /** Returns false if no library is open to add it to. */
  add(film: Film) {
    return this.#change(async () => {
      // A connection test has a library of its own for a moment. Its copy disappears with it.
      for (const ctx of this.#libraries.values()) {
        const added = await read(ctx, 'added');
        if (added.some(f => f.id === film.id)) continue;
        await write(ctx, 'added', [...added, film].slice(-MOST_ADDED));
        ctx.changed();
      }
      return this.#libraries.size > 0;
    });
  }

  featured(ctx: Context) { return read(ctx, 'featured'); }
  rejected(ctx: Context) { return read(ctx, 'rejected'); }
  feature(ctx: Context, films: Film[], rejected: Checked[]) {
    return this.#change(async () => {
      await write(ctx, 'rejected', rejected);
      await write(ctx, 'featured', films);
      ctx.changed();
    });
  }

  #change<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(work);
    this.#queue = run.catch(() => {});
    return run;
  }
}
