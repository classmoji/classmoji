/**
 * Refuses a request whose address holds a control character, before anything
 * else reads it.
 *
 * No address this app makes has one, and what reads an address copes with them
 * badly: Postgres fails a query on a NUL, and a line break splits a header or
 * a log line. The routes check the slugs and ids they look up (`isSlugOrId`,
 * @classmoji/utils); this covers every other part of the address, the query
 * included, on every host and route.
 *
 * Loaded by `server.ts` under bare node, in development and production, like
 * siteHost.ts: type-only imports, no runtime dependencies.
 */

import type { RequestHandler } from 'express';

/**
 * A percent-encoded control character: `%00`-`%1F`, `%7F`, and `%C2%80`-`%C2%9F`
 * (U+0080-U+009F in UTF-8). Unencoded ones never get here: Node's HTTP parser
 * answers 400 itself.
 *
 * Matched on the raw address, never decoded, so malformed encoding cannot hide
 * one (decoding would throw) and is otherwise left to whoever decodes it. It is
 * exact: in UTF-8 a byte below 0x80 is always a character of its own, and 0xC2
 * always starts one, so text in any language passes. `%2500` is the text
 * `%00`, and passes.
 */
const CONTROL_CHARACTER = /%(?:[01][0-9a-f]|7f|c2%[89][0-9a-f])/i;

/** Does this raw request target (path and query) hold a control character? */
export function hasControlCharacter(rawUrl: string): boolean {
  return CONTROL_CHARACTER.test(rawUrl);
}

/** Mount before anything that reads the address: static files, vite, the site rewrite. */
export const refuseControlCharacters: RequestHandler = (req, res, next) => {
  if (!hasControlCharacter(req.url)) {
    next();
    return;
  }
  res.status(400);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.send('Bad request\n');
};
