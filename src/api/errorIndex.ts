import { storageReasons, type StorageCode } from '../providers/errors.ts';

interface ErrorEntry {
  status: number;
  /** Shown to viewers as is. Keep it plain, and never include server details. */
  text: string;
  retryable?: boolean;
  retryAfterSeconds?: number;
}

const dashboard = 'Check the Sphynx dashboard for details.';

/**
 * Every error a client can receive. ApiError only accepts codes listed here, so
 * a new error can't ship without wording. Storage wording is in providers/errors.ts.
 */
const general = {
  // Signing in
  UNAUTHORIZED: { status: 401, text: 'You’ve been signed out. Sign in again.' },
  TOO_MANY_ATTEMPTS: { status: 429, text: 'Too many attempts. Try again later.', retryAfterSeconds: 600 },
  PAIRING_DISABLED: { status: 409, text: 'PIN sign-in isn’t ready on the server. Ask the administrator to set a PIN and turn on HTTPS.' },
  PAIRING_CHANGED: { status: 409, text: 'Profile settings changed. Enter your PIN again.' },

  // PINs and profiles
  INVALID_PIN: { status: 401, text: 'That PIN is incorrect. Try again.' },
  PIN_LOCKED: { status: 429, text: 'Too many attempts. Try again later.', retryAfterSeconds: 1500 },
  PIN_IN_USE: { status: 409, text: 'That PIN is already in use. Choose a different one.' },
  INVALID_CURRENT_PIN: { status: 400, text: 'Your current PIN is incorrect.' },
  PIN_UNCHANGED: { status: 409, text: 'Choose a PIN that’s different from your current one.' },
  PIN_PLATFORM: { status: 403, text: 'Change your PIN on iPhone, iPad or Mac.' },
  SETTINGS_BUSY: { status: 409, text: 'Another change is in progress. Try again shortly.' },
  PROFILE_RESET: { status: 409, text: 'This profile was reset. Refresh and try again.' },
  INVALID_PHOTO: { status: 400, text: 'That photo can’t be used. Choose a JPEG up to 512 KB.' },
  FORBIDDEN: { status: 403, text: 'Only the server administrator can change this.' },

  // Playback
  FILE_UNMATCHED: { status: 409, text: 'No video matched this title or episode. Choose another version.' },
  FILE_PENDING: { status: 409, text: 'This video is still being prepared. Try again shortly.', retryable: true },
  NOT_READY: { status: 409, text: 'This video is still being prepared. Try again shortly.', retryable: true },
  RELEASE_UNAVAILABLE: { status: 409, text: 'This version is no longer available. Choose another version.' },
  NOT_RELEASED: { status: 409, text: 'This movie isn’t out for home viewing yet.' },
  VERSION_UNAVAILABLE: { status: 409, text: 'This version isn’t available. Choose another version.' },
  INVALID_PLAYBACK_LINK: { status: 502, text: 'The server couldn’t get a working video link. Try again.', retryable: true },

  // Titles and artwork
  TMDB_DISABLED: { status: 503, text: `TMDB isn’t set up on the server. ${dashboard}` },
  TMDB_AUTH: { status: 503, text: `TMDB rejected the server’s token. ${dashboard}` },
  TMDB_UNAVAILABLE: { status: 502, text: 'TMDB couldn’t be reached. Try again shortly.' },
  TMDB_BUSY: { status: 503, text: 'TMDB is busy. Try again shortly.', retryable: true },
  TMDB_DATA: { status: 502, text: 'TMDB sent information the server couldn’t use. Try again later.' },

  // Server
  BUSY: { status: 503, text: 'The server is busy. Try again shortly.', retryable: true },
  DATABASE_UNAVAILABLE: { status: 503, text: `The server’s database isn’t available. ${dashboard}`, retryable: true },
  INTERNAL: { status: 500, text: `Server error. ${dashboard}` },
  NOT_FOUND: { status: 404, text: 'This item couldn’t be found.' },

  // The app is too old, or sent something the server doesn't accept
  UPDATE_REQUIRED: { status: 426, text: 'Update this app to keep using this server.' },
  INVALID_REQUEST: { status: 400, text: 'The server didn’t accept this request. Check that the app and server are up to date.' },
  INVALID_MEDIA_KEY: { status: 400, text: 'The server didn’t recognize this title. Check that the app and server are up to date.' },
  INVALID_CONTENT: { status: 400, text: 'The server couldn’t open this page. Check that the app and server are up to date.' },
  INVALID_SEASON: { status: 400, text: 'Choose episodes from one season.' },

  // Dashboard
  AUTH: { status: 401, text: 'Sign in again.' },
  INVALID_SETTING: { status: 400, text: 'Check this setting and try again.' },
} satisfies Record<string, ErrorEntry>;

export type ErrorCode = keyof typeof general | StorageCode;

// Generic wording. A provider that reports a failure supplies its own name.
const storage = Object.fromEntries(Object.values(storageReasons).map(
  ({ code, status, retryable, retryAfterSeconds, message }): [string, ErrorEntry] =>
    [code, { status, retryable, retryAfterSeconds, text: message('The storage provider') }],
)) as Record<StorageCode, ErrorEntry>;

export const errorIndex: Record<ErrorCode, ErrorEntry> = {
  ...general,
  ...storage,
};
