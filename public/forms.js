// Forms. Connection forms are built from what each extension describes, never by hand.
import { $, $$, btn, esc, exact, icon, more, num, submit, textBtn } from './ui.js';

export const dialog = $('#dialog');

// Restarts with every page, so the same field keeps its ID when the page is drawn again.
let uid = 0;
export const resetFields = () => { uid = 0; examples.clear(); };
/** Help that depends on the number in the field, so an example never shows an old value. */
const examples = new Map();

/**
 * @param f a setting as an extension describes it, plus `unit` for numbers, `inverted` for a
 *   toggle that shows the opposite of what is stored, and `help` as a function of the value
 * @param value the stored value, or true for one the server keeps to itself
 */
export function field(f, value, { errors, reset } = {}) {
  const id = 'f' + ++uid, error = errors?.[f.key];
  const v = f.inverted ? !value : value ?? f.default ?? '';
  if (typeof f.help === 'function') examples.set(id, f.help);
  const about = `aria-describedby="${f.help ? id + 'h ' : ''}${id}e" ${error ? 'aria-invalid="true"' : ''}`;
  const help = f.help ? `<p class="help" id="${id}h">${esc(typeof f.help === 'function' ? f.help(v) : f.help)}</p>` : '';
  const tips = f.tips?.length ? more('How do I choose?', `<ul class="tips">${f.tips.map(t => `<li>${esc(t)}</li>`).join('')}</ul>`) : '';
  const err = `<p class="error" id="${id}e" role="alert">${esc(error)}</p>`;
  const required = f.required ? 'required' : '';
  const when = f.when ? `data-when="${esc(f.when.key)}" ${f.when.filled ? 'data-filled' : `data-is="${esc(f.when.value)}"`}` : '';
  const optional = !f.required && !f.inherit && f.default === undefined && ['text', 'url', 'secret'].includes(f.type) ? ' <span class="optional">(optional)</span>' : '';
  // Required or not can depend on another field. `syncWhen` keeps both up to date.
  const needed = f.requiredWhen ? `data-needed="${esc(f.requiredWhen.key)}" data-needed-is="${esc(f.requiredWhen.value)}"` : '';
  const label = `<label for="${id}">${esc(f.label)}${optional}</label>`;
  const wrap = body => `<div class="field" ${when} ${needed}>${body}</div>`;
  switch (f.type) {
    case 'toggle':
      // A permission has to be given, so it starts empty and can't be left out.
      if (f.required) return `<div class="field" ${when}><label class="check"><input type="checkbox" name="${esc(f.key)}" data-type="toggle" required ${v ? 'checked' : ''} ${about}><span>${esc(f.label)}</span></label>${help}${err}</div>`;
      return wrap(`<label class="toggle"><span>${esc(f.label)}</span><input type="checkbox" role="switch" ${f.inverted ? 'data-inverted' : ''} name="${esc(f.key)}" data-type="toggle" ${v ? 'checked' : ''} ${about}></label>${help}${err}`);
    case 'secret': {
      const saved = value === true && !error;
      return `<div class="field" data-secret="${esc(f.key)}" ${saved ? 'data-saved' : ''} ${when} ${needed}>${label}
        <div class="saved-secret" ${saved ? '' : 'hidden'}><span>Saved and hidden</span>${textBtn('Replace', 'secret-replace', f.key)}${f.required ? '' : textBtn('Remove', 'secret-remove', f.key, 'danger')}</div>
        <div class="with-btn" ${saved ? 'hidden' : ''}><input class="input" id="${id}" type="password" name="${esc(f.key)}" data-type="secret" autocomplete="${f.autocomplete ?? 'off'}" spellcheck="false" ${f.min ? `minlength="${f.min}"` : ''} ${f.max ? `maxlength="${f.max}"` : ''} ${saved ? 'disabled' : ''} ${required} ${about}>${btn('Show', 'reveal', id)}</div>${help}${err}</div>`;
    }
    case 'number': {
      const changed = reset && v !== f.default;
      return wrap(`${label}<div class="number"><input class="input" id="${id}" type="number" inputmode="numeric" name="${esc(f.key)}" data-type="number" ${f.min === undefined ? '' : `min="${f.min}"`} ${f.max === undefined ? '' : `max="${f.max}"`} value="${esc(v)}" placeholder="${f.inherit ? 'Same as library' : ''}" ${f.inherit || f.default === undefined && !f.required ? '' : 'required'} ${about}>${f.unit ? `<span class="muted">${esc(f.unit)}${f.unit === 'minutes' ? ` <output for="${id}">${inHours(v)}</output>` : ''}</span>` : ''}${changed ? `<button type="button" class="link" data-do="default" data-id="${id}" data-value="${esc(f.default)}">Reset to ${num(f.default)}</button>` : ''}</div>${help}${tips}${err}`);
    }
    case 'select':
      return wrap(`${label}<select class="input" id="${id}" name="${esc(f.key)}" data-type="select" ${about}>${f.options.map(o => `<option value="${esc(o.value)}" ${o.value === v ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select>${help}${err}`);
    default: {
      // A saved address can contain a key, so the server may keep it to itself like a secret.
      const hidden = value === true;
      return wrap(`${label}<input class="input" id="${id}" type="${f.type === 'url' ? 'url' : 'text'}" name="${esc(f.key)}" data-type="${f.type}" value="${hidden ? '' : esc(v)}" placeholder="${hidden ? 'Saved and hidden. Type to replace it.' : f.inherit ? 'Same as library' : esc(f.placeholder)}" maxlength="${f.max ?? 4096}" autocomplete="off" autocapitalize="off" spellcheck="false" ${hidden ? 'data-hidden' : required} ${about}>${help}${err}`);
    }
  }
}

/** 1440 minutes is easier to judge as a day. */
const inHours = n => n >= 120 ? `(${exact(n * 60)})` : '';
document.addEventListener('input', ({ target: e }) => {
  if (e.type !== 'number') return;
  const out = $('output', e.parentElement), example = examples.get(e.id);
  if (out) out.textContent = inHours(e.valueAsNumber);
  // Keep the last good example while the field is empty or out of range.
  if (example && e.validity.valid && e.value) document.getElementById(e.id + 'h').textContent = example(e.valueAsNumber);
});

export function fields(schema, values = {}, opts = {}) {
  const draw = f => field(f, values[f.key], opts);
  const extra = schema.filter(f => f.advanced);
  const open = extra.some(f => opts.errors?.[f.key]);
  return schema.filter(f => !f.advanced).map(draw).join('')
    + (extra.length ? more(opts.more ?? 'More options', `<div class="form">${extra.map(draw).join('')}</div>`, open) : '');
}

export const saveBar = (text = 'You have unsaved changes.') => `<div class="savebar" hidden><p>${esc(text)}</p>${btn('Discard', 'discard')}${submit('Save')}</div>`;

const valueOf = e => e.type === 'checkbox' ? e.checked !== ('inverted' in e.dataset) : e.type === 'number' ? (e.value === '' ? null : e.valueAsNumber) : e.value;
export const named = form => [...form.elements].filter(e => e.name);

// ---- Changes

const initial = new WeakMap();
/** Remember how each form started, so only real changes are sent. */
export function remember(form) {
  syncWhen(form);
  initial.set(form, new Map(named(form).map(e => [e.name, [valueOf(e), e.disabled]])));
  form.removeAttribute('data-dirty');
}
/** Names and values that differ from what is saved. An emptied field is null. */
export function changes(form, everything = false) {
  const before = initial.get(form) ?? new Map(), changed = {};
  for (const e of named(form)) {
    if (e.closest('.field[hidden]')) continue;
    const value = valueOf(e), [was, off] = before.get(e.name) ?? [];
    if (e.disabled) continue;
    if (everything ? value !== '' && value !== null : value !== was || off) changed[e.name] = value === '' ? null : value;
  }
  for (const box of $$('[data-secret][data-removed]', form)) if (changed[box.dataset.secret] === undefined) changed[box.dataset.secret] = null;
  return changed;
}
export function touched(form) {
  const bar = form && $('.savebar', form), dirty = !!form && Object.keys(changes(form)).length > 0;
  if (form) form.toggleAttribute('data-dirty', dirty);
  if (bar) bar.hidden = !dirty;
}
export const dirty = () => !!$('form[data-dirty]');

/** A saved secret counts until it's removed, although its input stays empty. */
const filled = e => valueOf(e) !== '' && valueOf(e) !== null || !!e.closest('[data-saved]:not([data-removed])');

function syncWhen(form) {
  for (const box of $$('[data-needed]', form)) {
    const other = form.elements[box.dataset.needed], needed = !!other && String(valueOf(other)) === box.dataset.neededIs;
    $('[name]', box).required = needed;
    for (const tag of $$('.optional, [data-do="secret-remove"]', box)) tag.hidden = needed;
  }
  for (const box of $$('[data-when]', form)) {
    const other = form.elements[box.dataset.when];
    const hide = !other || ('filled' in box.dataset ? !filled(other) : String(valueOf(other)) !== box.dataset.is);
    box.hidden = hide;
    // A hidden required field must not block saving.
    for (const e of $$('[name]', box)) if (!box.matches('[data-secret]')) e.disabled = hide;
  }
}

export function replaceSecret(box, { focus, removed } = {}) {
  $('.saved-secret', box).hidden = true;
  const wrap = $('.with-btn', box), input = $('input', wrap);
  wrap.hidden = false;
  input.disabled = false;
  box.toggleAttribute('data-removed', !!removed);
  if (focus) input.focus();
  const form = box.closest('form');
  if (form) syncWhen(form);
  touched(form);
}

export function fieldError(input, text) {
  const box = input.closest('.field');
  input.setAttribute('aria-invalid', text ? 'true' : 'false');
  const err = box && $('.error', box);
  if (err) err.textContent = text;
  const group = text && input.closest('details');
  if (group) group.open = true;
}

export function validate(form) {
  for (const e of named(form)) if (e.getAttribute('aria-invalid') === 'true') fieldError(e, '');
  const bad = named(form).filter(e => e.willValidate && !e.disabled && !e.checkValidity());
  for (const e of bad) {
    const v = e.validity;
    fieldError(e, e.name === 'pin' ? 'Enter six digits.'
      : v.valueMissing ? (e.type === 'checkbox' ? 'Confirm this to continue.' : 'Fill this in to continue.')
      : v.typeMismatch ? 'Enter a full address that starts with https://.'
      : v.tooShort ? `Use at least ${e.minLength} characters.`
      : v.rangeUnderflow || v.rangeOverflow || v.badInput || v.stepMismatch ? (e.max ? `Choose a whole number from ${num(e.min)} to ${num(e.max)}.` : 'Enter a whole number.')
      : 'Check this value.');
  }
  bad[0]?.focus();
  return !bad.length;
}

export const pinField = (label, required, help = 'Six digits that nobody else here uses.') => `<div class="field"><label for="pin">${esc(label)}</label><div class="with-btn"><input class="input pin" id="pin" name="pin" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="off" aria-describedby="pinh pine" ${required ? 'required' : ''}>${btn('Suggest one', 'suggest-pin')}</div><p class="help" id="pinh">${esc(help)}</p><p class="error" id="pine" role="alert"></p></div>`;

// ---- Connection tests

const STEPS = {
  storage: ['Reach the server', 'Sign in', 'Find a video and get a link'],
  discovery: ['Reach the server', 'Sign in', 'Run a test search'],
  acquisition: ['Reach the server', 'Sign in', 'Check the account'],
  tmdb: ['Reach TMDB', 'Check the token'],
};
/** The server reports the result of the whole test, so a running test is one line. */
export function testing(form) {
  const box = $('.test', form);
  if (!box) return;
  box.hidden = false;
  box.innerHTML = `<ul class="checks" role="status"><li class="busy">${icon('busy', 'spin')}<div>Testing the connection. This can take up to 45 seconds.</div></li></ul>`;
}
export function testFailed(form, message, step) {
  const box = $('.test', form), steps = STEPS[box?.dataset.steps], at = ['reach', 'sign-in', 'content'].indexOf(step);
  if (!box) return false;
  if (!steps || at < 0) { box.hidden = true; return false; }
  box.hidden = false;
  box.innerHTML = `<ul class="checks" role="status">${steps.map((text, n) => n > at ? `<li class="todo">${icon('wait')}<div>${esc(text)}</div></li>` : n < at
    ? `<li class="ok">${icon('ok')}<div>${esc(text)}</div></li>`
    : `<li class="bad">${icon('bad')}<div>${esc(text)}<p class="small">${esc(message)}</p></div></li>`).join('')}</ul>`;
  return true;
}

// ---- Dialogs

let confirmed;
export function openDialog(title, body, foot, attrs = '') {
  dialog.innerHTML = `<form ${attrs} novalidate><header><h2 id="dialog-title">${esc(title)}</h2><button type="button" class="icon-btn" data-do="close" aria-label="Close">${icon('close')}</button></header>${body}<p class="error issue" role="alert"></p><footer>${foot}</footer></form>`;
  if (!dialog.open) dialog.showModal();
  // Canceling a dialog must leave edits on the page behind it unsaved.
  remember($('form', dialog));
  ($('.input', dialog) ?? $('footer .btn', dialog))?.focus();
}
/** `text` is markup. Cancel has the focus, so Enter never confirms by accident. */
export function confirmDialog(title, text, action, done, danger = true) {
  confirmed = done;
  openDialog(title, `<p>${text}</p>`, btn('Cancel', 'close') + btn(action, 'confirm', '', danger ? 'danger-fill' : 'primary'));
}
export const onConfirm = () => confirmed?.();
dialog.addEventListener('close', () => { if (!dialog.open) dialog.replaceChildren(); });

document.addEventListener('input', e => {
  const { form } = e.target;
  if (!form) return;
  if (e.target.getAttribute('aria-invalid') === 'true') fieldError(e.target, '');
  // A saved key is never sent to a new address. Ask for it again.
  if (e.target.dataset.type === 'url') for (const box of $$('[data-secret]', form)) if (!$('.saved-secret', box).hidden) {
    replaceSecret(box);
    $('.error', box).textContent = 'Enter this again, because the address changed.';
  }
  syncWhen(form);
  touched(form);
});
