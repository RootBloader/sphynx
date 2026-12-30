import { styleText } from 'node:util';
import { ConfigError, type LogLevel } from './config/config.ts';
import { isSecretName, redactText } from './security/redact.ts';

export type LogFormat = 'color' | 'plain' | 'json';
type Fields = Record<string, unknown>;
type Level = Exclude<LogLevel, 'silent'>;
type Write = { (fields: unknown, message?: string): void; (message: string): void };
/** What Fastify expects of a logger. `source` in the fields names the part of Sphynx that is speaking. */
export interface Logger extends Record<LogLevel, Write> {
  level: string;
  child(fields: Fields): Logger;
}
export interface LogOptions {
  level?: LogLevel;
  format?: LogFormat;
  /** Leave out the date, for someone watching the terminal. */
  short?: boolean;
  write?: (line: string) => void;
  now?: () => number;
}

const levels = ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'] as const satisfies readonly LogLevel[];
const tags = {
  trace: ['TRC', 'gray'], debug: ['DBG', 'gray'], info: ['INF', 'green'], warn: ['WRN', 'yellow'], error: ['ERR', 'red'],
  fatal: ['FTL', ['bold', 'white', 'bgRed']],
} as const satisfies Record<Level, readonly [string, Parameters<typeof styleText>[0]]>;

/** Whether something goes into a log line. Credentials never do, whatever the caller passed. */
function safe(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return redactText(value);
  if (value instanceof Error) return { message: redactText(value.message), ...(value.stack && { stack: redactText(value.stack) }) };
  if (typeof value !== 'object' || value === null) return value;
  if (depth > 3) return '[…]';
  if (Array.isArray(value)) return value.map(v => safe(v, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, isSecretName(key) ? '[redacted]' : safe(v, depth + 1)]));
}

const two = (n: number) => String(n).padStart(2, '0');
function clock(time: number, short: boolean) {
  const d = new Date(time), hours = [d.getHours(), d.getMinutes(), d.getSeconds()].map(two).join(':');
  return short ? hours : `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${hours}`;
}

/** `[14:32:07] [INF] [Library] 3 new items found (412 ms)` */
function text(time: number, level: Level, message: string, { source = 'Server', ms, err, reqId: _, ...rest }: Fields, color: boolean, short: boolean) {
  const paint = (style: Parameters<typeof styleText>[0], value: string) => color ? styleText(style, value, { validateStream: false }) : value;
  const [tag, style] = tags[level];
  const details = [...Object.entries(rest).filter(([, v]) => v !== undefined)
    .map(([key, v]) => `${key} ${typeof v === 'object' ? JSON.stringify(v) : v}`), ...(ms === undefined ? [] : [`${ms} ms`])].join(', ');
  const { message: reason, stack } = (typeof err === 'object' && err !== null ? err : { message: err }) as { message?: unknown; stack?: string };
  // One event stays on one line. A line break in a name could otherwise fake a second event.
  const line = [message, reason].filter(Boolean).join(': ').replace(/\s+/g, ' ').trim();
  const body = level === 'error' || level === 'fatal' ? paint('red', line)
    : line.replace(/https?:\/\/\S+|(?<![\w.:/-])\d(?:[\d.,]*\d)?(?![\w:/-]|[.,]\d)/g, found => paint(found.startsWith('http') ? 'blue' : 'magenta', found));
  return `${paint('gray', `[${clock(time, short)}]`)} [${paint(style, tag)}] [${paint('cyan', String(source).replace(/\s+/g, ' '))}] ${body}${details && ' ' + paint('gray', `(${details.replace(/\s+/g, ' ')})`)}`
    + (stack ? '\n' + paint('gray', stack.split('\n').slice(1).join('\n')) : '');
}

export function createLogger({ level = 'info', format = 'plain', short = false, now = Date.now, write = line => { process.stdout.write(line + '\n'); } }: LogOptions = {}): Logger {
  const make = (own: Fields, level: string): Logger => {
    const at = (name: LogLevel) => (first: unknown, message?: string) => {
      if (name === 'silent' || levels.indexOf(name) < levels.indexOf(logger.level as LogLevel)) return;
      const given = typeof first === 'string' ? { fields: {}, message: first } : { fields: first instanceof Error ? { err: first } : first as Fields, message: message ?? '' };
      const fields = safe({ ...own, ...given.fields }) as Fields, clean = redactText(given.message), time = now();
      write(format === 'json' ? JSON.stringify({ time: new Date(time).toISOString(), level: name, source: 'Server', ...fields, message: clean })
        : text(time, name, clean, fields, format === 'color', short));
    };
    const logger = { level, child: (fields: Fields) => make({ ...own, ...fields }, logger.level), ...Object.fromEntries(levels.map(name => [name, at(name)])) } as Logger;
    return logger;
  };
  return make({}, level);
}
export const silentLogger = createLogger({ level: 'silent' });

function choice<T extends string>(name: string, value: string | undefined, options: readonly T[], fallback: T): T {
  const text = value?.trim().toLowerCase();
  if (!text) return fallback;
  if (!options.includes(text as T)) throw new ConfigError(`${name} must be ${options.slice(0, -1).join(', ')} or ${options.at(-1)}.`);
  return text as T;
}

/**
 * The server's own log. Color goes to a terminal, and to anything else only when asked for: the
 * Docker image asks, because `docker logs` shows it but looks like a file from in here.
 */
export function serverLogger(env: NodeJS.ProcessEnv = process.env, terminal = !!process.stdout.isTTY): Logger {
  const format = choice<LogFormat>('SPHYNX_LOG_FORMAT', env.SPHYNX_LOG_FORMAT, ['color', 'plain', 'json'], terminal ? 'color' : 'plain');
  return createLogger({
    level: choice<LogLevel>('SPHYNX_LOG_LEVEL', env.SPHYNX_LOG_LEVEL, ['debug', 'info', 'warn', 'error'], 'info'),
    format: format === 'color' && env.NO_COLOR ? 'plain' : format, short: terminal,
  });
}
