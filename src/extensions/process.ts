import { spawn } from 'node:child_process';
import { ExtensionError } from '../../sdk/src/errors.ts';
import { MAX_MESSAGE_BYTES, type Settings } from '../../sdk/src/protocol.ts';
import { lineSplitter, RpcPeer, type CallOptions, type Handler, type Transport } from '../../sdk/src/rpc.ts';
import type { Installed } from './packages.ts';

export interface Launched {
  transport: Transport;
  kill(): void;
  /** Settles once the process is gone, with a short safe reason. */
  exited: Promise<string>;
}
export type Launch = (installed: Installed, onOutput: (line: string) => void) => Launched;

/**
 * One Node process per package. The environment holds nothing from Sphynx, and Node's
 * permission model hides other files and child processes. That limits mistakes. It is not a
 * sandbox for hostile code, so the dashboard asks administrators to trust a package first.
 */
export const launchProcess: Launch = ({ dir, manifest }, onOutput) => {
  const env: NodeJS.ProcessEnv = { SPHYNX_EXTENSION: '1' };
  for (const name of ['SystemRoot', 'TZ', 'LANG', 'NODE_EXTRA_CA_CERTS'])
    if (process.env[name]) env[name] = process.env[name];
  const child = spawn(process.execPath, [
    '--max-old-space-size=256', '--permission', '--allow-net', '--disable-warning=ExperimentalWarning',
    `--allow-fs-read=${manifest.access?.files ? '*' : dir}`, 'extension.mjs',
  ], { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let listener: (line: string) => void = () => {};
  const kill = () => { child.kill('SIGKILL'); };
  child.stdout.on('data', lineSplitter(line => listener(line), kill));
  child.stderr.on('data', lineSplitter(onOutput, kill));
  // The exit event reports a broken pipe. Without listeners it would stop Sphynx.
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on('error', () => {});
  const exited = new Promise<string>(resolve => {
    child.once('error', () => resolve('could not start'));
    child.once('exit', (code, signal) => resolve(signal ? `stopped by ${signal}` : `exited with code ${code}`));
  });
  return {
    transport: {
      send: line => {
        // Stop a process that no longer reads instead of queueing for it without end.
        if (child.stdin.writableLength > 4 * MAX_MESSAGE_BYTES) kill();
        return child.stdin.write(line + '\n');
      },
      onLine: next => { listener = next; },
      drain: () => new Promise(resolve => child.stdin.once('drain', () => resolve())),
    },
    kill, exited,
  };
};

export type ProcessState = 'starting' | 'running' | 'restarting' | 'failed' | 'stopped';
export interface InstanceConfig { id: string; integration: string; settings: Settings }

const CRASH_WINDOW_MS = 10 * 60_000;
const MAX_CRASHES = 5;
const RETRY_MS = 15 * 60_000;
const START_TIMEOUT_MS = 20_000;

/** The time for this call ran out. Someone who left gives another reason. */
const timedOut = (error: unknown) => error instanceof ExtensionError ? /timed out$/.test(error.message)
  : error instanceof DOMException && error.name === 'TimeoutError';

interface Options {
  installed: Installed;
  server: string;
  launch: Launch;
  handlers: Record<string, Handler>;
  log(level: 'info' | 'warn' | 'error', message: string): void;
}

/** Keeps one package running, with its instances configured, until `stop`. */
export class ExtensionProcess {
  readonly installed: Installed;
  readonly #options: Options;
  readonly #instances = new Map<string, InstanceConfig>();
  readonly #errors = new Map<string, ExtensionError>();
  #running: { peer: RpcPeer; launched: Launched } | undefined;
  #ready: Promise<RpcPeer> | undefined;
  /** Calls that arrived during a short pause after a crash. */
  #paused: PromiseWithResolvers<RpcPeer> | undefined;
  #probing: object | undefined;
  #crashes: number[] = [];
  #timer: NodeJS.Timeout | undefined;
  #inFlight = 0;
  state: ProcessState = 'stopped';
  startedAt: number | null = null;
  restarts = 0;
  lastError: string | null = null;
  retryAt: number | null = null;
  limitsItself = false;

  constructor(options: Options) {
    this.#options = options;
    this.installed = options.installed;
  }

  get instances(): ReadonlyMap<string, InstanceConfig> { return this.#instances; }
  instanceError(id: string) { return this.#errors.get(id); }
  get inFlight() { return this.#inFlight; }

  /** Resolves once the process answers. Rejects if this first attempt fails. */
  async start(instances: Iterable<InstanceConfig> = []) {
    for (const config of instances) this.#instances.set(config.id, config);
    await this.#launch();
  }

  #launch(): Promise<RpcPeer> {
    clearTimeout(this.#timer);
    this.retryAt = null;
    this.state = 'starting';
    const launched = this.#options.launch(this.installed, line => this.#options.log('info', line));
    const peer = new RpcPeer(launched.transport, this.#options.handlers);
    peer.onViolation = reason => { this.lastError = 'sent an invalid message'; this.#options.log('error', reason); launched.kill(); };
    const current = this.#running = { peer, launched };
    void launched.exited.then(reason => {
      peer.close(new ExtensionError('unavailable', 'Extension stopped'));
      if (this.#running !== current) return;
      this.#running = undefined;
      this.#crashed(this.lastError ?? reason);
    });
    const ready = (async () => {
      const { manifest } = this.installed;
      const answer = await peer.call<{ protocol: number; limits?: boolean }>('initialize', {
        protocol: manifest.protocol, server: this.#options.server, extension: { id: manifest.id, version: manifest.version },
      }, { timeoutMs: START_TIMEOUT_MS });
      if (answer?.protocol !== manifest.protocol) throw new ExtensionError('configuration', 'Extension protocol does not match its manifest');
      this.limitsItself = answer.limits === true;
      for (const config of [...this.#instances.values()]) await this.#configure(peer, config);
      // It may have crashed while reading its settings.
      if (this.#running !== current) throw new ExtensionError('unavailable', 'Extension stopped while starting');
      this.state = 'running';
      this.startedAt = Date.now();
      this.lastError = null;
      return peer;
    })();
    this.#ready = ready;
    this.#paused?.resolve(ready);
    this.#paused = undefined;
    ready.catch(() => {
      if (this.#running !== current) return;
      this.lastError ??= 'did not start correctly';
      launched.kill();
    });
    return ready;
  }

  #crashed(reason: string) {
    if (this.state === 'stopped') return;
    const now = Date.now();
    this.lastError = reason;
    this.startedAt = null;
    this.#crashes = [...this.#crashes.filter(time => time > now - CRASH_WINDOW_MS), now];
    const failed = this.#crashes.length >= MAX_CRASHES;
    const wait = failed ? RETRY_MS : 1000 * 2 ** (this.#crashes.length - 1);
    this.state = failed ? 'failed' : 'restarting';
    this.retryAt = now + wait;
    if (!failed) {
      this.#paused = Promise.withResolvers();
      this.#paused.promise.catch(() => {});
      this.#ready = this.#paused.promise;
    }
    this.#options.log('error', `Extension ${reason}. ${failed ? 'It keeps stopping, so it is paused for 15 minutes.' : 'Restarting.'}`);
    this.#timer = setTimeout(() => { this.restarts++; this.lastError = null; void this.#launch().catch(() => {}); }, wait);
    this.#timer.unref();
  }

  async #configure(peer: RpcPeer, config: InstanceConfig) {
    try {
      await peer.call('instance.configure', { instance: config.id, integration: config.integration, settings: config.settings }, { timeoutMs: 15_000 });
      this.#errors.delete(config.id);
    } catch (error) {
      // One bad instance must not take the others down with it.
      const known = error instanceof ExtensionError ? error : new ExtensionError('configuration');
      this.#errors.set(config.id, known);
      this.#options.log('warn', `${config.id}: ${known.message}`);
    }
  }

  async configure(config: InstanceConfig) {
    this.#instances.set(config.id, config);
    if (this.state !== 'running' && this.state !== 'starting') return;
    const peer = await this.#ready!.catch(() => undefined);
    if (peer && this.#instances.get(config.id) === config) await this.#configure(peer, config);
  }

  async remove(id: string) {
    this.#instances.delete(id);
    this.#errors.delete(id);
    if (this.state === 'running') await this.#running?.peer.call('instance.remove', { instance: id }, { timeoutMs: 5000 }).catch(() => {});
  }

  async call<T>(method: string, params: unknown, options: CallOptions = {}): Promise<T> {
    const { signal, timeoutMs = 30_000 } = options;
    signal?.throwIfAborted();
    const started = Date.now();
    this.#inFlight++;
    try {
      const peer = await this.#wait(signal, timeoutMs);
      return await peer.call<T>(method, params, { signal, timeoutMs: Math.max(1, timeoutMs - (Date.now() - started)) })
        .catch(error => { if (timedOut(error)) void this.#probe(); throw error; });
    } finally {
      this.#inFlight--;
    }
  }

  /** A slow service is fine. A process that can't answer at all is stuck, so start it again. */
  async #probe() {
    const current = this.#running;
    if (!current || this.#probing === current) return;
    this.#probing = current;
    // Any answer will do, even “unknown method”.
    const answered = await current.peer.call('$/ping', {}, { timeoutMs: 10_000 }).then(() => true, error => !/timed out$/.test((error as Error).message));
    this.#probing = undefined;
    if (answered || this.#running !== current) return;
    this.lastError = 'stopped responding';
    current.launched.kill();
  }

  async #wait(signal: AbortSignal | undefined, timeoutMs: number): Promise<RpcPeer> {
    if (this.state === 'running') return this.#running!.peer;
    // One crash shouldn't fail the person pressing Play. The next start is moments away.
    const soon = this.state === 'restarting' && this.retryAt! - Date.now() <= 2000;
    if (this.state !== 'starting' && !soon) throw new ExtensionError('unavailable', 'Extension is not running');
    const timeout = AbortSignal.timeout(timeoutMs);
    const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const { promise, reject } = Promise.withResolvers<never>();
    const abort = () => reject(signal?.aborted ? signal.reason : new ExtensionError('unavailable', 'Extension is still starting'));
    stop.addEventListener('abort', abort, { once: true });
    try { return await Promise.race([this.#ready!, promise]); }
    catch (error) {
      if (signal?.aborted) throw signal.reason;
      throw error instanceof ExtensionError ? error : new ExtensionError('unavailable', 'Extension did not start');
    } finally { stop.removeEventListener('abort', abort); }
  }

  /** Start again at once and forget earlier crashes. */
  async restart() {
    const old = this.#running;
    this.#running = undefined;
    this.#crashes = [];
    this.lastError = null;
    if (old) await this.#end(old);
    await this.#launch();
  }

  /** Let calls in progress finish, then ask the process to close. */
  async stop(drainMs = 30_000) {
    clearTimeout(this.#timer);
    const deadline = Date.now() + drainMs;
    while (this.#inFlight && this.state === 'running' && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    this.state = 'stopped';
    this.#paused?.reject(new ExtensionError('unavailable', 'Extension stopped'));
    this.#paused = undefined;
    this.startedAt = this.retryAt = null;
    const old = this.#running;
    this.#running = undefined;
    if (old) await this.#end(old);
  }

  async #end({ peer, launched }: { peer: RpcPeer; launched: Launched }) {
    await peer.call('shutdown', {}, { timeoutMs: 5000 }).catch(() => {});
    const late = setTimeout(() => launched.kill(), 2000);
    await launched.exited;
    clearTimeout(late);
    peer.close();
  }
}
