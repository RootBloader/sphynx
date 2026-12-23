// The dashboard's shell: session, routing, refreshing and everything a button does.
import {
  $, $$, ago, announce, brand, btn, clock, esc, finders, go, head, icon, kind, libraries, libraryText, list, log, meter, notice, notices, num, onlyAdds, packageOf, plural, root, row, rows,
  running, section, setState, shown, source, state, status, submit, textBtn, textGo, toast, typeOf,
} from './ui.js';
import { changes, confirmDialog, dialog, dirty, fieldError, onConfirm, openDialog, remember, replaceSecret, resetFields, testFailed, testing, touched, validate } from './forms.js';
import { detailRows, fileRows, filesView, sources, tmdbStatus } from './sources.js';
import { importControls, importing, importsLink } from './imports.js';
import { extensions, install, removeDialog } from './extensions.js';
import { devicesOf, people, personDialog, startWaiting } from './people.js';
import { settings } from './settings.js';
import { loginPage, setupPage, setupShell, unreachable } from './setup.js';

// ---- Talking to the server

let session, pending = false, version = 0, stale = false, updated = 0, unsure = false;

/** Failed requests carry the server's field and step, so the right input can show them. */
async function request(path, body, { auto = false, file = false, blob = false, minutes = 1.5 } = {}) {
  const current = version;
  let res, result;
  try {
    res = await fetch('/admin/' + path, {
      headers: { ...(auto && { 'X-Dashboard-Refresh': 'auto' }), ...(body !== undefined && { 'Content-Type': file ? 'application/octet-stream' : 'application/json', 'X-CSRF-Token': session.csrf }) },
      cache: 'no-store', credentials: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(body === undefined ? 35_000 : minutes * 60_000),
      ...(body !== undefined && { method: 'POST', body: file ? body : JSON.stringify(body) }),
    });
    result = await (blob && res.ok ? res.blob() : res.json());
  } catch {
    if (current === version) offline(body !== undefined);
    throw Error('Sphynx isn’t answering.');
  }
  if (res.status === 401 && !['session', 'login'].includes(path)) {
    session = await request('session');
    if (!session.authenticated) {
      version++;
      setState(undefined);
      if (dialog.open) dialog.close();
      render();
    }
  }
  if (!res.ok) throw Object.assign(Error(result.error || 'That didn’t work. Try again.'), { field: result.field, step: result.step, what: result.what, fix: result.fix });
  return result;
}
const post = (action, more) => request('action', { action, ...more });

function offline(write) {
  stale = true;
  unsure ||= !!write;
  if (!state) { root.innerHTML = unreachable(); return; }
  // Keep the last data and anything typed on screen. Only say that it is old.
  if (!$('#offline')) $('.page')?.insertAdjacentHTML('afterbegin', `<div id="offline">${notices(notice('warn', 'Can’t reach the server', `This page was last updated at ${esc(clock(updated))}.${unsure ? ' Your last change may or may not have been saved.' : ''}`, btn('Reconnect', 'reconnect', '', 'primary')))}</div>`);
  announce('Can’t reach the server');
  pauseButtons();
}
function pauseButtons() {
  for (const b of $$('.page button:not([data-do=reconnect]):not([data-do=reveal]):not([data-do=copy])')) b.disabled = true;
}

/** Nothing on screen may change under someone who is typing, choosing or reading a selection. */
const busyPage = () => pending || document.hidden || dialog.open || dirty() || !!getSelection()?.toString()
  || ['login', 'create', 'password', 'package', 'install', 'restore', 'download-backup'].includes($('form')?.dataset.form) || $('input[type=checkbox][required]:checked')
  || (document.activeElement?.matches('input:not([type=checkbox]), select') && !!document.activeElement.value);

async function load(auto = false) {
  const current = ++version;
  const next = await request('state', undefined, { auto });
  if (current !== version || (auto && busyPage())) return false;
  setState(next);
  stale = unsure = false;
  updated = Date.now();
  return true;
}
async function refresh(auto = false) {
  if (await load(auto)) render(false);
}

let reading = false, nextFull = 0;
setInterval(async () => {
  if (reading || pending || document.hidden || !state || stale || !session?.authenticated) return;
  reading = true;
  const current = version;
  try {
    const toolbar = await request('jobs', undefined, { auto: true });
    if (current !== version) return;
    const changed = toolbar.running.join() !== state.toolbar.running.join();
    state.toolbar = toolbar;
    labelButtons();
    // Follow scans, new devices and active imports closely while they're on screen.
    const { parts } = route(), page = parts.join('/');
    const watching = page === 'people/connect' || page === 'setup/5' || (page === 'sources/imports' && importing())
      || (running('library-metadata') || running('library-sync')) && ['overview', 'setup', 'sources'].includes(parts[0]);
    if (changed || Date.now() > nextFull || watching && Date.now() - updated > 4000) {
      nextFull = Date.now() + 1000 * (state.settings.dashboardSeconds || 30);
      if (!busyPage()) await refresh(true);
    }
  } catch { /* `request` already says so on the page. */ } finally { reading = false; }
}, 2000);
document.addEventListener('visibilitychange', () => { if (state && !stale && !busyPage()) refresh(true).catch(() => {}); });

