// Sources: every connection. Libraries, titles and artwork, and places to find new titles.
import { adders, ago, back, btn, bytes, clock, duration, esc, exact, facts, finders, go, head, icon, idle, kind, libraries, libraryText, list, meter, more, notice, notices,
  num, onlyAdds, packageOf, plural, row, rows, running, section, shown, soon, source, state, status, submit, textGo, typeOf, types, searchesTitles } from './ui.js';
import { field, fields, saveBar } from './forms.js';
import { settingsForm } from './settings.js';
import { importsLink, importsPage } from './imports.js';

const statusOf = i => status(i.status, i.label);
const purpose = t => t.storage ? 'storage' : t.discovery ? 'discovery' : 'acquisition';
const unrecognized = () => state.stats.libraryUnmatched + state.stats.libraryFailed;

export function sources(id, sub, name) {
  if (id === 'add') return sub && name ? addForm(sub, name) : addPicker();
  if (id === 'add-finder') return finderPicker();
  if (id === 'tmdb') return tmdbPage();
  if (id === 'files') return filesPage();
  if (id === 'imports') return importsPage();
  if (id === 'new-titles') return newTitlesPage();
  if (id) return sourcePage(id);
  const libs = libraries(), orphans = state.integrations.filter(i => !i.library && !kind(i)), missing = unrecognized();
  return head('Sources', 'Where your videos, titles and artwork come from. Videos always play straight from the source, never through Sphynx.', importsLink())
    + section('Libraries', libs.length
      ? rows(libs.map(i => row({ name: i.name, href: `/sources/${i.id}`, text: esc(libraryText(i)), end: statusOf(i) }))) + `<div class="actions">${go('Add library', '/sources/add')}${missing ? textGo(`Review ${plural(missing, 'unrecognized video')}`, '/sources/files') : ''}</div>`
      : `<div class="empty"><h3>No libraries yet</h3><p>A library is a place that already holds your videos, such as a Nextcloud folder or an S3 bucket.</p>${go('Add library', '/sources/add', 'primary')}</div>`, 'Places that hold your videos')
    + section('Titles and artwork', rows([row({ name: 'TMDB', href: '/sources/tmdb', text: 'Names, posters and episode details', end: tmdbStatus() })]))
    + newTitles()
    + (orphans.length ? section('Extension missing', rows(orphans.map(i => row({ name: i.name, href: `/sources/${i.id}`, text: 'Its settings are saved', end: statusOf(i) })))) : '');
}
export const tmdbStatus = () => !state.tmdb.connected ? status('warn', 'Not connected')
  : state.tmdb.status === 'error' ? status('bad', 'Not connecting') : status('ok', 'Connected');

/** Hidden until an extension can find titles. Only what finds titles is listed. What adds them is set up on its extension’s page. */
function newTitles() {
  if (!finders().length) {
    const unused = state.packages.find(p => p.enabled && !p.missing && p.integrations.some(t => t.discovery));
    return unused ? section('New titles', notice('warn', 'Nothing is looking for new titles', `Set up the ${esc(unused.name)} extension, or turn it off.`, go('Open extension', `/extensions/${unused.id}`)), 'Titles beyond your libraries') : '';
  }
  const looking = finders().filter(i => i.enabled), adding = adders().filter(i => i.enabled && kind(i).checks);
  const chain = adding.map(i => `${i.name} adds the version they pick to ${source(i.destination)?.name ?? 'a library'}`);
  const first = looking.filter(i => i.search === 'first'), backups = looking.filter(i => i.search === 'backup');
  const text = looking.length && adding.length ? `<p class="note">When someone opens a title you don’t have, Sphynx looks in ${esc(list((first.length ? first : looking).map(i => i.name)))}.${backups.length ? ` If nothing there can play, it tries ${esc(backups.map(i => i.name).join(', then '))}.` : ''} ${esc(list(chain))}.</p>`
    : looking.length && state.imports ? `<p class="note">Choose a movie or episode in ${textGo('Library imports', '/sources/imports')}. It appears in Catro once the video is ready.</p>`
    : looking.length ? notice('warn', 'Nothing can add these titles yet', 'Sphynx can find titles but has nowhere to put them. Set up an extension that adds them to a library.', go('See extensions', '/extensions'))
    : '<p class="note">Turn one of these on to look for titles you don’t have yet.</p>';
  return section('New titles', text + rows([
    ...finders().map(i => row({ name: i.name, href: `/sources/${i.id}`, text: searchText(i), end: statusOf(i) })),
    ...(searchesTitles() ? [row({ name: 'What to search for and how often', href: '/sources/new-titles', text: esc(scanText()) })] : []),
  ]) + `<div class="actions">${go('Add source', '/sources/add-finder')}</div>`, 'Titles beyond your libraries');
}
const searchText = i => i.search === 'backup' ? i.watchlist ? 'Backup, also searched in the background for watchlists' : 'Backup, searched only when someone opens a title and nothing else has it'
  : i.search === 'first' && finders().filter(x => x.search).length > 1 ? 'Searched first, and in the background' : 'Finds titles';
