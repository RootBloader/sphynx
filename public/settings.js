// Settings. Each group sits next to the thing it changes. Libraries keep their own interval on their own page.
import { after9, ago, back, btn, bytes, clock, duration, esc, every, exact, facts, head, kindOf, log, meter, more, num, plural, row, rows, searchesTitles, section, soon, state, status, submit } from './ui.js';
import { field, fields, saveBar } from './forms.js';

const number = (key, label, unit, help, advanced, [value, min, max] = []) => ({ key, type: 'number', label, unit, help, advanced, default: value, min, max });
const toggle = (key, label, help, advanced) => ({ key, type: 'toggle', label, help, advanced });
// Defaults and limits of timed settings come from the server.
const timed = (...args) => number(...args);

const mins = n => exact(n * 60), nine = after9(0);

// Examples are worded for any value in the field. Check the code before changing one.
const PAGES = {
  watching: { title: 'Search and Continue Watching', hint: 'What people see in Catro.',
    summary: s => `${s.librarySearchOnly ? 'Shows only titles you can play' : 'Shows all of TMDB'}, keeps titles for ${plural(s.continueWatchingDays, 'day')}`, fields: [
      toggle('librarySearchOnly', 'Only show titles you can play', 'When off, search, collections and actor pages also show TMDB titles that may be unavailable, and shows list every episode.'),
      number('continueWatchingDays', 'Keep in Continue Watching', 'days', n => `Example: a movie someone stopped halfway is hidden from Continue Watching after ${plural(n, 'day')}. Their place in it is kept.`, false, [90, 1, 365]),
    ] },
  releases: { title: 'New releases and alerts', hint: 'When new movies and episodes appear, and who hears about them. Your own files always appear.',
    summary: s => `${s.waitForHomeRelease ? 'Waits for home release' : 'Shows releases right away'}, ${s.notifyEpisodes ? 'alerts for new episodes' : 'no episode alerts'}`, fields: [
      toggle('notifyEpisodes', 'Alert for new episodes of watchlisted shows'),
      toggle('notifyUpgrades', 'Alert again when a movie arrives in 4K'),
      toggle('requireNotificationSource', 'Require a known source for alerts', 'Only send alerts when the media source can be identified, such as Blu-ray or web.'),
      toggle('waitForHomeRelease', 'Wait for the digital, disc or TV release'),
      { key: 'releaseRegion', type: 'select', label: 'Release country', options: () => state.releaseRegions.map(r => ({ value: r.code ?? r, label: region(r.code ?? r) })) },
      number('homeReleaseDays', 'If no home release date is known, wait', 'days after cinemas', n => n ? `Example: a movie that opened in cinemas on the 1st appears ${plural(n, 'day')} later.` : 'These movies appear as soon as they open in cinemas.', true, [45, 0, 365]),
      toggle('includeUnknownSources', 'Include movies with unknown sources', 'Show discovered movies even when the media source is missing. Your own files always appear.', true),
      { needsFinder: true, ...timed('releaseRetryMinutes', 'Search again for watchlisted titles every', 'minutes', n => `Example: a movie on someone’s watchlist comes out today. Sphynx searches your finders ${every(n * 60)} for the first 3 days, until it finds it.`, true) },
    ] },
  network: { title: 'Network', hint: 'Where Catro finds this server.', save: 'Saving disconnects devices for a moment.',
    summary: s => `Port ${s.port}${s.host === '0.0.0.0' ? ' on every network' : s.host.startsWith('127.') ? ', this computer only' : ` on ${s.host}`}`, fields: [
      number('port', 'Port', '', 'Changing this disconnects devices until you enter the new port in Catro. In Docker, change the published port in Compose instead.', false, [941, 1, 65535]),
      { key: 'host', type: 'text', label: 'Listen on', required: true, advanced: true, help: 'An IPv4 address. 0.0.0.0 accepts connections from your whole network. 127.0.0.1 allows this computer only. Keep 0.0.0.0 in Docker.' },
    ] },
  // Shown on the TMDB page.
  tmdb: { sections: [['Schedule', 'Finding new files is a separate step, set on each library’s page', [
    timed('libraryMetadataSeconds', 'Match new files to TMDB titles every', 'seconds', n => `Example: once a library scan finds a new file, it usually gets its title and poster within ${exact(n)}. A large import takes longer. Files already matched aren’t looked up again.`),
    timed('matchDays', 'Refresh TMDB names and artwork of your videos every', 'days', n => `Example: when TMDB gets a better poster for a movie you own, Catro shows it within about ${plural(n, 'day')}.`),
    timed('detailHours', 'Refresh TMDB details of an opened title after', 'hours', n => `Example: someone opens a movie at ${nine}. Until ${after9(n * 60)}, opening it again uses the saved description and cast. After that, Sphynx asks TMDB again.`),
    timed('searchMinutes', 'Reuse a TMDB search for', 'minutes', n => `Example: two people search for “Dune” within ${mins(n)}. Sphynx asks TMDB only once.`, true),
    { ...timed('tmdbRpm', 'TMDB request limit', 'per minute', 'Sphynx’s own limit. TMDB allows more than this.', true), tips: [
      'TMDB allows about 40 requests a second, which is 2,400 a minute, for each internet address. It can change this at any time.',
      'Keep 600 unless something else on your network also uses TMDB a lot.', 'If TMDB asks Sphynx to slow down, halve this number.'] },
  ]]] },
  // Shown under New titles.
  browsing: { sections: [
    ['Which titles', 'Popular and trending lists from TMDB', [
      number('movies', 'Movies to browse', 'titles', '', false, [1500, 0, 5000]),
      number('series', 'Series to browse', 'titles', 'Larger numbers take longer to load and check. The first pass over 1,500 movies and 750 series can take a few hours.', false, [750, 0, 5000]),
      number('metadataHours', popularLabel, 'hours', n => `Sphynx asks TMDB what’s popular ${every(n * 3600)} and updates its list. It doesn’t search your finders in this step.`, false, [24, 1, 168]),
      { ...toggle('restrictPool', 'Keep checking titles people looked up once', 'Your browse list, trending titles and watchlists are always checked. When this is off, any other title is checked again only when someone opens it or is watching it.'), inverted: true },
      timed('trendingMinutes', 'Refresh TMDB’s trending list every', 'minutes', n => `Example: a movie that becomes popular on TMDB joins the trending list within ${mins(n)}. It appears in Catro once it can be played.`, true),
      timed('trendingPages', 'Trending list size', 'pages of 20', '', true),
      timed('trendingRetryMinutes', 'Search again for missing trending titles every', 'minutes', n => `Example: a trending movie that can’t be found at ${nine} is looked for again around ${after9(n)}. Titles released in the last two weeks count too.`, true),
    ]],
    ['Search results', 'How long Sphynx trusts an answer from your finders', [
      timed('availabilityMinutes', 'Show a found title as playable for', 'minutes', n => `Example: a movie found at ${nine} stops being offered at ${after9(n)}, unless a later check finds it again.`),
      timed('recheckMinutes', 'Search again for a found title after', 'minutes', n => `Example: a movie found at ${nine} is searched for again from ${after9(n)}. Keep this shorter than the time above, so it’s found again before it expires.`),
      timed('unavailableMinutes', 'If nothing was found, search again after', 'minutes', n => `Example: a movie that can’t be found at ${nine} is looked for again around ${after9(n)}. Repeated misses wait longer, up to 3 days.`),
      timed('errorMinutes', 'If a search fails, try again after', 'minutes', n => `Example: a source doesn’t answer at ${nine}. Sphynx tries that title again around ${after9(n)}. If only that title keeps failing, it waits longer each time, up to 6 hours.`, true),
      timed('emptySeasonHours', 'Check again for first episodes after', 'hours', n => `Example: a new series has no episodes out at ${nine}. Sphynx looks for a first episode again around ${after9(n * 60)}.`, true),
      timed('providerCacheMinutes', 'Reuse a finder’s results for', 'minutes', n => `Example: a source lists the versions of a movie at ${nine}. Until ${after9(n)}, Sphynx uses that list instead of asking again. “Search again for a found title after” applies if it’s shorter.`, true),
    ]],
    ['Background searches', 'How much Sphynx searches at once', [
      number('discoverySeconds', 'Search for the next few titles every', 'seconds', n => `Sphynx searches your finders for the next few titles that are due ${every(n)}, not the whole list. Until every title has been searched for once, runs follow each other without a break. Each source also keeps to its own request limit.`, false, [30, 10, 86400]),
      timed('poolBatch', 'Titles per run', '', '', true),
      timed('renewalBatch', 'Repeat searches per run', '', '', true),
      timed('episodeBatch', 'Episodes per run', '', '0 skips episode searches.', true),
      timed('episodeAhead', 'Episodes to search ahead', '', '', true),
    ]],
  ] },
  system: { title: 'Maintenance', hint: 'The defaults suit most servers.', summary: () => 'Refresh times, jobs and cleanup', sections: [
    ['Server', 'This page and background work', [
    timed('dashboardSeconds', 'This dashboard refreshes every', 'seconds', n => `Example: when a device connects, it shows up here within about ${exact(n)} without reloading the page.`),
    number('maxJobs', 'Jobs at the same time', '', '', false, [2, 1, 8]),
    timed('cleanupHours', 'Clean up old sign-ins every', 'hours', 'Deletes sign-ins that have already expired, such as a device nobody used for 30 days. Devices in use stay signed in.', true),
    timed('maintenanceHours', 'Tidy the database every', 'hours', 'Removes old check results and extra automatic backups. People, watch history and videos aren’t touched.', true),
    ]],
  ] },
};
// Follows the saved numbers, so the name says exactly what is refreshed.
function popularLabel() {
  const { movies, series } = state.settings;
  const parts = [movies && plural(movies, 'movie'), series && `${num(series)} series`].filter(Boolean);
  return parts.length ? `Refresh TMDB’s top ${parts.join(' and ')} every` : 'Refresh TMDB’s popular titles every';
}
const region = code => { try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(code); } catch { return code; } };
function schema(list) {
  return list.filter(f => !f.needsFinder || searchesTitles()).map(f => {
    if (typeof f.label === 'function') f = { ...f, label: f.label() };
    const [value, min, max] = state.scheduleBounds[f.key] ?? [f.default, f.min, f.max];
    return f.type === 'number' ? { ...f, default: value, min, max, required: true } : typeof f.options === 'function' ? { ...f, options: f.options() } : f;
  });
}
/** The settings of one page as a form. Sections keep related fields apart but save together. */
export function settingsForm(id) {
  const { fields: list, sections, save } = PAGES[id];
  if (!sections) return `<form class="form" data-form="settings" novalidate>${fields(schema(list), state.settings, { reset: true })}${saveBar(save)}</form>`;
  return `<form data-form="settings" novalidate>${sections.map(([title, hint, list]) => section(title, `<div class="form">${fields(schema(list), state.settings, { reset: true, more: `More about “${title.toLowerCase()}”` })}</div>`, hint)).join('')}${saveBar()}</form>`;
}

