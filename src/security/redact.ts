/**
 * Log redaction. Secrets must never reach a log line: API keys, session tokens,
 * and playback URLs (direct links can act as bearer links).
 */

const SECRET_QUERY_PARAMS = /^(pin|currentPin|newPin|token|apikey|api_key|key|access_token|auth|signature|sig|password|passkey|q|mediaKey)$/i;

/** Keeps scheme, host and path; replaces sensitive query values with "redacted". */
export function redactUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input, 'http://relative.invalid');
  } catch {
    return '[unparseable url]';
  }
  for (const name of [...url.searchParams.keys()]) {
    if (SECRET_QUERY_PARAMS.test(name)) url.searchParams.set(name, 'redacted');
  }
  const relative = url.origin === 'http://relative.invalid';
  const text = relative ? `${url.pathname}${url.search}` : url.toString();
  return text.replaceAll('=redacted', '=[redacted]');
}

/** Hide query strings, sign-ins and bearer values inside free text, such as an extension's log. */
export function redactText(text: string): string {
  return text
    .replace(/[\x00-\x08\x0b-\x1f]/g, ' ')
    .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1')
    .replace(/(https?:\/\/[^\s?#]+)[?#]\S*/gi, '$1?[redacted]')
    .replace(/\b(bearer|basic)\s+\S+/gi, '$1 [redacted]');
}

/** Paths pino blanks out on every log object. */
export const LOG_REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'headers.authorization',
  'pin',
  '*.pin',
  'currentPin', 'newPin', '*.currentPin', '*.newPin',
  'apiKey',
  'token',
  'sessionToken',
  'playbackUrl',
  '*.apiKey',
  '*.token',
  '*.sessionToken',
  '*.playbackUrl',
];