/** Which finder is asked first. Only worth showing when there is a choice. */
function searchOrder(i) {
  const all = finders().filter(x => x.search), first = all.filter(x => x.search === 'first'), backups = all.filter(x => x.search === 'backup');
  if (!i.search || all.length < 2) return '';
  const primary = btn('Search this first', 'search-first', i.id), others = esc(list(first.filter(x => x !== i).map(x => x.name)));
  return section('When it’s searched', i.search === 'backup'
    ? `<p class="note">This is a backup. Sphynx searches it only when someone opens a title and ${esc(list([...first, ...backups.slice(0, backups.indexOf(i))].map(x => x.name)))} found nothing that can play. ${i.watchlist ? 'Background checks use it only for titles on a watchlist.' : 'Background checks never use it.'}</p><div class="actions">${primary}${backups.indexOf(i) > 0 ? btn('Move up', 'search-sooner', i.id) : ''}</div>`
    : others ? `<p class="note">Sphynx searches this and ${others} at the same time, also in the background. Choose one to search first and the others become backups, searched only when it finds nothing.</p><div class="actions">${primary}</div>`
    : `<p class="note">Sphynx searches this first and uses it for background checks. ${esc(list(backups.map(x => x.name)))} ${backups.length === 1 ? 'is its backup' : 'are its backups'}.</p>`);
}
function scanText() {
  const { scanStatus, checked, coverage: { missing, etaMinutes }, pool } = state.stats;
  const held = pool - missing.held;
  return scanStatus === 'Up to date' ? `Up to date, ${plural(held, 'title')} checked, next look within ${duration(state.settings.discoverySeconds * 1000)}` : `${scanStatus}. ${num(checked)} of ${num(held)} checked${etaMinutes ? `, about ${plural(etaMinutes, 'minute')} left` : ''}`;
}
export const newTitlesForm = () => settingsForm('browsing');
function newTitlesPage() {
  if (!searchesTitles()) return back('Sources', '/sources') + head('New titles')
    + `<p class="note">Sphynx shows only what’s in your libraries. It looks for other titles only when an extension that can search and one that can add them are both set up and turned on.</p><div class="actions">${go('See extensions', '/extensions')}</div>`;
  return back('Sources', '/sources') + head('What to search for and how often', 'Which new titles Sphynx keeps ready, how often it searches your finders for them, and how long it trusts the answer. Your own videos never depend on this.', running('catalog-refresh') ? '' : btn('Search now', 'job', 'catalog-refresh'))
    + section('Now', `<p class="note">${esc(scanText())}.</p>`)
    + settingsForm('browsing');
}

// ---- Adding

