/**
 * The production server's request log: one line per request, in morgan's
 * `tiny` format (what react-router-serve printed), except that the URL is
 * `logUrl`'s, not the raw one:
 *
 *   GET /dashboard?tab=2 200 5123 - 12.345 ms
 *   POST /lti/login 302 - - 4.210 ms
 *
 * LTI launches carry login hints, message hints and tickets in their query
 * string, so a request to an LTI path (`/lti`, `/lti/…`, `/api/auth/lti`,
 * `/api/auth/lti/…`) is logged by its path alone. "LTI path" is decided on the
 * path as the router could read it, not as sent: percent-decoded (repeatedly,
 * for `%252F`-style encodings), case-folded, with `\` read as `/` (as the
 * WHATWG URL parser does) and empty and dot segments ignored. The test is
 * whether any segment is `lti`, which covers both prefixes, `//lti/…`,
 * `/x/../lti/…` and absolute-form request targets.
 *
 * An LTI path is logged decoded and cut at its first character that is not a
 * letter, digit, `-`, `_`, `.`, `~` or `/`: a `?`, `#`, `=` or `&` the decoding
 * reveals (`/lti/login%3Flogin_hint=…`) ends it, and no control character
 * reaches the log. A path that cannot be decoded counts as an LTI path and is
 * logged, undecoded, cut the same way (so at its first `%`). Every other URL
 * is logged as sent.
 */
import morgan from 'morgan';

/** A path segment that keeps the query string out of the log line. */
const QUERY_FREE_SEGMENT = 'lti';

/** Most rounds of percent-decoding tried before giving up (and redacting). */
const MAX_DECODE_ROUNDS = 5;

/** Raw tabs and line breaks, which the URL parser drops before reading a path. */
const IGNORED_CHARACTERS = /[\t\n\r]/g;

/** The part of a path an LTI request's log line keeps (see the file header). */
const LOGGED_PATH = /^[\w\-.~/]*/;

/** The path fully percent-decoded, or null when it cannot be. */
function decodePath(path: string): string | null {
  let current = path;
  for (let round = 0; round < MAX_DECODE_ROUNDS; round += 1) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return null;
    }
    if (next === current) return current;
    current = next;
  }
  // Still changing after the last round: nested deeper than any client sends.
  return null;
}

/** Whether a decoded path has an `lti` segment (see the file header). */
const hasQueryFreeSegment = (decoded: string): boolean =>
  decoded
    .replace(IGNORED_CHARACTERS, '')
    .toLowerCase()
    .split(/[\\/]/)
    .some(segment => segment === QUERY_FREE_SEGMENT);

/** Whether the query string of a request to this raw path stays out of the log. */
export function isQueryFreePath(path: string): boolean {
  const decoded = decodePath(path.replace(IGNORED_CHARACTERS, ''));
  return decoded === null || hasQueryFreeSegment(decoded);
}

/** A path cut at its first character outside `LOGGED_PATH`. */
const loggedPath = (path: string): string => LOGGED_PATH.exec(path)?.[0] ?? '';

/** The URL as it appears in the log line (see the file header). */
export function logUrl(rawUrl: string): string {
  const pathEnd = rawUrl.search(/[?#]/);
  const path = pathEnd === -1 ? rawUrl : rawUrl.slice(0, pathEnd);
  const decoded = decodePath(path.replace(IGNORED_CHARACTERS, ''));
  if (decoded === null) return loggedPath(path);
  return hasQueryFreeSegment(decoded) ? loggedPath(decoded) : rawUrl;
}

morgan.token('log-url', req => {
  const { originalUrl, url } = req as typeof req & { originalUrl?: string };
  return logUrl(originalUrl || url || '');
});

/** morgan's `tiny` format with `:url` replaced by `logUrl`'s. */
export const REQUEST_LOG_FORMAT =
  ':method :log-url :status :res[content-length] - :response-time ms';

/** The request-log middleware (morgan, writing to stdout on response end). */
export const requestLogger = () => morgan(REQUEST_LOG_FORMAT);