const BUSY = { 'library-sync': 'Scanning…', 'library-metadata': 'Matching…', 'tmdb-pool': 'Refreshing…', 'catalog-refresh': 'Searching…', 'database-maintenance': 'Tidying…' };
/** A button that can't run yet says why and for how long. */
function labelButtons() {
  for (const el of $$('[data-do=job], [data-do=scan], [data-do=test]')) {
    const { do: act, id } = el.dataset, job = act === 'scan' ? 'library-sync' : act === 'job' ? id : undefined;
    const label = el.dataset.label ??= el.textContent;
    const active = job && running(job), wait = state.toolbar.cooldown[act === 'test' ? (id === 'tmdb' ? 'test-tmdb' : `test:${id}`) : job] || 0;
    if (el.getAttribute('aria-busy') === 'true' && !el.dataset.job) continue;
    const text = active ? BUSY[job] : wait ? `${label} in ${wait} s` : label;
    el.disabled = !!active || wait > 0;
    el.toggleAttribute('data-job', !!active);
    if (el.textContent !== text) el.textContent = text;
  }
}

// ---- Overview

const pages = { overview, sources, extensions, people, settings: (id, _sub, _name, query) => settings(id, query) };
const NAV = [['overview', 'Overview'], ['sources', 'Sources'], ['extensions', 'Extensions'], ['people', 'People'], ['settings', 'Settings']];
const count = (n, words = ['One', 'Two', 'Three', 'Four', 'Five', 'Six']) => words[n - 1] ?? num(n);

function alertActions(a) {
  if (a.id === 'no-pin') return btn('Set PIN', 'person', 'default', 'primary');
  if (a.id === 'no-storage') return go('Add library', a.route, 'primary');
  if (a.id === 'no-tmdb') return go('Connect TMDB', a.route, libraries().length ? 'primary' : '');
  if (a.id === 'no-finder' || a.id === 'no-adder') return go(a.id === 'no-finder' ? 'Open extension' : 'See extensions', a.route, 'primary');
  const i = source(a.id.split(':').at(-1));
  if (a.id.startsWith('extension:')) return btn('Start it now', 'restart', a.id.slice(10), 'primary') + go('See details', a.route);
  if (i) return go(i.problem?.field ? 'Fix it' : `Open ${i.name}`, a.route, a.severity === 'error' ? 'primary' : '') + (i.problem ? btn('Try again', 'test', i.id) : '');
  return go('Open', a.route);
}
function overview() {
  const { alerts, catalog: c, stats: s } = state, libs = libraries(), setup = alerts.filter(a => a.severity === 'setup'), wrong = alerts.filter(a => a.severity !== 'setup');
  const errors = wrong.filter(a => a.severity === 'error');
  const reading = libs.find(i => i.library.scanning && !i.library.listedAt) ?? (s.videos && s.libraryPending / s.videos > .1 && state.tmdb.connected ? libs.find(i => shown(i)) : undefined);
  const ready = `${plural(c.movies, 'movie')} and ${num(c.series)} series are ready to watch in Catro.`;
  const title = errors.length > 1 ? `${count(errors.length)} things need your attention` : errors.length ? errors[0].title.replace(/\.$/, '')
    : setup.length ? `${count(setup.length)} ${setup.length === 1 ? 'thing' : 'things'} left to set up` : reading ? 'Getting your library ready' : wrong.length ? `Working, with ${wrong.length === 1 ? 'one thing' : `${count(wrong.length).toLowerCase()} things`} to check` : 'Everything is working';
  const text = errors.length ? (c.movies + c.series ? `${plural(c.movies + c.series, 'title')} can still be opened in Catro.` : 'Catro has nothing to show until this is fixed.')
    : setup.length ? 'After that, your videos appear in Catro.' : reading ? 'You can close this page. New titles appear in Catro as they’re recognized.' : alerts.some(a => a.id.startsWith('libraries-off')) ? 'Catro has nothing to show right now.' : c.movies + c.series ? ready : 'No videos found yet.';
  let out = head(title, esc(text), importsLink() + (libs.some(shown) ? btn('Scan libraries', 'scan') : ''), 'lead');
  out += notices(...wrong.map(a => notice(a.severity === 'error' ? 'bad' : 'warn', wrong.length > 1 || a !== errors[0] ? a.title.replace(/\.$/, '') : '', esc(a.fix) + (a.since ? ` <span class="muted">Since ${esc(clock(a.since))}.</span>` : ''), alertActions(a))));
  if (setup.length) out += section('To do', rows(setup.map(a => row({ name: a.title, text: esc(a.fix), wrap: true, end: alertActions(a) }))));
  if (!errors.length && s.videos && s.libraryPending && state.tmdb.connected) out += section('Progress', meter('Videos looked at', s.videos - s.libraryPending, s.videos));
  if (libs.length) out += section('Libraries', rows(libs.map(i => row({ name: i.name, href: `/sources/${i.id}`, text: esc(libraryText(i)), end: status(i.status, i.label) }))), 'Each is scanned on its own schedule');
  const missing = s.libraryUnmatched + s.libraryFailed;
  if (state.tmdb.connected) out += section('Titles and artwork', rows([
    row({ name: 'TMDB', href: '/sources/tmdb', text: `Last updated ${esc(ago(state.tmdb.lastSuccess))}`, end: tmdbStatus() }),
    ...(missing ? [row({ name: `${plural(missing, 'video')} not recognized`, href: '/sources/files', text: 'They won’t appear in Catro until their names are clearer' })] : []),
  ]));
  const latest = state.devices[0];
  if (state.profiles.some(p => p.enabled)) out += section('People', rows([row({ name: `${plural(state.profiles.length, 'person', 'people')}, ${plural(state.devices.length, 'device')}`, href: '/people', text: latest ? `${esc(latest.name)} was here ${esc(ago(latest.lastSeen))}` : 'No devices yet' })]) + `<div class="actions">${go('Connect a device', '/people/connect')}</div>`);
  if (state.activity.length) out += section('Recent activity', log(state.activity.slice(0, 4)) + `<p class="note">${textGo('All activity', '/settings/activity')}</p>`);
  return out;
}

