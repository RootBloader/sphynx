import { runConsole } from './console/run.ts';
import { systemTerminal } from './console/terminal.ts';

process.umask(0o077);
process.exitCode = await runConsole(process.argv.slice(2), systemTerminal);
