import { StorageError } from '../providers/errors.ts';
import { errorIndex, type ErrorCode } from './errorIndex.ts';

interface ErrorOptions {
  /** Replaces the index wording when the cause is known more precisely. Viewers see it. */
  text?: string;
  /** For developers. Never shown to viewers. */
  detail?: string;
  status?: number;
  retryable?: boolean;
  retryAfterSeconds?: number;
}

/** An error the API returns as { error: { code, message, retryable, userMessage } }. */
export class ApiError extends Error {
  readonly statusCode: number;
  readonly code: ErrorCode;
  readonly retryable: boolean;
  readonly retryAfterSeconds: number | undefined;
  readonly userMessage: string;
  constructor(code: ErrorCode, options: ErrorOptions = {}) {
    const entry = errorIndex[code];
    const text = options.text ?? entry.text;
    super(options.detail ?? text);
    this.name = 'ApiError';
    this.code = code;
    this.userMessage = text;
    this.statusCode = options.status ?? entry.status;
    this.retryable = options.retryable ?? entry.retryable ?? false;
    this.retryAfterSeconds = options.retryAfterSeconds ?? entry.retryAfterSeconds;
  }
}

/** what is fixed wording such as "Season", never a name or path. */
export const notFound = (what: string) => new ApiError('NOT_FOUND', { text: `${what} couldn’t be found.` });

/** An attempt limit that tells the viewer how long is actually left. */
export function lockedOut(code: 'PIN_LOCKED' | 'TOO_MANY_ATTEMPTS', remainingMs: number) {
  const minutes = Math.max(1, Math.ceil(remainingMs / 60_000));
  return new ApiError(code, {
    text: `Too many attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`,
    retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)),
  });
}

/** Provider modules own their wording. The provider's raw response is never passed on. */
export function fromStorageError(error: StorageError): ApiError {
  return new ApiError(error.info.code, { text: error.userMessage });
}

export function toApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof StorageError) return fromStorageError(error);
  return new ApiError('INTERNAL');
}

/** The one error shape every client route answers with. */
export function errorBody(error: ApiError) {
  return { error: {
    code: error.code, message: error.message, retryable: error.retryable, userMessage: error.userMessage,
  } };
}
