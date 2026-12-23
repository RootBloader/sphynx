import { ExtensionError } from '#sdk';

/** One link or row in a folder listing, before any checks. */
export interface Row { href: string; folder?: boolean; size: number | null }

const invalid = () => new ExtensionError('invalid_response', 'HTTP folder: unreadable listing');
export const fileSize = (v: unknown) => Number.isSafeInteger(v) && (v as number) > 0 ? v as number : null;

const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
const unescape = (text: string) => text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,4}));/gi, (all, decimal, hex, name) => {
  if (name) return named[name.toLowerCase()] ?? all;
  const code = decimal ? Number(decimal) : parseInt(hex, 16);
  return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : all;
});

// nginx prints exact bytes after its own date format. Other servers round, so their sizes are ignored.
const NGINX = /^\s*\d{2}-[A-Z][a-z]{2}-\d{4} \d{2}:\d{2}\s+(\d{1,15})\s*$/;

/** Finds the end of a tag, ignoring `>` inside quotes. */
function tagEnd(html: string, from: number) {
  let quote = '';
  for (let i = from; i < html.length; i++) {
    const c = html[i]!;
    if (quote) { if (c === quote) quote = ''; }
    else if (c === '>') return i;
    else if ((c === '"' || c === "'") && /=\s*$/.test(html.slice(Math.max(from, i - 10), i))) quote = c;
  }
  return -1;
}

function href(tag: string) {
  // Walk the attributes in order, so text inside another attribute is never mistaken for a link.
  for (const [, name, double, single, bare] of tag.matchAll(/([^\s=/"'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g))
    if (name!.toLowerCase() === 'href') return unescape(double ?? single ?? bare ?? '').trim();
  return '';
}

/** Anchors in document order. Comments, scripts and styles are skipped. */
export function parseHTML(html: string): Row[] {
  const rows: Row[] = [];
  let last: { row: Row; end: number } | undefined;
  const close = (at: number) => {
    const size = last && NGINX.exec(html.slice(last.end, Math.min(at, last.end + 200)))?.[1];
    if (size) last!.row.size = fileSize(Number(size));
    last = undefined;
  };
  for (let at = html.indexOf('<'); at >= 0; at = html.indexOf('<', at)) {
    if (html.startsWith('<!--', at)) {
      const end = html.indexOf('-->', at + 4);
      if (end < 0) break;
      at = end + 3;
      continue;
    }
    const name = /^<(\/?[a-z][a-z0-9]*)(?=[\s/>])/i.exec(html.slice(at, at + 20))?.[1]?.toLowerCase();
    if (!name) { at++; continue; }
    const end = tagEnd(html, at + name.length + 1);
    // Half a page is not a listing.
    if (end < 0) throw invalid();
    if (name === '/a') { if (last) last.end = end + 1; }
    else close(at);
    if (name === 'a') {
      const value = href(html.slice(at + 2, end));
      if (value) rows.push((last = { row: { href: value, size: null }, end: end + 1 }).row);
    }
    at = end + 1;
    if (name === 'script' || name === 'style') {
      const stop = html.slice(at).search(new RegExp(`</${name}[\\s>]`, 'i'));
      if (stop < 0) throw invalid();
      at += stop;
    }
  }
  close(html.length);
  return rows;
}

/** nginx `autoindex_format json` and Caddy's JSON listing. */
export function parseJSON(list: unknown): Row[] {
  if (!Array.isArray(list)) throw invalid();
  const rows: Row[] = [];
  for (const entry of list) {
    if (typeof entry !== 'object' || entry === null || typeof entry.name !== 'string' || !entry.name) throw invalid();
    const { name, type, is_dir: isDir, url, size } = entry as Record<string, unknown>;
    if (typeof isDir !== 'boolean' && typeof type !== 'string') throw invalid();
    // nginx also lists sockets and devices.
    if (type !== undefined && type !== 'file' && type !== 'directory') continue;
    // The server's own bytes for this name were not UTF-8, so no working address can be built.
    if (typeof url !== 'string' && (!(name as string).isWellFormed() || (name as string).includes('\ufffd'))) continue;
    const folder = isDir === true || type === 'directory';
    const plain = (name as string).replace(/\/$/, '');
    rows.push({
      href: typeof url === 'string' && url ? url : './' + encodeURIComponent(plain) + (folder ? '/' : ''),
      folder, size: folder ? null : fileSize(size),
    });
  }
  return rows;
}