const kindRows = (kinds, base) => rows(kinds.map(t => {
  const taken = t.single && state.integrations.some(i => i.package === t.package.id && i.integration === t.id);
  return row({ name: t.name, href: taken ? '' : `${base}${t.package.id}/${t.id}`, text: esc(t.description), end: taken ? '<span class="status">Already set up</span>' : t.package.builtIn ? '' : '<span class="status">Extension</span>' });
}));
// Most people start with a Nextcloud folder.
const common = t => Number(t.package.id === 'webdav');
export function addPicker(setup) {
  const body = kindRows(types().filter(t => t.storage).toSorted((a, b) => common(b) - common(a)), setup ? '/setup/2/' : '/sources/add/')
    + `<p class="note">Using something else? ${textGo('Install an extension', setup ? '/extensions/install?from=setup' : '/extensions')} that supports it.</p>`;
  return setup ? body : back('Sources', '/sources') + head('Where are your videos?', 'Pick the kind of place. Sphynx only reads from it and never moves or changes files.') + full() + body;
}
const full = () => state.integrations.length >= 32 ? notices(notice('warn', 'That’s the limit', 'Sphynx supports up to 32 sources. Remove one to add another.', go('See sources', '/sources'))) : '';
function finderPicker() {
  const kinds = types().filter(t => t.discovery);
  return back('Sources', '/sources') + head('Add a place to search') + full()
    + (kinds.length ? kindRows(kinds, '/sources/add/') : '<div class="empty"><h3>No extension can do this yet</h3><p>Install one first.</p></div>')
    + `<p class="note">Looking for another service? ${textGo('See extensions', '/extensions')}.</p>`;
}
const backToExtension = pkg => back(packageOf(pkg)?.name ?? 'Extensions', packageOf(pkg) ? `/extensions/${pkg}` : '/extensions');
function addForm(pkg, id) {
  const t = typeOf(pkg, id);
  if (!t || !packageOf(pkg).enabled) return back('Sources', '/sources') + head('That extension isn’t available', 'Install it or turn it on first, then try again.', go('See extensions', '/extensions', 'primary'));
  return (onlyAdds(t) ? backToExtension(pkg) : t.storage ? back('Where are your videos?', '/sources/add') : back('Add a place to search', '/sources/add-finder')) + head(onlyAdds(t) ? `Set up ${t.name}` : `Add ${t.name}`, esc(t.description)) + full()
    + sourceForm(pkg, t, undefined, onlyAdds(t) ? { cancel: go('Cancel', `/extensions/${pkg}`) } : {});
}

/** Libraries that this kind of connection may add videos to. */
const targets = (pkg, t) => libraries().filter(i => !t.destinations || i.package === pkg && t.destinations.includes(i.integration));

