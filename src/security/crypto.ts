import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

/** Keys derived from the one master key in CREDENTIALS_ENCRYPTION_KEY. */
export interface DerivedKeys {
  connectionIdKey: Buffer;
}

export function deriveKeys(masterKey: Buffer): DerivedKeys {
  const derive = (info: string) => Buffer.from(hkdfSync('sha256', masterKey, Buffer.alloc(0), info, 32));
  return {
    connectionIdKey: derive('connection-id-v1'),
  };
}

const VERSION = 'v1';

/**
 * AES-256-GCM. The associated data binds the ciphertext to its owner, so a
 * stored credential copied onto another connection fails to decrypt.
 */
export function encryptSecret(plaintext: string, key: Buffer, associatedData: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(associatedData, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${VERSION}:${Buffer.concat([iv, tag, ciphertext]).toString('base64')}`;
}

export function decryptSecret(sealed: string, key: Buffer, associatedData: string): string {
  const [version, payload] = sealed.split(':', 2);
  if (version !== VERSION || !payload) throw new Error('Unsupported credential format');
  const raw = Buffer.from(payload, 'base64');
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const ciphertext = raw.subarray(28);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(associatedData, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

/**
 * Stable, opaque connection id for a provider account. Same account, same id, on
 * every device and after an API key reset. Not reversible without the server's key.
 */
export function connectionIdFor(provider: string, accountId: string, key: Buffer): string {
  const mac = createHmac('sha256', key).update(`${provider}:${accountId}`).digest('base64url');
  return `c_${mac.slice(0, 32)}`;
}

/** A device session token: 32 random bytes, shown to the device once. */
export function newSessionToken(): string {
  return `sst_${randomBytes(32).toString('base64url')}`;
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Constant-time string comparison that does not leak the length either. */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a, 'utf8').digest();
  const hb = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ha, hb);
}

/**
 * Proof that a console on this computer can read the encryption key, for one dashboard session.
 * The key itself is never sent, and an answer for one session is worthless in another.
 */
export function consoleProof(master: Buffer, session: string): string {
  return createHmac('sha256', Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), 'sphynx-console-v1', 32))).update(session).digest('hex');
}
