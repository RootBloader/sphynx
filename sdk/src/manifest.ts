import { PROTOCOL, reasons, type EventName, type HookName, type Reason, type Settings, type SettingValue } from './protocol.ts';

export interface SettingField {
  key: string;
  type: 'text' | 'url' | 'secret' | 'number' | 'toggle' | 'select';
  label: string;
  help?: string;
  /** Advice and examples for choosing a value, shown when someone asks for it. */
  tips?: string[];
  placeholder?: string;
  required?: boolean;
  default?: SettingValue;
  min?: number;
  max?: number;
  options?: { value: string; label: string; help?: string }[];
  /** Hidden behind “Advanced” in the dashboard. */
  advanced?: boolean;
  /** Show only while another field has this value, or has any value at all. */
  when?: { key: string; value: SettingValue } | { key: string; filled: true };
  /** Required only while another field has this value. */
  requiredWhen?: { key: string; value: SettingValue };
  /**
   * Acquisition only. When empty, use the same setting from the destination library if it
   * belongs to this extension. Lets two integrations share one credential. A value saved
   * here is ignored while `when` hides the field.
   */
  inherit?: boolean;
}
export interface StorageManifest {
  /** A shared identifier scheme. Set the same namespace on integrations that exchange IDs. */
  namespace?: string;
  /** Lowercase names for the kinds of item this library lists. */
  kinds: string[];
  /** `single-use` asks for a fresh link for every player. `reusable` links can be shared briefly. */
  links: 'single-use' | 'reusable';
  /** Short description of the link, shown in the dashboard. */
  delivery: string;
  /** The service picks a nearby server from the viewer's address. */
  clientIp?: boolean;
  /** Suggested minutes between checks, and the fewest this service accepts. Administrators can change it per library. */
  refresh?: { default: number; min?: number };
  /** `storage.revision` cheaply tells whether anything changed, so most checks can skip the listing. */
  revision?: boolean;
}
export interface DiscoveryManifest {
  /** A shared identifier scheme. Set the same namespace on integrations that exchange IDs. */
  namespace?: string;
  ids?: 'imdb'[];
  /** Supports `mode: 'title'` queries. */
  titleSearch?: boolean;
  /** Calls a remote service. Older servers space out background searches because of it. The SDK now does that for every source with a limit. */
  remote?: boolean;
  /** `discovery.revision` changes when the source's contents change, as for a local file. */
  revision?: boolean;
  /** Every release names its exact TMDB movie or episode, so nothing is guessed from it. */
  exact?: boolean;
  /**
   * What the administrator can choose. Sphynx adds the form field and passes the choice in
   * `settings.requestsPerMinute`. `tips` are advice for choosing.
   */
  requestsPerMinute?: { default: number; max: number; tips?: string[] };
}
export interface AcquisitionManifest {
  /** A shared identifier scheme. Set the same namespace on integrations that exchange IDs. */
  namespace?: string;
  /** Can say which releases are ready before adding them. Without it nothing is shown as playable in advance. */
  check?: boolean;
  /**
   * Offer background imports in the dashboard. Use true for an import service, or the key
   * of a local, opt-in toggle to require explicit approval on each configured integration.
   */
  requests?: boolean | string;
  /** Allow administrators to cancel requests using acquisition.cancel. */
  cancel?: boolean;
  /** Largest batch of release IDs for one check. */
  batch?: number;
  /** Instances with the same scope share availability answers, for a service-wide cache. */
  availabilityScope?: string;
  /** Storage integrations in this extension whose items use the refs in a receipt. */
  destinations?: string[];
  /**
   * Set this up and turn it on when someone adds one of its `destinations`, and remove it along with that library.
   * Every required setting must inherit or have a default. People can still turn it off.
   */
  withLibrary?: boolean;
}
export interface IntegrationManifest {
  id: string;
  name: string;
  description: string;
  /** Name used in messages, such as “WebDAV couldn’t be reached”. Defaults to the name. */
  service?: string;
  storage?: StorageManifest;
  discovery?: DiscoveryManifest;
  acquisition?: AcquisitionManifest;
  settings?: SettingField[];
  actions?: { id: string; label: string; help?: string; confirm?: string }[];
  /** Runs for each enabled instance. Lower order runs first, then by extension and instance ID. */
  hooks?: { name: HookName; order?: number }[];
  events?: EventName[];
  tasks?: { id: string; name: string; everyMinutes: number }[];
  errors?: Partial<Record<Reason, { message?: string; fix?: string }>>;
  /** Allow only one configured instance. */
  single?: boolean;
}
export interface Manifest {
  manifestVersion: 1;
  id: string;
  name: string;
  version: string;
  description: string;
  author?: string;
  homepage?: string;
  protocol: number;
  entry: 'extension.mjs';
  /** Disclosed before installation. */
  access?: { files?: boolean };
  integrations: IntegrationManifest[];
}