export function settings(id, query) {
  if (id) return page(id, query);
  const line = key => row({ name: PAGES[key].title, href: `/settings/${key}`, text: esc(PAGES[key].summary(state.settings)) });
  return head('Settings')
    + section('Everyday', rows(['watching', 'releases', 'network'].map(line)))
    + section('Security and backups', rows([row({ name: 'Administrator password', href: '/settings/password', text: 'For this page only. PINs can’t open it.' }), row({ name: 'Backups', href: '/settings/backups', text: state.lastBackup ? `Last backup ${esc(ago(state.lastBackup))}` : 'No backup yet' })]))
    + section('Advanced', rows([line('system'), row({ name: 'Activity', href: '/settings/activity', text: 'What Sphynx did recently' }), row({ name: 'Server details', href: '/settings/server', text: 'Version, jobs, statistics and repair' })]), 'The defaults suit most servers')
    + section('Elsewhere', rows([row({ name: 'How often libraries are scanned', href: '/sources', text: 'Each library has its own time, on its own page' }), ...(searchesTitles() ? [row({ name: 'New titles', href: '/sources/new-titles', text: 'What Sphynx searches for beyond your libraries' })] : []), row({ name: 'Titles and artwork', href: '/sources/tmdb', text: 'How often new files are matched and TMDB is refreshed' })]))
    + section('This browser', `<div class="actions">${btn('Sign out', 'logout')}</div>`);
}