/** One form for every service, built from the extension's own description. */
export function sourceForm(pkg, t, i, { errors, button = 'Test and add', cancel = go('Cancel', '/sources') } = {}) {
  let form = field({ key: 'name', type: 'text', label: 'Name', required: true, max: 60, help: i ? '' : 'Only you see this.' }, i?.name ?? suggestion(t.name), { errors });
  if (t.acquisition) {
    const libs = targets(pkg, t);
    if (!libs.length) {
      const needed = types().filter(x => x.storage && (!t.destinations || x.package.id === pkg && t.destinations.includes(x.id)));
      return notice('info', `Add a ${needed.length === 1 ? needed[0].name : 'library'} first`, `${esc(t.name)} needs a library to add titles to.`, needed.length === 1 ? go(`Add ${needed[0].name}`, `/sources/add/${pkg}/${needed[0].id}`, 'primary') : go('Add library', '/sources/add', 'primary'));
    }
    const help = t.requests && t.destinations?.length ? 'Background imports use this library’s account and address.'
      : t.requests ? 'Choose the library that reads the folder where this service puts imported videos.' : 'Titles you play for the first time are added here.';
    form += field({ key: 'destination', type: 'select', label: 'Add new titles to', options: libs.map(l => ({ value: l.id, label: l.name })), help }, i?.destination ?? libs[0].id, { errors });
  }
  const schema = t.settings;
  form += fields(schema.filter(f => !f.advanced), i?.values, { errors });
  if (t.storage) {
    if (packageOf(pkg).integrations.some(x => x.acquisition)) form += field({ key: 'indexed', type: 'toggle', label: 'Show the videos already in it', default: true, help: 'When off, Sphynx never lists this library. It can still add a title there and play it, but forgets the file about a day later.' }, i?.indexed);
    const { default: usual, min } = t.refresh;
    form += field({ key: 'refreshMinutes', type: 'number', ...(packageOf(pkg).integrations.some(x => x.acquisition) && { when: { key: 'indexed', value: true } }), label: 'Scan this library for new files every', unit: 'minutes', default: usual, min, max: 1440, required: true,
      help: n => `Example: Sphynx sees a video you add now within about ${exact(n * 60)}, then matches it to a TMDB title. ` + (i?.library?.reportsChanges || !i && t.reportsChanges ? `Only for this library. ${i ? 'While' : 'If the server can report changes and'} nothing changed, a scan is one small request, so short times are fine.` : 'Only for this library. Every scan reads the whole list. If that is slow, Sphynx waits ten times as long as the last one took.') }, i?.refreshMinutes, { reset: !!i, errors });
  }
  if (i?.search === 'backup') form += field({ key: 'watchlist', type: 'toggle', label: 'Use this backup for watchlist scanning', default: true, help: 'Sphynx also searches it in the background for titles on someone’s watchlist when the sources before it found nothing, so alerts can arrive for what only this source has. These searches stay within the limit for this source. Opening a title can still go past it.' }, i.watchlist, { errors });
  form += fields(schema.filter(f => f.advanced), i?.values, { errors });
  return `<form class="form" data-form="source" data-package="${esc(pkg)}" data-integration="${esc(t.id)}" data-id="${esc(i?.id)}" novalidate>${form}
    <div class="test" data-steps="${purpose(t)}" hidden></div>${i ? saveBar('Sphynx tests a changed connection before saving.') : `<div class="actions">${submit(button)}${cancel}</div>`}</form>`;
}
function suggestion(name) {
  const used = new Set(state.integrations.map(i => i.name));
  for (let n = 1; ; n++) { const next = n > 1 ? `${name} ${n}` : name; if (!used.has(next)) return next; }
}

// ---- One connection

