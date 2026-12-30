export * from './protocol.ts';
export type * from './manifest.ts';
export { ExtensionError } from './errors.ts';
export { defineExtension } from './extension.ts';
export type { Context, ExtensionDefinition, InstanceState, Integration } from './extension.ts';
// Optional helpers with the limits Sphynx itself uses: timeouts, size caps and no silent redirects.
export { HttpError, NetworkError, httpRequest, parseRetryAfter, readLimited, withRetry } from '../../src/utils/http.ts';
export type { Fetch, HttpRequest, HttpResponse, RetryPolicy } from '../../src/utils/http.ts';
export { PriorityRateLimiter, Semaphore } from './limiter.ts';
export type { Budget, Limit } from './limiter.ts';
export { Coalescer, TtlCache } from '../../src/utils/coalesce.ts';
/** HTTPS GET to public addresses only, without redirects or a second DNS lookup. */
export { providerFetch as publicFetch } from '../../src/security/outbound.ts';
export { isVideoFile } from '../../src/media/fileInfo.ts';
