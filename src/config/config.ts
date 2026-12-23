import type { ReleaseSettings } from '../catalog/homeRelease.ts';
import type { Schedule } from './schedule.ts';
import type { IntegrationConfig, PackageRecord, StoredSettings } from '../management.ts';
import { readFileSync } from 'node:fs';
import path from 'node:path';

export type TlsMode = 'self-signed' | 'files' | 'off';
export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';

export interface AppConfig {
  host: string;
  port: number;
  logLevel: LogLevel;
  dataDir: string;
  databasePath: string;
  trustProxy: boolean;
  integrations: IntegrationConfig[];
  packages: PackageRecord[];
  pairing?: { profileName?: string | undefined; profiles?: StoredSettings['profiles']; pin?: string; pinHash?: string };
  /** 32-byte master key. Credential encryption and connection ids are derived from it. */
  masterKey: Buffer;
  tls: {
    mode: TlsMode;
    certFile: string;
    keyFile: string;
  };
  catalog: Partial<Schedule> & ReleaseSettings & {
    token?: string; movies: number; series: number;
  };
  jobs: {
    maxConcurrentJobs: number;
    metadataHours?: number;
    discoverySeconds?: number;
  };
}

export class ConfigError extends Error {}

type Env = Record<string, string | undefined>;

/**
 * Reads a value from VAR, or from the file named by VAR_FILE (Docker secrets).
 * The file wins when both are set, so a secret never has to sit in the environment.
 */
function readSecret(env: Env, name: string): string | undefined {
  const file = env[`${name}_FILE`];
  if (file) {
    try {
      return readFileSync(file, 'utf8').trim();
    } catch {
      throw new ConfigError(`${name}_FILE points to a file that cannot be read`);
    }
  }
  const value = env[name]?.trim();
  return value ? value : undefined;
}

function int(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError(`${name} must be a whole number from ${min} to ${max}`);
  }
  return value;
}

function bool(env: Env, name: string, fallback: boolean): boolean {
  const raw = env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
  if (['0', 'false', 'no', 'off'].includes(raw)) return false;
  throw new ConfigError(`${name} must be true or false`);
}

function parseMasterKey(raw: string | undefined): Buffer {
  if (!raw) {
    throw new ConfigError(
      'CREDENTIALS_ENCRYPTION_KEY is required. Generate one with: openssl rand -base64 32',
    );
  }
  const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  if (key.length !== 32) {
    throw new ConfigError('CREDENTIALS_ENCRYPTION_KEY must be 32 bytes, as base64 or 64 hex characters');
  }
  return key;
}

/** Internal defaults and fixtures only. */
export function loadConfig(env: Env = {}): AppConfig {
  const dataDir = path.resolve(env.DATA_DIR?.trim() || './data');
  const tlsMode = (env.TLS_MODE?.trim() || 'self-signed') as TlsMode;
  if (!['self-signed', 'files', 'off'].includes(tlsMode)) {
    throw new ConfigError('TLS_MODE must be self-signed, files or off');
  }
  const pin = readSecret(env, 'PAIRING_PIN');
  if (pin && (!/^[0-9]{6}$/.test(pin) || tlsMode === 'off')) {
    throw new ConfigError('PIN pairing requires six digits and HTTPS.');
  }
  const certFile = env.TLS_CERT_FILE?.trim() || path.join(dataDir, 'tls', 'cert.pem');
  const keyFile = env.TLS_KEY_FILE?.trim() || path.join(dataDir, 'tls', 'key.pem');

  const logLevel = (env.LOG_LEVEL?.trim() || 'info') as LogLevel;
  if (!['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'].includes(logLevel)) {
    throw new ConfigError('LOG_LEVEL must be one of fatal, error, warn, info, debug, trace, silent');
  }

  return {
    host: env.HOST?.trim() || '0.0.0.0',
    port: int(env, 'PORT', 941, 1, 65535),
    logLevel,
    dataDir,
    databasePath: path.join(dataDir, 'app.db'),
    trustProxy: bool(env, 'TRUST_PROXY', false),
    pairing: pin ? { pin } : undefined,
    integrations: [],
    packages: [],
    masterKey: parseMasterKey(readSecret(env, 'CREDENTIALS_ENCRYPTION_KEY')),
    tls: { mode: tlsMode, certFile, keyFile },
    catalog: {
      token: readSecret(env, 'TMDB_READ_TOKEN'),
      movies: int(env, 'POOL_MOVIES', 1500, 0, 5000),
      series: int(env, 'POOL_SERIES', 750, 0, 5000),
    },
    jobs: {
      maxConcurrentJobs: int(env, 'MAX_CONCURRENT_JOBS', 2, 1, 8),
    },
  };
}
