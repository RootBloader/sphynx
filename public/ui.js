// Shared pieces of the dashboard: the server's state, words and markup.
export const $ = (sel, from = document) => from.querySelector(sel);
export const $$ = (sel, from = document) => [...from.querySelectorAll(sel)];
export const root = $('#root');

/** The last answer from the server. Pages only read it. */
export let state;
export const setState = next => { state = next; };

// ---- Words

export const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const num = n => Number(n ?? 0).toLocaleString('en');
export const plural = (n, one, many = one + 's') => `${num(n)} ${n === 1 ? one : many}`;
export const list = (items, word = 'and') => items.length < 2 ? items.join('') : items.slice(0, -1).join(', ') + ` ${word} ` + items.at(-1);
export const bytes = n => n >= 1e9 ? (n / 1e9).toFixed(1) + ' GB' : n >= 1e6 ? (n / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1e3)) + ' KB';

function span(ms) {
  const minutes = Math.round(ms / 60000);
  if (ms < 60000) return plural(Math.max(1, Math.round(ms / 1000)), 'second');
  if (minutes < 60) return plural(minutes, 'minute');
  if (minutes < 48 * 60) return plural(Math.round(minutes / 60), 'hour');
  return plural(Math.round(minutes / 1440), 'day');
}
export const duration = span;
/** Never rounded, for settings: “1 hour 30 minutes”. */
export const exact = seconds => [[86400, 'day'], [3600, 'hour'], [60, 'minute'], [1, 'second']].flatMap(([size, name]) => {
  const n = Math.floor(seconds / size);
  seconds %= size;
  return n ? plural(n, name) : [];
}).join(' ');
/** “every hour” or “every 2 hours” */
export const every = seconds => 'every ' + exact(seconds).replace(/^1 (\w+)$/, '$1');
/** For examples in settings, such as “9:00 PM” or “9:00 AM the next day”. */
export const after9 = minutes => {
  const at = new Date(2025, 0, 1, 9, minutes), days = Math.round((new Date(2025, 0, at.getDate()) - new Date(2025, 0, 1)) / 86400000);
  return at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) + (days === 1 ? ' the next day' : days ? ` ${days} days later` : '');
};
export const ago = at => !at ? 'never' : Date.now() - at < 60000 ? 'just now' : span(Date.now() - at) + ' ago';
export const soon = at => !at || at <= Date.now() ? 'any moment now' : 'in ' + span(at - Date.now());
export const clock = at => new Date(at).toLocaleString([], { ...(new Date(at).toDateString() !== new Date().toDateString() && { month: 'short', day: 'numeric' }), hour: 'numeric', minute: '2-digit' });

// ---- Markup

const PATHS = {
  overview: 'M4 11l8-7 8 7v8a1 1 0 0 1-1 1h-5v-6h-4v6H5a1 1 0 0 1-1-1z',
  sources: 'M4 6h16v5H4zM4 13h16v5H4zM7.5 8.5v0M7.5 15.5v0',
  extensions: 'M4 8h4.2a2.3 2.3 0 1 1 4.1 0H16v4.2a2.3 2.3 0 1 1 0 4.1V20H4z',
  people: 'M12 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM5 20c.4-3.8 3.1-6 7-6s6.6 2.2 7 6',
  settings: 'M4 7h8m4 0h4M4 17h4m4 0h8M14 5v4M10 15v4',
  chev: 'M9 5l7 7-7 7', back: 'M15 5l-7 7 7 7', close: 'M6 6l12 12M18 6L6 18',
  ok: 'M5 12.5l4.5 4.5L19 7', bad: 'M12 4L2.5 20h19zM12 10v4.5M12 17.2v.1', warn: 'M12 4L2.5 20h19zM12 10v4.5M12 17.2v.1',
  busy: 'M12 3a9 9 0 1 1-8.5 6', wait: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2', off: 'M6 12h12',
  info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 11v5M12 8v.1', file: 'M7 3h7l5 5v13H5V3zM14 3v5h5',
};
export const icon = (name, cls = name) => `<svg class="icon i-${cls}" viewBox="0 0 24 24" aria-hidden="true"><path d="${PATHS[name]}"/></svg>`;
export const brand = '<div class="brand"><img src="sphynx.svg" width="40" height="40" alt="">Sphynx</div>';

