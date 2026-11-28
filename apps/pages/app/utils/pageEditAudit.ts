/**
 * What the page editor's audit rows record about a change, as pure functions
 * (the rows themselves are written by the editor's action through
 * `recordAudit`). Ids, codes, values and counts only: never the document, a
 * title, a version note's text, or an address that could carry a credential.
 */

export interface AuditCover {
  url: string;
  position: number;
}

/** The longest stored cover reference a row records. */
export const COVER_REF_MAX = 300;

/** A `media://` reference: the scheme and a uuid, nothing after it. */
const MEDIA_REF = /^media:\/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * One segment of a repository path: letters and digits of any script, space,
 * `.`, `_`, `-`, `(` and `)`, and nothing else.
 */
const PATH_SEGMENT = /^[\p{L}\p{N} ._()-]+$/u;

/**
 * Whether a stored cover reference is one of the class's own, as a row may
 * name it: at most `COVER_REF_MAX` characters, and either a `media://`
 * reference or a relative repository path of `PATH_SEGMENT`s joined by single
 * `/`s (not rooted, no `..`). An allow-list: a scheme, a query, a fragment, an
 * escape, a backslash or any control, format or separator character makes it
 * outside.
 */
export function isOwnCoverRef(url: string): boolean {
  if (url.length > COVER_REF_MAX) return false;
  if (MEDIA_REF.test(url)) return true;
  return url.split('/').every(segment => segment !== '..' && PATH_SEGMENT.test(segment));
}

/**
 * A cover's reference as a row records it: the stored reference when it is
 * one of the class's own (`isOwnCoverRef`: a plain relative repository path,
 * or a `media://` reference), and only that the cover is outside otherwise
 * (an address, protocol-relative or not, or a `data:` value, any of which may
 * carry a token or a whole file).
 */
export function coverRefData(url: string, key: 'url' | 'prior_url'): Record<string, unknown> {
  return isOwnCoverRef(url)
    ? { [key]: url }
    : { [key === 'url' ? 'external' : 'prior_external']: true };
}

/**
 * The `data` of a cover change (as MCP `page_cover_set` records one: the new
 * cover and its position, or `removed`; the prior cover; the new content
 * sha), or null when the cover and its position are what they were.
 */
export function coverChangeData(
  next: AuditCover | null,
  previous: AuditCover | null,
  newSha: string
): Record<string, unknown> | null {
  if (next?.url === previous?.url && next?.position === previous?.position) return null;
  return {
    ...(next ? { ...coverRefData(next.url, 'url'), position: next.position } : { removed: true }),
    ...(previous
      ? { ...coverRefData(previous.url, 'prior_url'), prior_position: previous.position }
      : {}),
    new_sha: newSha,
  };
}