// ---- Routing

function route() {
  const [path, query] = (location.hash.slice(1) || '/overview').split('?');
  return { parts: path.split('/').filter(Boolean).map(p => { try { return decodeURIComponent(p); } catch { return ''; } }), query: new URLSearchParams(query) };
}
const navigate = path => { if (location.hash === '#' + path) render(); else location.hash = path; };

function skeleton() {
  const line = '<li class="row"><div class="row-main"><span class="skeleton line"></span><span class="skeleton short"></span></div></li>';
  return `<div aria-busy="true"><span class="sr">Loading</span><div class="head"><div><span class="skeleton title"></span></div></div>${[3, 2, 1].map(n => section('', `<ul class="rows">${line.repeat(n)}</ul>`)).join('')}</div>`;
}
function shell(name, body) {
  const [page, id, ext, type] = route().parts, opened = state && page === 'sources' && (id === 'add' ? typeOf(ext, type) : source(id) && kind(source(id)));
  if (onlyAdds(opened)) name = 'extensions';
  const flag = state?.alerts.some(a => a.severity === 'error');
  return `<div class="shell"><aside class="sidebar">${brand}<nav class="nav" aria-label="Main">${NAV.map(([id, label]) => `<a href="#/${id}" ${id === name ? 'aria-current="page"' : ''}>${icon(id)}<span>${label}</span>${id === 'overview' && flag ? `<span class="flag">${icon('bad')}<span class="sr">Needs attention</span></span>` : ''}</a>`).join('')}</nav>
    <div class="sidebar-foot">${textBtn('Sign out', 'logout')}</div></aside><main class="main" id="content"><div class="page">${body}</div></main></div>`;
}