function sourcePage(id) {
  const i = source(id);
  if (!i) return back('Sources', '/sources') + head('This source was removed');
  const t = kind(i), pkg = packageOf(i.package), off = i.status === 'off', { library } = i;
  const top = onlyAdds(t) ? backToExtension(i.package) : back('Sources', '/sources');
  if (!t) return top + head(i.name) + notices(notice('bad', 'Its extension is missing', 'Your settings are saved. Install the extension again to use this source.', go('See extensions', '/extensions', 'primary'))) + removal(i, t);
  const actions = off ? '' : (i.importsEnabled ? importsLink() : '') + btn('Test connection', 'test', i.id) + t.actions.map(a => btn(a.label, 'source-action', `${i.id} ${a.id}`)).join('');
  const add = t.requests && !t.checks ? 'Can import titles you select on the dashboard' : 'Adds the titles people pick';
  let out = top + head(i.name, library ? `${esc(t.name)}. ${esc(libraryText(i))}.` : t.acquisition ? `${esc(t.name)}. ${add} to ${esc(source(i.destination)?.name ?? 'a library')}.` : `${esc(t.name)}. Finds titles you don’t have yet.`, i.problem ? '' : actions);
  const stopped = pkg.state === 'failed' || pkg.state === 'restarting';
  out += notices(
    i.problem && notice(i.status === 'bad' ? 'bad' : 'warn', i.problem.title, `${esc(i.problem.fix)}${library?.videos ? ` The ${plural(library.videos, 'video')} Sphynx already found ${library.videos === 1 ? 'stays' : 'stay'} listed.` : ''}${i.problem.since ? ` <span class="muted">Since ${esc(clock(i.problem.since))}.</span>` : ''}`,
      (i.problem.field ? btn('Enter it again', 'focus-problem', i.problem.field, 'primary') : '') + btn('Try again', 'test', i.id)),
    stopped && notice('bad', `The ${pkg.name} extension stopped`, 'Your settings are saved. Nothing uses this source until it runs again.', go('Open extension', `/extensions/${pkg.id}`, 'primary')),
    idle(i) && notice('info', 'Not in use', 'It starts working when an extension that finds titles is set up.', go('See extensions', '/extensions')),
    off && notice('info', i.enabled ? `The ${pkg.name} extension is turned off` : 'Turned off', 'Your settings are saved. Nothing uses this source until it’s on again.', i.enabled ? go('Open extension', `/extensions/${pkg.id}`) : btn('Turn on', 'toggle-source', i.id, 'primary')),
    i.pausedByService && !off && !i.problem && notice('warn', 'The service asked Sphynx to slow down', 'Sphynx waits as long as it asked, then continues on its own. If this keeps happening, lower the limit below.'),
    i.pacing && !i.pausedByService && !off && !i.problem && notice('info', 'Pacing background searches', `This is your own limit, not a problem with the service. You allow ${num(i.perMinute)} searches a minute, and background checks and opened titles have used what background checks may use. Those checks continue on their own once the budget recovers, which takes longer after many titles were opened. Opening a title still searches right away.`),
    library?.relist && !off && !i.problem && notice('info', 'Reading it again', 'The connection changed, so its videos are hidden until Sphynx has read it once.'),
  );
  if (library && shown(i) && library.videos) {
    const left = library.videos - library.reviewed, missing = library.reviewed - library.matched;
    out += section('Videos', (left > 0 && !off ? meter('Videos looked at', library.reviewed, library.videos) : '') + rows([
      row({ name: `${plural(library.matched, 'video')} recognized`, text: 'Shown in Catro' }),
      ...(missing > 0 ? [row({ name: `${plural(missing, 'video')} not recognized`, href: '/sources/files', text: 'See why and what to do' })] : []),
    ]) + (off ? '' : `<div class="actions">${btn('Scan now', 'scan', i.id)}</div>`), i.problem ? `Last read ${ago(library.listedAt)}` : left > 0 ? 'New videos are recognized automatically' : 'Library up to date');
  } else if (library && shown(i) && !off) out += section('Videos', `<p class="note">${library.scanning ? 'Reading the library. Videos appear here as they’re found.' : 'No videos found yet.'}</p><div class="actions">${btn('Scan now', 'scan', i.id)}</div>`);
  if (library) {
    const companions = adders().filter(a => a.destination === i.id && typeof kind(a).requests === 'string');
    if (companions.length) out += section('Adding titles', rows(companions.map(a => row({
      name: a.name, href: `/sources/${a.id}`,
      text: a.importsEnabled ? 'Background imports are on' : 'Background imports are off',
    }))));
  }
  if (t.discovery && !off) out += searchOrder(i);
  const saved = i.problem?.field ? { [i.problem.field]: 'The service rejected this. Enter it again.' } : undefined;
  out += section('Connection', sourceForm(i.package, t, i, { errors: saved }));
  if (!off) out += section('Details', more('Show technical details', `<div data-details="${esc(i.id)}">${facts(basics(i, t, pkg))}</div><p class="note">Reported by the ${esc(pkg.name)} extension.</p>`));
  return out + removal(i, t);
}
const removal = (i, t) => section(i.enabled && t ? 'Turn off or remove' : 'Remove', `<p class="note">${i.library ? 'Your files stay where they are. Titles found only here disappear from Catro.' : 'Titles that depend on this source may disappear from Catro.'}</p><div class="actions">${i.enabled && t ? btn('Turn off', 'toggle-source', i.id) : ''}${btn('Remove', 'remove-source', i.id, 'danger')}</div>`);

