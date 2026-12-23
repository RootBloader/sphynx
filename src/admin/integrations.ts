import { dashboardText } from './alerts.ts';
import { randomBytes } from 'node:crypto';
import type { IntegrationManifest, SettingField } from '../../sdk/src/manifest.ts';
import type { Settings, SettingValue } from '../../sdk/src/protocol.ts';
import { ApiError } from '../api/errors.ts';
import type { ExtensionHost } from '../extensions/host.ts';
import { importPolicy, usualRefresh } from '../extensions/mirror.ts';
import type { IntegrationConfig, StoredSettings } from '../management.ts';
import { StorageError, type StorageReason } from '../providers/errors.ts';

/** A problem with one form field. The dashboard shows it beside that field. */
export class FieldError extends ApiError {
  readonly field?: string;
  /** Which part of a connection test failed. */
  readonly step?: 'reach' | 'sign-in' | 'content';
  /** The same message in two parts: what happened, for the test, and what to do, for the field. */
  readonly parts?: { what: string; fix: string };
  constructor(text: string, field?: string, step?: FieldError['step'], parts?: FieldError['parts']) {
    super('INVALID_SETTING', { text });
    this.field = field;
    this.step = step;
    this.parts = parts;
  }
}
export function invalid(message: string, field?: string): never { throw new FieldError(message, field); }

export function secret(value: unknown) {
  if (value === null) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[\r\n]/.test(value)) invalid('Enter a valid value.');
  return value.trim();
}

function parse(field: SettingField, value: unknown): SettingValue {
  const { key, label } = field;
  switch (field.type) {
    case 'toggle':
      if (typeof value !== 'boolean') invalid(`Turn “${label}” on or off.`, key);
      return value;
    case 'number': {
      const { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = field;
      if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
        invalid(field.min !== undefined && field.max !== undefined ? `Choose a number from ${min} to ${max}.` : 'Enter a whole number.', key);
      return value;
    }
    case 'select':
      if (!field.options?.some(o => o.value === value)) invalid('Choose one of the options.', key);
      return value as string;
    default: {
      if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[\0\r\n]/.test(value)) invalid('Enter a valid value.', key);
      const text = value.trim();
      if (field.type === 'url') {
        const url = URL.parse(text);
        // The extension decides where plain HTTP is safe. A login never belongs in an address.
        if (!url || !/^https?:$/.test(url.protocol)) invalid('Enter a full address that starts with https://.', key);
        if (url.username || url.password) invalid('Leave the username and password out of the address. Use the fields for them instead.', key);
      }
      return text;
    }
  }
}

const isSet = (v: SettingValue | undefined) => v !== undefined && v !== '';

/**
 * Merge form values into the stored ones. A missing value stays as it was and null removes it.
 * A saved secret is never sent to a new address: changing one asks for the other again.
 */
function merge(manifest: IntegrationManifest, old: Settings, values: Record<string, unknown>): Settings {
  const fields = manifest.settings ?? [];
  for (const key of Object.keys(values)) if (!fields.some(f => f.key === key)) invalid('Unknown setting.');
  const result: Settings = {};
  for (const field of fields) {
    const value = values[field.key];
    if (value === undefined ? isSet(old[field.key]) : value !== null && value !== '') result[field.key] = value === undefined ? old[field.key]! : parse(field, value);
  }
  const moved = fields.some(f => f.type === 'url' && isSet(old[f.key]) && old[f.key] !== result[f.key]);
  for (const field of fields) {
    if (moved && field.type === 'secret' && isSet(old[field.key]) && values[field.key] === undefined)
      invalid('Enter this again, because the address changed.', field.key);
    const shown = !field.when || (result[field.when.key] ?? fields.find(f => f.key === field.when!.key)?.default) === field.when.value;
    if (field.required && shown && !field.inherit && (field.type === 'toggle' ? result[field.key] !== true && field.default === undefined : !isSet(result[field.key]) && field.default === undefined))
      invalid(field.type === 'toggle' ? 'Confirm this to continue.' : 'Fill this in to continue.', field.key);
  }
  return result;
}

/** Validates everything before touching the settings object. Returns the saved integration. */
export function editIntegration(s: StoredSettings, host: ExtensionHost, body: Record<string, unknown>): IntegrationConfig {
  const old = s.integrations.find(i => i.id === body.id);
  if (body.id !== undefined && !old) invalid('This source was removed.');
  const target = old ?? { package: String(body.package), integration: String(body.integration) };
  const manifest = host.integration(target, s.packages);
  if (!manifest) invalid('Install the extension first.');
  if (!old && s.integrations.length >= 32) invalid('Sphynx supports up to 32 sources.');
  if (!old && manifest.single && s.integrations.some(i => i.package === target.package && i.integration === target.integration))
    invalid(`Only one ${manifest.name} source can be added.`);
  const name = body.name ?? old?.name ?? manifest.name;
  if (typeof name !== 'string' || !name.trim() || name.length > 64 || /[<>\0-\x1f]/.test(name)) invalid('Use a name of 1 to 64 characters.', 'name');
  const enabled = body.enabled ?? old?.enabled ?? true, indexed = body.indexed ?? old?.indexed ?? true;
  if (typeof enabled !== 'boolean' || typeof indexed !== 'boolean') invalid('Invalid setting.');
  const values = body.settings ?? {};
  if (typeof values !== 'object' || values === null || Array.isArray(values)) invalid('Invalid setting.');
  const config: IntegrationConfig = {
    id: old?.id ?? `${target.integration.slice(0, 32)}-${randomBytes(4).toString('hex')}`,
    package: target.package, integration: target.integration, name: name.trim(), enabled,
    // Turning a source off must stay possible when an update added a required setting.
    settings: old && body.settings === undefined ? old.settings : merge(manifest, old?.settings ?? {}, values as Record<string, unknown>),
  };
  if (manifest.storage) {
    config.indexed = indexed;
    const { refresh } = manifest.storage;
    const minutes = body.refreshMinutes === undefined ? old?.refreshMinutes : body.refreshMinutes;
    if (minutes != null && minutes !== usualRefresh(manifest)) {
      const min = refresh?.min ?? 1;
      if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < min || minutes > 1440) invalid(`Choose ${min} to 1440 minutes.`, 'refreshMinutes');
      config.refreshMinutes = minutes;
    }
  }
  if (manifest.acquisition) {
    const destination = body.destination ?? old?.destination;
    const library = s.integrations.find(i => i.id === destination);
    const libraryType = library && host.integration(library, s.packages);
    if ((body.destination !== undefined || !old) && !libraryType?.storage) invalid('Choose a library for new titles.', 'destination');
    if (typeof destination === 'string') config.destination = destination;
    if (enabled) {
      const { problem } = importPolicy({ config, manifest }, library && libraryType ? { config: library, manifest: libraryType } : undefined);
      if (problem) invalid(problem.message, problem.field);
    }
  }
  // A second finder is a backup until someone says otherwise, so it never scans whole catalogs by surprise.
  if (manifest.discovery && (old ? old.backup : searchers(s, host).length)) config.backup = true;
  const watchlist = body.watchlist ?? old?.watchlist ?? true;
  if (typeof watchlist !== 'boolean') invalid('Invalid setting.', 'watchlist');
  if (manifest.discovery && !watchlist) config.watchlist = false;
  if (old) s.integrations[s.integrations.indexOf(old)] = config;
  else s.integrations.push(config);
  return config;
}

