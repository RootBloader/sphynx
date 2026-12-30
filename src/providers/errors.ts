/**
 * Shared storage failures. Each provider module names itself and may replace any
 * wording. Codes stay provider-neutral, so clients never need to know the provider.
 */
export type StorageReason =
  | 'auth'
  | 'plan'
  | 'bandwidth'
  | 'rate_limit'
  | 'busy'
  | 'not_found'
  | 'unavailable'
  | 'invalid_response'
  | 'configuration'
  | 'link'
  | 'request';

export type StorageCode =
  | 'STORAGE_CREDENTIAL_INVALID'
  | 'STORAGE_PLAN_RESTRICTED'
  | 'STORAGE_BANDWIDTH_EXCEEDED'
  | 'STORAGE_RATE_LIMITED'
  | 'STORAGE_ITEM_NOT_FOUND'
  | 'STORAGE_UNAVAILABLE'
  | 'STORAGE_INVALID_RESPONSE'
  | 'STORAGE_MISCONFIGURED'
  | 'STORAGE_LINK_UNSUPPORTED'
  | 'STORAGE_REQUEST_FAILED';

interface ReasonInfo {
  status: number;
  code: StorageCode;
  retryable?: boolean;
  retryAfterSeconds?: number;
  /** Affects the whole service, so it belongs in the dashboard. Others concern one file. */
  outage?: 'action' | 'temporary';
  /** Safe to show a viewer. */
  message: (name: string) => string;
  /** What the administrator should do. Dashboard only. */
  fix: (name: string) => string;
}

const dashboard = 'Check the Sphynx dashboard for details.';
const later = () => 'Sphynx will try again automatically.';

export const storageReasons: Record<StorageReason, ReasonInfo> = {
  auth: {
    status: 409, code: 'STORAGE_CREDENTIAL_INVALID', outage: 'action',
    message: name => `${name} rejected the server’s login. ${dashboard}`,
    fix: name => `Update the saved ${name} credentials in Sources.`,
  },
  plan: {
    status: 403, code: 'STORAGE_PLAN_RESTRICTED', outage: 'action',
    message: name => `The server’s ${name} plan doesn’t allow this. ${dashboard}`,
    fix: name => `Check the ${name} plan.`,
  },
  bandwidth: {
    status: 403, code: 'STORAGE_BANDWIDTH_EXCEEDED', outage: 'temporary',
    message: name => `${name} has reached its daily limit. Try again later.`,
    fix: name => `Playback resumes when the ${name} limit resets.`,
  },
  // Sphynx's own limit, so the service has no problem to report.
  busy: {
    status: 503, code: 'STORAGE_RATE_LIMITED', retryable: true, retryAfterSeconds: 15,
    message: name => `${name} is rate limited. Try again in a moment.`,
    fix: later,
  },
  rate_limit: {
    status: 503, code: 'STORAGE_RATE_LIMITED', retryable: true, retryAfterSeconds: 15, outage: 'temporary',
    message: name => `${name} is rate limited. Try again in a moment.`,
    fix: later,
  },
  not_found: {
    status: 404, code: 'STORAGE_ITEM_NOT_FOUND',
    message: name => `${name} no longer has this file. Choose another version.`,
    fix: () => 'Sync the library.',
  },
  unavailable: {
    status: 502, code: 'STORAGE_UNAVAILABLE', retryable: true, retryAfterSeconds: 10, outage: 'temporary',
    message: name => `${name} couldn’t be reached. Try again shortly.`,
    fix: later,
  },
  invalid_response: {
    status: 502, code: 'STORAGE_INVALID_RESPONSE', retryable: true, retryAfterSeconds: 10, outage: 'temporary',
    message: name => `${name} sent an unexpected response. Try again shortly.`,
    fix: name => `If this continues, check ${name} in Sources.`,
  },
  configuration: {
    status: 502, code: 'STORAGE_MISCONFIGURED', outage: 'action',
    message: name => `${name} isn’t set up correctly on the server. ${dashboard}`,
    fix: () => 'Review its settings in Sources.',
  },
  link: {
    status: 409, code: 'STORAGE_LINK_UNSUPPORTED',
    message: name => `${name} couldn’t provide a playable link. Choose another version.`,
    fix: name => `Check that ${name} issues temporary HTTPS links.`,
  },
  request: {
    status: 502, code: 'STORAGE_REQUEST_FAILED',
    message: name => `${name} refused the request.`,
    fix: name => `Check ${name} in Sources.`,
  },
};

export interface ProviderProfile {
  id: string;
  name: string;
  /** Replace shared wording where this provider can be more specific. */
  wording?: Partial<Record<StorageReason, { message?: string; fix?: string }>>;
}

/** detail is for logs and tests. Never put a key, address or provider response in it. */
export class StorageError extends Error {
  readonly provider: ProviderProfile;
  readonly reason: StorageReason;
  readonly retryAfterMs: number | undefined;
  readonly status: number | undefined;
  constructor(provider: ProviderProfile, reason: StorageReason, detail?: string, retryAfterMs?: number, status?: number) {
    super(detail ?? `${provider.name}: ${reason}`);
    this.name = 'StorageError';
    this.provider = provider;
    this.reason = reason;
    this.retryAfterMs = retryAfterMs;
    this.status = status;
  }
  get info() { return storageReasons[this.reason]; }
  get userMessage() {
    return this.provider.wording?.[this.reason]?.message ?? this.info.message(this.provider.name);
  }
  get fix() {
    return this.provider.wording?.[this.reason]?.fix ?? this.info.fix(this.provider.name);
  }
}