export class ManifestError extends Error {}
const fail = (message: string): never => { throw new ManifestError(message); };

const ID = /^[a-z][a-z0-9-]{1,39}$/;
const KIND = /^[a-z][a-z0-9_-]{0,63}$/;
const KEY = /^[a-z][A-Za-z0-9]{0,39}$/;
const hooks = new Set<string>(['discovery.results', 'sources.order', 'library.identify', 'metadata.title'] satisfies HookName[]);
const events = new Set<string>(['server.started', 'library.synced', 'acquisition.completed', 'progress.updated'] satisfies EventName[]);

type Obj = Record<string, unknown>;
const isObject = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

function text(v: unknown, what: string, max: number, optional = false) {
  if (v === undefined && optional) return;
  if (typeof v !== 'string' || !v.trim() || v.length > max || /[\x00-\x1f<>]/.test(v)) fail(`${what} is missing or invalid.`);
}
function list(v: unknown, what: string, max: number): unknown[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > max) fail(`${what} must be a list of up to ${max}.`);
  return v as unknown[];
}
function only(o: Obj, keys: string[], what: string) {
  for (const key of Object.keys(o)) if (!keys.includes(key)) fail(`${what} has an unknown field “${key}”.`);
}
function namespace(value: unknown, at: string) {
  if (value !== undefined && (typeof value !== 'string' || !/^[a-z][a-z0-9._-]{0,63}$/.test(value)))
    fail(`${at} namespace must begin with a lowercase letter and contain up to 64 lowercase letters, digits, dots, underscores or hyphens.`);
}
function flag(v: unknown, what: string) { if (v !== undefined && typeof v !== 'boolean') fail(`${what} must be true or false.`); }
function whole(v: unknown, what: string, min: number, max: number) {
  if (!Number.isSafeInteger(v) || (v as number) < min || (v as number) > max) fail(`${what} must be ${min} to ${max}.`);
}

function field(v: unknown, at: string, keys: Set<string>) {
  if (!isObject(v)) return fail(`${at} has an invalid setting.`);
  only(v, ['key', 'type', 'label', 'help', 'tips', 'placeholder', 'required', 'default', 'min', 'max', 'options', 'advanced', 'when', 'requiredWhen', 'inherit'], `${at} setting`);
  if (typeof v.key !== 'string' || !KEY.test(v.key) || keys.has(v.key)) return fail(`${at} has a missing or repeated setting key.`);
  const what = `${at} setting “${v.key}”`;
  if (!['text', 'url', 'secret', 'number', 'toggle', 'select'].includes(String(v.type))) fail(`${what} has an unknown type.`);
  text(v.label, `${what} label`, 80);
  text(v.help, `${what} help`, 400, true);
  for (const tip of list(v.tips, `${what} tips`, 8)) text(tip, `${what} tip`, 300);
  text(v.placeholder, `${what} placeholder`, 200, true);
  for (const k of ['required', 'advanced', 'inherit']) flag(v[k], `${what} ${k}`);
  for (const k of ['min', 'max']) if (v[k] !== undefined && typeof v[k] !== 'number') fail(`${what} ${k} must be a number.`);
  const options = list(v.options, `${what} options`, 50);
  if ((v.type === 'select') !== options.length > 0) fail(`${what} needs options only for a select.`);
  for (const o of options) {
    if (!isObject(o)) return fail(`${what} has an invalid option.`);
    text(o.value, `${what} option`, 80); text(o.label, `${what} option`, 120); text(o.help, `${what} option`, 400, true);
  }
  if (v.type === 'secret' && v.default !== undefined) fail(`${what} cannot have a default.`);
  if (v.default !== undefined) {
    const type = v.type === 'number' ? 'number' : v.type === 'toggle' ? 'boolean' : 'string';
    if (typeof v.default !== type) fail(`${what} has an invalid default.`);
  }
  for (const rule of [v.when, v.requiredWhen]) if (rule !== undefined && (!isObject(rule) || !keys.has(String(rule.key)))) fail(`${what} can only depend on an earlier setting.`);
  if (isObject(v.when) && 'filled' in v.when && v.when.filled !== true) fail(`${what} can only depend on a filled setting with filled: true.`);
  keys.add(v.key);
}

