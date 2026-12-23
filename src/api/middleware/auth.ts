import type { FastifyReply, FastifyRequest } from 'fastify';
import { ApiError } from '../errors.ts';
import type { AuthContext, ConnectionService } from '../../services/connections/connectionService.ts';

declare module 'fastify' {
  interface FastifyRequest {
    auth: AuthContext | null;
  }
}

/**
 * Counts failed attempts per key (an address, a profile), so a secret cannot be guessed quickly.
 * Failures expire with the window only. A success never clears them.
 */
export class FailureThrottle {
  private readonly failures = new Map<string, { count: number; firstAt: number }>();
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(maxFailures = 10, windowMs = 10 * 60_000, now: () => number = Date.now) {
    this.maxFailures = maxFailures;
    this.windowMs = windowMs;
    this.now = now;
  }

  blocked(ip: string): boolean {
    const entry = this.failures.get(ip);
    if (!entry) return false;
    if (this.now() - entry.firstAt > this.windowMs) {
      this.failures.delete(ip);
      return false;
    }
    return entry.count >= this.maxFailures;
  }

  /** Time until a blocked address may try again. */
  remainingMs(ip: string): number {
    const entry = this.failures.get(ip);
    return entry ? Math.max(0, entry.firstAt + this.windowMs - this.now()) : 0;
  }

  fail(ip: string): void {
    const entry = this.failures.get(ip);
    if (!entry || this.now() - entry.firstAt > this.windowMs) this.failures.set(ip, { count: 1, firstAt: this.now() });
    else entry.count++;
    if (this.failures.size > 10_000) this.failures.delete(this.failures.keys().next().value!);
  }

  /** Returns one attempt reserved with fail() before a check that then passed. Earlier failures stay. */
  release(ip: string): void {
    const entry = this.failures.get(ip);
    if (entry && --entry.count <= 0) this.failures.delete(ip);
  }
}

/** Private routes: they need the device's session token as a bearer token. */
export function requireSession(connections: ConnectionService) {
  return async (request: FastifyRequest, _reply: FastifyReply) => {
    const header = request.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : undefined;
    const auth = token ? connections.authenticate(token) : null;
    if (!auth) throw new ApiError('UNAUTHORIZED');
    request.auth = auth;
  };
}

export function authOf(request: FastifyRequest): AuthContext {
  if (!request.auth) throw new ApiError('UNAUTHORIZED');
  return request.auth;
}
