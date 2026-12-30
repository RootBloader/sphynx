import { existsSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { isShown, type SettingField } from '../../sdk/src/manifest.ts';
import { sourceOf } from '../admin/events.ts';
import type { reviewLibrary } from '../admin/libraryDiagnostics.ts';
import type { reviewPackage } from '../admin/packages.ts';
import type { snapshot } from '../admin/state.ts';
import { claimFolder } from '../config/lock.ts';
import { exportKey, importKey, readKey, storeKey } from '../config/keys.ts';
import { verifyMaster } from '../config/store.ts';
import { Database } from '../database/db.ts';
import { migrate } from '../database/migrations.ts';
import type { Dashboard } from './connection.ts';
import { ago, bytes, ConsoleError, duration, num, painter, plural, soon, table, type Paint, type Terminal } from './terminal.ts';

export interface Options { json?: boolean; yes?: boolean; filter?: string; 'delete-data'?: boolean }
interface Import { id: string; key: string; title: string; name: string; state: string; createdAt: number; canCancel: boolean; progress?: number }
type State = ReturnType<typeof snapshot> & { toolbar: { running: string[] }; imports?: Import[] };
type Source = State['integrations'][number];
type Extension = State['packages'][number];
type Kind = Extension['integrations'][number];
/** What a command prints. `data` is the same as JSON. */
type Result = string | { data: unknown; text: string };

/** What every command gets to work with. */
export class Context {
  readonly #dashboard?: Dashboard;
  readonly terminal: Terminal;
  readonly options: Options;
  readonly dir: string;
  readonly paint: Paint;
  constructor(dir: string, terminal: Terminal, options: Options, dashboard?: Dashboard) {
    this.dir = dir;
    this.terminal = terminal;
    this.options = options;
    this.paint = painter(terminal.color);
    this.#dashboard = dashboard;
  }
  get dashboard() { return this.#dashboard!; }
  state() { return this.dashboard.get<State>('state'); }
  /** One of the dashboard's buttons. */
  async act(action: string, body: object = {}) { return (await this.dashboard.post('action', { action, ...body })).message; }

  // ---- Questions

  #needsPerson(what: string) { if (!this.terminal.interactive) throw new ConsoleError(what); }
  async ask(question: string, hidden = false) {
    this.#needsPerson('This command asks a question, so it needs a terminal.');
    return (await this.terminal.ask(`${question}${hidden ? ' (hidden)' : ''}: `, hidden)).trim();
  }
  /** As typed, because a space can be part of a password. */
  async password(question: string) {
    this.#needsPerson('This command asks for a password, so it needs a terminal.');
    return this.terminal.ask(`${question} (hidden): `, true);
  }
  async confirm(question: string, detail = '') {
    if (this.options.yes) return;
    this.#needsPerson(`${detail} Add --yes to go ahead.`.trim());
    if (detail) this.terminal.print(detail);
    if (!/^y(es)?$/i.test((await this.terminal.ask(`${question} [y/N] `)).trim())) throw new ConsoleError('Nothing was changed.');
  }
  async choose<T>(question: string, items: readonly T[], label: (item: T) => string): Promise<T> {
    if (items.length === 1) return items[0]!;
    this.#needsPerson(`${question}? Say which one: ${items.map(label).join(', ')}.`);
    this.terminal.print(items.map((item, i) => `  ${this.paint('cyan', String(i + 1).padStart(2))}  ${label(item)}`).join('\n'));
    const picked = items[Number(await this.terminal.ask(`${question} [1-${items.length}] `)) - 1];
    if (!picked) throw new ConsoleError('Nothing was chosen.');
    return picked;
  }
  /** Finds something by its name, its ID or the start of either. Without words, asks which one. */
  async find<T>(what: string, items: readonly T[], words: string[], names: (item: T) => (string | number)[]): Promise<T> {
    if (!items.length) throw new ConsoleError(`There is no ${what} yet.`);
    const label = (item: T) => String(names(item)[0]), wanted = words.join(' ').trim().toLowerCase();
    if (!wanted) return this.choose(`Which ${what}`, items, label);
    const text = (item: T) => names(item).map(n => String(n).toLowerCase());
    for (const fits of [(n: string) => n === wanted, (n: string) => n.startsWith(wanted), (n: string) => n.includes(wanted)]) {
      const found = items.filter(item => text(item).some(fits));
      if (found.length) return found.length === 1 ? found[0]! : this.choose(`Which ${what}`, found, item => names(item).join('  '));
    }
    throw new ConsoleError(`There is no ${what} called “${words.join(' ')}”. Choose from ${items.map(label).join(', ')}.`);
  }
  async newPassword(question: string, minimum = 0) {
    const value = await this.password(question);
    if (value.length < minimum) throw new ConsoleError(`Use at least ${minimum} characters.`);
    if (value !== await this.password('Again')) throw new ConsoleError('The two don’t match. Nothing was changed.');
    return value;
  }

  // ---- Looks

  heading(text: string) { return this.paint('bold', text); }
  status(kind: Source['status'], label: string) {
    return this.paint(({ ok: 'green', busy: 'cyan', warn: 'yellow', bad: 'red', off: 'gray', wait: 'gray' } as const)[kind], `● ${label}`);
  }
  list(rows: string[][], none: string) { return rows.length ? table(rows) : `  ${none}`; }
}

interface Command {
  /** What follows the command, as shown in the help. */
  args?: string;
  help: string;
  /** Needs a running server, because nothing else does the work. */
  live?: boolean;
  /** May create the data folder. */
  creates?: boolean;
  /** Works on files alone, without opening the server's data. */
  files?: boolean;
  run: (c: Context, args: string[]) => Promise<Result>;
}

// ---- Shared by several commands

const isFile = (file: string) => !!statSync(file, { throwIfNoEntry: false })?.isFile();
const onOff = (value: boolean) => value ? 'on' : 'off';
function toggle(text: string): boolean {
  if (/^(on|yes|y|true|1)$/i.test(text)) return true;
  if (/^(off|no|n|false|0)$/i.test(text)) return false;
  throw new ConsoleError('Use on or off.');
}
/** `trending-minutes`, `trendingMinutes` and `Trending minutes` are the same setting. */
const plain = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '');
const need = (value: string | undefined, example: string) => { if (!value) throw new ConsoleError(`Something is missing. Example: sphynx ${example}`); return value; };

const kindOf = (state: State, i: Pick<Source, 'package' | 'integration'>): Kind | undefined =>
  state.packages.find(p => p.id === i.package)?.integrations.find(k => k.id === i.integration);
const findSource = async (c: Context, words: string[]) => {
  const state = await c.state();
  return { state, source: await c.find('source', state.integrations, words, i => [i.name, i.id]) };
};
const findExtension = async (c: Context, words: string[]) => {
  const state = await c.state();
  return { state, extension: await c.find('extension', state.packages, words, p => [p.name, p.id]) };
};
const findPerson = async (c: Context, words: string[]) => {
  const state = await c.state(), person = await c.find('person', state.profiles, words, p => [p.name, p.id]);
  return { state, person, devices: state.devices.filter(d => d.profileId === person.id).length };
};
async function newPin(c: Context) {
  const pin = await c.ask('Six-digit PIN', true);
  if (!/^\d{6}$/.test(pin)) throw new ConsoleError('A PIN has six digits.');
  return pin;
}

/** Ask for one setting of a source the way its form in the dashboard does. An empty answer is null. */
async function answer(c: Context, field: SettingField, saved: Record<string, unknown>, given?: string): Promise<string | number | boolean | null> {
  if (given !== undefined && field.type === 'secret') throw new ConsoleError('Leave this out of the command, because your shell saves it in its history. Sphynx asks for it.');
  const { requiredWhen: rule } = field, needed = field.required || !!rule && saved[rule.key] === rule.value;
  if (given === undefined && field.help) c.terminal.print(c.paint('gray', field.help));
  if (field.type === 'select' && given === undefined) return (await c.choose(field.label, field.options ?? [], o => o.label)).value;
  const text = (given ?? await c.ask(field.label + (field.type === 'toggle' ? ' [on/off]' : '')
    + (field.default !== undefined ? ` (usually ${typeof field.default === 'boolean' ? onOff(field.default) : field.default})` : field.inherit ? ' (Enter uses the library’s)' : needed || field.type === 'toggle' ? '' : ' (optional)'), field.type === 'secret')).trim();
  if (!text) return null;
  if (field.type === 'toggle') return toggle(text);
  if (field.type === 'number') return Number(text);
  return field.options?.find(o => plain(o.label) === plain(text))?.value ?? text;
}
/** Saves a source. If one answer was wrong, asks for that one again instead of starting over. */
async function saveSource(c: Context, body: Record<string, unknown> & { settings?: Record<string, unknown> }, fields: SettingField[]) {
  for (let tries = 0; ; tries++) try {
    return await c.dashboard.post('integration', body);
  } catch (error) {
    const field = error instanceof ConsoleError && fields.find(f => f.key === error.field);
    if (!field || !c.terminal.interactive || !body.settings || tries === 5) throw error;
    c.terminal.print(c.paint('yellow', (error as Error).message));
    body.settings[field.key] = await answer(c, field, body.settings);
  }
}

function libraryText({ library: l, enabled, indexed }: Source) {
  if (!l) return '';
  const videos = plural(l.videos, 'video');
  if (!enabled || !indexed) return videos;
  if (l.scanning) return `${videos} so far, scanning`;
  return l.listedAt ? `${videos}, scanned ${ago(l.checkedAt)}, next scan ${soon(l.nextAt)}` : 'Waiting for the first scan';
}
const sourceRows = (c: Context, state: State) => state.integrations.map(i => [i.name, c.status(i.status, i.label), libraryText(i)
  || [i.search && (i.search === 'first' ? 'searched first' : 'backup'), i.destination && `adds to ${state.integrations.find(x => x.id === i.destination)?.name ?? 'a missing library'}`].filter(Boolean).join(', ')]);

const jobs: Record<string, [id: string, help: string]> = {
  match: ['library-metadata', 'Match files to TMDB titles'], popular: ['tmdb-pool', 'Refresh TMDB’s popular titles'],
  search: ['catalog-refresh', 'Search finders for new titles'], tidy: ['database-maintenance', 'Tidy the database'],
  scan: ['library-sync', 'Scan libraries for files'],
};
const jobName = (id: string) => Object.entries(jobs).find(([, [job]]) => job === id)?.[0] ?? '';

const importing = (job: Import) => !['ready', 'failed', 'cancelled'].includes(job.state);
const titleOf = ({ key, title }: Pick<Import, 'key' | 'title'>) => {
  const [kind, , season, episode] = key.split(':');
  return kind === 'episode' ? `${title} S${season} E${episode}` : title;
};
const imports = (state: State) => {
  if (!state.imports) throw new ConsoleError('No source can import titles. Install an extension that can, then add its source.');
  return state.imports;
};

/** Why a video isn't shown, in the words of the dashboard's Videos page. */
const reasons: Record<string, string> = {
  pending: 'waiting to be recognized', failed: 'TMDB didn’t answer', refreshFailed: 'couldn’t be confirmed again', filename: 'the file name is unclear',
  unmatched: 'no single match on TMDB', skipped: 'a sample or extra, skipped on purpose', missing: 'missing or unfinished in the library',
  stale: 'not seen recently', ready: 'recognized',
};
type Video = ReturnType<typeof reviewLibrary>['items'][number];

// ---- The commands, in the order of the help

export const groups: Record<string, Record<string, Command>> = {
  Server: {
    status: {
      help: 'Whether Sphynx runs, what needs attention & how your sources are doing',
      async run(c) {
        const state = await c.state(), { running } = c.dashboard, { network: n, settings: s } = state;
        // Without the server, extensions and HTTPS are off on purpose.
        const alerts = running ? state.alerts : state.alerts.filter(a => a.severity === 'setup');
        const facts: [string, string][] = [
          ['Catalog', `${plural(state.catalog.movies, 'movie')}, ${num(state.catalog.series)} series`],
          ...(running ? [['Now', state.stats.scanStatus], ['Dashboard', `http://127.0.0.1:${c.dashboard.port}`]] as [string, string][] : []),
          ['Catro connects to', n.addresses.length && String((s as Record<string, unknown>).host) === '0.0.0.0' ? n.addresses.map(a => `${a}:${n.port}`).join(' or ') : `port ${n.port}`],
          ...(n.fingerprint ? [['Certificate', n.fingerprint]] as [string, string][] : []),
          ['TMDB', state.tmdb.connected ? 'Connected' : 'Not connected'],
          ['People', `${state.profiles.filter(p => p.enabled).length} with a PIN, ${plural(state.devices.length, 'device')}`],
          ['Database', `${bytes(state.dbBytes)}, ${state.healthy ? 'healthy' : c.paint('red', 'damaged')}`],
          ['Last backup', ago(state.lastBackup)],
        ];
        return { data: { ...state, running, alerts }, text: [
          `${c.heading(`Sphynx ${state.version}`)}  ${running ? c.status('ok', `Running for ${duration(state.uptime * 1000)}`) : c.status('off', 'Not running')}`,
          table(facts.map(([k, v]) => [c.paint('gray', k), v])),
          ...(alerts.length ? ['', c.heading('Needs attention'), ...alerts.map(a => `  ${c.paint(a.severity === 'error' ? 'red' : 'yellow', a.title.replace(/\.?$/, '.'))} ${a.fix}`)] : []),
          '', c.heading('Sources'), c.list(sourceRows(c, state), 'None yet. Add one with “sphynx sources add”.'),
        ].join('\n') };
      },
    },
    setup: {
      help: 'Choose the administrator password, the first PIN & the TMDB token', creates: true,
      async run(c) {
        const session = await c.dashboard.get<{ setup: boolean }>('session');
        if (session.setup) await c.dashboard.post('settings', { password: await c.newPassword('New administrator password', 8) });
        const state = await c.state();
        const pin = !state.profiles.some(p => p.enabled), tmdb = !state.tmdb.connected;
        if (!session.setup && !pin && !tmdb) return 'Sphynx is already set up. Use “sphynx help” to see what else you can change.';
        if (pin) await c.dashboard.post('profile', { id: 'default', pin: await newPin(c) });
        const token = tmdb && await c.ask('TMDB read access token, or Enter to skip', true);
        if (token) await c.dashboard.post('settings', { tmdb: token });
        return 'Sphynx is set up. Add your videos with “sphynx sources add”.';
      },
    },
    scan: {
      args: '[SOURCE]', help: 'Look for new files in one library, or in all of them', live: true,
      async run(c, args) {
        if (!args.length) { await c.act('library-sync'); return 'Scanning all libraries for new files.'; }
        const state = await c.state(), source = await c.find('library', state.integrations.filter(i => i.library), args, i => [i.name, i.id]);
        await c.act('library-sync', { id: source.id });
        return `Scanning ${source.name} for new files.`;
      },
    },
    activity: {
      help: 'What Sphynx did recently, newest last',
      async run(c) {
        const { activity } = await c.state();
        const line = (a: State['activity'][number]) => [c.paint('gray', new Date(a.time).toLocaleString('sv').slice(0, 16)), c.paint('cyan', sourceOf(a.kind)), a.status === 'error' ? c.paint('yellow', a.message) : a.message];
        return { data: activity, text: c.list(activity.toReversed().map(line), 'Nothing yet.') };
      },
    },
    jobs: {
      help: 'Background jobs, when they last ran & when they run next',
      async run(c) {
        const { jobs: list } = await c.state();
        return { data: list, text: c.list(list.map(j => [jobName(j.name), j.name, j.status === 'running' ? c.status('busy', 'Running') : j.failures ? c.status('warn', `Failed ${plural(j.failures, 'time')}`) : c.status('ok', 'On time'),
          `${j.lastSuccess ? `ran ${ago(j.lastSuccess)}` : 'not run yet'}, next ${soon(j.next)}`]), 'No jobs yet.') };
      },
    },
    'jobs run': {
      args: 'JOB', help: `Run one now: ${Object.keys(jobs).join(', ')}`, live: true,
      async run(c, args) {
        const [name, [id, help]] = await c.find('job', Object.entries(jobs), args, ([name, [id]]) => [name, id]);
        await c.act(id);
        return `Started: ${name}. ${help}.`;
      },
    },
  },
  Settings: {
    settings: {
      args: '[WORD]', help: 'Every setting with its value, or those whose name has WORD in it',
      async run(c, [word = '']) {
        const { settings, scheduleBounds } = await c.state(), limits = scheduleBounds as unknown as Record<string, [number, number, number] | undefined>;
        const found = Object.entries(settings).filter(([name]) => plain(name).includes(plain(word)));
        return { data: Object.fromEntries(found), text: c.list(found.map(([name, value]) => {
          const [usual, min, max] = limits[name] ?? [];
          return [name, c.paint('cyan', typeof value === 'boolean' ? onOff(value) : String(value)), usual === undefined ? '' : c.paint('gray', `${min} to ${max}, usually ${usual}`)];
        }), `No setting has “${word}” in its name.`) };
      },
    },
    set: {
      args: 'SETTING VALUE', help: 'Change one, such as “set port 8787” or “set notifyEpisodes off”', creates: true,
      async run(c, [name, value]) {
        need(value, 'set port 8787');
        const { settings } = await c.state();
        const [key, old] = await c.find('setting', Object.entries(settings).filter(([k]) => plain(k) === plain(name!)), [], ([k]) => [k])
          .catch(() => { throw new ConsoleError(`There is no setting called “${name}”. List them with “sphynx settings”.`); });
        const next = typeof old === 'boolean' ? toggle(value!) : typeof old === 'number' ? Number(value) : key === 'releaseRegion' ? value!.toUpperCase() : value!;
        await c.dashboard.post('settings', { [key]: next });
        return `${key} is now ${typeof next === 'boolean' ? onOff(next) : next}.`;
      },
    },
    password: {
      help: 'Change the administrator password, also when you forgot it', creates: true,
      async run(c) {
        await c.dashboard.post('settings', { password: await c.newPassword('New administrator password', 8) });
        return 'Password changed. Other browsers are signed out of the dashboard.';
      },
    },
    tmdb: {
      help: 'Connect TMDB or replace its token', creates: true,
      async run(c) {
        const tmdb = await c.ask('TMDB read access token, the long one', true);
        if (!tmdb) throw new ConsoleError('Nothing was changed.');
        await c.dashboard.post('settings', { tmdb });
        return 'TMDB is connected.';
      },
    },
    'tmdb test': { help: 'Check the saved token', run: c => c.act('test-tmdb') },
    'tmdb remove': {
      help: 'Disconnect TMDB',
      async run(c) {
        await c.confirm('Disconnect TMDB?', 'New videos won’t be recognized, and names and artwork stop updating. Titles you already have stay.');
        await c.dashboard.post('settings', { tmdb: null });
        return 'TMDB is disconnected.';
      },
    },
  },
  People: {
    people: {
      help: 'Everyone & their devices',
      async run(c) {
        const { profiles, devices } = await c.state();
        return { data: profiles.map(p => ({ ...p, devices: devices.filter(d => d.profileId === p.id) })), text: c.list(profiles.map(p => [p.name, p.enabled ? c.status('ok', 'Has a PIN') : c.status('off', 'Can’t sign in yet'),
          devices.filter(d => d.profileId === p.id).map(d => d.name).join(', ') || 'No devices']), 'Nobody yet.') };
      },
    },
    'people add': {
      args: 'NAME', help: 'Add someone & choose their PIN',
      async run(c, args) {
        const name = args.join(' ') || await c.ask('Name');
        await c.dashboard.post('profile', { name, pin: await newPin(c) });
        return `${name} added.`;
      },
    },
    'people pin': {
      args: 'NAME [off]', help: 'Change a PIN, which signs out that person’s devices. The first person’s can be turned off',
      async run(c, args) {
        const off = args.length > 1 && args.at(-1) === 'off', { person, devices } = await findPerson(c, off ? args.slice(0, -1) : args);
        if (!off) {
          await c.dashboard.post('profile', { id: person.id, pin: await newPin(c) });
          return `${person.name} has a new PIN.`;
        }
        if (person.id !== 'default') throw new ConsoleError(`Only the first person’s PIN can be turned off. To keep ${person.name} out, change the PIN or remove them.`);
        await c.confirm(`Turn off ${person.name}’s PIN?`, `${devices ? `This signs out ${plural(devices, 'device')}. ` : ''}The watchlist and history are kept.`);
        await c.dashboard.post('settings', { pin: null });
        return `${person.name}’s PIN is off.`;
      },
    },
    'people rename': {
      args: 'NAME NEW-NAME', help: 'Change a name. Put quotes around one with spaces',
      async run(c, [old, name]) {
        need(name, 'people rename Home Alex');
        const { person } = await findPerson(c, [old!]);
        await c.dashboard.post('profile', { id: person.id, name });
        return `${person.name} is now ${name}.`;
      },
    },
    'people remove': {
      args: 'NAME', help: 'Remove someone with their watchlist, history & progress',
      async run(c, args) {
        const { person, devices } = await findPerson(c, args);
        await c.confirm(`Remove ${person.name}?`, `This ${devices ? `signs out ${plural(devices, 'device')} and ` : ''}permanently deletes ${person.name}’s watchlist, history and progress.`);
        await c.dashboard.post('profile', { id: person.id, remove: true });
        return `${person.name} removed.`;
      },
    },
    devices: {
      help: 'Every signed-in device',
      async run(c) {
        const { devices, profiles } = await c.state();
        return { data: devices, text: c.list(devices.map(d => [c.paint('gray', `#${d.id}`), d.name, profiles.find(p => p.id === d.profileId)?.name ?? '', `last used ${ago(d.lastSeen)}`]), 'No devices are signed in.') };
      },
    },
    'devices signout': {
      args: 'DEVICE', help: 'Sign out one device, by name or number',
      async run(c, args) {
        const device = await c.find('device', (await c.state()).devices, args, d => [d.name, `#${d.id}`, d.id]);
        await c.confirm(`Sign out ${device.name}?`, 'It needs the PIN to connect again. Videos downloaded to it stay there.');
        await c.act('revoke', { id: device.id });
        return `${device.name} is signed out.`;
      },
    },
  },
  Sources: {
    sources: {
      help: 'Your libraries & other sources',
      async run(c) {
        const state = await c.state();
        return { data: state.integrations, text: c.list(sourceRows(c, state), 'None yet. Add one with “sphynx sources add”.') };
      },
    },
    'sources add': {
      args: '[TYPE]', help: 'Connect a new one, such as “sources add webdav folder”. Sphynx asks for the rest',
      async run(c, args) {
        const state = await c.state(), types = state.packages.filter(p => p.enabled).flatMap(p => p.integrations.map(kind => ({ kind, package: p })))
          .filter(({ kind, package: p }) => !kind.single || !state.integrations.some(i => i.package === p.id && i.integration === kind.id));
        const { kind, package: extension } = await c.find('type of source', types, args, t => [t.kind.name, `${t.package.id} ${t.kind.id}`]);
        c.terminal.print(kind.description);
        const libraries = state.integrations.filter(i => i.library && (!kind.destinations || i.package === extension.id && kind.destinations.includes(i.integration)));
        const destination = kind.acquisition ? (await c.find('library for new titles', libraries, [], i => [i.name])).id : undefined;
        const name = await c.ask(`Name (usually ${kind.name})`), settings: Record<string, string | number | boolean> = {};
        for (const field of kind.settings) if (!field.advanced && isShown(field, settings, kind.settings)) {
          const value = await answer(c, field, settings);
          if (value !== null) settings[field.key] = value;
        }
        await saveSource(c, { package: extension.id, integration: kind.id, enabled: true, settings, ...(name && { name }), ...(destination && { destination }) }, kind.settings);
        return `${name || kind.name} added. The connection works.`;
      },
    },
    'sources show': {
      args: 'NAME', help: 'One source: its settings, state & technical details',
      async run(c, args) {
        const { state, source } = await findSource(c, args), kind = kindOf(state, source);
        const details = c.dashboard.running && source.enabled
          ? await c.dashboard.post<{ about: object; diagnostics: object }>('action', { action: 'integration-details', id: source.id }) : undefined;
        const own: [string, string][] = [
          ['name', source.name],
          ...(source.library ? [['indexed', onOff(!!source.indexed)], ['refresh', `every ${plural(source.refreshMinutes ?? 0, 'minute')}`]] as [string, string][] : []),
          ...(source.destination ? [['destination', state.integrations.find(i => i.id === source.destination)?.name ?? source.destination]] as [string, string][] : []),
          ...(source.search ? [['watchlist', onOff(source.watchlist)]] as [string, string][] : []),
        ];
        const value = (field: SettingField) => {
          const v = source.values[field.key];
          // The dashboard never sends a saved credential back, only that there is one.
          return v === undefined ? c.paint('gray', field.default === undefined ? 'empty' : `${field.default}, the default`) : field.type === 'toggle' ? onOff(!!v) : v === true ? 'saved, hidden' : String(v);
        };
        const facts = Object.entries({ ...details?.about, ...details?.diagnostics }).filter(([, v]) => v !== null && v !== '' && typeof v !== 'object');
        return { data: { ...source, details }, text: [
          `${c.heading(source.name)}  ${c.status(source.status, source.label)}`,
          `  ${[kind?.name, libraryText(source), source.search && (source.search === 'first' ? 'searched first' : 'backup')].filter(Boolean).join(', ')}`,
          ...(source.problem ? [`  ${c.paint('yellow', source.problem.title)} ${source.problem.fix}`] : []),
          '', c.heading('Settings'), table([...own.map(([k, v]) => [k, v, '']), ...(kind?.settings ?? []).map(f => [f.key, value(f), c.paint('gray', f.label)])]),
          ...(kind?.actions.length ? ['', c.heading('Actions, for “sphynx sources run”'), table(kind.actions.map(a => [a.id, a.label]))] : []),
          ...(facts.length ? ['', c.heading('Details'), table(facts.map(([k, v]) => [k, String(v)]))] : []),
        ].join('\n') };
      },
    },
    'sources set': {
      args: 'NAME SETTING [VALUE]', help: 'Change a setting that “sources show” lists. Without VALUE, Sphynx asks',
      async run(c, [name, key, given]) {
        need(key, 'sources set Movies refresh 10');
        const { state, source } = await findSource(c, [name!]), kind = kindOf(state, source), wanted = plain(key!);
        const value = async (question: string) => given ?? await c.ask(question);
        const body: Record<string, unknown> & { settings?: Record<string, unknown> } = { id: source.id };
        const field = kind?.settings.find(f => plain(f.key) === wanted) ?? kind?.settings.find(f => plain(f.label) === wanted);
        if (field) body.settings = { [field.key]: await answer(c, field, source.values, given) };
        else if (wanted === 'name') body.name = await value('New name');
        else if (wanted === 'indexed' && source.library) body.indexed = toggle(await value('Show the videos already in it [on/off]'));
        else if (wanted === 'watchlist' && source.search) body.watchlist = toggle(await value('Use it for watchlist titles [on/off]'));
        else if (wanted === 'refresh' && source.library) {
          const minutes = await value(`Minutes between scans (usually ${kind?.refresh.default})`);
          body.refreshMinutes = !minutes || minutes === 'default' ? null : Number(minutes);
        } else if (wanted === 'destination' && kind?.acquisition)
          body.destination = (await c.find('library', state.integrations.filter(i => i.library), given ? [given] : [], i => [i.name, i.id])).id;
        else throw new ConsoleError(`${source.name} has no setting called “${key}”. List them with “sphynx sources show ${source.name}”.`);
        await saveSource(c, body, kind?.settings ?? []);
        return field && source.enabled ? 'Saved. The connection works.' : 'Saved.';
      },
    },
    'sources test': {
      args: 'NAME', help: 'Check the saved connection', live: true,
      async run(c, args) { const { source } = await findSource(c, args); return `${source.name}: ${await c.act('test-integration', { id: source.id })}`; },
    },
    'sources on': {
      args: 'NAME', help: 'Turn one on',
      async run(c, args) { const { source } = await findSource(c, args); await c.dashboard.post('integration', { id: source.id, enabled: true }); return `${source.name} is on.`; },
    },
    'sources off': {
      args: 'NAME', help: 'Turn one off & keep its settings',
      async run(c, args) { const { source } = await findSource(c, args); await c.dashboard.post('integration', { id: source.id, enabled: false }); return `${source.name} is off.`; },
    },
    'sources first': {
      args: 'NAME', help: 'Search this one first. The others become its backups',
      async run(c, args) { const { source } = await findSource(c, args); await c.act('search-first', { id: source.id }); return `${source.name} is searched first.`; },
    },
    'sources up': {
      args: 'NAME', help: 'Move a backup one place up',
      async run(c, args) { const { source } = await findSource(c, args); await c.act('search-sooner', { id: source.id }); return `${source.name} moved up.`; },
    },
    'sources run': {
      args: 'NAME ACTION', help: 'Run an action that “sources show” lists', live: true,
      async run(c, [name = '', ...words]) {
        const { state, source } = await findSource(c, name ? [name] : []);
        const action = await c.find('action', kindOf(state, source)?.actions ?? [], words, a => [a.label, a.id]);
        if (action.confirm) await c.confirm(`${action.label}?`, action.confirm);
        return c.act('integration-action', { id: source.id, run: action.id });
      },
    },
    'sources remove': {
      args: 'NAME', help: 'Forget a connection & its keys. Your files stay where they are',
      async run(c, args) {
        const { state, source } = await findSource(c, args), along = state.integrations.filter(i => i.destination === source.id && kindOf(state, i)?.withLibrary);
        await c.confirm(`Remove ${source.name}?`, `Sphynx forgets this connection and its keys.${along.length ? ` ${along.map(i => i.name).join(', ')} goes with it.` : ''}${source.library ? ' Your files stay where they are, and watch history is kept.' : ''}`);
        await c.act('remove-integration', { id: source.id, confirm: true });
        return `${source.name} removed.`;
      },
    },
  },
  Extensions: {
    extensions: {
      help: 'What is installed',
      async run(c) {
        const { packages } = await c.state(), looks = { running: ['ok', 'Running'], starting: ['busy', 'Starting'], restarting: ['warn', 'Restarting'], failed: ['bad', 'Stopped working'], stopped: ['off', 'Stopped'], idle: ['off', 'Not in use'], off: ['off', 'Turned off'] } as const;
        return { data: packages, text: c.list(packages.map(p => {
          const [kind, label] = c.dashboard.running || p.state === 'off' ? looks[p.state as keyof typeof looks] : looks.stopped;
          return [p.name, p.version, c.status(kind, label), [p.builtIn && 'comes with Sphynx', p.update && `${p.update} is ready`, p.previous && `can go back to ${p.previous}`].filter(Boolean).join(', ')];
        }), 'None installed.') };
      },
    },
    'extensions install': {
      args: 'FILE', help: 'Install or update one from a .sphynx file you trust',
      async run(c, [file]) {
        if (!file || !isFile(file)) throw new ConsoleError(file ? `There is no file at ${file}.` : 'Give the path of a .sphynx file.');
        const r = await c.dashboard.upload<ReturnType<typeof reviewPackage>>('package', file);
        try {
          await c.confirm(`${r.current ? `Update ${r.name} from ${r.current} to ${r.version}` : `Install ${r.name} ${r.version}`}?`, [
            c.heading(`${r.name} ${r.version}`) + (r.older ? c.paint('yellow', '  older than the one you have') : ''), `  ${r.description}`,
            table([['Publisher', `${r.author ?? 'Unknown'} (not verified)`], ['Size', bytes(r.size)], ['Reads files on this server', r.readsFiles ? 'Yes, it asks to' : 'No'], ['SHA-256', r.digest]]),
            'An extension is a program that runs on your server. Install only files from someone you trust.'].join('\n'));
        } catch (error) { await c.act('extension-cancel').catch(() => {}); throw error; }
        return c.act('extension-install', { digest: r.digest, trust: true });
      },
    },
    'extensions update': {
      args: 'NAME', help: 'Update one to the version that came with Sphynx',
      async run(c, args) { const { extension } = await findExtension(c, args); return c.act('extension-include', { id: extension.id }); },
    },
    'extensions rollback': {
      args: 'NAME', help: 'Go back to the version before',
      async run(c, args) { const { extension } = await findExtension(c, args); return c.act('extension-rollback', { id: extension.id }); },
    },
    'extensions on': { args: 'NAME', help: 'Turn one on', run: (c, args) => switchExtension(c, args, true) },
    'extensions off': { args: 'NAME', help: 'Turn one off & keep its settings', run: (c, args) => switchExtension(c, args, false) },
    'extensions restart': {
      args: 'NAME', help: 'Start one again', live: true,
      async run(c, args) { const { extension } = await findExtension(c, args); return c.act('extension-restart', { id: extension.id }); },
    },
    'extensions log': {
      args: 'NAME', help: 'What one wrote since Sphynx started', live: true,
      async run(c, args) {
        const { extension } = await findExtension(c, args);
        const { lines } = await c.dashboard.post<{ lines: { time: number; level: string; message: string }[] }>('action', { action: 'extension-log', id: extension.id });
        return { data: lines, text: c.list(lines.map(l => [c.paint('gray', new Date(l.time).toLocaleTimeString('sv')), l.level === 'info' ? l.message : c.paint(l.level === 'error' ? 'red' : 'yellow', l.message)]), 'Nothing yet.') };
      },
    },
    'extensions remove': {
      args: 'NAME', help: 'Remove one. Its sources return if you install it again, unless you add --delete-data',
      async run(c, args) {
        const { state, extension } = await findExtension(c, args), own = state.integrations.filter(i => i.package === extension.id).map(i => i.name).join(', ');
        const deleteData = !!c.options['delete-data'];
        await c.confirm(`Remove ${extension.name}?`, !own ? 'Nothing is using it.' : deleteData ? `This also deletes ${own} and the saved keys.` : `Titles that come only from ${own} disappear until you install it again.`);
        return c.act('extension-remove', { id: extension.id, confirm: true, deleteData });
      },
    },
  },
  Library: {
    files: {
      args: '[WORD]', help: 'Videos that need attention & why. “--filter all” lists every video',
      async run(c, args) {
        const filter = c.options.filter ?? 'issues', found: Video[] = [];
        for (let more = true; more;) {
          const page = await c.dashboard.post<ReturnType<typeof reviewLibrary>>('action', { action: 'library-diagnostics', query: args.join(' '), filter, after: found.at(-1)?.id ?? 0 });
          found.push(...page.items);
          more = page.more;
        }
        return { data: found.map(({ retry, ...f }) => ({ ...f, canRetry: !!retry })), text: c.list(found.map(f => [c.paint('gray', `#${f.id}`), f.name, f.title ? `${f.title}${f.episode ? ' ' + f.episode : ''}` : '',
          c.paint(f.reason === 'ready' ? 'green' : 'yellow', f.queued ? 'goes first in the next check' : reasons[f.reason] ?? f.reason) + (f.retry ? c.paint('gray', ', can be retried') : '')]),
        filter === 'issues' && !args.length ? 'Nothing needs attention.' : 'No videos match.') };
      },
    },
    'files retry': {
      args: 'NUMBER', help: 'Look a video up again, by its number in “files”',
      async run(c, [number = '']) {
        const id = Number(need(number.replace('#', ''), 'files retry 12'));
        const { items: [file] } = await c.dashboard.post<ReturnType<typeof reviewLibrary>>('action', { action: 'library-diagnostics', filter: 'all', after: Math.max(0, id - 1) || 0 });
        if (file?.id !== id) throw new ConsoleError(`There is no video #${number.replace('#', '')}.`);
        if (!file.retry) throw new ConsoleError(file.queued ? 'It already goes first in the next check.' : `${file.name} can’t be retried: ${reasons[file.reason] ?? file.reason}.`);
        await c.act('retry-library-file', { id, retry: file.retry });
        return `${file.name} goes first in the next check.`;
      },
    },
    imports: {
      help: 'Titles being imported into a library',
      async run(c) {
        const list = imports(await c.state());
        return { data: list, text: c.list(list.map(j => [titleOf(j), importing(j) ? c.status('busy', j.state + (j.progress === undefined ? '' : ` ${Math.round(j.progress * 100)}%`)) : c.status(j.state === 'ready' ? 'ok' : j.state === 'failed' ? 'bad' : 'off', j.state), j.name, ago(j.createdAt)]), 'No imports yet.') };
      },
    },
    'imports add': {
      args: 'TITLE', help: 'Find a movie or episode & choose a version to import', live: true,
      async run(c, args) {
        imports(await c.state());
        const query = args.join(' ') || await c.ask('Movie or series');
        const { items } = await c.dashboard.post<{ items: { key: string; title: string; year: number | null }[] }>('action', { action: 'import-search', query });
        if (!items.length) throw new ConsoleError(`TMDB has nothing called “${query}”.`);
        const item = await c.choose('Which title', items, i => `${i.title} (${[i.key.startsWith('tv:') ? 'series' : 'movie', i.year].filter(Boolean).join(', ')})`);
        const key = item.key.startsWith('tv:') ? `episode:${item.key.slice(3)}:${Number(await c.ask('Season, 0 for specials'))}:${Number(await c.ask('Episode'))}` : item.key;
        const { options } = await c.dashboard.post<{ options: { id: string; name: string; service: string; destination: string; sizeBytes: number | null }[] }>('action', { action: 'import-options', key });
        if (!options.length) throw new ConsoleError('No versions are available to import right now.');
        const option = await c.choose('Which version', options, o => [o.name, o.sizeBytes && bytes(o.sizeBytes), o.service].filter(Boolean).join(', '));
        await c.confirm(`Import ${titleOf({ key, title: item.title })}?`, `${option.service} will add ${option.name} to ${option.destination}.`);
        await c.act('import-start', { key, optionId: option.id });
        return 'Import requested. Follow it with “sphynx imports”.';
      },
    },
    'imports cancel': {
      args: 'TITLE', help: 'Cancel an import, or stop following one the service can’t cancel', live: true,
      async run(c, args) {
        const job = await c.find('running import', imports(await c.state()).filter(importing), args, j => [titleOf(j), j.name, j.id]);
        const forget = async () => {
          await c.confirm(`Stop following ${titleOf(job)}?`, 'The service may still finish it.');
          await c.act('import-forget', { id: job.id });
          return `Sphynx no longer follows ${titleOf(job)}.`;
        };
        if (!job.canCancel) return forget();
        await c.confirm(`Cancel importing ${titleOf(job)}?`, job.name);
        try { await c.act('import-cancel', { id: job.id }); }
        catch (error) {
          // A service that is down can't confirm, and would otherwise keep its settings locked.
          c.terminal.print((error as Error).message);
          return forget();
        }
        return 'Cancellation requested.';
      },
    },
    rebuild: {
      help: 'Recognize every video again. A backup is saved first',
      async run(c) {
        await c.confirm('Rebuild the catalog?', 'Titles disappear from Catro for everyone until Sphynx has read your libraries again. Files, watchlists and progress are kept.');
        return c.act('reset-library', { confirm: true });
      },
    },
  },
  Backups: {
    backups: {
      help: 'Copies on this server',
      async run(c) {
        const { backups } = await c.state();
        return { data: backups, text: c.list(backups.map(b => [b.name, new Date(b.at).toLocaleString('sv').slice(0, 16), bytes(b.size), b.kind]), 'None yet.') };
      },
    },
    backup: {
      args: '[FILE]', help: 'Save a copy on this server, or everything in one FILE that works on any server',
      async run(c, [file]) {
        if (!file) return c.act('backup');
        if (existsSync(file)) throw new ConsoleError(`${file} already exists. Choose another name.`);
        await c.dashboard.download('backup-download', { password: await c.password('Administrator password, which also locks the file') }, file);
        return `Backup saved to ${path.resolve(file)}. It can’t be opened without the password.`;
      },
    },
    restore: {
      args: '[BACKUP]', help: 'Go back to a copy from “backups”, or to a backup file. The current state is saved first', creates: true,
      async run(c, args) {
        const file = args[0] && isFile(args[0]) ? args[0] : undefined;
        const name = file ? undefined : (await c.find('backup', (await c.state()).backups, args, b => [b.name])).name;
        const password = file && await c.password('Password of the backup');
        await c.confirm('Restore this backup?', `Settings, people and watch history go back to what ${file ?? name} holds, including PINs and the administrator password.${c.dashboard.running ? ' Sphynx restarts, so playback can stop for a moment.' : ''}`);
        if (file) await c.dashboard.upload('backup-file', file);
        await c.dashboard.restore(file ? { password } : { name });
        return 'Backup restored.';
      },
    },
    'key export': {
      args: 'FILE', help: 'Save the encryption key, locked with a passphrase of 16 or more characters', files: true,
      async run(c, [file]) {
        need(file, 'key export sphynx-key');
        const key = readKey(c.dir);
        if (!key) throw new ConsoleError('There is no encryption key for this data folder.');
        await exportKey(key, file!, await c.newPassword('Passphrase', 16));
        return `Key saved to ${path.resolve(file!)}. Keep it apart from the database and the passphrase.`;
      },
    },
    'key restore': {
      args: 'FILE', help: 'Put the encryption key back beside a restored database', files: true,
      async run(c, [file]) {
        need(file, 'key restore sphynx-key');
        const claim = claimFolder(c.dir, null);
        if (!('release' in claim)) throw new ConsoleError('Stop Sphynx first.');
        const db = new Database(path.join(c.dir, 'app.db'));
        try {
          migrate(db);
          if (!db.get('SELECT 1 FROM application_settings')) throw new ConsoleError('Put the database back first.');
          const key = await importKey(file!, await c.password('Passphrase'));
          verifyMaster(db, key);
          storeKey(c.dir, key);
        } finally { db.close(); claim.release(); }
        return 'The key fits this database and is saved.';
      },
    },
  },
};

async function switchExtension(c: Context, args: string[], enabled: boolean) {
  const { extension } = await findExtension(c, args);
  return extension.enabled === enabled ? `${extension.name} is already ${onOff(enabled)}.` : c.act('extension-toggle', { id: extension.id });
}

export const commands: Record<string, Command> = Object.assign({}, ...Object.values(groups));
export const ensureFolder = (dir: string) => mkdirSync(dir, { recursive: true, mode: 0o700 });