function basics(i, t) {
  const { library: l, metrics: m } = i;
  return [
    ...(l ? [['Items listed', num(l.items)], ['Last change found', esc(ago(l.listedAt))], ['Last checked', esc(ago(l.checkedAt))], ['Detects changes cheaply', l.reportsChanges ? 'Yes' : 'No'], ['How Catro plays it', esc(t.delivery ?? 'Direct link')]] : []),
    ...(m ? [['Last answer', esc(ago(m.lastSuccess))], ['Last search', esc(ago(m.lastRun))], ['Releases found', num(m.discovered)], ['Matched to titles', num(m.matched)], ['Errors', num(m.errors)], ['Response time', m.latency == null ? 'Unknown' : `${num(m.latency)} ms`]] : []),
    ...(t.acquisition ? [['Being prepared', num(i.pending)]] : []),
  ];
}
/** Anything an extension reports, as plain rows. Values can be nested. */
export function detailRows(i, { about, diagnostics }) {
  const words = key => key.includes(' ') ? key : key.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/[_-]/g, ' ').toLowerCase().replace(/^./, c => c.toUpperCase());
  const show = v => typeof v === 'boolean' ? (v ? 'Yes' : 'No') : typeof v === 'number' ? (v > Date.now() ? `in ${duration(v - Date.now())}` : v > 1e12 ? ago(v) : num(v)) : String(v).slice(0, 300);
  const { planName, subscribed, expiresAt, id } = about ?? {};
  const account = [id && ['Account', esc(id)], planName && ['Plan', esc(planName)], typeof subscribed === 'boolean' && ['Subscription', subscribed ? 'Active' : 'Not active'],
    expiresAt && ['Renews or ends', esc(new Date(expiresAt).toLocaleDateString())]].filter(Boolean);
  // Extensions may nest raw numbers for other tools. Only plain values belong here.
  const plain = Object.entries(diagnostics ?? {}).filter(([, v]) => v !== null && v !== '' && typeof v !== 'object').map(([key, v]) => [words(key), esc(show(v))]);
  return facts([...basics(i, kind(i)), ...account, ...plain].slice(0, 60));
}

// ---- TMDB

export const tmdbHelp = '<p class="note">Sign in at <a href="https://www.themoviedb.org/settings/api" target="_blank" rel="noreferrer">themoviedb.org</a>, open Settings, then API, and copy the read access token. A free account is enough.</p>';
export const tokenField = { key: 'tmdb', type: 'secret', label: 'Read access token', required: true, help: 'The long one, not the short API key.' };
function tmdbPage() {
  const { connected, status: s, lastSuccess } = state.tmdb, bad = connected && s === 'error';
  return back('Sources', '/sources') + head('TMDB', 'Sphynx uses The Movie Database to recognize your videos and show names, posters and episode details.', connected ? btn('Test connection', 'test', 'tmdb') + btn('Refresh popular titles now', 'job', 'tmdb-pool') : '')
    + (bad ? notices(notice('bad', 'TMDB isn’t answering correctly', 'Enter a new token, or try again later. Titles you already have stay.')) : '')
    + section('Credits', '<div class="tmdb-credit"><a href="https://www.themoviedb.org/" target="_blank" rel="noreferrer"><img src="tmdb.svg" width="72" height="52" alt="The Movie Database"></a><p class="note">This product uses the TMDB API but is not endorsed or certified by TMDB.</p></div>')
    + (connected ? section('Status', facts([['Connection', tmdbStatus()], ['Titles known', num(state.stats.movies + state.stats.series)], ['Last updated', esc(ago(lastSuccess))]])) : '')
    + section('Access', (connected ? '' : tmdbHelp) + `<form class="form" data-form="tmdb" novalidate>${field(tokenField, connected || undefined)}<div class="test" data-steps="tmdb" hidden></div>${connected ? saveBar('Sphynx tests the token before saving.') : `<div class="actions">${submit('Test and connect')}</div>`}</form>`)
    + (connected ? settingsForm('tmdb') + section('Disconnect', `<p class="note">Titles and artwork stop updating, and new videos aren’t recognized.</p><div class="actions">${btn('Disconnect', 'remove-tmdb', '', 'danger')}</div>`) : '');
}

