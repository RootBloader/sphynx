import { editProfile, publicProfiles } from './config/profiles.ts';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { dataDirectory } from './config/dataDirectory.ts';
import { parseArgs } from 'node:util';
import { addCompanion, editIntegration, removeIntegration, testIntegration } from './admin/integrations.ts';
import { installPackage } from './admin/packages.ts';
import { ApiError } from './api/errors.ts';
import { VERSION } from './app.ts';
import { ExtensionHost } from './extensions/host.ts';
import { readPackage } from '../sdk/src/archive.ts';
import { ManifestError, type SettingField } from '../sdk/src/manifest.ts';
import { Metadata } from './catalog/tmdb.ts';
import { adminPasswordMinimum } from './management.ts';
import { Database } from './database/db.ts';
import { scheduleFields, scheduleBounds } from './config/schedule.ts';
import { migrate, SchemaError } from './database/migrations.ts';
import { openStore, hashPassword, verifyMaster } from './config/store.ts';
import { exportKey, importKey, storeKey } from './config/keys.ts';
import { ConfigError } from './config/config.ts';

const usage = `From sphynx/ run node src/console.ts [--data-dir DIR] COMMAND

  setup                      Set administrator, Home profile PIN, and TMDB
  inspect                    Show masked settings, source IDs and extensions
  admin | pin                Reset administrator password or first profile PIN
  profile add NAME           Create a profile with a unique six-digit PIN
  profile pin ID             Replace one PIN and sign out its devices
  profile rename ID NAME     Rename a profile (use inspect for IDs)
  profile remove ID          Delete a secondary profile and its watch data
  tmdb                       Replace the TMDB read token
  add EXTENSION INTEGRATION  Add a source, such as: add webdav folder
  install FILE               Install or update an extension from a .sphynx file you trust
  clear tmdb|pin             Remove a credential or disable the first profile PIN
  set host 0.0.0.0           Listen on all IPv4 interfaces (127.0.0.1 for local only)
  set port 941               Set the Sphynx HTTPS port
  set FIELD VALUE            Change one non-secret server preference
  source ID SETTING [VALUE]  Change one setting. Leave out VALUE to type it hidden
  source ID ACTION           enable, disable or remove
  source ID refresh MINUTES  How often to check this library
  backup                     Create a consistent encrypted-settings DB snapshot
  export-key FILE            Save an encrypted recovery key using a passphrase
  restore-key FILE           Recover the key for a restored database

Run as the server OS user. Stop the server before changing settings. Don't pass
credentials as arguments, because your shell saves them in its history.
The local dashboard can do all of this too.`;

async function secret(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) throw new ConfigError('A local interactive terminal is required.');
  // readline handles raw-mode input and backspace; discard all reflected characters.
  const terminal = createInterface({
    input: process.stdin,
    terminal: true,
    historySize: 0,
    output: new Writable({
      write(_chunk, _encoding, done) {
        done();
      },
    }),
  });
  process.stderr.write(prompt + ' (hidden) ');
  const stop = new AbortController();
  terminal.once('SIGINT', () => stop.abort());
  try {
    return await terminal.question('', { signal: stop.signal });
  } finally {
    terminal.close();
    process.stderr.write('\n');
  }
}

async function password(prompt: string, minimum: number) {
  const input = await secret(prompt);
  if (input.length < minimum || input.length > 256 || input !== (await secret('Confirm'))) {
    throw new ConfigError('Values must match and have ' + minimum + '–256 characters.');
  }
  return input;
}

async function adminPassword(prompt: string) {
  const value = await password(prompt, adminPasswordMinimum);
  if (value.trim().length < adminPasswordMinimum)
    throw new ConfigError(`Use at least ${adminPasswordMinimum} characters excluding surrounding spaces.`);
  return hashPassword(value);
}

async function newPin() {
  const input = await secret('New six-digit profile PIN');
  if (!/^[0-9]{6}$/.test(input)) throw new ConfigError('Use six digits.');
  return input;
}

