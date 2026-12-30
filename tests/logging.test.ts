import assert from 'node:assert/strict';
import { test } from 'node:test';
import { activity, logActivity } from '../src/admin/events.ts';
import { createLogger, serverLogger, type LogOptions } from '../src/logging.ts';
import { LogCapture, memoryDb, signIn, testApp } from './helpers.ts';

const at = new Date(2026, 11, 30, 14, 3, 7).getTime();
function capture(options: LogOptions = {}) {
  const lines: string[] = [];
  return { lines, log: createLogger({ now: () => at, write: line => lines.push(line), ...options }) };
}

test('a line has a time, a level and a source, and stays one line', () => {
  const { lines, log } = capture();
  log.info({ source: 'Library', ms: 412 }, '3 new items found');
  log.warn('Plain message');
  log.debug('Hidden at this level');
  log.error({ source: 'API', code: 'INTERNAL', from: undefined }, 'Failed\n[2026-12-30 14:03:08] [INF] [Server] Made up\x1b[2J');
  assert.deepEqual(lines, [
    '[2026-12-30 14:03:07] [INF] [Library] 3 new items found (412 ms)',
    '[2026-12-30 14:03:07] [WRN] [Server] Plain message',
    '[2026-12-30 14:03:07] [ERR] [API] Failed [2026-12-30 14:03:08] [INF] [Server] Made up [2J (code INTERNAL)',
  ]);
});

test('color marks the level and numbers without changing the words', () => {
  const plain = capture(), color = capture({ format: 'color' });
  for (const { log } of [plain, color]) {
    log.info('Listening at 192.0.2.10:941 after 1,204 titles in 0.4 seconds');
    log.fatal('Stopped');
  }
  assert.match(color.lines[0]!, /\x1b\[32mINF\x1b\[39m/);
  assert.match(color.lines[0]!, /at 192\.0\.2\.10:941 after \x1b\[35m1,204\x1b\[39m titles in \x1b\[35m0\.4\x1b/);
  assert.deepEqual(color.lines.map(line => line.replace(/\x1b\[\d+m/g, '')), plain.lines);
});

test('JSON lines keep their fields, and no format prints a credential', () => {
  const { lines, log } = capture({ format: 'json', level: 'debug' });
  log.child({ source: 'API' }).debug({ code: 'AUTH', headers: { Authorization: 'Bearer abc', accept: 'x' }, pin: '123456', err: new Error('GET https://files.example.com/a?token=abc') }, 'Request');
  const { stack, ...err } = JSON.parse(lines[0]!).err;
  assert.deepEqual({ ...JSON.parse(lines[0]!), err }, { time: new Date(at).toISOString(), level: 'debug', source: 'API', code: 'AUTH', headers: { Authorization: '[redacted]', accept: 'x' },
    pin: '[redacted]', err: { message: 'GET https://files.example.com/a?[redacted]' }, message: 'Request' });
  assert.ok(!stack.includes('token=abc'));
});

test('the format follows the terminal unless a variable says otherwise', t => {
  const seen: string[] = [];
  t.mock.method(process.stdout, 'write', (text: string) => { seen.push(text); return true; });
  const line = (env: NodeJS.ProcessEnv, terminal: boolean) => { seen.length = 0; serverLogger(env, terminal).info('Hi'); return seen[0] ?? ''; };
  const plain = line({}, false), terminal = line({}, true), docker = line({ SPHYNX_LOG_FORMAT: 'color' }, false);
  const off = line({ SPHYNX_LOG_FORMAT: 'color', NO_COLOR: '1' }, false), json = line({ SPHYNX_LOG_FORMAT: 'json' }, true), quiet = line({ SPHYNX_LOG_LEVEL: 'warn' }, true);
  t.mock.restoreAll();
  assert.match(plain, /^\[\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\] \[INF\]/);
  assert.match(terminal, /^\x1b\[90m\[\d\d:\d\d:\d\d\]/, 'someone watching knows the date');
  assert.match(docker, /^\x1b\[90m\[\d{4}-/, 'a container log is read days later');
  assert.match(off, /^\[\d{4}-/);
  assert.equal(JSON.parse(json).message, 'Hi');
  assert.equal(quiet, '');
  assert.throws(() => serverLogger({ SPHYNX_LOG_LEVEL: 'loud' }), /SPHYNX_LOG_LEVEL must be debug, info, warn or error\./);
});

test('the activity list and failed requests reach the log, and routine requests only while debugging', async t => {
  const db = memoryDb(), logs = new LogCapture();
  t.after(() => db.close());
  logActivity(db, logs.logger);
  activity(db, 'library-sync', '3 new items found', false, { ms: 5 });
  activity(db, 'Sources', 'Movies: the connection test failed.', true);
  assert.deepEqual(logs.lines.map(l => JSON.parse(l)).map(l => [l.level, l.source, l.message, l.ms]),
    [['info', 'Library', '3 new items found', 5], ['warn', 'Sources', 'Movies: the connection test failed', undefined]]);

  const { app, ctx, logs: requests } = await testApp(t), { headers } = signIn(ctx);
  requests.lines.length = 0;
  await app.inject({ url: '/v1/account/status', headers });
  await app.inject({ url: '/v1/account/status?token=abc' });
  const lines = requests.lines.map(l => JSON.parse(l)).filter(l => l.source === 'API');
  assert.deepEqual(lines.map(l => [l.level, l.message]), [['debug', 'GET /v1/account/status 200'], ['warn', 'GET /v1/account/status?token=[redacted] 401']]);
});
