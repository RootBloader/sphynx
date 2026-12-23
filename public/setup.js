// First run and sign-in. Each step saves itself, so stopping midway loses nothing.
import { back, brand, btn, esc, go, head, libraries, meter, more, state, submit, textGo, typeOf } from './ui.js';
import { field, pinField } from './forms.js';
import { addPicker, sourceForm, tmdbHelp, tokenField } from './sources.js';
import { connectGuide } from './people.js';
import { restoreForm } from './settings.js';

const STEPS = ['Password', 'Library', 'Titles and artwork', 'PIN', 'Connect a device'];
const PAGES = [
  ['Welcome to Sphynx', 'Choose a password for this page. You’ll need it whenever you want to change something.'],
  ['Where are your videos?', 'Pick the kind of place. Sphynx only reads from it and never moves or changes files.'],
  ['Add titles and artwork', 'Sphynx uses The Movie Database, TMDB, to recognize your videos. It’s free.'],
  ['Choose a PIN', 'Catro asks for it the first time someone connects. Each person can have their own, and you can add more people later.'],
  ['Connect your first device', 'Sphynx reads your library in the background. You don’t have to wait for it.'],
];
const newPassword = [
  { key: 'password', type: 'secret', label: 'New password', required: true, help: 'At least 8 characters.', min: 8, max: 256, autocomplete: 'new-password' },
  { key: 'repeat', type: 'secret', label: 'New password again', required: true, autocomplete: 'new-password' },
];

export function setupPage(step = 1, pkg, id) {
  step = Math.min(5, Math.max(1, Number(step) || 1));
  const later = next => go('Do this later', `/setup/${next}`), t = pkg && typeOf(pkg, id);
  const done = next => `<div class="actions">${go('Continue', `/setup/${next}`, 'primary')}</div>`;
  let [title, text] = PAGES[step - 1], body;
  if (step === 1) body = `<form class="form" data-form="create" novalidate>${newPassword.map(f => field(f)).join('')}<div class="actions">${submit('Continue')}</div></form>${more('Restore from a backup', restoreForm(true))}`;
  if (step === 2) {
    const libs = libraries();
    if (t) { title = `Add ${t.name}`; text = t.description; body = back('Pick something else', '/setup/2') + sourceForm(pkg, t, null, { button: 'Test and continue', cancel: '' }); }
    else if (libs.length) { text = `${libs.map(i => i.name).join(', ')} ${libs.length === 1 ? 'is' : 'are'} connected. Add another or continue.`; body = addPicker(true) + done(3); }
    else body = addPicker(true) + `<div class="actions">${later(3)}</div>`;
  }
  if (step === 3) body = state.tmdb.connected ? '<p class="note">TMDB is connected.</p>' + done(4)
    : tmdbHelp + `<form class="form" data-form="tmdb" data-next="4" novalidate>${field(tokenField)}<div class="test" data-steps="tmdb" hidden></div><div class="actions">${submit('Test and continue')}${later(4)}</div></form>`;
  if (step === 4) {
    const p = state.profiles[0];
    body = p.enabled ? `<p class="note">${esc(p.name)} already has a PIN. ${textGo('Change it under People', '/people')}.</p>` + done(5)
      : `<form class="form" data-form="person" data-id="${esc(p.id)}" data-next="5" novalidate>${field({ key: 'name', type: 'text', label: 'Who is this for?', required: true, max: 40 }, p.name)}${pinField('PIN', true)}<div class="actions">${submit('Continue')}${later(5)}</div></form>`;
  }
  if (step === 5) {
    const { videos, libraryPending } = state.stats;
    body = (videos && libraryPending && state.tmdb.connected ? `<div class="notices"><div>${meter('Videos looked at', videos - libraryPending, videos)}</div></div>` : '') + connectGuide('') + `<div class="actions">${go('Finish', '/overview', 'primary')}</div>`;
  }
  return setupShell(step, `<p class="step-count">Step ${step} of 5</p>${head(title, esc(text))}${body}`);
}
export function setupShell(step, body) {
  // A step someone chose to do later isn't done. Nothing is loaded before the password exists.
  const done = state ? [true, libraries().length, state.tmdb.connected, state.profiles.some(p => p.enabled)] : [];
  return `<div class="shell"><aside class="sidebar">${brand}<ol class="steps" aria-label="Setup steps">${STEPS.map((s, n) => `<li class="${n + 1 < step && done[n] ? 'done' : ''}" ${n + 1 === step ? 'aria-current="step"' : ''}>${s}${n + 1 < step && !done[n] ? ' <span class="muted small">Later</span>' : ''}</li>`).join('')}</ol></aside>
    <main class="main" id="content"><div class="page">${body}</div></main></div>`;
}
export const gate = body => `<main class="center" id="content"><div class="gate">${brand}${body}</div></main>`;
export const loginPage = () => gate(`<h1 tabindex="-1">Sign in</h1><form class="form" data-form="login" novalidate>${field({ key: 'password', type: 'secret', label: 'Administrator password', required: true, help: 'PINs for Catro don’t work here.', autocomplete: 'current-password' })}<div class="actions">${submit('Sign in')}</div></form>${more('Forgot the password?', '<p class="note">Reset it in the server console. Your libraries and watch history are kept.</p>')}`);
export const unreachable = () => gate(`<h1 tabindex="-1">Sphynx isn’t answering</h1><p class="note">Check that it’s still running on the server computer.</p><div class="actions">${btn('Try again', 'reconnect', '', 'primary')}</div>`);