/** Draws the current page. `moved` is false when only the data changed, so the reader's place is kept. */
function render(moved = true) {
  const { parts: [name = 'overview', ...args], query } = route();
  const active = document.activeElement, focus = !moved && root.contains(active) && { id: active.id, act: active.dataset.do, key: active.dataset.id, href: active.getAttribute('href'), head: active.matches('h1') };
  const open = moved ? [] : $$('details[open]', root).map(d => d.dataset.key);
  const details = moved ? null : $('[data-details][data-loaded]')?.innerHTML;
  resetFields();
  if (!session) return;
  if (session.setup) root.innerHTML = setupPage(1);
  else if (!session.authenticated) root.innerHTML = loginPage();
  else if (!state) root.innerHTML = shell(name, skeleton());
  else if (name === 'setup') {
    // The password exists by now, so setup starts at the library.
    if (args[0] === '1') { location.replace('#/setup/2'); return; }
    root.innerHTML = setupPage(...args);
  }
  else if (name === 'extensions' && args[0] === 'install' && query.get('from') === 'setup') root.innerHTML = setupShell(2, extensions('install', query));
  else root.innerHTML = shell(name, name === 'extensions' ? extensions(args[0], query) : name === 'settings' ? settings(args[0], query) : (pages[name] ?? overview)(...args));
  $$('form', root).forEach(remember);
  for (const d of $$('details', root)) if (open.includes(d.dataset.key)) d.open = true;
  if (details && $('[data-details]')) { $('[data-details]').innerHTML = details; $('[data-details]').dataset.loaded = ''; }
  document.title = ($('h1')?.textContent || 'Loading') + ' · Sphynx';
  if (state) labelButtons();
  if (stale && state) offline(unsure);
  if (moved) {
    scrollTo(0, 0);
    ($('.gate input') ?? $('h1'))?.focus({ preventScroll: true });
  } else if (focus) {
    const same = focus.head ? $('h1') : focus.id ? document.getElementById(focus.id) : $$('[data-do], a[href]', root).find(e => focus.act ? e.dataset.do === focus.act && e.dataset.id === focus.key : focus.href && e.getAttribute('href') === focus.href);
    same?.focus({ preventScroll: true });
  }
  if (state && !moved && name === 'overview') announce($('h1').textContent);
  if (state && name === 'sources' && args[0] === 'files' && !filesView.items) loadFiles();
}

addEventListener('hashchange', () => {
  const { parts } = route();
  if (dialog.open) dialog.close();
  if (parts.join('/') !== 'sources/files') filesView.items = null;
  if (parts.join('/') !== 'extensions/install') Object.assign(install, { review: null, error: null, done: null });
  if (state && (parts.join('/') === 'people/connect' || parts.join('/') === 'setup/5')) startWaiting();
  render();
  if (state && !stale && Date.now() - updated > 5000) refresh(true).catch(() => {});
});

// ---- Actions

/** Run one request from a button or form, show that it's running, and put errors where they belong. */
async function run(el, label, task) {
  // An empty result also means success for actions like starting a scan.
  if (pending) return { error: Error('Wait for the current action to finish, then try again.') };
  pending = true;
  version++;
  const was = el?.textContent;
  if (el) { el.setAttribute('aria-busy', 'true'); if (label) el.textContent = label; }
  try { return await task(); }
  catch (error) { return { error }; }
  finally {
    pending = false;
    if (el?.isConnected) { el.removeAttribute('aria-busy'); if (label) el.textContent = was; }
    if (state && !stale) labelButtons();
  }
}
/** For buttons: say what happened, then show the new state. */
async function simple(el, label, task, message) {
  const result = await run(el, label, async () => { const r = await task(); await load(); return r; });
  if (stale) return;
  // A failed test changes what the page says about the source too.
  if (result?.error && !busyPage()) await load().catch(() => {});
  if (stale) return;
  // Tests check the saved connection. Keep edits made before or during the request.
  if (!result?.error && el?.dataset.do === 'test' && dirty()) {
    toast('The saved connection works. Your changes are still unsaved.');
    return true;
  }
  if (!result?.error || !busyPage()) render(false);
  toast(result?.error ? result.error.message : message ?? result?.message ?? 'Saved.');
  return !result?.error;
}
const save = (body, path = 'integration') => request(path, body);

/** Ask for a restore, then wait until the server is back and says how it went. */
async function restore(el, body, file) {
  const r = await run(el, file ? 'Uploading…' : 'Restoring…', async () => {
    if (file) { await request('backup-file', file, { file: true, minutes: 15 }); el.textContent = 'Restoring…'; }
    const { id } = await request('restore', body, { minutes: 15 });
    for (let tries = 0; tries < 120; tries++) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      const next = await fetch('/admin/session', { cache: 'no-store', signal: AbortSignal.timeout(5000) }).then(res => res.json()).catch(() => null);
      if (next?.restored?.id === id) return next;
    }
    throw Error('Sphynx didn’t come back. Check that it’s still running on the server computer.');
  });
  if (r.error) return r;
  version++;
  session = r;
  setState(undefined);
  stale = unsure = false;
  for (const f of $$('form')) f.removeAttribute('data-dirty');
  history.replaceState(null, '', '#/overview');
  const { error } = r.restored, text = error ?? 'Backup restored. Sign in with the password from that backup.';
  render();
  $('form', root)?.insertAdjacentHTML('beforebegin', notices(notice(error ? 'bad' : 'ok', '', esc(text))));
  announce(text);
  return r;
}

