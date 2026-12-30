import { checkImportChanges, importAction } from './imports.ts';
import { editProfile, NameInUseError, PinInUseError } from '../config/profiles.ts';
import { ConfigError } from '../config/config.ts';
import { SchemaError } from '../database/migrations.ts';
import Fastify, { type FastifyRequest } from 'fastify';
import { randomBytes } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { mkdirSync, readFileSync } from 'node:fs';
import type { Readable } from 'node:stream';
import path from 'node:path';
import { ApiError, toApiError } from '../api/errors.ts';
import { StorageError } from '../providers/errors.ts';
import { FailureThrottle } from '../api/middleware/auth.ts';
import type { AppContext } from '../app.ts';
import { Metadata } from '../catalog/tmdb.ts';
import { hashPassword, verifyPassword, validatePreferences, type SettingsStore } from '../config/store.ts';
import { adminPasswordMinimum, type StoredSettings } from '../management.ts';
import { MAX_PACKAGE_BYTES } from '../../sdk/src/archive.ts';
import { reportStorage } from '../extensions/storage.ts';
import { consoleProof, safeEqual } from '../security/crypto.ts';
import { reviewLibrary, retryLibraryFile } from './libraryDiagnostics.ts';
import { activity, logOf } from './events.ts';
import { createBackup, receiveBackup, stageSnapshot, stageUpload, WrongPassword, type Staged } from './backups.ts';
import { dashboardText } from './alerts.ts';
import { addCompanion, editIntegration, FieldError, invalid, orderSearch, removeIntegration, secret, testIntegration } from './integrations.ts';
import { installIncluded, installPackage, removePackage, reviewPackage, rollBack, Staging } from './packages.ts';
import { fields, snapshot, type TestResult } from './state.ts';

export interface RestoreResult { id: string; error?: string }
/** How the last restore went, and how to restart the server on a new one. */
export interface Recovery { restored?: RestoreResult; restore: (staged: Staged, id: string) => void }

/** `console` is someone at this computer who can read the encryption key, which opens everything a password does. */
type Session = { csrf: string; created: number; seen: number; admin?: string; console?: boolean };
const signedIn = (session?: Session) => !!session && (!!session.admin || !!session.console);
type Body = Record<string, unknown>;
const token = () => randomBytes(32).toString('hex');
const denied = (): never => {
  throw new ApiError('AUTH');
};
function password(value: unknown) {
  if (typeof value !== 'string' || value.trim().length < adminPasswordMinimum || value.length > 256)
    invalid(`Use ${adminPasswordMinimum} to 256 characters.`);
  return value;
}