// ---- Videos

const FILTERS = [['issues', 'Needs attention'], ['unmatched', 'Not recognized'], ['pending', 'Waiting to be recognized'], ['failed', 'TMDB lookup failed'], ['unavailable', 'Recognized but missing'], ['all', 'All videos']];
const ADVICE = {
  pending: ['Waiting to be recognized', 'Sphynx gets to it on its own. Searching for its title in Catro moves it to the front.'],
  failed: ['TMDB didn’t answer', 'Sphynx has stopped trying. Test TMDB under Sources, then choose Try again.'],
  retrying: ['TMDB didn’t answer', 'Sphynx tries again on its own.'],
  refreshFailed: ['Could not be confirmed again', 'The last match still works. Test TMDB under Sources before trying again.'],
  filename: ['File name is unclear', 'Rename it to something like Movie (2020).mkv or Show (2020) S01E02.mkv.'],
  unmatched: ['No single match on TMDB', 'Check the year and the episode number in the file name.'],
  skipped: ['Sample or extra', 'Sphynx skips these on purpose.'],
  missing: ['Not ready to play', 'The library reports this file as missing or unfinished. Check it there, then scan the library again.'],
  stale: ['Not seen recently', 'Sphynx couldn’t confirm this file is still there. Check its library, then scan the library again.'],
  ready: ['Recognized', 'Available in Catro.'],
  hidden: ['Recognized', 'Not shown in Catro yet.'],
};
export const filesView = { query: '', filter: 'issues', items: null, more: false };
export function filesPage() {
  const { query, filter, items } = filesView;
  return back('Sources', '/sources') + head('Videos', 'Find out why a video isn’t showing in Catro.')
    + `<form class="filters" data-form="files" novalidate><div class="field"><label for="fq">Title, file or folder</label><input class="input" id="fq" type="search" name="query" maxlength="100" autocomplete="off" value="${esc(query)}"></div>
      <div class="field"><label for="fs">Show</label><select class="input" id="fs" name="filter">${FILTERS.map(([k, l]) => `<option value="${k}" ${k === filter ? 'selected' : ''}>${l}</option>`).join('')}</select></div>${submit('Search', '')}</form>
      <div id="files" role="status">${items ? fileRows() : '<p class="note">Loading…</p>'}</div>
      <p class="note">Sphynx looks up each video once. It tries again when you rename or move the file, after an update that understands more names, or when you choose Try again. If TMDB doesn’t answer, it tries up to three more times.</p>`;
}
export function fileRows() {
  const { items, filter, query, more: next } = filesView;
  if (!items.length) return filter === 'issues' && !query ? '<div class="empty"><h3>Nothing needs attention</h3><p>Every video was recognized. Choose All videos to see the rest.</p></div>'
    : '<div class="empty"><h3>No videos match</h3><p>Try another word or choose All videos.</p></div>';
  return rows(items.map(f => {
    const [title, advice] = ADVICE[f.reason === 'failed' && (f.automatic || f.queued) ? 'retrying' : f.reason === 'ready' && f.visible === false ? 'hidden' : f.reason] ?? ADVICE.pending;
    const match = f.title && `${f.title}${f.episode ? ' ' + f.episode : ''}`;
    const about = [f.source, f.folder, f.size && bytes(f.size)].filter(Boolean).join(' · ');
    return row({ name: f.name, wrap: true,
      text: `<b>${esc(match && f.reason === 'ready' ? `Recognized as ${match}` : match ? `${match}: ${title.toLowerCase()}` : title)}.</b> ${esc(advice)}${f.automatic ? ` Next try ${esc(soon(f.automatic.at))}, ${f.automatic.attempt} of 3.` : ''}<br>${esc(about)}`,
      end: f.queued ? status('wait', 'Goes first in the next check') : f.retry ? btn('Try again', 'retry-file', `${f.id} ${f.retry}`) : '' });
  })) + (next ? `<div class="actions">${btn('Show more', 'more-files')}</div>` : '');
}
