import { createReadStream, rmSync } from 'node:fs';
import { open } from 'node:fs/promises';
import http from 'node:http';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { readKey } from '../config/keys.ts';
import { claimFolder } from '../config/lock.ts';
import { silentLogger } from '../logging.ts';
import { consoleProof } from '../security/crypto.ts';
import { openServer } from '../server.ts';
import { ConsoleError } from './terminal.ts';

type Payload = string | Readable;
interface Request { method: 'GET' | 'POST'; url: string; headers: Record<string, string>; payload?: Payload }
interface Answer { status: number; headers: http.IncomingHttpHeaders; body: Readable }
type Send = (request: Request) => Promise<Answer>;

const overHttp = (port: number): Send => ({ method, url, headers, payload }) => new Promise((resolve, reject) => {
  const request = http.request({ host: '127.0.0.1', port, method, path: url, headers },
    body => resolve({ status: body.statusCode!, headers: body.headers, body }));
  request.on('error', reject);
  if (payload instanceof Readable) pipeline(payload, request).catch(reject);
  else request.end(payload);
});

/**
 * The dashboard's routes, for the console. A running server answers them over the loopback
 * interface. Without one, the console opens the data itself and calls the same routes, so a
 * command does what the matching button does.
 */
export class Dashboard {
  readonly running: boolean;
  readonly port: number;
  readonly #dir: string;
  readonly #send: Send;
  readonly #release: () => unknown;
  #cookie = '';
  #csrf = '';

  constructor(options: { dir: string; port: number; running: boolean; send: Send; release: () => unknown }) {
    this.running = options.running;
    this.port = options.port;
    this.#dir = options.dir;
    this.#send = options.send;
    this.#release = options.release;
  }

  static async open(dir: string): Promise<Dashboard> {
    let claim = claimFolder(dir, null);
    // Another command is at work. Most take less than a second.
    if ('port' in claim && claim.port === null) claim = claimFolder(dir, null, 5000);
    if ('release' in claim) {
      try {
        const port = 8788, server = await openServer({ dir, port, log: silentLogger, offline: true });
        const send: Send = async request => {
          const answer = await server.admin.inject({ ...request, payloadAsStream: true });
          return { status: answer.statusCode, headers: answer.headers as http.IncomingHttpHeaders, body: answer.stream() };
        };
        const release = async () => { try { await server.close(); } finally { claim.release(); } };
        return await new Dashboard({ dir, port, running: false, send, release }).#signIn().catch(async error => { await release(); throw error; });
      } catch (error) { claim.release(); throw error; }
    }
    if (claim.port === null) throw new ConsoleError('Another console command is still using this data folder. Finish it first.');
    return new Dashboard({ dir, port: claim.port, running: true, send: overHttp(claim.port), release: () => {} }).#signIn();
  }

  async #signIn() {
    const master = readKey(this.#dir);
    if (!master) throw new ConsoleError('The encryption key is missing. Run this as the account that runs Sphynx.');
    // A server that has only just started may not listen yet.
    for (let tries = 0; ; tries++) try { await this.#visit(); break; } catch (error) {
      if ((error as { code?: string }).code !== 'ECONNREFUSED') throw error;
      if (tries === 10) throw new ConsoleError('Sphynx is running, but its dashboard doesn’t answer here. If it runs in Docker, put “docker compose exec sphynx” in front of the command.');
      await wait(500);
    }
    await this.post('login', { proof: consoleProof(master, this.#csrf) });
    return this;
  }
  async #visit() {
    const session = await this.get<{ csrf: string; setup: boolean; restored?: { id: string; error?: string } }>('session');
    this.#csrf = session.csrf;
    return session;
  }

  async #request(method: Request['method'], route: string, payload?: Payload): Promise<Answer> {
    const host = `127.0.0.1:${this.port}`;
    const answer = await this.#send({ method, url: '/admin/' + route, payload, headers: { host, ...(this.#cookie && { cookie: this.#cookie }),
      ...(method === 'POST' && { origin: `http://${host}`, 'x-csrf-token': this.#csrf, 'content-type': typeof payload === 'string' ? 'application/json' : 'application/octet-stream' }) } });
    if (answer.status >= 400) {
      const { error, field } = JSON.parse(await text(answer.body)) as { error: string; field?: string };
      throw new ConsoleError(error, field);
    }
    // A list over HTTP, but a plain string from an in-process answer.
    const cookie = [answer.headers['set-cookie']].flat()[0]?.split(';')[0];
    if (cookie) {
      this.#cookie = cookie;
      if (route !== 'session') await this.#visit();
    }
    return answer;
  }
  async #json<T>(answer: Promise<Answer>): Promise<T> { return JSON.parse(await text((await answer).body)) as T; }

  get<T>(route: string): Promise<T> { return this.#json(this.#request('GET', route)); }
  post<T = { message: string; id?: string }>(route: string, body: object): Promise<T> { return this.#json(this.#request('POST', route, JSON.stringify(body))); }
  upload<T>(route: string, file: string): Promise<T> { return this.#json(this.#request('POST', route, createReadStream(file))); }
  async download(route: string, body: object, file: string) {
    // Opened first, so a place that can't be written to is noticed before the server does the work.
    const target = await open(file, 'wx', 0o600).catch(error => {
      throw error.code === 'EEXIST' ? new ConsoleError(`${file} already exists. Choose another name.`) : error;
    });
    try { await pipeline((await this.#request('POST', route, JSON.stringify(body))).body, target.createWriteStream()); }
    catch (error) {
      await target.close();
      rmSync(file, { force: true });
      throw error;
    }
  }

  /** Sphynx restarts with the backup. Wait until it's back and says how that went. */
  async restore(body: object) {
    const { id } = await this.post<{ id: string }>('restore', body);
    this.#cookie = '';
    for (let tries = 0; tries < 240; tries++) {
      await wait(tries ? 500 : 50);
      const session = await this.#visit().catch(() => undefined);
      if (session?.restored?.id !== id) continue;
      if (session.restored.error) throw new ConsoleError(session.restored.error);
      return;
    }
    throw new ConsoleError('Sphynx didn’t come back. Check its log.');
  }

  async close() {
    await this.post('logout', {}).catch(() => {});
    await this.#release();
  }
}