async function loadFiles(after = 0) {
  const { query, filter } = filesView;
  try {
    const { items, more } = await post('library-diagnostics', { query, filter, after });
    if (filesView.query !== query || filesView.filter !== filter) return;
    filesView.items = after ? [...filesView.items ?? [], ...items] : items;
    filesView.more = more;
    if ($('#files')) $('#files').innerHTML = fileRows();
  } catch (error) { if ($('#files')) $('#files').innerHTML = `<p class="note">${esc(error.message)}</p>`; }
}

const imports = importControls({ run, post, fail, commit, stay, simple });
const actions = {
  ...imports.actions,
  close: () => dialog.close(),
  confirm: () => { dialog.close(); return onConfirm(); },
  reconnect: async (_, el) => { const r = await run(el, 'Reconnecting…', start); if (!r?.error && !stale) toast('Connected again'); },
  logout: async (_, el) => {
    const r = await run(el, '', () => request('logout', {}));
    if (r?.error) return toast(r.error.message);
    session = await request('session');
    setState(undefined);
    render();
  },
  copy: async id => { try { await navigator.clipboard.writeText(id); toast('Copied'); } catch { toast('Copying isn’t allowed here. Select the text instead.'); } },
  reveal: (id, el) => { const input = document.getElementById(id), show = input.type === 'password'; input.type = show ? 'text' : 'password'; el.textContent = show ? 'Hide' : 'Show'; input.focus(); },
  'secret-replace': (id, el) => replaceSecret(el.closest('[data-secret]'), { focus: true }),
  'secret-remove': (id, el) => replaceSecret(el.closest('[data-secret]'), { removed: true }),
  default: (id, el) => {
    const input = document.getElementById(id);
    input.value = el.dataset.value;
    el.hidden = true;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
  },
  discard: () => { const at = scrollY; for (const f of $$('form')) f.removeAttribute('data-dirty'); render(false); scrollTo(0, at); },
  'focus-problem': id => { const input = $(`[name="${CSS.escape(id)}"]`); input?.scrollIntoView({ block: 'center' }); input?.focus(); },
  'suggest-pin': (_, el) => { const pin = el.closest('form').elements.pin; pin.value = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, '0'); touched(pin.form); pin.focus(); },
  'wait-again': () => { startWaiting(); render(false); },

  scan: (id, el) => simple(el, 'Starting…', () => post('library-sync', id ? { id } : {}), 'Scanning for new files'),
  job: (id, el) => simple(el, 'Starting…', () => post(id), 'Started'),
  backup: (_, el) => simple(el, 'Backing up…', () => post('backup')),
  'restore-backup': (name, el) => confirmDialog('Restore this backup?', `Everything goes back to ${esc(clock(state.backups.find(b => b.name === name).at))}, including PINs, the administrator password and which devices are signed in. The current state is backed up first. Sphynx restarts, so playback can stop for a moment.`, 'Restore', async () => {
    const r = await restore(el, { name });
    if (r.error && !stale) toast(r.error.message);
  }),
  test: (id, el) => simple(el, 'Testing…', () => id === 'tmdb' ? post('test-tmdb') : post('test-integration', { id })),
  'source-action': (key, el) => {
    const [id, action] = key.split(' '), a = kind(source(id)).actions.find(x => x.id === action);
    const go = () => simple(el, 'Working…', () => post('integration-action', { id, run: action }));
    return a.confirm ? confirmDialog(`${a.label}?`, esc(a.confirm), a.label, go, false) : go();
  },
  'toggle-source': (id, el) => {
    const i = source(id), set = enabled => simple(el, enabled ? 'Turning on…' : '', () => save({ id, enabled }), `${i.name} is ${enabled ? 'on' : 'off'}`);
    const stuck = finders().some(f => f.enabled) ? state.integrations.filter(x => x.enabled && x.destination === id) : [];
    return i.enabled ? confirmDialog(`Turn off ${i.name}?`, `Your settings are kept. ${i.library ? 'Titles that come only from here disappear from Catro until you turn it on again.' + (stuck.length ? ` ${esc(list(stuck.map(x => x.name)))} can’t add titles while this is off.` : '') : 'Sphynx stops using it until you turn it on again.'}`, 'Turn off', () => set(false), false) : set(true);
  },
  'search-first': (id, el) => simple(el, 'Saving…', () => post('search-first', { id }), `${source(id).name} is searched first`),
  'search-sooner': (id, el) => simple(el, 'Saving…', () => post('search-sooner', { id }), `${source(id).name} moved up`),
  'remove-source': (id, el) => {
    const i = source(id), along = state.integrations.filter(x => x.destination === id), users = along.filter(x => !kind(x)?.withLibrary || Object.keys(x.values).length), back = onlyAdds(kind(i)) ? `/extensions/${i.package}` : '/sources';
    if (users.length) return openDialog(`${i.name} is still in use`, `<p>${esc(list(users.map(u => u.name)))} adds titles to it. Change or remove ${esc(users[0].name)} first.</p>`, btn('Close', 'close') + go(`Open ${users[0].name}`, `/sources/${users[0].id}`, 'primary'));
    return confirmDialog(`Remove ${i.name}?`, i.library ? `Sphynx forgets this connection and its keys.${along.length ? ` ${esc(list(along.map(x => x.name)))} ${along.length === 1 ? 'goes' : 'go'} with it.` : ''} Your files stay where they are, and watch history is kept.` : 'Sphynx forgets this connection and its keys.', 'Remove', async () => {
      if (await simple(el, 'Removing…', () => post('remove-integration', { id, confirm: true }), `${i.name} removed`)) navigate(back);
    });
  },
  'remove-tmdb': (_, el) => confirmDialog('Disconnect TMDB?', 'New videos won’t be recognized, and names and artwork stop updating. Titles you already have stay.', 'Disconnect', () => simple(el, '', () => save({ tmdb: null }, 'settings'), 'TMDB disconnected')),
  'retry-file': (key, el) => {
    const [id, retry] = key.split(' ');
    return run(el, 'Adding…', () => post('retry-library-file', { id: Number(id), retry })).then(r => { toast(r?.error ? r.error.message : 'It goes first in the next check'); if (!r?.error) loadFiles(); });
  },
  'more-files': (_, el) => run(el, 'Loading…', () => loadFiles(filesView.items.at(-1).id)),
  'reset-library': (_, el) => confirmDialog('Rebuild the catalog?', 'Titles disappear from Catro for everyone until Sphynx has read your libraries again. A backup is saved first. Files, watchlists and progress are kept.', 'Rebuild', () => simple(el, 'Starting…', () => post('reset-library', { confirm: true }))),

  person: id => personDialog(state.profiles.find(p => p.id === id)),
  'remove-person': id => {
    const p = state.profiles.find(x => x.id === id), n = devicesOf(id).length;
    return confirmDialog(`Remove ${p.name}?`, `This ${n ? `signs out ${plural(n, 'device')} and ` : ''}permanently deletes ${esc(p.name)}’s watchlist, history and progress.`, 'Remove', () => simple(null, '', () => save({ id, remove: true }, 'profile'), `${p.name} removed`));
  },
  'disable-pin': id => {
    const p = state.profiles.find(x => x.id === id), n = devicesOf(id).length;
    return confirmDialog(`Turn off ${p.name}’s PIN?`, `${n ? `This signs out ${plural(n, 'device')}. ` : ''}The watchlist and history are kept, and you can set a new PIN any time.`, 'Turn off PIN', () => simple(null, '', () => save({ pin: null }, 'settings'), 'PIN turned off'));
  },
  revoke: id => {
    const d = state.devices.find(x => x.id === Number(id));
    return confirmDialog(`Sign out ${d.name}?`, 'It needs the PIN to connect again. Videos downloaded to it stay there.', 'Sign out', () => simple(null, '', () => post('revoke', { id: d.id }), `${d.name} signed out`));
  },

  include: (id, el) => simple(el, 'Updating…', () => post('extension-include', { id })),
  restart: (id, el) => simple(el, 'Starting…', () => post('extension-restart', { id })),
  rollback: (id, el) => { const p = packageOf(id); return confirmDialog(`Go back to ${p.name} ${p.previous}?`, 'Sources and settings are kept. If the earlier version can’t use them, nothing changes.', 'Go back', () => simple(el, 'Going back…', () => post('extension-rollback', { id })), false); },
  'toggle-extension': (id, el) => {
    const p = packageOf(id), n = state.integrations.filter(i => i.package === id && i.enabled).length, set = () => simple(el, '', () => post('extension-toggle', { id }));
    return p.enabled ? confirmDialog(`Turn off ${p.name}?`, `${n ? `${plural(n, 'source')} will stop.` : 'Nothing is using it.'} Settings are kept.`, 'Turn off', set, false) : set();
  },
  'remove-extension': id => { const { title, body } = removeDialog(packageOf(id)); openDialog(title, body, btn('Cancel', 'close') + submit('Remove', 'danger-fill'), `data-form="remove-extension" data-id="${esc(id)}"`); },
  'cancel-install': () => { post('extension-cancel').catch(() => {}); navigate(route().query.get('from') === 'setup' ? '/setup/2' : '/extensions'); },
  log: async (id, el) => {
    const r = await run(el, '', () => post('extension-log', { id }));
    if (r?.error) return toast(r.error.message);
    const text = r.lines.map(l => `${new Date(l.at ?? l.time).toLocaleTimeString([], { hour12: false })}  ${l.message}`).join('\n');
    openDialog(`${packageOf(id)?.name ?? 'Extension'} log`, `<pre class="console" tabindex="0">${esc(text || 'Nothing logged since Sphynx started.')}</pre><p class="help">Saved passwords and keys are removed from logs.</p>`, (text ? btn('Copy', 'copy', text) : '') + btn('Close', 'close'));
  },
};