/** Also used on the first page of a new server, where nobody has a password yet. */
export const restoreForm = setup => `<form class="form" data-form="restore" novalidate><div class="field"><label for="backup-file">Backup file</label><input class="input" id="backup-file" name="file" type="file" accept=".sphynxbackup" required aria-describedby="backup-fileh backup-filee"><p class="help" id="backup-fileh">Ends in .sphynxbackup. Only use one you made yourself, because it can contain extensions.</p><p class="error" id="backup-filee" role="alert"></p></div>${field({ key: 'password', type: 'secret', label: 'Password of the backup', required: true, help: 'The administrator password from when you downloaded it.' })}<p class="error issue" role="alert"></p><div class="actions">${submit('Restore', setup ? 'primary' : '')}</div></form>`;

function backupsPage() {
  const line = b => row({ name: clock(b.at), text: `${esc(b.kind)}, ${bytes(b.size)}`, end: btn('Restore', 'restore-backup', b.name) });
  const all = state.backups, first = all.slice(0, 5), others = all.slice(5);
  return head('Backups', 'A backup holds your settings, people, watch history and catalog. Videos are never included.', btn('Back up now', 'backup', '', 'primary'))
    + section('On this server', all.length ? rows(first.map(line)) + (others.length ? more(plural(others.length, 'older backup'), rows(others.map(line))) : '') : '<p class="note">No backups yet.</p>', 'These only work on this server')
    + section('Keep a copy', `<p class="note">One file with everything, including your keys, certificate and extensions. Use it to move to another server or to start again if this one breaks. It’s locked with your administrator password, and can’t be opened without it.</p><form class="form" data-form="download-backup" novalidate>${field({ key: 'password', type: 'secret', label: 'Administrator password', required: true, autocomplete: 'current-password' })}<div class="actions">${submit('Download backup')}</div></form>`, 'Works on any server')
    + section('Restore from a file', restoreForm())
    + section('Automatic', `<form class="form" data-form="settings" novalidate>${fields(schema([timed('backupKeep', 'Automatic backups to keep', 'of each kind', 'Sphynx makes one before an update changes the database and before you restore another backup. 0 keeps all of them. Backups you make here and ones from before a catalog rebuild are never deleted.')]), state.settings, { reset: true })}${saveBar()}</form>`);
}

