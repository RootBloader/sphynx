// Only the administrator can start an import. Looking up a title or version never adds it.
import { $, ago, back, btn, bytes, esc, go, head, plural, row, rows, section, state, status, submit, toast } from './ui.js';
import { confirmDialog, dialog, field, openDialog } from './forms.js';

const phases = {
  queued: ['wait', 'Queued'], preparing: ['busy', 'Preparing'], transferring: ['busy', 'Transferring'],
  processing: ['busy', 'Processing'], ready: ['ok', 'Ready'], failed: ['bad', 'Failed'], cancelled: ['off', 'Cancelled'],
};
const active = job => !['ready', 'failed', 'cancelled'].includes(job.state);
export const importing = () => state.imports?.some(active);
export const importsLink = () => state.imports ? go('Library imports', '/sources/imports') : '';

function titleOf({ key, title }) {
  const [kind, , season, episode] = key.split(':');
  return kind === 'episode' ? `${title} · S${season} E${episode}` : title;
}

function jobRow(job) {
  const [kind, label] = phases[job.state] ?? ['wait', 'Waiting'];
  const progress = active(job) && Number.isFinite(job.progress) ? Math.round(job.progress * 100) : null;
  const action = job.canCancel ? btn('Cancel', 'import-cancel', job.id, '', `Cancel import of ${titleOf(job)}`)
    : active(job) ? btn('Stop', 'import-forget', job.id, '', `Stop tracking import of ${titleOf(job)}`)
    : ['failed', 'cancelled'].includes(job.state) ? btn('Find versions', 'import-retry', job.id, '', `Find versions of ${titleOf(job)}`) : '';
  return row({
    name: titleOf(job), wrap: true,
    text: `${esc(job.name)} · Requested ${esc(ago(job.createdAt))}` + (progress == null ? '' :
      `<progress aria-label="${esc(titleOf(job))}" max="100" value="${progress}"></progress>`),
    end: status(kind, progress == null ? label : `${label} · ${progress}%`) + action,
  });
}

export function importsPage() {
  const link = back('Sources', '/sources');
  if (!state.imports) return link + head('Library imports', 'Set up an extension that can import titles in the background.', go('See extensions', '/extensions'));
  const pending = state.imports.filter(active), past = state.imports.filter(job => !active(job));
  return link + head('Library imports', 'Add a movie or episode to your server. Imports continue after you close this page.', btn('Add title', 'import-new', '', 'primary'))
    + section('In progress', pending.length ? rows(pending.map(jobRow)) : '<p class="note">No imports in progress.</p>',
      pending.length ? 'Updates automatically' : '')
    + (past.length ? section('Recent imports', rows(past.map(jobRow))) : '');
}