// ---- Forms

function fail(form, error) {
  const shownAsStep = testFailed(form, error.what ?? error.message, error.step);
  const input = error.field && form.elements[error.field];
  const box = input?.closest?.('[data-secret]');
  if (box && !$('.saved-secret', box).hidden) replaceSecret(box);
  if (input?.closest?.('.field')) {
    fieldError(input, error.fix || error.message);
    input.focus();
  } else if (!shownAsStep) { const issue = $('.issue', form); if (issue) issue.textContent = error.message; else toast(error.message); }
}
/** Save, reload, then go somewhere or stay. */
async function commit(form, label, task, then) {
  const button = $('button:not([type])', form);
  const r = await run(button, label, async () => { const r = await task(); await load(); return r; });
  if (r?.error) { if (!stale && form.isConnected) fail(form, r.error); return; }
  form.removeAttribute('data-dirty');
  if (stale) return;
  if (dialog.contains(form)) dialog.close();
  then(r);
}
function stay(message) {
  return r => { const at = scrollY; render(false); scrollTo(0, at); toast(message ?? r?.message ?? 'Saved'); };
}

const forms = {
  import: imports.submit,
  login: (form, data) => commit(form, 'Signing in…', async () => { await request('login', data); session = await request('session'); }, () => render()),
  create: (form, { password }) => commit(form, 'Creating…', async () => { await request('login', { password }); session = await request('session'); }, () => navigate('/setup/2')),
  password: (form, { currentPassword, password }) => commit(form, 'Changing…', async () => { await save({ currentPassword, password }, 'settings'); session = await request('session'); }, () => { render(false); toast('Password changed'); }),
  settings: (form, _, changed) => commit(form, 'Saving…', () => save(changed, 'settings'), stay('Saved')),
  person: (form, data) => {
    const p = state.profiles.find(x => x.id === form.dataset.id), next = form.dataset.next;
    return commit(form, 'Saving…', () => save({ ...(p && { id: p.id }), name: data.name, ...(data.pin && { pin: data.pin }) }, 'profile'), next ? () => navigate(`/setup/${next}`) : stay(p ? 'Saved' : `${data.name} added`));
  },
  tmdb: (form, _, changed) => {
    testing(form);
    return commit(form, 'Testing…', () => save(changed, 'settings'), form.dataset.next ? () => { navigate(`/setup/${form.dataset.next}`); toast('TMDB connected'); } : stay('TMDB connected'));
  },
  'download-backup': async (form, { password }) => {
    const r = await run($('button:not([type])', form), 'Preparing…', () => request('backup-download', { password }, { blob: true, minutes: 15 }));
    if (r.error) { if (!stale) fail(form, r.error); return; }
    const url = URL.createObjectURL(r), link = Object.assign(document.createElement('a'), { href: url, download: `sphynx-${new Date().toLocaleDateString('sv')}.sphynxbackup` });
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    form.reset();
    touched(form);
    toast('Backup downloaded');
  },
  restore: (form, { password }) => {
    const file = form.elements.file.files[0], send = async () => {
      const r = await restore($('button:not([type])', form), { password }, file);
      if (r.error && !stale && form.isConnected) fail(form, r.error);
    };
    return session.setup ? send() : confirmDialog('Replace everything on this server?', 'Settings, people, watch history and extensions are replaced with the ones in this file. The current state is backed up first, and Sphynx restarts.', 'Restore', send);
  },
  files: (form, data) => {
    Object.assign(filesView, data);
    remember(form);
    return run($('button:not([type])', form), 'Searching…', () => loadFiles());
  },
  'remove-extension': (form, data) => {
    const { id } = form.dataset, { name } = packageOf(id);
    return commit(form, 'Removing…', () => post('extension-remove', { id, confirm: true, deleteData: !!form.elements.deleteData?.checked }), () => { navigate('/extensions'); toast(`${name} removed`); });
  },
  install: form => run($('button:not([type])', form), 'Installing…', async () => { const r = await post('extension-install', { digest: install.review.digest, trust: true }); await load(); return r; }).then(r => {
    if (r?.error) { if (!stale) { install.error = r.error.message; render(); } return; }
    Object.assign(install, { review: null, error: null, done: r.id });
    render();
    toast(r.message);
  }),
  source(form, _, changed) {
    const { id, package: pkg, integration } = form.dataset, old = id && source(id), t = kind(old || { package: pkg, integration });
    const body = old ? { id } : { package: pkg, integration, enabled: true }, settings = {};
    for (const [key, value] of Object.entries(old ? changed : changes(form, true))) {
      if (['name', 'destination', 'indexed', 'refreshMinutes', 'watchlist'].includes(key)) body[key] = value;
      else settings[key] = value;
    }
    if (!old || Object.keys(settings).length) body.settings = settings;
    const test = !!body.settings;
    const send = () => {
      if (test) testing(form);
      return commit(form, test ? 'Testing…' : 'Saving…', () => save(body), old ? stay(old.problem ? `${old.name} is connected again` : 'Saved')
        : r => { navigate(route().parts[0] === 'setup' ? '/setup/3' : `/sources/${r.id}`); toast(`${body.name} added`); });
    };
    // Pointing a library somewhere else means reading it from the beginning.
    const moved = old?.library?.videos && t.settings.some(f => f.key in settings && (f.type === 'url' || f.type === 'text' && !/user|key/i.test(f.key)));
    return moved ? confirmDialog(`Change where ${old.name} is?`, `Sphynx reads it again from the beginning. Its ${plural(old.library.videos, 'video')} are hidden in Catro until that’s done.`, 'Save and read again', send, false) : send();
  },
};