function page(id, query) {
  const top = back('Settings', '/settings');
  if (id === 'password') return top + head('Administrator password', 'Other browsers are signed out. PINs stay the same.') + `<form class="form" data-form="password" novalidate>${field({ key: 'currentPassword', type: 'secret', label: 'Current password', required: true, autocomplete: 'current-password' })}${field({ key: 'password', type: 'secret', label: 'New password', required: true, help: 'At least 8 characters.', min: 8, max: 256, autocomplete: 'new-password' })}${field({ key: 'repeat', type: 'secret', label: 'New password again', required: true, autocomplete: 'new-password' })}<div class="actions">${submit('Change password')}</div></form>`;
  if (id === 'backups') return top + backupsPage();
  if (id === 'activity') {
    const kind = query.get('kind') ?? '', kinds = [...new Set(state.activity.map(kindOf))];
    return top + head('Activity') + `<div class="filters"><div class="field"><label for="ak">Show</label><select class="input" id="ak" data-change="activity"><option value="">Everything</option>${kinds.map(k => `<option ${k === kind ? 'selected' : ''}>${esc(k)}</option>`).join('')}</select></div></div>` + log(state.activity.filter(a => !kind || kindOf(a) === kind)) + '<p class="note">Sphynx keeps the last 100 events.</p>';
  }
  if (id === 'server') return top + serverPage();
  const p = PAGES[id];
  return p?.title ? top + head(p.title, esc(p.hint)) + settingsForm(id) : top + head('Not found');
}