/** Throws ManifestError with a message an administrator can act on. */
export function parseManifest(input: unknown): Manifest {
  if (!isObject(input)) return fail('manifest.json must contain an object.');
  if (input.manifestVersion !== 1) fail('This extension needs a newer version of Sphynx.');
  only(input, ['manifestVersion', 'id', 'name', 'version', 'description', 'author', 'homepage', 'protocol', 'entry', 'access', 'integrations'], 'The manifest');
  if (typeof input.id !== 'string' || !ID.test(input.id)) fail('The extension ID is invalid.');
  text(input.name, 'The extension name', 60);
  text(input.description, 'The description', 400);
  text(input.author, 'The author', 80, true);
  if (input.homepage !== undefined && (typeof input.homepage !== 'string' || input.homepage.length > 300 || !/^https:\/\/[^\s<>"]+$/.test(input.homepage)))
    fail('The homepage must be an HTTPS address.');
  if (typeof input.version !== 'string' || !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(input.version)) fail('The version must look like 1.2.3.');
  if (input.protocol !== PROTOCOL) fail(`This extension uses protocol ${String(input.protocol)}. This server supports protocol ${PROTOCOL}.`);
  if (input.entry !== 'extension.mjs') fail('The entry must be extension.mjs.');
  if (input.access !== undefined) {
    if (!isObject(input.access)) return fail('Access must be an object.');
    only(input.access, ['files'], 'Access');
    flag(input.access.files, 'File access');
  }
  const integrations = list(input.integrations, 'Integrations', 20);
  if (!integrations.length) fail('The extension has no integrations.');
  const ids = new Set<string>();
  for (const v of integrations) {
    if (!isObject(v) || typeof v.id !== 'string' || !ID.test(v.id) || ids.has(v.id)) return fail('An integration ID is invalid or repeated.');
    ids.add(v.id);
    const at = `Integration “${v.id}”`;
    only(v, ['id', 'name', 'description', 'service', 'storage', 'discovery', 'acquisition', 'settings', 'actions', 'hooks', 'events', 'tasks', 'errors', 'single'], at);
    text(v.name, `${at} name`, 60);
    text(v.description, `${at} description`, 400);
    text(v.service, `${at} service`, 40, true);
    flag(v.single, `${at} single`);
    if (v.storage !== undefined) {
      const s = v.storage;
      if (!isObject(s)) return fail(`${at} storage is invalid.`);
      namespace(s.namespace, at);
      only(s, ['namespace', 'kinds', 'links', 'delivery', 'clientIp', 'refresh', 'revision'], `${at} storage`);
      const kinds = list(s.kinds, `${at} kinds`, 10);
      if (!kinds.length || new Set(kinds).size !== kinds.length || kinds.some(k => typeof k !== 'string' || !KIND.test(k))) fail(`${at} needs valid file kinds.`);
      if (s.links !== 'single-use' && s.links !== 'reusable') fail(`${at} links must be single-use or reusable.`);
      text(s.delivery, `${at} delivery`, 80);
      flag(s.clientIp, `${at} clientIp`);
      flag(s.revision, `${at} revision`);
      if (s.refresh !== undefined) {
        if (!isObject(s.refresh)) return fail(`${at} refresh is invalid.`);
        only(s.refresh, ['default', 'min'], `${at} refresh`);
        if (s.refresh.min !== undefined) whole(s.refresh.min, `${at} shortest refresh`, 1, 1440);
        whole(s.refresh.default, `${at} refresh`, (s.refresh.min as number | undefined) ?? 1, 1440);
      }
    }
    if (v.discovery !== undefined) {
      const d = v.discovery;
      if (!isObject(d)) return fail(`${at} discovery is invalid.`);
      namespace(d.namespace, at);
      only(d, ['namespace', 'ids', 'titleSearch', 'remote', 'revision', 'exact', 'requestsPerMinute'], `${at} discovery`);
      if (list(d.ids, `${at} ids`, 5).some(id => id !== 'imdb')) fail(`${at} asks for an unknown ID.`);
      for (const k of ['titleSearch', 'remote', 'revision', 'exact']) flag(d[k], `${at} ${k}`);
      if (d.requestsPerMinute !== undefined) {
        const r = d.requestsPerMinute;
        if (!isObject(r)) return fail(`${at} request limit is invalid.`);
        whole(r.max, `${at} request limit`, 1, 3000);
        whole(r.default, `${at} default request limit`, 1, r.max as number);
        for (const tip of list(r.tips, `${at} request limit tips`, 8)) text(tip, `${at} request limit tip`, 300);
      }
    }
    if (v.acquisition !== undefined) {
      const a = v.acquisition;
      if (!isObject(a)) return fail(`${at} acquisition is invalid.`);
      only(a, ['namespace', 'availabilityScope', 'check', 'batch', 'requests', 'cancel', 'destinations', 'withLibrary'], `${at} acquisition`);
      namespace(a.namespace, at);
      if (typeof a.requests !== 'string') flag(a.requests, `${at} requests`);
      flag(a.cancel, `${at} cancel`);
      if (a.cancel && !a.requests) fail(`${at} can only cancel requests if it accepts them.`);
      flag(a.check, `${at} check`); flag(a.withLibrary, `${at} withLibrary`);
      if (a.batch !== undefined) whole(a.batch, `${at} batch`, 1, 500);
      const scope = a.availabilityScope;
      if (scope !== undefined && (typeof scope !== 'string' || !ID.test(scope))) fail(`${at} availability scope is invalid.`);
      if (list(a.destinations, `${at} destinations`, 20).some(id => typeof id !== 'string')) fail(`${at} destinations are invalid.`);
    }
    const keys = new Set<string>();
    for (const f of list(v.settings, `${at} settings`, 40)) field(f, at, keys);
    for (const x of list(v.actions, `${at} actions`, 20)) {
      if (!isObject(x) || typeof x.id !== 'string' || !ID.test(x.id)) return fail(`${at} has an invalid action.`);
      text(x.label, `${at} action`, 60); text(x.help, `${at} action`, 400, true); text(x.confirm, `${at} action`, 400, true);
    }
    for (const x of list(v.hooks, `${at} hooks`, 20)) {
      if (!isObject(x) || !hooks.has(String(x.name))) return fail(`${at} uses a hook this server does not have.`);
      if (x.order !== undefined) whole(x.order, `${at} hook order`, 0, 1000);
    }
    if (list(v.events, `${at} events`, 20).some(x => !events.has(String(x)))) fail(`${at} uses an event this server does not have.`);
    for (const x of list(v.tasks, `${at} tasks`, 10)) {
      if (!isObject(x) || typeof x.id !== 'string' || !ID.test(x.id)) return fail(`${at} has an invalid task.`);
      text(x.name, `${at} task`, 60); whole(x.everyMinutes, `${at} task interval`, 1, 10080);
    }
    if (v.errors !== undefined) {
      if (!isObject(v.errors)) return fail(`${at} errors are invalid.`);
      for (const [reason, e] of Object.entries(v.errors)) {
        if (!(reasons as readonly string[]).includes(reason) || !isObject(e)) return fail(`${at} errors are invalid.`);
        text(e.message, `${at} error`, 200, true); text(e.fix, `${at} error`, 200, true);
      }
    }
  }
  const manifest = input as unknown as Manifest;
  for (const i of manifest.integrations) {
    const toggle = i.acquisition?.requests;
    if (typeof toggle !== 'string') continue;
    const setting = i.settings?.find(f => f.key === toggle);
    if (setting?.type !== 'toggle' || setting.inherit || setting.default === true)
      fail(`For background imports, integration “${i.id}” must name a local toggle that is off by default.`);
  }
  for (const i of manifest.integrations) if (i.acquisition?.withLibrary
    && (!i.acquisition.destinations?.length || i.settings?.some(f => f.required && !f.inherit && f.default === undefined)))
    fail(`Integration “${i.id}” can only come with a library it names, and can’t need settings of its own.`);
  for (const i of manifest.integrations) for (const d of i.acquisition?.destinations ?? []) {
    const storage = manifest.integrations.find(x => x.id === d)?.storage;
    if (!storage) return fail(`Integration “${i.id}” names an unknown destination.`);
    if (storage.namespace !== i.acquisition?.namespace)
      fail(`Integration “${i.id}” must use the same namespace as its destination “${d}”.`);
  }
  return { ...manifest, integrations: manifest.integrations.map(withLimitField) };
}

/** Every source with a choice of limit gets the same field, unless its manifest still declares its own. */
function withLimitField(i: IntegrationManifest): IntegrationManifest {
  const limit = i.discovery?.requestsPerMinute;
  if (!limit || i.settings?.some(f => f.key === 'requestsPerMinute')) return i;
  return { ...i, settings: [...i.settings ?? [], {
    key: 'requestsPerMinute', type: 'number', label: 'Requests per minute', min: 1, max: limit.max, default: limit.default,
    help: 'The total Sphynx aims for. Background checks use up to three quarters of it. Opening a title searches right away, even past this number, but it still counts: background checks wait until the budget recovers. At 1 a minute, opening five titles holds them for about 5 minutes. If the service itself asks for a pause, all searches stop until it ends.',
    ...(limit.tips && { tips: limit.tips }),
  }] };
}

/** Whether the form shows a setting, going by what was saved for this integration itself. */
export function isShown({ when }: SettingField, saved: Settings, fields: readonly SettingField[]): boolean {
  if (!when) return true;
  const value = saved[when.key] ?? fields.find(f => f.key === when.key)?.default;
  return 'filled' in when ? value !== undefined && value !== '' : value === when.value;
}
