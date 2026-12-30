import { existsSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { ManifestError } from '../../sdk/src/manifest.ts';
import { ApiError } from '../api/errors.ts';
import { ConfigError } from '../config/config.ts';
import { dataDirectory } from '../config/dataDirectory.ts';
import { SchemaError } from '../database/migrations.ts';
import { FULL_VERSION } from '../version.ts';
import { commands, Context, ensureFolder, groups, type Options } from './commands.ts';
import { Dashboard } from './connection.ts';
import { ConsoleError, painter, table, type Terminal } from './terminal.ts';

const options = {
  'data-dir': { type: 'string' }, json: { type: 'boolean' }, yes: { type: 'boolean', short: 'y' }, filter: { type: 'string' },
  'delete-data': { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean' },
} as const;

// One of something works as well as all of it: “sphynx source add”.
const SAME: Record<string, string> = {
  person: 'people', device: 'devices', source: 'sources', extension: 'extensions', file: 'files', import: 'imports', job: 'jobs', setting: 'settings',
};
/** Earlier names, for scripts and habits. */
const OLD: Record<string, string[]> = {
  admin: ['password'], inspect: ['settings'], pin: ['people', 'pin'], profile: ['people'], add: ['sources', 'add'], install: ['extensions', 'install'],
  'export-key': ['key', 'export'], 'restore-key': ['key', 'restore'],
};

const FILE_PROBLEMS: Record<string, string> = {
  EACCES: 'This account isn’t allowed to use', EPERM: 'This account isn’t allowed to use', ENOENT: 'There is no file or folder at',
  EISDIR: 'A file is needed, not the folder', EROFS: 'Nothing can be saved at', ENOSPC: 'There is no space left for',
};

const VERBS: Record<string, string> = { enable: 'on', disable: 'off', delete: 'remove' };
const lookUp = (names: Record<string, string>, word = '') => Object.hasOwn(names, word) ? names[word]! : word;

function find(words: string[]) {
  const [first = '', ...rest] = words;
  let all = [...(Object.hasOwn(OLD, first) ? OLD[first]! : [lookUp(SAME, first)]), ...rest];
  if (first === 'clear') all = rest[0] === 'pin' ? ['people', 'pin', 'default', 'off'] : ['tmdb', 'remove'];
  if (all[1] === 'list') all.splice(1, 1);
  else if (all[1]) all[1] = Object.hasOwn(commands, `${all[0]} ${all[1]}`) ? all[1] : lookUp(VERBS, all[1]);
  // “source ID SETTING VALUE” and “source ID enable”, the earlier order.
  if (first === 'source' && all.length > 2 && !Object.hasOwn(commands, `sources ${all[1]}`)) {
    const [, id, word, ...value] = all as [string, string, string, ...string[]], verb = lookUp(VERBS, word);
    all = ['on', 'off', 'remove'].includes(verb) ? ['sources', verb, id] : ['sources', 'set', id, word, ...value];
  }
  const two = all.slice(0, 2).join(' ');
  if (Object.hasOwn(commands, two) && all.length > 1) return { name: two, args: all.slice(2) };
  const verbs = Object.keys(commands).filter(name => name.startsWith(all[0] + ' ')).map(name => name.split(' ')[1]);
  if (!Object.hasOwn(commands, all[0]!)) throw new ConsoleError(verbs.length ? `Use ${all[0]} with ${verbs.join(' or ')}.` : `There is no command called “${first}”. List them with “sphynx help”.`);
  // “people alex” is a mistake, not a list of everyone. A command that takes words gets them.
  if (all.length > 1 && !commands[all[0]!]!.args) throw new ConsoleError(verbs.length ? `“${two}” isn’t a command. After ${all[0]}, use ${verbs.join(', ')}.` : `${all[0]} doesn’t take “${all[1]}”.`);
  return { name: all[0]!, args: all.slice(1) };
}

function help(word: string | undefined, color: boolean) {
  const paint = painter(color), wanted = word && (Object.hasOwn(OLD, word) ? OLD[word]![0] : lookUp(SAME, word));
  const shown = Object.entries(groups).map(([title, group]) => [title, Object.entries(group).filter(([name]) => !wanted || name.split(' ')[0] === wanted)] as const).filter(([, list]) => list.length);
  if (!shown.length) throw new ConsoleError(`There is no command called “${word}”. List them with “sphynx help”.`);
  const width = Math.max(...Object.entries(commands).map(([name, c]) => `${name} ${c.args ?? ''}`.length));
  return [
    ...(wanted ? [] : [`${paint('bold', `Sphynx ${FULL_VERSION}`)}\n\n  sphynx COMMAND [--data-dir FOLDER]\n`]),
    ...shown.map(([title, list]) => `${paint('bold', title)}\n${table(list.map(([name, c]) => [`${paint('cyan', name)}${c.args ? ' ' + c.args : ''}`.padEnd(width + (color ? 10 : 0)), c.help]))}\n`),
    ...(wanted ? [] : ['Use a name, or the start of one, wherever a command asks for it. Leave it out to pick from a list.',
      '--json prints data for scripts, & --yes skips “Are you sure?”. Passwords & keys are always asked for, never',
      'part of a command, because your shell saves those in its history.']),
  ].join('\n').trimEnd();
}

/** Runs one command line. Returns the exit code. */
export async function runConsole(argv: string[], terminal: Terminal): Promise<number> {
  const paint = painter(terminal.color);
  let dashboard: Dashboard | undefined;
  try {
    const { values, positionals } = parseArgs({ args: argv, options, allowPositionals: true });
    if (values.version) { terminal.print(FULL_VERSION); return 0; }
    if (values.help || !positionals.length || positionals[0] === 'help') {
      terminal.print(help(positionals[0] === 'help' ? positionals[1] : positionals[0], terminal.color));
      return 0;
    }
    const { name, args } = find(positionals), command = commands[name]!;
    const dir = dataDirectory(values['data-dir']);
    if (command.creates) ensureFolder(dir);
    else if (!existsSync(path.join(dir, 'app.db')))
      throw new ConsoleError(`There is no Sphynx data in ${dir}. Run “sphynx setup” to begin, or add --data-dir FOLDER.`);
    if (!command.files) dashboard = await Dashboard.open(dir);
    if (command.live && !dashboard!.running) throw new ConsoleError('Sphynx isn’t running. Start it first, because this happens inside the server.');
    const result = await command.run(new Context(dir, terminal, values as Options, dashboard), args);
    if (values.json) terminal.print(JSON.stringify(typeof result === 'string' ? { message: result } : result.data, null, 2));
    else terminal.print(typeof result === 'string' ? `${paint('green', '✓')} ${result}` : result.text);
    return 0;
  } catch (error) {
    const known = [ConsoleError, ConfigError, SchemaError, ApiError, ManifestError].some(type => error instanceof type)
      || (error as { code?: string }).code?.startsWith('ERR_PARSE_ARGS');
    const { code = '', path: file } = error as { code?: string; path?: string };
    const message = known ? (error as Error).message : file && Object.hasOwn(FILE_PROBLEMS, code) ? `${FILE_PROBLEMS[code]} ${file}.`
      : 'That didn’t work. Check the command, and that this account may read the data folder.';
    if (argv.includes('--json')) terminal.print(JSON.stringify({ error: message }));
    else terminal.complain(`${paint('red', '✗')} ${message}`);
    return 1;
  } finally { await dashboard?.close(); }
}
