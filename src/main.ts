import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { ConfigError } from './config/config.ts';
import { dataDirectory } from './config/dataDirectory.ts';
import { claimFolder } from './config/lock.ts';
import { createLogger, serverLogger } from './logging.ts';
import { openServer, startProblem } from './server.ts';
import { FULL_VERSION } from './version.ts';

let log = createLogger();
let port = 8788;

async function main() {
  process.umask(0o077);
  log = serverLogger();
  const { values } = parseArgs({
    options: { 'data-dir': { type: 'string' }, 'admin-port': { type: 'string' }, 'no-open': { type: 'boolean' } },
  });
  const dir = dataDirectory(values['data-dir']);
  port = Number(values['admin-port'] ?? port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError('Invalid dashboard port.');
  log.info(`Starting Sphynx ${FULL_VERSION}`);
  // The one before it may still be stopping.
  const claim = claimFolder(dir, port, 10_000);
  if (!('release' in claim)) throw new ConfigError(claim.port === null ? 'A console command is still using this data folder. Finish it, then start Sphynx again.'
    : 'Sphynx is already running on this data folder.');
  const server = await openServer({ dir, port, log });
  server.broken.catch(quit);
  if (!server.configured() && process.stdout.isTTY && !values['no-open']) {
    const program = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    spawn(program, ['http://127.0.0.1:' + port], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  }

  let closing = false;
  async function stop() {
    if (closing) return;
    closing = true;
    log.info('Stopping');
    setTimeout(() => process.exit(1), 25000).unref();
    await server.close();
    log.info('Stopped');
    process.exit(0);
  }
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => void stop());
}

function quit(error: unknown) {
  log.fatal(startProblem(error, port));
  process.exit(1);
}
main().catch(quit);
