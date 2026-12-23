// People and the devices they use.
import { ago, back, btn, esc, go, head, list, notice, notices, plural, row, rows, section, state, status, textBtn, textGo } from './ui.js';
import { field, openDialog, pinField } from './forms.js';
import { submit } from './ui.js';

export const devicesOf = id => state.devices.filter(d => d.profileId === id);
const PLATFORMS = { ios: 'iPhone or iPad', ipados: 'iPad', tvos: 'Apple TV', macos: 'Mac' };
const deviceRow = d => row({ name: d.name, text: `${esc(PLATFORMS[d.platform?.toLowerCase()] ?? d.platform ?? 'Device')}, last used ${esc(ago(d.lastSeen))}`, end: textBtn('Sign out', 'revoke', d.id, '', `Sign out ${d.name}`) });

export function people(id) {
  if (id === 'connect') return connectPage();
  const { profiles } = state, others = state.devices.filter(d => !profiles.some(p => p.id === d.profileId));
  return head('People', 'Everyone has their own PIN, watchlist and history. Devices connect with the PIN.', go('Connect a device', '/people/connect', 'primary'))
    + profiles.map(p => {
      const devices = devicesOf(p.id);
      return section(p.name, (devices.length ? rows(devices.map(deviceRow)) : `<p class="note">${p.enabled ? 'No devices connected.' : 'Set a PIN before connecting a device.'}</p>`)
        + `<div class="actions">${btn(p.enabled ? 'Change name or PIN' : 'Set PIN', 'person', p.id)}</div>`, p.enabled ? '' : 'Can’t sign in yet');
    }).join('')
    + (others.length ? section('Other devices', rows(others.map(deviceRow)), 'Not linked to a person') : '')
    + section('Someone else?', profiles.length < 8 ? `<div class="actions">${btn('Add person', 'person')}</div>` : '<p class="note">Sphynx supports up to 8 people.</p>', profiles.length < 8 ? `${profiles.length} of 8` : '');
}

export function personDialog(p) {
  const signedOut = p && devicesOf(p.id).length;
  openDialog(p ? `Change ${p.name}` : 'Add a person', `<div class="form">${field({ key: 'name', type: 'text', label: 'Name', required: true, max: 40 }, p?.name)}${pinField(p?.enabled ? 'New PIN' : 'PIN', !p?.enabled,
    p?.enabled ? `Leave empty to keep the current one.${signedOut ? ` A new PIN signs out ${plural(signedOut, 'device')}.` : ''} They can also change it in Catro.` : undefined)}</div>`,
    (p && p.id !== 'default' ? textBtn('Remove person', 'remove-person', p.id, 'danger') : p?.enabled ? textBtn('Turn off PIN', 'disable-pin', p.id, 'danger') : '')
      + btn('Cancel', 'close') + submit(p ? 'Save' : 'Add person'), `data-form="person" data-id="${esc(p?.id)}"`);
}

// ---- Connecting a device

/** Devices that were already there when the page opened. Anything else is the new one. */
let before;
export const startWaiting = () => { before = new Set(state.devices.map(d => d.id)); };
const arrived = () => before && state.devices.find(d => !before.has(d.id));

function connectPage() {
  return back('People', '/people') + head('Connect a device', 'Do this on the iPhone, iPad, Mac or Apple TV you want to watch on.') + connectGuide(go('Done', '/people', 'primary'));
}
export function connectGuide(done) {
  const { network: n, settings: s } = state, who = state.profiles.filter(p => p.enabled), device = arrived();
  if (!who.length) return notices(notice('warn', 'Set a PIN first', 'Catro asks for a PIN when it connects.', btn('Set PIN', 'person', 'default', 'primary')));
  const addresses = n.docker ? [] : n.addresses;
  const blocked = s.host.startsWith('127.') && !n.docker && notice('warn', 'Other devices can’t reach this server yet', 'It only accepts connections from this computer.', go('Change network settings', '/settings/network', 'primary'));
  const address = addresses.length && !blocked ? addresses.map(a => `<div class="value"><output>${esc(a)}:${esc(n.port)}</output>${btn('Copy', 'copy', `${a}:${n.port}`)}</div>`).join('')
    : `<p>Use the address of the computer that runs Sphynx and port ${esc(n.port)}.${n.docker ? ' If Docker publishes another port, use that one.' : ''}</p>`;
  return notices(blocked) + `<ol class="guide">
    <li><h2>Open Catro and choose Sphynx</h2><p>Then enter ${addresses.length > 1 ? 'the address on the same network as the device' : 'this address'}.</p>${address}</li>
    <li><h2>Enter a PIN</h2><p>The PIN decides who is watching. Use the one for ${esc(list(who.map(p => p.name), 'or'))}. ${textGo('Forgot it? Change it under People', '/people')}.</p></li>
    ${device ? `<li><h2>${esc(device.name)} is connected</h2><p>${status('ok', 'Open Library in Catro and press Play on any title.')}</p><div class="value">${btn('Connect another', 'wait-again')}${done}</div></li>`
      : `<li><h2>Wait for it to appear here</h2><p>${status('busy', 'Waiting for a new device')}</p></li>`}</ol>`;
}
