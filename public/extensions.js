// Extensions: installed software. Connections themselves are edited under Sources.
import { ago, back, btn, bytes, esc, facts, go, head, icon, idle, notice, notices, packageOf, plural, row, rows, section, source, state, status, submit, textBtn, textGo } from './ui.js';

const using = p => state.integrations.filter(i => i.package === p.id);
const FAILED = 'Nothing else is affected. Sources that need it are paused until it runs again.';
const stateOf = p => p.missing ? status('bad', 'Files missing')
  : p.state === 'off' ? status('off', 'Turned off') : p.state === 'failed' ? status('bad', 'Stopped')
  : p.state === 'restarting' ? status('warn', 'Starting again') : using(p).length ? status('ok', 'In use') : '<span class="status">Not set up</span>';

/** The uploaded file waiting for a decision. The server keeps the file itself for ten minutes. */
export const install = { review: null, error: null, done: null };

export function extensions(id, query) {
  if (id === 'install') return installPage(query);
  if (id) return extensionPage(id);
  const line = p => row({ name: p.name, href: `/extensions/${p.id}`, text: esc(p.description), end: stateOf(p) });
  const added = state.packages.filter(p => !p.builtIn), builtIn = state.packages.filter(p => p.builtIn);
  return head('Extensions', 'Extensions teach Sphynx about more services. Each one is a single .sphynx file.', go('Install from file', '/extensions/install'))
    + section('Installed', added.length ? rows(added.map(line)) : '<p class="note">Nothing added yet. You only need an extension for services beyond the built-in ones.</p>')
    + section('Built in', rows(builtIn.map(line)), 'Updated with Sphynx');
}

function extensionPage(id) {
  const p = packageOf(id), top = back('Extensions', '/extensions');
  if (!p) return top + head('This extension was removed');
  const broken = p.state === 'failed' || p.state === 'restarting';
  let out = top + head(p.name, esc(p.description)) + notices(
    p.missing && notice('bad', 'Its files are missing', 'Your settings are saved. Install the extension again to use it.', go('Install from file', '/extensions/install', 'primary')),
    broken && notice(p.state === 'failed' ? 'bad' : 'warn', p.state === 'failed' ? 'This extension stopped working' : 'This extension stopped and is starting again', `${esc(p.lastError ?? 'It ended without saying why')}. ${FAILED}`.replace('..', '.'), btn('Start it now', 'restart', id, 'primary') + btn('See log', 'log', id)),
    p.state === 'off' && notice('info', 'Turned off', 'Your settings are saved. Nothing uses this extension until it’s on again.', btn('Turn on', 'toggle-extension', id, 'primary')),
    p.update && notice('info', `Version ${p.update} came with Sphynx`, 'Your sources and settings are kept.', btn('Update', 'include', id, 'primary')));
  for (const t of p.integrations) {
    const own = state.integrations.filter(i => i.package === id && i.integration === t.id);
    out += section(t.name, (own.length ? rows(own.map(i => row({ name: i.name, href: `/sources/${i.id}`, text: i.library ? plural(i.library.videos, 'video') : idle(i) ? 'Needs an extension that finds titles' : i.destination ? `Adds titles to ${esc(source(i.destination)?.name ?? 'a library')}` : 'Finds titles', end: idle(i) ? status('off', 'Not in use') : status(i.status, i.label) }))) : '<p class="note">Not set up yet.</p>')
      + (p.enabled && !(t.single && own.length) ? `<div class="actions">${go(own.length ? 'Add another' : 'Set up', `/sources/add/${id}/${t.id}`, own.length || broken ? '' : 'primary')}</div>` : ''), t.description);
  }
  const about = [['Version', esc(p.version)], ['Publisher', p.source === 'included' || p.builtIn ? 'Sphynx' : `${esc(p.author ?? 'Unknown')} <span class="muted">(not verified)</span>`], ['State', stateOf(p)],
    ...(p.startedAt && p.state === 'running' ? [['Running since', esc(ago(p.startedAt))]] : []), ...(p.readsFiles ? [['Reads files on this server', 'Yes']] : []), ['Fingerprint', `<span class="mono">${esc(p.digest.slice(0, 16))}</span>`]];
  out += section('About', facts(about) + `<div class="actions">${p.builtIn ? '' : go('Update from file', `/extensions/install?update=${id}`)}${p.previous ? btn(p.previous === p.version ? 'Go back to the previous file' : `Go back to ${p.previous}`, 'rollback', id) : ''}${btn('See log', 'log', id)}</div>`);
  if (p.builtIn) return out;
  return out + section(p.enabled ? 'Turn off or remove' : 'Remove', `<p class="note">Turning it off keeps everything. Removing it asks what to do with its sources.</p><div class="actions">${p.enabled ? btn('Turn off', 'toggle-extension', id) : ''}${btn('Remove', 'remove-extension', id, 'danger')}</div>`);
}