export function management(
  port: number,
  store: SettingsStore,
  current: () => AppContext,
  applySettings: (settings: StoredSettings, operation?: 'reset-library') => Promise<void>,
  recovery?: Recovery,
) {
  const apply = (next: StoredSettings, operation?: 'reset-library') => {
    checkImportChanges(current().db, store.read(), next);
    return applySettings(next, operation);
  };
  // Long enough to upload a backup through a slow tunnel.
  const app = Fastify({ logger: false, bodyLimit: 32768, requestTimeout: 15 * 60_000 });
  const host = '127.0.0.1:' + port;
  const sessions = new Map<string, Session>();
  const tests = new Map<string, TestResult>();
  const attempts = new FailureThrottle(6, 900000);
  const cooldown = new Map<string, number>();
  app.setErrorHandler((error, _req, reply) => {
    if ((error as { code?: string }).code === 'FST_ERR_CTP_BODY_TOO_LARGE') return reply.code(413).send({ error: 'This file is larger than 16 MB.' });
    if (error instanceof ApiError || error instanceof StorageError) {
      const { statusCode, message } = toApiError(error);
      return reply.code(statusCode).send({ error: message, ...(error instanceof FieldError && { field: error.field, step: error.step, ...error.parts }) });
    }
    return reply.code(400).send({ error: 'Request failed. Check the settings and try again.' });
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: 'Not found.' }));
  app.addHook('onRequest', async (req, reply) => {
    reply.headers({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Content-Security-Policy':
        "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'",
    });
    if (
      req.headers.host !== host ||
      (req.headers.origin && req.headers.origin !== 'http://' + host) ||
      (req.method === 'POST' &&
        (req.headers.origin !== 'http://' + host ||
          req.headers['content-type']?.split(';')[0] !== (['/admin/package', '/admin/backup-file'].includes(req.url) ? 'application/octet-stream' : 'application/json')))
    )
      return reply.code(403).send({ error: 'Use the local dashboard.' });
  });
  for (const [file, mime] of [
    ['index.html', 'text/html'],
    ['sphynx.svg', 'image/svg+xml'],
    ['tmdb.svg', 'image/svg+xml'],
    ['style.css', 'text/css'],
    ['app.js', 'text/javascript'],
    ['ui.js', 'text/javascript'],
    ['forms.js', 'text/javascript'],
    ['sources.js', 'text/javascript'],
    ['imports.js', 'text/javascript'],
    ['extensions.js', 'text/javascript'],
    ['people.js', 'text/javascript'],
    ['settings.js', 'text/javascript'],
    ['setup.js', 'text/javascript'],
  ] as const) {
    const data = readFileSync(new URL('../../public/' + file, import.meta.url));
    for (const url of file === 'index.html' ? ['/', '/index.html'] : ['/' + file])
      app.get(url, async (_req, reply) => reply.type(mime + '; charset=utf-8').send(data));
  }

  const staging = new Staging();
  const cookieOf = (req: FastifyRequest) => req.headers.cookie?.match(/(?:^|;\s*)sphynx_admin=([a-f0-9]{64})(?:;|$)/)?.[1] ?? '';
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: MAX_PACKAGE_BYTES }, (_req, body, done) => done(null, body));
  for (const route of ['session', 'login', 'logout', 'state', 'jobs', 'settings', 'profile', 'integration', 'package', 'action', 'backup-download', 'restore']) {
    app.route({
      // Check who is asking before reading a large file.
      ...(route === 'package' && {
        bodyLimit: MAX_PACKAGE_BYTES,
        onRequest: async (req: FastifyRequest) => { if (!signedIn(sessions.get(cookieOf(req)))) denied(); },
      }),
      method: ['session', 'state', 'jobs'].includes(route) ? 'GET' : 'POST',
      url: '/admin/' + route,
      async handler(req, reply) {
        const now = Date.now();
        const s = store.read();
        const ctx = current();
        const db = ctx.db;
        for (const [id, x] of sessions)
          if (now - x.seen > 1800000 || now - x.created > 28800000 || (x.admin && x.admin !== s.adminHash))
            sessions.delete(id);
        const cookie = cookieOf(req);
        function rotate(admin?: string, console?: boolean) {
          sessions.delete(cookie);
          // Visitors who never signed in go first, so they cannot push out the administrator.
          if (sessions.size >= 128) {
            const ids = [...sessions.keys()];
            sessions.delete(ids.find(id => !signedIn(sessions.get(id))) ?? ids[0]!);
          }
          const id = token(),
            session: Session = { admin, console, csrf: token(), seen: now, created: now };
          sessions.set(id, session);
          reply.header('Set-Cookie', 'sphynx_admin=' + id + '; HttpOnly; SameSite=Strict; Path=/admin');
          return session;
        }
        const session = sessions.get(cookie);
        if (route === 'session') {
          const x = session ?? rotate();
          return { setup: !s.adminHash, authenticated: signedIn(x), csrf: x.csrf, restored: recovery?.restored };
        }
        if (!session || (!signedIn(session) && route !== 'login' && !(route === 'restore' && !s.adminHash))) return denied();
        if (route === 'jobs' || route === 'state') {
          const toolbar = {
            running: [...new Set([...ctx.services.scheduler.activeJobs(),
              ...(ctx.services.library.syncing ? ['library-sync'] : [])])],
            cooldown: Object.fromEntries(['tmdb-pool','library-sync','library-metadata','catalog-refresh','database-maintenance',
              'test-tmdb', ...s.integrations.map(i => 'test:' + i.id)].map(name =>
              [name, Math.max(0, Math.ceil(((cooldown.get(name) ?? 0) - now) / 1000))])),
          };
          if (route === 'jobs') return toolbar;
          if (req.headers['x-dashboard-refresh'] !== 'auto') session.seen = now;
          return { ...snapshot(ctx, s, tests), toolbar, imports: ctx.storage.imports?.imports() };
        }
        session.seen = now;
        const csrf = req.headers['x-csrf-token'];
        if (typeof csrf !== 'string' || !safeEqual(csrf, session.csrf))
          return reply.code(403).send({ error: 'Reload the dashboard.' });
        if (route === 'package') {
          const { pkg, size } = staging.add(cookie, req.body as Buffer);
          return reviewPackage(s, ctx.host, pkg, size);
        }
        if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) invalid('Invalid request.');
        const b = req.body as Body;
        if (!store.beginChange()) return reply.code(409).send({ error: 'Another change is in progress.' });
        let restarting = false;
        try {
          if (route === 'logout') {
            rotate();
            return { message: 'Signed out.' };
          }
          if (route === 'login' && b.proof !== undefined) {
            if (typeof b.proof !== 'string' || !safeEqual(b.proof, consoleProof(ctx.config.masterKey, session.csrf))) return denied();
            rotate(s.adminHash, true);
            return { message: 'Authenticated.' };
          }
          if (route === 'login' || (route === 'settings' && b.password !== undefined)) {
            // On a new server, the first visitor chooses the password. Only this computer can open the dashboard.
            // The console can replace a forgotten one.
            if (s.adminHash && !session.console) {
              if (attempts.blocked('admin')) return reply.code(429).send({ error: 'Try again in 15 minutes.' });
              attempts.fail('admin');
              const value = route === 'login' ? b.password : b.currentPassword;
              if (typeof value !== 'string' || !await verifyPassword(value, s.adminHash)) {
                logOf(db).warn({ source: 'Dashboard' }, 'Someone entered a wrong administrator password');
                return reply.code(401).send({ error: 'Check your password.' });
              }
            }
            if (!s.adminHash || route === 'settings') {
              s.adminHash = await hashPassword(password(b.password));
              store.write(s);
              activity(db, 'Settings', 'Administrator password saved');
              sessions.clear();
            }
            attempts.release('admin');
            rotate(s.adminHash, session.console);
            return { message: 'Authenticated.' };
          }
          if (route === 'backup-download') {
            // The password is needed to lock the file, because the server only keeps a hash of it.
            if (attempts.blocked('admin')) return reply.code(429).send({ error: 'Try again in 15 minutes.' });
            attempts.fail('admin');
            if (typeof b.password !== 'string' || !s.adminHash || !await verifyPassword(b.password, s.adminHash)) invalid('Check your password.', 'password');
            attempts.release('admin');
            const file = await createBackup(db, ctx.config.dataDir, ctx.config.masterKey, b.password, ctx.version);
            activity(db, 'Database', 'Backup file downloaded');
            return reply.type('application/octet-stream').send(file);
          }
          if (route === 'restore') {
            if (!recovery) invalid('Restoring isn’t available here.');
            const { dataDir, masterKey } = ctx.config;
            let staged: Staged;
            try {
              // Before setup, only a backup file with its password is proof enough.
              staged = b.name !== undefined && signedIn(session) ? await stageSnapshot(dataDir, b.name, masterKey)
                : await stageUpload(dataDir, typeof b.password === 'string' ? b.password : '', masterKey);
            } catch (error) {
              if (error instanceof ConfigError || error instanceof SchemaError) invalid(error.message, error instanceof WrongPassword ? 'password' : undefined);
              throw error;
            }
            // Keep other changes out until the server restarts, which starts after this answer is sent.
            restarting = true;
            const id = token().slice(0, 16);
            reply.raw.once('close', () => recovery.restore(staged, id));
            return { id };
          }
          if (route === 'profile') {
            await editProfile(s, b).catch(error => invalid(error instanceof ConfigError ? error.message : 'Check the name and PIN.', error instanceof NameInUseError ? 'name' : error instanceof PinInUseError ? 'pin' : undefined));
            await apply(s);
          } else if (route === 'settings') {
            for (const key of Object.keys(b)) {
              if (key === 'pin') {
                if (b.pin === null) delete s.pinHash;
                else {
                  if (typeof b.pin !== 'string' || !/^\d{6}$/.test(b.pin)) invalid('Enter six digits.');
                  await editProfile(s, { id: 'default', pin: b.pin }).catch(error =>
                    invalid(error instanceof ConfigError ? error.message : 'Check the name and PIN.'));
                }
              } else if (key === 'tmdb') s.tmdb = secret(b.tmdb);
              else if (fields.some((f) => f === key)) Object.assign(s, { [key]: b[key] });
              else invalid('Unknown setting.');
            }
            if (typeof s.host !== 'string' || !isIPv4(s.host) || s.port === port)
              invalid('Choose a local IPv4 address and a separate client port.');
            try {
              validatePreferences(s);
            } catch (error) {
              invalid(error instanceof ConfigError ? error.message : 'Check this setting and try again.');
            }
            if (b.tmdb && s.tmdb) {
              try {
                await new Metadata(db, store.config(s).catalog, Date.now).test();
              } catch (error) {
                if (error instanceof ApiError && error.code !== 'TMDB_AUTH') invalid('TMDB couldn’t be reached. Try again in a minute.', 'tmdb');
                invalid('TMDB rejected this token. Copy the long read access token, not the short API key.', 'tmdb');
              }
            }
            await apply(s);
            if ('tmdb' in b) tests.delete('tmdb');
          } else if (route === 'integration') {
            const config = editIntegration(s, ctx.host, b);
            // Only test what changed. Renaming or turning off a source must work while it is down.
            if (b.settings !== undefined && config.enabled) await testIntegration(s, ctx.host, config);
            if (b.test === true) return { message: 'The connection works.' };
            const companion = b.id === undefined ? addCompanion(s, ctx.host, config) : undefined;
            await apply(s);
            activity(db, 'Sources', `${config.name} ${b.id ? 'changed' : 'added'}`);
            if (companion) activity(db, 'Sources', `${companion.name} turned on with it`);
            return { message: 'Saved.', id: config.id };
          } else {
            const a = b.action;
            const source = s.integrations.find(i => i.id === b.id);
            if (typeof a !== 'string') invalid('Unknown action.');
            if (a.startsWith('import-')) return await importAction(ctx, a, b);
            if (a === 'library-diagnostics') return reviewLibrary(ctx, b, now);
            if (a === 'retry-library-file') {
              if ((cooldown.get(a) ?? 0) > now)
                return reply.code(429).send({ error: 'Wait five seconds between file retries.' });
              const result = retryLibraryFile(ctx, b, now);
              cooldown.set(a, now + 5000);
              return result;
            }
            if (a.startsWith('extension-')) return await extensionAction(a, b, s, ctx, cookie);
            if (a === 'integration-details') {
              // Asked for only when someone opens the technical details, because each may contact the service.
              if (!source?.enabled) invalid('Turn this on first.');
              const ask = (method: 'instance.describe' | 'instance.diagnostics') => ctx.host.call(method, source.id, {}, { timeoutMs: 10_000 }).catch(() => ({}));
              const [about, diagnostics] = await Promise.all([ask('instance.describe'), ask('instance.diagnostics')]);
              return { about, diagnostics };
            }
            if (a === 'remove-integration') {
              if (b.confirm !== true) invalid('Confirm removing this source.');
              removeIntegration(s, ctx.host, b.id);
              await apply(s);
            } else if (a === 'search-first' || a === 'search-sooner') {
              const { name } = orderSearch(s, ctx.host, b.id, a === 'search-first');
              await apply(s);
              activity(db, 'Sources', a === 'search-first' ? `${name} is now searched first` : `${name} is now searched sooner`);
            } else if (a === 'integration-action') {
              if (!source || !ctx.host.integration(source)?.actions?.some(x => x.id === b.run)) invalid('Unknown action.');
              const { message } = await ctx.host.call('instance.action', source.id, { action: String(b.run) }, { timeoutMs: 30_000 });
              return { message: String(message ?? 'Done.').slice(0, 300) };
            } else if (a === 'revoke') {
              if (!Number.isSafeInteger(b.id)) invalid('Choose a device.');
              db.run('UPDATE device_sessions SET revoked_at=:now WHERE id=:id AND revoked_at IS NULL', {
                id: Number(b.id),
                now,
              });
            } else {
              const jobs = [
                'library-metadata',
                'tmdb-pool',
                'library-sync',
                'catalog-refresh',
                'database-maintenance',
              ];
              if (a === 'reset-library' && b.confirm !== true) invalid('Confirm the library reset.');
              if (![...jobs, 'reset-library', 'backup', 'test-tmdb', 'test-integration'].includes(a))
                invalid('Unknown action.');
              const key = a === 'test-integration' ? 'test:' + (source?.id ?? '') : a;
              if ((cooldown.get(key) ?? 0) > now)
                return reply.code(429).send({ error: 'Wait before repeating this action.' });
              if (jobs.includes(a)) {
                // Pressing the button means read everything, not “is it time yet?”.
                if (a === 'library-sync') ctx.services.library.expire(source?.id);
                const next = a === 'library-sync' ? 'library-metadata' : undefined;
                if (!ctx.services.scheduler.trigger(a, next)) invalid('Job unavailable or already busy.');
                cooldown.set(key, now + 30000);
                return { message: 'Job started.' };
              }
              cooldown.set(key, now + (a.startsWith('test-') ? 5000 : 30000));
              if (a === 'reset-library') {
                await apply(s, 'reset-library');
                return { message: 'Backup saved. Rebuilding the library.' };
              }
              if (a === 'backup') {
                const folder = path.join(ctx.config.dataDir, 'backups');
                mkdirSync(folder, { recursive: true, mode: 0o700 });
                db.run('VACUUM INTO :file', { file: path.join(folder, `${session.console ? 'snapshot' : 'dashboard'}-${now}.db`) });
                activity(db, 'Database', 'Backup saved');
                return { message: 'Backup saved on the server.' };
              }
              // Nothing was checked yet, so this is no failed connection check.
              if (a === 'test-tmdb' ? !s.tmdb : !source?.enabled) invalid('Set this up and turn it on first.');
              const name = a === 'test-tmdb' ? 'TMDB' : source!.name;
              try {
                if (a === 'test-tmdb') {
                  await ctx.metadata.test();
                  tests.set('tmdb', { status: 'online', lastSuccess: now });
                  ctx.health.ok('tmdb');
                } else {
                  await ctx.host.call('instance.test', source!.id, {}, { timeoutMs: 45_000 });
                  ctx.health.ok(source!.id);
                }
              } catch (error) {
                activity(db, 'Sources', `${name}: the connection test failed`, true);
                if (a === 'test-tmdb') tests.set('tmdb', { status: 'error', lastSuccess: tests.get('tmdb')?.lastSuccess ?? null });
                else reportStorage(ctx.health, error);
                if (error instanceof StorageError) invalid(dashboardText(error.userMessage, error.provider.name, name));
                invalid(`${name} didn’t answer correctly. Check its settings.`);
              }
              activity(db, 'Sources', `${name}: the connection works`);
              return { message: 'The connection works.' };
            }
          }
          activity(db, 'Settings', 'Settings saved');
          return { message: 'Saved.' };
        } finally {
          if (!restarting) store.endChange();
        }
      },
    });
  }

  // A backup can be far larger than an extension, so it goes straight to disk.
  app.register(async scope => {
    scope.removeContentTypeParser('application/octet-stream');
    scope.addContentTypeParser('application/octet-stream', (_req, body, done) => done(null, body));
    scope.post('/admin/backup-file', {
      onRequest: async req => {
        const session = sessions.get(cookieOf(req)), csrf = req.headers['x-csrf-token'];
        if (!session || (!signedIn(session) && store.read().adminHash)) return denied();
        if (typeof csrf !== 'string' || !safeEqual(csrf, session.csrf)) return denied();
        session.seen = Date.now();
      },
    }, async req => {
      try { await receiveBackup(current().config.dataDir, req.body as Readable); }
      catch (error) { invalid(error instanceof ConfigError ? error.message : 'The upload didn’t finish. Check the free space on the server and try again.'); }
      return { message: 'Uploaded.' };
    });
  });

  /** Extensions run as programs on this server, so only a signed-in administrator gets here. */
  async function extensionAction(a: string, b: Body, s: StoredSettings, ctx: AppContext, session: string) {
    const { host, db } = ctx;
    const record = s.packages.find(p => p.id === b.id);
    const name = host.manifest(String(b.id))?.name ?? 'The extension';
    async function save(label: string, message: string, check = true) {
      try {
        if (check) await host.check(String(b.id ?? ''), s.packages);
        await apply(s);
      }
      catch (error) {
        if (error instanceof FieldError) throw error;
        invalid(`${label} didn’t start. Sphynx put everything back the way it was. Its log may say why.`);
      }
      activity(db, 'Extensions', message);
      return { message, id: b.id };
    }
    switch (a) {
      case 'extension-install': {
        if (b.trust !== true) invalid('Confirm that you trust this file.');
        const pkg = staging.take(session, b.digest);
        const manifest = installPackage(s, host, pkg);
        b.id = manifest.id;
        const result = await save(manifest.name, `${manifest.name} ${manifest.version} installed.`);
        staging.drop(session);
        return { ...result, id: manifest.id };
      }
      case 'extension-cancel': staging.drop(session); return { message: 'Canceled.' };
      case 'extension-include': {
        const manifest = installIncluded(s, host, b.id);
        return save(manifest.name, `${manifest.name} ${manifest.version} installed.`);
      }
      case 'extension-rollback': {
        const manifest = rollBack(s, host, b.id);
        return save(manifest.name, `${manifest.name} is back to ${manifest.version}.`);
      }
      case 'extension-toggle':
        if (!record) invalid('This extension was removed.');
        record.enabled = !record.enabled;
        return save(name, `${name} turned ${record.enabled ? 'on' : 'off'}.`, record.enabled);
      case 'extension-remove':
        if (b.confirm !== true) invalid('Confirm removing this extension.');
        removePackage(s, host, b.id, b.deleteData === true);
        return save(name, `${name} removed.`, false);
      case 'extension-restart': {
        try { await host.restart(String(b.id)); } catch { invalid(`${name} didn’t start. Its log may say why.`); }
        return { message: `${name} is running.` };
      }
      case 'extension-log': return { lines: host.status(String(b.id)).logs };
      default: return invalid('Unknown action.');
    }
  }
  return app;
}
