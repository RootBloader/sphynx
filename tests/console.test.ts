import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { claimFolder } from '../src/config/lock.ts';
import { runConsole } from '../src/console/run.ts';
import { Database } from '../src/database/db.ts';
import type { Terminal } from '../src/console/terminal.ts';
import { silentLogger } from '../src/logging.ts';
import { openServer } from '../src/server.ts';
import { dataFolder, pack } from './helpers.ts';

const root = path.join(import.meta.dirname, '..');
const password = 'correct horse';

/** Runs commands on one folder and answers their questions in order. */
function consoleOn(dir: string) {
  return async (line: string | string[], ...answers: string[]) => {
    const out: string[] = [], asked: string[] = [];
    const terminal: Terminal = {
      interactive: answers.length > 0, color: false, print: text => { out.push(text); }, complain: text => { out.push(text); },
      ask: async question => { asked.push(question); return answers.shift() ?? assert.fail(`Unexpected question: ${question}`); },
    };
    const code = await runConsole(['--data-dir', dir, ...(typeof line === 'string' ? line.split(' ') : line)], terminal);
    assert.equal(answers.length, 0, `Not asked: ${answers.join(', ')}\n${out.join('\n')}`);
    return { code, text: out.join('\n'), asked };
  };
}
async function freePort() {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise(resolve => server.close(resolve));
  return port;
}
async function start(t: TestContext, dir: string) {
  const port = await freePort(), claim = claimFolder(dir, port);
  assert.ok('release' in claim);
  const server = await openServer({ dir, port, log: silentLogger });
  let open = true;
  const stop = async () => { if (!open) return; open = false; await server.close(); claim.release(); };
  t.after(stop);
  return { port, stop };
}

