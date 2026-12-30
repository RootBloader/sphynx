import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { createWebDAV } from '../extensions/webdav/src/index.ts';
import { packPackage, readPackage } from '../sdk/src/archive.ts';
import { serveExtension, type ExtensionDefinition } from '../sdk/src/extension.ts';
import { memoryTransports } from '../sdk/src/rpc.ts';
import { buildApp, VERSION, type BuildOptions } from '../src/app.ts';
import { loadConfig, type AppConfig } from '../src/config/config.ts';
import { serverAccount } from '../src/config/account.ts';
import { Database } from '../src/database/db.ts';
import { migrate } from '../src/database/migrations.ts';
import { createLogger } from '../src/logging.ts';
import { ExtensionHost } from '../src/extensions/host.ts';
import { mirrorIntegrations } from '../src/extensions/mirror.ts';
import { PackageStore } from '../src/extensions/packages.ts';
import type { Launch, Launched } from '../src/extensions/process.ts';
import type { IntegrationConfig, PackageRecord } from '../src/management.ts';
import { deriveKeys } from '../src/security/crypto.ts';
import { cloudManifest, createFinder, FakeCloud, finderManifest, type Search } from './cloud.ts';

export function testConfig(overrides: Record<string, string> = {}): AppConfig {
  return loadConfig({
    CREDENTIALS_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    DATA_DIR: '/nonexistent-test-dir',
    TLS_MODE: 'off',
    LOG_LEVEL: 'silent',
    ...overrides,
  });
}

export function memoryDb(): Database {
  const db = new Database(':memory:');
  migrate(db);
  return db;
}