async function choosePackage(file) {
  Object.assign(install, { review: null, error: null, done: null });
  if (!file.name.toLowerCase().endsWith('.sphynx')) install.error = `${file.name} isn’t an extension. Extensions are single files that end in .sphynx. If you downloaded a .zip, look inside it for the .sphynx file.`;
  else if (file.size > 16 * 1024 * 1024) install.error = 'The file is larger than 16 MB, which is more than Sphynx accepts.';
  else {
    const r = await run($('.drop .btn'), 'Checking…', () => request('package', file, { file: true }));
    if (r?.error) install.error = r.error.message; else install.review = r;
  }
  if (!stale) render();
}

// ---- Events

$('.skip').addEventListener('click', e => { e.preventDefault(); $('h1')?.focus(); });
document.addEventListener('click', e => {
  const el = e.target.closest('[data-do]');
  if (el && !el.disabled && el.getAttribute('aria-busy') !== 'true') actions[el.dataset.do]?.(el.dataset.id, el);
});
document.addEventListener('submit', e => {
  e.preventDefault();
  const form = e.target, handle = forms[form.dataset.form];
  if (!handle || pending || !validate(form)) return;
  const data = Object.fromEntries(new FormData(form)), { repeat } = form.elements;
  if (repeat && data.repeat !== data.password) { fieldError(repeat, 'The two passwords don’t match.'); repeat.focus(); return; }
  handle(form, data, changes(form));
});
document.addEventListener('change', e => {
  if (e.target.dataset.change === 'activity') location.hash = '/settings/activity' + (e.target.value ? '?kind=' + encodeURIComponent(e.target.value) : '');
  if (e.target.id === 'package' && e.target.files[0]) choosePackage(e.target.files[0]);
});
for (const type of ['dragover', 'dragleave', 'drop']) document.addEventListener(type, e => {
  e.preventDefault();
  const zone = e.target.closest?.('.drop');
  if (!zone) return;
  zone.classList.toggle('over', type === 'dragover');
  if (type === 'drop' && e.dataTransfer.files[0]) choosePackage(e.dataTransfer.files[0]);
});
// Details may contact the service, so they load only when someone opens them.
document.addEventListener('toggle', async e => {
  const box = e.target.open && $('[data-details]', e.target);
  if (!box || 'loaded' in box.dataset) return;
  box.dataset.loaded = '';
  const id = box.dataset.details, found = await post('integration-details', { id }).catch(() => null);
  if (found && box.isConnected && source(id)) box.innerHTML = detailRows(source(id), found);
}, true);
dialog.addEventListener('cancel', e => { if (pending) e.preventDefault(); });
addEventListener('beforeunload', e => { if (dirty()) e.preventDefault(); });

async function start() {
  session = await request('session');
  if (!session.authenticated) { render(); return; }
  if (!state) render();
  await load();
  if (['people/connect', 'setup/5'].includes(route().parts.join('/'))) startWaiting();
  render();
}
start().catch(() => { if (!state) root.innerHTML = unreachable(); });