async function credential(prompt: string, optional = false) {
  const input = (await secret(prompt)).trim();
  if (!input && optional) return undefined;
  if (input.length < 8 || input.length > 4096) throw new ConfigError('Invalid credential length.');
  return input;
}

/** Ask for one setting of an extension, hidden, because any of them may hold a credential. */
async function ask(item: SettingField, given?: string) {
  const options = item.options?.map(o => o.value).join(', ');
  const hint = item.type === 'toggle' ? 'yes or no' : options;
  const text = (given ?? await secret([item.label, hint && `(${hint})`, !item.required && '(optional)'].filter(Boolean).join(' '))).trim();
  if (!text) return undefined;
  return item.type === 'toggle' ? /^(?:y|yes|true|on)$/i.test(text) : item.type === 'number' ? Number(text) : text;
}

async function main() {
  const { values, positionals } = parseArgs({
    options: { 'data-dir': { type: 'string' } },
    allowPositionals: true,
  });
  const [command, field, action] = positionals;
  if (!command || command === 'help') return console.log(usage);
  const dir = dataDirectory(values['data-dir']);
  const file = path.join(dir, 'app.db');
  if (['restore-key', 'backup', 'inspect', 'export-key'].includes(command) && !existsSync(file))
    throw new ConfigError('No database at this location.');
  if (['export-key', 'restore-key'].includes(command) && !field)
    throw new ConfigError('Specify a file path.');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new Database(file);
  try {
    if (command === 'backup') {
      const folder = path.join(dir, 'backups');
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const target = path.join(folder, 'snapshot-' + Date.now() + '.db');
      db.exec("VACUUM INTO '" + target.replaceAll("'", "''") + "'");
      return console.log('Snapshot saved to', target);
    }
    migrate(db);
    if (command === 'restore-key') {
      if (!db.get('SELECT 1 FROM application_settings'))
        throw new ConfigError('Restore the settings database first.');
      const key = await importKey(field!, await secret('Recovery passphrase'));
      verifyMaster(db, key);
      storeKey(dir, key);
      return console.log('Recovery key verified and secured.');
    }
    const store = openStore(db, dir);
    const settings = store.read();
    const host = new ExtensionHost({ db, packages: store.packages, version: VERSION });
    switch (command) {
      case 'inspect': {
        const { tmdb, adminHash, pinHash, profiles, integrations, packages, ...prefs } = settings;
        return console.log(
          JSON.stringify(
            {
              ...prefs,
              scheduleBounds,
              tmdbConfigured: !!tmdb,
              adminConfigured: !!adminHash,
              profiles: publicProfiles(settings),
              pinConfigured: !!pinHash,
              extensions: packages.map(({ id, version, enabled, source }) => ({ id, version, enabled, source })),
              // Names only. A setting's value can be a credential.
              sources: integrations.map(({ settings: values, ...i }) => ({ ...i, settings: Object.keys(values) })),
            },
            null,
            2,
          ),
        );
      }
      case 'setup':
        if (settings.adminHash) throw new ConfigError('Already configured. Use individual commands.');
        settings.adminHash = await adminPassword('Administrator password');
        await editProfile(settings, { id: 'default', pin: await newPin() });
        settings.tmdb = (await credential('TMDB read token (blank to keep current)', true)) ?? settings.tmdb;
        break;
      case 'install':
        if (!field || !existsSync(field)) throw new ConfigError('Use install FILE with a .sphynx file.');
        installPackage(settings, host, readPackage(readFileSync(field)));
        break;
      case 'add': {
        const manifest = host.integration({ package: field ?? '', integration: action ?? '' }, settings.packages);
        if (!manifest) throw new ConfigError('Use add EXTENSION INTEGRATION, for example: add webdav folder. Install the extension first.');
        const name = await secret('Name');
        const form: Record<string, unknown> = {};
        for (const item of manifest.settings ?? []) if (!item.advanced) {
          const value = await ask(item);
          if (value !== undefined) form[item.key] = value;
        }
        const destination = manifest.acquisition ? await secret('ID of the library for new titles') : undefined;
        const added = editIntegration(settings, host,
          { package: field, integration: action, ...(name && { name }), settings: form, ...(destination && { destination }) });
        await testIntegration(settings, host, added);
        addCompanion(settings, host, added);
        break;
      }
      case 'admin':
        settings.adminHash = await adminPassword('New administrator password');
        break;
      case 'profile':
        if (field === 'add' && action) await editProfile(settings, { name: action, pin: await newPin() });
        else if (field === 'pin' && action) await editProfile(settings, { id: action, pin: await newPin() });
        else if (field === 'rename' && action && positionals[3]) await editProfile(settings, { id: action, name: positionals[3] });
        else if (field === 'remove' && action) await editProfile(settings, { id: action, remove: true });
        else throw new ConfigError('Expected profile add, pin, rename or remove. See help.');
        break;
      case 'pin':
        await editProfile(settings, { id: 'default', pin: await newPin() });
        break;
      case 'tmdb':
        settings.tmdb = await credential('TMDB read token');
        break;
      case 'clear':
        if (field === 'tmdb') delete settings.tmdb;
        else if (field === 'pin') delete settings.pinHash;
        else throw new ConfigError('Expected tmdb or pin.');
        break;
      case 'set': {
        const numeric = [
          'port',
          'movies',
          'series',
          'discoverySeconds',
          'metadataHours',
          'maxJobs',
          'continueWatchingDays',
          'homeReleaseDays',
          ...scheduleFields,
        ];
        const toggle = (['notifyEpisodes', 'notifyUpgrades', 'includeUnknownSources',
          'requireNotificationSource', 'waitForHomeRelease', 'restrictPool', 'librarySearchOnly'] as const)
          .find(name => name === field);
        if (toggle) {
          if (action !== 'true' && action !== 'false') throw new ConfigError('Use true or false.');
          settings[toggle] = action === 'true';
          break;
        }
        if (field === 'releaseRegion' && action) {
          settings.releaseRegion = action.toUpperCase();
          break;
        }
        if (!field || !action || (field !== 'host' && !numeric.includes(field)))
          throw new ConfigError('Use a preference from inspect.');
        Object.assign(settings, { [field]: field === 'host' ? action : Number(action) });
        break;
      }
      case 'source': {
        const config = settings.integrations.find(i => i.id === field);
        if (!config || !action) throw new ConfigError('Use a source ID from inspect, then a setting or action.');
        if (action === 'enable' || action === 'disable') editIntegration(settings, host, { id: config.id, enabled: action === 'enable' });
        else if (action === 'remove') removeIntegration(settings, host, config.id);
        else if (action === 'refresh') editIntegration(settings, host, { id: config.id, refreshMinutes: Number(positionals[3]) });
        else {
          const item = host.integration(config, settings.packages)?.settings?.find(f => f.key === action);
          if (!item) throw new ConfigError('Unknown setting. See inspect.');
          if (item.type === 'secret' && positionals[3]) throw new ConfigError('Leave the credential out of the command. Sphynx asks for it.');
          await testIntegration(settings, host, editIntegration(settings, host,
            { id: config.id, settings: { [action]: await ask(item, positionals[3]) ?? null } }));
        }
        break;
      }
      case 'export-key':
        await exportKey(store.config().masterKey, field!, await password('Recovery passphrase', 16));
        return console.log('Recovery key exported. Store separately from the database and passphrase.');
      default:
        throw new ConfigError(usage);
    }
    const before = store.read(),
      config = store.config(settings);
    try {
      if (settings.tmdb && settings.tmdb !== before.tmdb) await new Metadata(db, config.catalog, Date.now).test();
    } catch {
      throw new ConfigError('Connection check failed. Existing settings kept.');
    }
    store.write(settings);
    console.log('Settings saved. Restart the server to apply them.');
  } finally {
    db.close();
  }
}

main().catch((error) => {
  console.error(
    error instanceof ConfigError || error instanceof SchemaError || error instanceof ApiError || error instanceof ManifestError
      ? error.message
      : 'Console action failed. Verify the command, secure storage and file permissions.',
  );
  process.exitCode = 1;
});