/** An empty data folder. Removed afterwards, with the encryption key that opening a store saves for it. */
export function dataFolder(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'stream-config-'));
  t.after(() => {
    if (process.platform === 'darwin') spawnSync('/usr/bin/security',
      ['delete-generic-password', '-s', 'io.github.rootbloader.sphynx', '-a', createHash('sha256').update(dir).digest('hex')]);
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

export function fileDb(t: TestContext) {
  const dir = dataFolder(t), db = new Database(path.join(dir, 'app.db'));
  t.after(() => db.close());
  return { dir, db };
}

export function pack(manifest: object, code = 'export {};') {
  return packPackage(new Map([['manifest.json', Buffer.from(JSON.stringify(manifest))], ['extension.mjs', Buffer.from(code)]]));
}

const temp = mkdtempSync(path.join(tmpdir(), 'sphynx-tests-'));
process.on('exit', () => rmSync(temp, { recursive: true, force: true }));

/** The manifests in this repository, without built code. Tests run the sources in memory. */
export const includedDir = path.join(temp, 'included');
const source = (id: string) => pack(JSON.parse(readFileSync(path.join(import.meta.dirname, '../extensions', id, 'manifest.json'), 'utf8')));
mkdirSync(includedDir);
for (const id of ['http', 'webdav', 's3']) writeFileSync(path.join(includedDir, id + '.sphynx'), source(id));
/** Files an administrator would upload. */
export const uploads = new Map([cloudManifest, finderManifest].map(manifest => [manifest.id, pack(manifest)]));

export const testPackages = (dir = temp) => new PackageStore(dir, includedDir);

export const records = (packages: PackageStore, ids: string[]): PackageRecord[] =>
  ids.map(id => {
    const upload = uploads.get(id);
    return { ...(upload ? packages.install(readPackage(upload)) : packages.installIncluded(id)), enabled: true, source: upload ? 'uploaded' : 'included' };
  });

export const integration = (id: string, pkg: string, kind: string, settings: IntegrationConfig['settings'], rest: Partial<IntegrationConfig> = {}): IntegrationConfig =>
  ({ id, package: pkg, integration: kind, name: id, enabled: true, settings, ...rest });

/** A library and what adds releases to it, as an administrator would set them up. */
export const cloud = (apiKey: string) => [
  integration('cloud', 'cloud', 'library', { apiKey }, { name: 'Cloud', indexed: true }),
  integration('cloud-add', 'cloud', 'add', {}, { name: 'Cloud', destination: 'cloud' }),
];

/** Runs extensions in this process, through the same protocol. */
export function memoryLaunch(definitions: Record<string, () => ExtensionDefinition>, now: () => number = Date.now): Launch {
  // A test's clock may stand still, but a request that waits for its turn needs time to pass.
  const began = performance.now();
  return ({ manifest }) => {
    const [transport, extension] = memoryTransports();
    const { promise: exited, resolve } = Promise.withResolvers<string>();
    const define = definitions[manifest.id];
    if (!define) throw new Error(`No test definition for ${manifest.id}`);
    serveExtension(define(), extension, () => resolve('stopped'), () => now() + performance.now() - began);
    return { transport, kill: () => resolve('stopped'), exited };
  };
}

/** Collects every log line so tests can assert that no secret was written. */
export class LogCapture {
  readonly lines: string[] = [];
  readonly logger = createLogger({ level: 'debug', format: 'json', write: line => { this.lines.push(line + '\n'); } });
  get text(): string {
    return this.lines.join('');
  }
}

export interface TestOptions extends Pick<BuildOptions, 'playbackProvider' | 'tmdbFetch' | 'now'> {
  fake?: FakeCloud;
  /** Answers every configured finder. */
  search?: Search;
  env?: Record<string, string>;
  integrations?: IntegrationConfig[];
  /** Replace or add extension code, by package ID. */
  definitions?: Record<string, () => ExtensionDefinition>;
  fetch?: { webdav?: typeof fetch };
  packages?: PackageStore;
}

/** The same order as `main.ts`: the account, the extensions, then the API around them. */
export async function testApp(t: TestContext, opts: TestOptions = {}) {
  const { fake = new FakeCloud(), env, integrations = [], definitions, packages = testPackages(), fetch: fetches } = opts;
  const config = testConfig(env);
  const db = memoryDb();
  const logs = new LogCapture();
  const running = new Map<string, Launched>();
  const memory = memoryLaunch({
    cloud: fake.definition,
    webdav: () => createWebDAV({ fetch: fetches?.webdav }),
    finder: () => createFinder(opts.search),
    ...definitions,
  }, opts.now);
  const launch: Launch = (installed, onOutput) => {
    const launched = memory(installed, onOutput);
    running.set(installed.manifest.id, launched);
    return launched;
  };
  const host = new ExtensionHost({ db, packages, version: VERSION, launch, now: opts.now });
  config.packages = records(packages, ['cloud', ...new Set(integrations.map(i => i.package).filter(id => id !== 'cloud'))]);
  serverAccount(db, deriveKeys(config.masterKey));
  const built: Awaited<ReturnType<typeof buildApp>>[] = [];
  t.after(async () => {
    for (const { app, ctx } of built) { await ctx.services.scheduler.stop(); await app.close(); }
    await host.close();
    db.close();
  });
  /** Apply other integrations and rebuild the API, as saving settings does. */
  async function build(next: IntegrationConfig[]) {
    config.integrations = next;
    await host.apply(config);
    mirrorIntegrations(db, packages, config);
    const result = await buildApp({ ...opts, config, db, host, logger: logs.logger });
    built.push(result);
    await result.app.ready();
    return result;
  }
  const { app, ctx } = await build(integrations);
  return { app, ctx, fake, db, logs, config, host, build, kill: (pkg: string) => running.get(pkg)!.kill() };
}

/** A signed-in device. Routes that name the profile also need it in `config.pairing`. */
export function signIn(ctx: Awaited<ReturnType<typeof testApp>>['ctx'], profileId = 'default', deviceName = 'Test device') {
  const { connectionId, sessionToken } = ctx.services.connections.pair({ profileId, deviceName, platform: 'macos' });
  return { connectionId, token: sessionToken, headers: bearer(sessionToken) };
}

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