test('the console offers everything the dashboard does', () => {
  const read = (folder: string) => readdirSync(path.join(root, folder)).filter(f => /\.[jt]s$/.test(f)).map(f => readFileSync(path.join(root, folder, f), 'utf8')).join('\n');
  const dashboard = read('public'), commands = read('src/console');
  const actions = [...dashboard.matchAll(/\bpost\('([a-z-]+)'/g), ...dashboard.matchAll(/lookup\([^)]*?'(import-[a-z]+)'/g), ...dashboard.matchAll(/'([a-z-]+)': \['[^']+', 1\]/g)].map(m => m[1]!);
  const routes = [...dashboard.matchAll(/(?:request|save)\([^\n]*?'(settings|profile|integration|package|backup-file|backup-download|restore)'/g)].map(m => m[1]!);
  assert.ok(actions.length > 25 && routes.length > 5, 'the dashboard is still read correctly');
  assert.deepEqual([...new Set([...actions, ...routes])].filter(name => !commands.includes(`'${name}'`)), []);
});

test('without a server, the console sets everything up and refuses what only a server can do', async t => {
  const dir = dataFolder(t), run = consoleOn(dir);
  assert.match((await run('status')).text, /no Sphynx data/);
  assert.ok(!existsSync(path.join(dir, 'app.db')), 'looking must not create a server');

  const setup = await run('setup', password, password, '123456', '');
  assert.equal(setup.code, 0, setup.text);
  assert.match((await run('setup', '')).text, /set up/, 'a second run only asks for what is missing');
  assert.match((await run('status')).text, /Not running[\s\S]*1 with a PIN[\s\S]*Add a library/);

  assert.match((await run('set PORT 8787')).text, /port is now 8787/);
  assert.equal((await run('set notify-episodes off')).code, 0);
  assert.deepEqual(JSON.parse((await run('settings notify --json')).text), { notifyEpisodes: false, notifyUpgrades: false });
  assert.match((await run('set port 0')).text, /Use 1 to 65535 for port/);
  assert.match((await run('set nothing 1')).text, /no setting called “nothing”/);

  assert.equal((await run('people add Alex', '654321')).code, 0);
  assert.match((await run('people pin alex', '123456')).text, /already in use/);
  assert.equal((await run(['people', 'rename', 'alex', 'Sam Doe'])).code, 0);
  assert.match((await run('people remove sam')).text, /Add --yes/, 'no one is there to confirm');
  assert.match((await run('people remove sam', 'n')).text, /Nothing was changed/);
  assert.match((await run('people')).text, /Sam Doe/);
  assert.equal((await run('people remove sam', 'y')).code, 0);
  assert.doesNotMatch((await run('people')).text, /Sam Doe/);

  for (const line of ['scan', 'jobs run tidy', 'extensions log webdav']) assert.match((await run(line)).text, /isn’t running/);
  assert.match((await run('people alex')).text, /After people, use add, pin, rename, remove/);
  assert.match((await run('nonsense')).text, /no command called “nonsense”/);
  assert.match((await run('sources add webdav folder secret-value')).text, /no type of source/);
});

test('earlier command names still work', async t => {
  const dir = dataFolder(t), run = consoleOn(dir);
  assert.equal((await run('admin', password, password)).code, 0);
  assert.equal((await run('profile pin default', '123456')).code, 0);
  assert.match((await run('inspect')).text, /port/);
  assert.match((await run('clear pin --yes')).text, /Home’s PIN is off/);
  assert.equal((await run('pin', '123456')).code, 0);
  const key = path.join(dir, 'key');
  assert.equal((await run(['export-key', key], 'a long passphrase', 'a long passphrase')).code, 0);
  assert.match(readFileSync(key, 'utf8'), /^[0-9a-f]{32}:v1:/);
});

test('an extension that can’t start is not installed, and a working one can be removed', async t => {
  const dir = dataFolder(t), run = consoleOn(dir), file = path.join(dir, 'test.sphynx');
  await run('password', password, password);
  const manifest = { manifestVersion: 1, id: 'broken', name: 'Broken', version: '1.0.0', description: 'Fixture', protocol: 2, entry: 'extension.mjs',
    integrations: [{ id: 'folder', name: 'Folder', description: 'Fixture', storage: { kinds: ['webdav'], links: 'reusable', delivery: 'direct' } }] };
  writeFileSync(file, pack(manifest, 'process.exit(1);'));
  assert.match((await run(['extensions', 'install', file], 'no')).text, /not verified[\s\S]*Nothing was changed/);
  assert.match((await run(['install', file, '--yes'])).text, /Broken didn’t start\. Sphynx put everything back/);
  assert.doesNotMatch((await run('extensions')).text, /Broken/);
  assert.match((await run('extensions remove webdav --yes')).text, /comes with Sphynx/);
  assert.equal((await run('extension off webdav')).code, 0);
  assert.match((await run('extensions')).text, /WebDAV +\S+ +● Turned off/);
});

// Speaks the extension protocol directly. It accepts one address and has one action.
const shelf = pack({ manifestVersion: 1, id: 'shelf', name: 'Shelf', version: '1.0.0', description: 'Fixture', protocol: 2, entry: 'extension.mjs',
  integrations: [{ id: 'folder', name: 'Shelf folder', description: 'Videos on a shelf.', storage: { kinds: ['shelf'], links: 'reusable', delivery: 'direct' },
    settings: [
      { key: 'kind', label: 'Kind', type: 'select', required: true, options: [{ value: 'a', label: 'Type A' }, { value: 'b', label: 'Type B' }] },
      { key: 'limit', label: 'Limit', type: 'number', min: 1, max: 9, default: 5 },
      { key: 'secret', label: 'Password', type: 'secret', requiredWhen: { key: 'kind', value: 'b' }, when: { key: 'kind', value: 'b' } },
      { key: 'deep', label: 'Look deeper', type: 'toggle', default: false, advanced: true },
    ],
    actions: [{ id: 'sweep', label: 'Sweep the shelf', confirm: 'This moves the dust.' }] }] }, `
import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  const result = method === 'initialize' ? { protocol: 2 } : method === 'instance.action' ? { message: 'Swept.' } : method === 'storage.list' ? { files: [] } : null;
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n', () => { if (method === 'shutdown') process.exit(0); });
});`);

test('a source is added, changed and removed with short commands, and its secret never shows', async t => {
  const dir = dataFolder(t), run = consoleOn(dir), file = path.join(dir, 'shelf.sphynx');
  const ok = async (...args: Parameters<typeof run>) => { const result = await run(...args); assert.equal(result.code, 0, result.text); return result; };
  writeFileSync(file, shelf);
  await ok('setup', password, password, '123456', '');
  await ok(`set port ${await freePort()}`);
  await ok('set host 127.0.0.1');
  await ok(['extensions', 'install', file], 'y');

  // Server stopped. The number is refused once, and only the number is asked for again.
  const added = await ok('sources add shelf', 'My shelf', '2', '12', 'hunter2 hunter2', '3');
  assert.deepEqual(added.asked, ['Name (usually Shelf folder): ', 'Kind [1-2] ', 'Limit (usually 5): ', 'Password (hidden): ', 'Limit (usually 5): ']);
  const shown = await ok('sources show my');
  assert.match(shown.text, /kind +b[\s\S]*limit +3[\s\S]*secret +saved, hidden[\s\S]*sweep +Sweep the shelf/);
  assert.doesNotMatch(shown.text + (await ok('sources show my --json')).text, /hunter2/);
  assert.match((await run('sources set my secret other')).text, /Leave this out of the command/);
  assert.equal((await run('sources test my')).code, 1);

  const { stop } = await start(t, dir);
  assert.match((await ok('sources test shelf')).text, /^✓ My shelf: /);
  await ok('sources set my limit 7');
  await ok('sources set my look-deeper on');
  await ok('sources set my refresh 45');
  await ok(['sources', 'set', 'my', 'name', 'Top shelf']);
  assert.match((await ok('source show top')).text, /refresh +every 45 minutes[\s\S]*limit +7[\s\S]*deep +on/);
  assert.match((await run('sources run top sweep')).text, /This moves the dust\. Add --yes/);
  assert.match((await ok('sources run top sweep --yes')).text, /Swept\./);
  // The earlier order still works.
  const [{ id }] = JSON.parse((await ok('sources list --json')).text);
  await ok(`source ${id} refresh 30`);
  await ok(`source ${id} disable`);
  assert.equal(JSON.parse((await ok('sources --json')).text)[0].enabled, false);
  assert.match((await run('sources remove attic')).text, /no source called “attic”\. Choose from Top shelf/);
  await stop();

  await ok('sources remove top', 'y');
  assert.deepEqual(JSON.parse((await ok('sources --json')).text), []);
  await ok('extensions remove shelf --yes');
});

test('with a server running, the same commands go through it', async t => {
  const dir = dataFolder(t), run = consoleOn(dir);
  await run('setup', password, password, '123456', '');
  await run('set host 127.0.0.1');
  await run(`set port ${await freePort()}`);
  const { port, stop } = await start(t, dir);
  assert.match((await run('status')).text, new RegExp(`Running for[\\s\\S]*127\\.0\\.0\\.1:${port}`));
  assert.match((await run('scan')).text, /Scanning all libraries/);
  assert.match((await run('jobs run tidy')).text, /Started: tidy/);

  // A forgotten password can be replaced without the old one, but not by just anyone on this computer.
  assert.equal((await run('password', 'another password', 'another password')).code, 0);
  const origin = `http://127.0.0.1:${port}`, first = await fetch(origin + '/admin/session');
  const { csrf } = await first.json() as { csrf: string };
  const guess = await fetch(origin + '/admin/login', { method: 'POST', body: JSON.stringify({ proof: 'a'.repeat(64) }),
    headers: { origin, cookie: first.headers.get('set-cookie')!.split(';')[0]!, 'x-csrf-token': csrf, 'content-type': 'application/json' } });
  assert.equal(guess.status, 401);

  assert.equal((await run('backup')).code, 0);
  const file = path.join(dir, 'everything.sphynxbackup');
  assert.match((await run(['backup', file], 'wrong password')).text, /Check your password/);
  assert.ok(!existsSync(file), 'a refused backup leaves no empty file');
  assert.equal((await run(['backup', file], 'another password')).code, 0);
  assert.match((await run(['backup', file])).text, /already exists/);
  await run('people add Alex', '654321');
  assert.match((await run(['restore', file], 'wrong password', 'y')).text, /isn’t the password/);
  assert.equal((await run(['restore', file], 'another password', 'y')).code, 0);
  assert.doesNotMatch((await run('people')).text, /Alex/, 'back to before Alex was added');

  // The same restore with the server stopped.
  await run('people add Alex', '654321');
  await stop();
  const [copy] = JSON.parse((await run('backups --json')).text).filter((b: { kind: string }) => b.kind === 'Made in the console');
  assert.equal((await run(`restore ${copy.name} --yes`)).code, 0);
  assert.match((await run('people')).text, /Home/);
  assert.doesNotMatch((await run('people')).text, /Alex/);
});

test('one program at a time may change a data folder', t => {
  const dir = dataFolder(t), server = claimFolder(dir, 8788);
  assert.ok('release' in server);
  assert.deepEqual(claimFolder(dir, null), { port: 8788 });
  server.release();
  const next = claimFolder(dir, null);
  assert.ok('release' in next);
  assert.deepEqual(claimFolder(dir, 8788), { port: null });
  next.release();
});

test('opening the database waits for a program that is about to let go of it', async t => {
  const file = path.join(dataFolder(t), 'app.db');
  const other = spawn(process.execPath, ['-e', `const { DatabaseSync } = require('node:sqlite'), db = new DatabaseSync(process.argv[1]);
    db.exec('CREATE TABLE a (b); BEGIN EXCLUSIVE');
    console.log('held');
    setTimeout(() => { db.exec('COMMIT'); db.close(); }, 300);`, file]);
  await new Promise(resolve => other.stdout.once('data', resolve));
  new Database(file).close();
});