const JOBS = {
  'library-sync': ['Scan libraries for files', 1], 'library-metadata': ['Match files to TMDB titles', 1], 'tmdb-pool': ['Refresh TMDB’s popular titles', 1], 'tmdb-trending': ['Refresh TMDB’s trending list'], 'title-details': ['Load missing TMDB details'],
  'catalog-refresh': ['Search finders for new titles', 1], 'database-maintenance': ['Tidy the database', 1], 'session-cleanup': ['Clean up sign-ins'], acquisitions: ['Add chosen titles to a library'], 'watchlist-alerts': ['Send watchlist alerts'],
};
function serverPage() {
  const { stats: s, network: n } = state, c = s.coverage, m = c.missing, p = c.poolProgress;
  const jobs = state.jobs.filter(j => searchesTitles() || !['catalog-refresh', 'acquisitions'].includes(j.name)).map(j => {
    const [name, manual] = JOBS[j.name] ?? [j.name.startsWith('extension:') ? `Extension task: ${j.name.split(':').at(-1)}` : j.name];
    const state_ = j.status === 'running' ? status('busy', 'Running') : j.failures ? status('warn', j.failures === 1 ? 'Failed once' : `Failed ${j.failures} times`) : status('ok', 'On time');
    return `<tr><td><b>${esc(name)}</b></td><td>${state_}</td><td data-label="Last run">${esc(ago(j.lastSuccess))}</td><td data-label="Next">${esc(j.status === 'running' ? 'now' : soon(j.next))}</td><td>${manual ? btn('Run now', 'job', j.name).replace('>', ` aria-label="Run now: ${esc(name)}">`) : ''}</td></tr>`;
  });
  return head('Server details', 'For troubleshooting. Nothing here needs regular attention.')
    + section('Server', facts([['Version', esc(state.version)], ['Running for', esc(duration(state.uptime * 1000))], ['Address', `<span class="mono">${esc(state.settings.host)}:${esc(n.port)}</span>`], ['HTTPS', n.fingerprint ? 'On' : status('warn', 'Off')], ['Database', state.healthy ? status('ok', 'Healthy') : status('bad', 'Damaged')], ['Database size', bytes(state.dbBytes)]]))
    + section('Jobs', `<table class="table"><thead><tr><th>Job</th><th>State</th><th>Last run</th><th>Next</th><th><span class="sr">Action</span></th></tr></thead><tbody>${jobs.join('')}</tbody></table>`)
    + section('Statistics', [
      ['Catalog', facts([['Movies in Catro', num(state.catalog.movies)], ['Series in Catro', num(state.catalog.series)], ['Available on demand', num(s.onDemand)], ['Movies known', num(s.movies)], ['Series known', num(s.series)], ['Episodes known', num(s.episodes)], ['Items in all libraries', num(s.library)]])],
      ['New title checks', meter('Titles loaded', p.movies + p.series, state.settings.movies + state.settings.series) + meter('Checked at least once', s.checked, s.pool - m.held) + meter('Checks still valid', c.freshPool, s.pool - m.held) + meter('Found by a source', p.matched, s.pool) + meter('Can play right away', p.immediate, s.pool) + meter('Shown in Catro', p.published, s.pool) + `<p class="note">${esc(s.scanStatus)}.${c.etaMinutes ? ` About ${plural(c.etaMinutes, 'minute')} left.` : ''}</p>`],
      ['Why titles are missing', facts([['Waiting for home release', num(m.held)], ['First check pending', num(m.waiting)], ['No playable version found', num(m.unavailable)], ['Check expired', num(m.expired)], ['Retrying after an error', num(m.retry)], ['Passed, not shown yet', num(m.pending)]]) + '<p class="note">A series needs just one playable episode.</p>'],
      ['TV coverage', meter('Seasons loaded', c.loadedSeasons, c.seasons) + meter('Special seasons loaded', c.loadedSpecials, c.specials) + meter('Episodes loaded', s.episodes, Math.max(s.episodes, c.expectedEpisodes)) + meter('Episodes with air dates', c.datedEpisodes, s.episodes) + meter('Episodes checked', c.freshEpisodes, s.episodes) + meter('Available among checked', c.episodeHits, c.freshEpisodes)],
      ['Check results', facts([['Releases matched', `${num(s.matched)} of ${num(s.candidates)}`], ['Distinct releases', num(s.stored)], ['Checks recorded', num(s.checks)], ['Ready', num(s.ready)], ['Available on demand', num(s.access)], ['Can play right away', num(s.immediate)], ['Not available right away', num(s.deferred)], ['Unavailable', num(s.unavailable)], ['Expired', num(s.stale)], ['Temporary errors', num(s.errors)]])],
      ['Check activity', facts([['Titles due', num(c.due)], ['Titles with ratings', num(c.rated)], ['Checked in the last 15 minutes', num(c.recentKeys)], ['Schedule', c.lagSeconds > 60 ? `${esc(duration(c.lagSeconds * 1000))} behind` : 'On time'], ['Last run took', c.lastDurationMs == null ? 'Not run yet' : `${num(c.lastDurationMs)} ms`]])],
    ].filter(([t]) => t !== 'New title checks' || searchesTitles()).map(([t, b]) => more(t, b)).join(''))
    + section('Repair', rows([row({ name: 'Rebuild the catalog', wrap: true, text: 'Recognizes every video again. Titles disappear until it finishes. People, watch history and files are kept, and a backup is saved first.', end: btn('Rebuild', 'reset-library', '', 'danger') })]));
}