/**
 * Adds what the library's extension asks to have set up with it. One that exists is left alone,
 * also when it's turned off.
 */
export function addCompanion(s: StoredSettings, host: ExtensionHost, library: IntegrationConfig) {
  const found = host.manifest(library.package, s.packages)?.integrations.find(i => i.acquisition?.withLibrary
    && i.acquisition.destinations?.includes(library.integration));
  if (!found || s.integrations.length >= 32 || s.integrations.some(i => i.package === library.package && i.integration === found.id)) return;
  return editIntegration(s, host, { package: library.package, integration: found.id, destination: library.id });
}

const searchers = (s: StoredSettings, host: ExtensionHost) =>
  s.integrations.filter(i => host.integration(i, s.packages)?.discovery);

/** Put one finder first, which makes the others its backups, or move a backup one place up. */
export function orderSearch(s: StoredSettings, host: ExtensionHost, id: unknown, first: boolean) {
  const order = searchers(s, host), from = order.findIndex(i => i.id === id);
  if (from < 0) invalid('This source was removed.');
  const slots = order.map(i => s.integrations.indexOf(i));
  const to = first ? 0 : Math.max(order.findIndex(i => i.backup), from - 1);
  const config = order.splice(from, 1)[0]!;
  order.splice(to, 0, config);
  if (first) for (const [n, i] of order.entries()) if (n) i.backup = true; else delete i.backup;
  for (const [n, slot] of slots.entries()) s.integrations[slot] = order[n]!;
  return config;
}

/** Refuses while something still depends on it. */
export function removeIntegration(s: StoredSettings, host: ExtensionHost, id: unknown) {
  const config = s.integrations.find(i => i.id === id);
  if (!config) invalid('This source was already removed.');
  // What came with this library leaves with it, unless it was given settings of its own.
  const users = s.integrations.filter(i => i.destination === id && i !== config);
  const user = users.find(i => !host.integration(i, s.packages)?.acquisition?.withLibrary || Object.keys(i.settings).length);
  if (user) invalid(`${user.name} adds titles to ${config.name}. Change or remove ${user.name} first.`);
  s.integrations = s.integrations.filter(i => i !== config && !users.includes(i));
  return config;
}

const steps: Partial<Record<StorageReason, FieldError['step']>> = {
  unavailable: 'reach', configuration: 'reach', rate_limit: 'reach', auth: 'sign-in', plan: 'sign-in', bandwidth: 'sign-in',
};

/** Check new settings in a throwaway instance. Nothing is saved on failure. */
export async function testIntegration(s: StoredSettings, host: ExtensionHost, config: IntegrationConfig) {
  try {
    await host.trial(config, s, call => call('instance.test'));
  } catch (error) {
    if (!(error instanceof StorageError)) throw error;
    const fields = host.integration(config, s.packages)?.settings ?? [];
    const step = steps[error.reason] ?? 'content';
    const type = step === 'sign-in' ? 'secret' : step === 'reach' ? 'url' : undefined;
    const field = fields.find(f => f.type === type && !(f.inherit && !config.settings[f.key]))?.key;
    const message = dashboardText(error.userMessage);
    // The form is already open, so don't send anyone to Sources.
    const fix = /^(Sphynx will|Update the saved)/.test(error.fix) ? '' : error.fix.replace(/ in Sources\./, '.');
    throw new FieldError(`${message} ${fix}`.trim(), field, step, { what: step === 'sign-in' && error.reason === 'auth' ? 'The server answered but rejected this login.' : message, fix });
  }
}

/** What the form may show. Secrets, and addresses that can contain one, only say that they exist. */
export function publicValues(manifest: IntegrationManifest | undefined, settings: Settings): Record<string, SettingValue> {
  const result: Record<string, SettingValue> = {};
  for (const { key, type } of manifest?.settings ?? []) {
    const value = settings[key];
    if (!isSet(value)) continue;
    const hidden = type === 'secret' || (type === 'url' && (!!manifest?.discovery || !!URL.parse(String(value))?.search));
    result[key] = hidden ? true : value!;
  }
  return result;
}