/** Each dialog step owns its choices. Dropping the form discards the search and any late answers. */
export function importControls({ run, post, fail, commit, stay, simple }) {
  const steps = new WeakMap();
  function page(title, body, foot, step = {}) {
    openDialog(title, body, foot, 'data-form="import"');
    steps.set($('form', dialog), step);
    dialog.scrollTop = 0;
    $('[data-do="import-pick"]', dialog)?.focus();
  }
  const backButton = btn('Back', 'import-back'), close = btn('Cancel', 'close');
  const choose = (name, detail, id) => row({ name, text: esc(detail), end: btn('Choose', 'import-pick', id, '', `Choose ${name}, ${detail}`) });

  async function lookup(el, label, action, data) {
    const result = await run(el, label, () => post(action, data));
    if (!el.isConnected || (el.form && !dialog.open)) return;
    if (result.error) {
      if (el.form) fail(el.form, result.error);
      else toast(result.error.message);
    } else return result;
  }

  function search(query = '') {
    page('Add title', field({ type: 'text', label: 'Movie or series title', key: 'query', max: 200, required: true }, query),
      close + submit('Search'), {
        async submit(el, data) {
          const query = data.query.trim();
          if (!query) return fail(el.form, { field: 'query', message: 'Enter a movie or series title.' });
          const result = await lookup(el, 'Searching…', 'import-search', { query });
          if (result) matches(query, result.items);
        },
      });
  }

  function matches(query, items) {
    const results = items.map(i => choose(i.title, [i.key.startsWith('tv:') ? 'Series' : 'Movie', i.year].filter(Boolean).join(' · '), i.key));
    page(`${plural(items.length, 'result')} for “${query}”`, results.length ? rows(results) : '<p>Try another title or check the spelling.</p>',
      btn('Search again', 'import-back') + close, {
        back: () => search(query),
        pick(key, el) {
          const item = items.find(i => i.key === key);
          const back = () => matches(query, items);
          if (key.startsWith('tv:')) episode(item, back);
          else versions(el, item, back);
        },
      });
  }

  function episode(item, back, season = 1, number = 1) {
    const fields = field({ type: 'number', label: 'Season', key: 'season', min: 0, max: 9999, required: true, help: 'Use 0 for specials.' }, season)
      + field({ type: 'number', label: 'Episode', key: 'episode', min: 1, max: 99999, required: true }, number);
    page(item.title, fields, backButton + submit('Find versions'), {
      back, submit(el, data) {
        const key = `episode:${item.key.slice(3)}:${Number(data.season)}:${Number(data.episode)}`;
        return versions(el, { ...item, key }, () => episode(item, back, data.season, data.episode));
      },
    });
  }

  async function versions(el, item, back) {
    const result = await lookup(el, 'Checking…', 'import-options', { key: item.key });
    if (!result) return;
    const { options } = result;
    const choices = options.map(o => choose(o.name, [o.service, o.destination, o.sizeBytes && bytes(o.sizeBytes)].filter(Boolean).join(' · '), o.id));
    const show = () => page(titleOf(item), choices.length ? '<p>Choose a version to import.</p>' + rows(choices) : '<p>No versions are available to import right now.</p>',
      (back ? backButton : '') + close, {
        back, pick(optionId) {
          const version = options.find(o => o.id === optionId);
          page(`Import ${titleOf(item)}?`, `<p>${esc(version.service)} will add this version to ${esc(version.destination ?? 'your library')}.</p>`
            + rows([row({ name: version.name, text: version.sizeBytes ? bytes(version.sizeBytes) : 'Size unknown' })]),
          backButton + submit('Start import'), {
            back: show,
            submit: el => commit(el.form, 'Starting…', () => post('import-start', { key: item.key, optionId }), stay('Import requested')),
          });
        },
      });
    show();
  }

  function forget(job, el) {
    confirmDialog(`Stop tracking ${titleOf(job)}?`, 'Sphynx stops following this import. The service may still finish it.', 'Stop tracking',
      () => simple(el, 'Stopping…', () => post('import-forget', { id: job.id }), 'No longer tracking this import'));
  }

  return {
    actions: {
      'import-new': () => search(),
      'import-pick': (id, el) => steps.get(el.form).pick(id, el),
      'import-back': (_, el) => steps.get(el.form).back(),
      'import-retry': (id, el) => versions(el, state.imports.find(i => i.id === id)),
      'import-cancel': (id, el) => {
        const job = state.imports.find(i => i.id === id);
        confirmDialog(`Stop importing ${titleOf(job)}?`, esc(job.name), 'Stop import',
          async () => {
            const done = await simple(el, 'Cancelling…', () => post('import-cancel', { id }), 'Cancellation requested');
            // A service that is down or signed out can't confirm, and would otherwise keep its settings locked.
            const left = state.imports?.find(i => i.id === id);
            if (done === false && left && active(left)) forget(left, el);
          });
      },
      'import-forget': (id, el) => forget(state.imports.find(i => i.id === id), el),
    },
    submit: (form, data) => steps.get(form).submit?.($('button:not([type])', form), data),
  };
}
