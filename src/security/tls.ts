import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../config/config.ts';

export interface TlsMaterial {
  key: Buffer;
  cert: Buffer;
  /** SHA-256 of the certificate, colon-separated hex. Clients pin this. */
  fingerprint: string;
  generated: boolean;
}

/**
 * Loads the server certificate. In self-signed mode it creates one on first start
 * (ECDSA P-256, ten years) under DATA_DIR/tls, so LAN traffic is encrypted from the
 * first run. Clients trust it by pinning its fingerprint, not through a CA.
 */
export function loadTls(config: AppConfig): TlsMaterial | null {
  const { mode, certFile, keyFile } = config.tls;
  if (mode === 'off') return null;

  let generated = false;
  if (mode === 'self-signed' && (!existsSync(certFile) || !existsSync(keyFile))) {
    mkdirSync(path.dirname(certFile), { recursive: true, mode: 0o700 });
    execFileSync(
      'openssl',
      [
        'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
        '-sha256', '-nodes', '-days', '3650',
        '-subj', '/CN=sphynx-server',
        '-keyout', keyFile, '-out', certFile,
      ],
      { stdio: 'ignore' },
    );
    generated = true;
  }

  const cert = readFileSync(certFile);
  const key = readFileSync(keyFile);
  const fingerprint = new X509Certificate(cert).fingerprint256;
  return { key, cert, fingerprint, generated };
}