/** Shown before anything is installed. Two ways out, and keeping the data is the first. */
export function removeDialog(p) {
  const own = using(p);
  return {
    title: `Remove ${p.name}?`,
    body: own.length ? `<p>Titles that come only from ${esc(own.map(i => i.name).join(', '))} disappear from Catro.</p><label class="check"><input type="checkbox" name="deleteData"><span>Also delete ${own.length === 1 ? 'this source' : 'these sources'}, including saved keys. Otherwise they return when you install the extension again.</span></label>` : '<p>Nothing is using it.</p>',
  };
}

function installPage(query) {
  const setup = query.get('from') === 'setup', updating = packageOf(query.get('update')), { review: r, error, done } = install;
  const top = setup ? back('Where are your videos?', '/setup/2') : back(updating?.name ?? 'Extensions', updating ? `/extensions/${updating.id}` : '/extensions');
  if (done && packageOf(done)) {
    const p = packageOf(done);
    const items = p.integrations.filter(t => !setup || t.storage);
    return top + head(`${p.name} is ready`, items.length ? 'Choose what to set up. You can do the rest later.' : 'You can set it up later, under Sources.')
      + rows(items.map(t => row({ name: t.name, href: `${setup ? '/setup/2/' : '/sources/add/'}${p.id}/${t.id}`, text: esc(t.description) })))
      + `<div class="actions">${go(setup ? 'Pick something else' : 'Done', setup ? '/setup/2' : '/extensions')}</div>`;
  }
  if (!r) return top + head(updating ? `Update ${updating.name}` : 'Install an extension', 'Choose a .sphynx file you downloaded.')
    + (error ? notices(notice('bad', 'This file can’t be installed', esc(error))) : '')
    + `<form class="drop" data-form="package">${icon('file')}<div><b>Drop the file here</b><p class="muted">or</p></div><label class="btn primary" for="package">Choose file</label><input class="sr" id="package" type="file" accept=".sphynx"></form><p class="note">Nothing is installed until you confirm on the next step.</p>`;
  return top + head(r.current ? `Update ${r.name} to ${r.version}?` : `Install ${r.name}?`, r.current ? `You have ${esc(r.current)}. Your sources and settings are kept.` : esc(r.description))
    + notices(error && notice('bad', `${r.name} wasn’t installed`, esc(error), textBtn('See log', 'log', r.id)), r.older && notice('warn', 'This version is older', `You have ${esc(r.current)}. Continue only if you want to go back.`))
    + section('What it adds', rows(r.integrations.map(t => row({ name: t.name, text: esc(t.description) }))))
    + section('The file', facts([['Version', esc(r.version)], ['Publisher', `${esc(r.author ?? 'Unknown')} <span class="muted">(not verified)</span>`], ['Size', bytes(r.size)], ['Reads files on this server', r.readsFiles ? 'Yes, it asks to' : 'It doesn’t ask to'], ['Fingerprint', `<span class="mono">${esc(r.digest.match(/.{8}/g).join(' '))}</span>`]]))
    + section('Before you trust it', `${notice('warn', 'An extension is a program', 'It runs on your server and can use your network. It receives the keys you enter for its own sources. Sphynx runs it separately so a crash can’t take Sphynx down, but that isn’t a security barrier and nobody has checked this file.')}
      <form class="form" data-form="install" novalidate><div class="field"><label class="check"><input type="checkbox" name="trust" required><span>I know where this file came from and I trust it.</span></label><p class="error" role="alert"></p></div><div class="actions">${submit(r.current ? `Update ${r.name}` : `Install ${r.name}`)}${btn('Cancel', 'cancel-install')}</div></form>`);
}