export const btn = (label, act, id = '', cls = '', name = '') => `<button type="button" class="btn ${cls}"${name ? ` aria-label="${esc(name)}"` : ''} data-do="${act}" data-id="${esc(id)}">${esc(label)}</button>`;
export const textBtn = (label, act, id = '', cls = '', name = '') => `<button type="button" class="link ${cls}" ${name ? `aria-label="${esc(name)}"` : ''} data-do="${act}" data-id="${esc(id)}">${esc(label)}</button>`;
export const go = (label, href, cls = '') => `<a class="btn ${cls}" href="#${esc(href)}">${esc(label)}</a>`;
export const textGo = (label, href) => `<a class="link" href="#${esc(href)}">${esc(label)}</a>`;
export const submit = (label, cls = 'primary') => `<button class="btn ${cls}">${esc(label)}</button>`;
export const status = (kind, label) => `<span class="status ${kind}">${icon(kind, kind === 'busy' ? 'spin' : kind)}${esc(label)}</span>`;
export const section = (title, body, hint = '') => `<section class="section"><header>${title ? `<h2>${esc(title)}</h2>` : ''}${hint ? `<p>${esc(hint)}</p>` : ''}</header><div>${body}</div></section>`;
export const rows = items => `<ul class="rows">${items.join('')}</ul>`;
/** `text` and `end` are markup. Everything else is plain text. */
export const row = ({ name, href, text = '', end = '', wrap = false }) => `<li class="row ${wrap ? 'wrap' : ''}"><div class="row-main">${href ? `<a class="name" href="#${esc(href)}">${esc(name)}</a>` : `<span class="name">${esc(name)}</span>`}${text ? `<p>${text}</p>` : ''}</div><div class="row-end">${end}${href ? icon('chev') : ''}</div></li>`;
export const facts = pairs => `<dl class="facts">${pairs.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${v}</dd></div>`).join('')}</dl>`;
export const more = (label, body, open = false) => `<details class="more" data-key="${esc(label)}" ${open ? 'open' : ''}><summary>${icon('chev')}${esc(label)}</summary>${body}</details>`;
export const notice = (kind, title, text, actions = '') => `<div class="notice ${kind}">${icon(kind)}<div>${title ? `<h2>${esc(title)}</h2>` : ''}<p>${text}</p>${actions ? `<div class="actions">${actions}</div>` : ''}</div></div>`;
export const notices = (...items) => items.filter(Boolean).length ? `<div class="notices">${items.filter(Boolean).join('')}</div>` : '';
export const head = (title, text = '', actions = '', lead = '') => `<div class="head ${lead}"><div><h1 tabindex="-1">${esc(title)}</h1>${text ? `<p>${text}</p>` : ''}</div>${actions ? `<div class="actions">${actions}</div>` : ''}</div>`;
export const back = (label, href) => `<a class="back" href="#${esc(href)}">${icon('back')}${esc(label)}</a>`;
export const meter = (label, n, total) => `<div class="meter-row"><div><span>${esc(label)}</span><span>${num(n)} of ${num(total)}</span></div><progress max="${total || 1}" value="${n}" aria-label="${esc(label)}"></progress></div>`;
export const log = items => items.length
  ? `<ul class="log">${items.map(a => `<li class="${a.status === 'error' ? 'bad' : ''}"><div><b>${a.status === 'error' ? icon('bad') : ''}${esc(a.message.replace(/\.$/, ''))}</b><p>${esc(kindOf(a))}</p></div><time>${esc(ago(a.time))}</time></li>`).join('')}</ul>`
  : '<p class="note">Nothing yet.</p>';

const KINDS = {
  'library-sync': 'Libraries', 'library-metadata': 'Titles and artwork', 'tmdb-pool': 'Titles and artwork', 'tmdb-trending': 'Titles and artwork', 'title-details': 'Titles and artwork',
  'watchlist-alerts': 'Alerts', 'catalog-refresh': 'New titles', acquisitions: 'New titles', Availability: 'New titles', Discovery: 'New titles', Catalog: 'New titles',
  'database-maintenance': 'Server', Library: 'Libraries', Metadata: 'Titles and artwork', Sources: 'Sources', Extensions: 'Extensions', Settings: 'Settings',
};
export const kindOf = a => KINDS[a.kind] ?? (a.kind.startsWith('extension:') ? 'Extensions' : 'Server');

// ---- What is set up

export const packageOf = id => state.packages.find(p => p.id === id);
export const typeOf = (pkg, id) => packageOf(pkg)?.integrations.find(i => i.id === id);
/** Every kind of connection that can be added, with the extension that provides it. */
export const types = () => state.packages.filter(p => p.enabled).flatMap(p => p.integrations.map(t => ({ ...t, package: p })));
export const source = id => state.integrations.find(i => i.id === id);
export const kind = i => typeOf(i.package, i.integration);
export const libraries = () => state.integrations.filter(i => i.library);
export const finders = () => state.integrations.filter(i => kind(i)?.discovery);
export const adders = () => state.integrations.filter(i => kind(i)?.acquisition);
/** Sphynx only looks beyond the libraries when one extension finds titles and another adds them. */
export const searchesTitles = () => finders().some(i => i.enabled) && adders().some(i => i.enabled);
export const shown = i => i.enabled && i.indexed;
/** Only puts titles into a library, so it belongs to its extension’s page and not to Sources. */
export const onlyAdds = t => !!t?.acquisition && !t.storage && !t.discovery;
/** Adding titles does nothing until something finds them. */
export const idle = i => kind(i)?.acquisition && i.status === 'ok' && !finders().some(f => f.enabled);
export const running = name => state.toolbar.running.includes(name);

/** One sentence about a library: what it holds and when it was and will be checked. */
export function libraryText(i) {
  const { videos, checkedAt, listedAt, nextAt, scanning, folders } = i.library;
  if (!shown(i)) return i.enabled ? `Holds new titles only, ${plural(videos, 'video')}` : plural(videos, 'video');
  if (scanning) return folders ? `Reading, ${plural(folders, 'folder')} so far` : `Scanning, ${plural(videos, 'video')} so far`;
  if (!listedAt) return i.status === 'bad' || i.status === 'warn' ? 'Not read yet' : 'Waiting for the first scan';
  if (i.status === 'bad' || i.status === 'warn') return `${plural(videos, 'video')}, last read ${ago(listedAt)}`;
  return `${plural(videos, 'video')}, scanned ${ago(checkedAt)}, next scan ${soon(nextAt)}`;
}

// ---- Feedback

let toastTimer;
export function toast(text) {
  clearTimeout(toastTimer);
  $('#toast').textContent = text;
  toastTimer = setTimeout(() => { $('#toast').textContent = ''; }, 4600);
}
export const announce = text => { if ($('#announcer').textContent !== text) $('#announcer').textContent = text; };
