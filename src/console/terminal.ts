import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { styleText } from 'node:util';

/** Something to tell the person at the keyboard, without a stack trace. */
export class ConsoleError extends Error {
  /** The setting it is about. */
  readonly field?: string;
  constructor(message: string, field?: string) { super(message); this.field = field; }
}

export interface Terminal {
  /** Someone is there to answer questions. */
  readonly interactive: boolean;
  readonly color: boolean;
  print(text: string): void;
  /** For what went wrong, apart from what a command prints. */
  complain(text: string): void;
  /** `hidden` shows nothing while typing. */
  ask(question: string, hidden?: boolean): Promise<string>;
}

/** Questions go to stderr, so what a command prints can still be piped somewhere. */
export const systemTerminal: Terminal = {
  interactive: !!process.stdin.isTTY,
  color: !!process.stdout.isTTY && !process.env.NO_COLOR,
  print: text => { process.stdout.write(text + '\n'); },
  complain: text => { process.stderr.write(text + '\n'); },
  async ask(question, hidden = false) {
    const reader = createInterface({
      input: process.stdin, terminal: true, historySize: 0,
      // readline handles backspace & raw mode. Hidden input just loses its echo.
      output: hidden ? new Writable({ write: (_chunk, _encoding, done) => done() }) : process.stderr,
    });
    const stop = new AbortController();
    for (const event of ['SIGINT', 'close'] as const) reader.once(event, () => stop.abort());
    if (hidden) process.stderr.write(question);
    // A space may be part of a password.
    try { return await reader.question(hidden ? '' : question, { signal: stop.signal }); }
    catch { throw new ConsoleError('Canceled. Nothing was changed.'); }
    finally {
      reader.close();
      if (hidden) process.stderr.write('\n');
    }
  },
};

type Style = Parameters<typeof styleText>[0];
export type Paint = (style: Style, text: string) => string;
export const painter = (color: boolean): Paint => (style, text) => color ? styleText(style, text, { validateStream: false }) : text;

// ---- Words and numbers

export const num = (n: number) => n.toLocaleString('en-US');
export const plural = (n: number, one: string, many = one + 's') => `${num(n)} ${n === 1 ? one : many}`;
export function bytes(n: number) {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'], step = n < 1 ? 0 : Math.min(units.length - 1, Math.floor(Math.log10(n) / 3));
  return `${num(Number((n / 1000 ** step).toFixed(step > 1 ? 1 : 0)))} ${units[step]}`;
}
export function duration(ms: number) {
  const minutes = Math.round(ms / 60_000);
  return ms < 60_000 ? plural(Math.max(1, Math.round(ms / 1000)), 'second') : minutes < 60 ? plural(minutes, 'minute')
    : minutes < 48 * 60 ? plural(Math.round(minutes / 60), 'hour') : plural(Math.round(minutes / 1440), 'day');
}
export const ago = (time: number | null | undefined, now = Date.now()) => !time ? 'never' : now - time < 5000 ? 'just now' : `${duration(now - time)} ago`;
export const soon = (time: number | null | undefined, now = Date.now()) => !time || time <= now ? 'soon' : `in ${duration(time - now)}`;

/** Columns as wide as their longest cell. Colors don't count as width. */
export function table(rows: string[][], indent = '  ') {
  const width = (text: string) => text.replace(/\x1b\[[\d;]*m/g, '').length;
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map(row => width(row[i] ?? '')))) ?? [];
  return rows.map(row => (indent + row.map((cell, i) => cell + ' '.repeat(Math.max(0, widths[i]! - width(cell)))).join('  ')).trimEnd()).join('\n');
}
