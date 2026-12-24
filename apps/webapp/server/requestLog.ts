/**
 * The production server's request log: one line per request, in morgan's
 * `tiny` format (what react-router-serve printed), except that the URL is the
 * path alone (`logUrl`):
 *
 *   GET /dashboard 200 5123 - 12.345 ms
 *   POST /lti/login 302 - - 4.210 ms
 *
 * A query can carry a credential (an LTI launch's hints and tickets, an
 * invitation's link, a sign-in code), so none is logged, on any path. The path
 * is logged percent-decoded (repeatedly, for `%252F`-style encodings) and cut
 * at its first character outside `LOGGED_PATH`: a `?`, `#`, `=` or `&` the
 * decoding reveals (`/lti/login%3Flogin_hint=…`) ends it, and no control
 * character reaches the log. One that cannot be decoded is cut the same way as
 * sent, so at its first `%`.
 */
import morgan from 'morgan';

/** Most rounds of percent-decoding tried before giving up. */
const MAX_DECODE_ROUNDS = 5;

/** The part of a path the log line keeps (see the file header). */
const LOGGED_PATH = /^[\w\-.~/@:+,$!*]*/;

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

/** The URL as it appears in the log line (see the file header). */
export function logUrl(rawUrl: string): string {
  const path = rawUrl.split(/[?#]/, 1)[0] ?? '';
  return LOGGED_PATH.exec(decodePath(path) ?? path)?.[0] ?? '';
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
