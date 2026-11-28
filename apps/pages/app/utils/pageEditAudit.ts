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

/**
 * A cover's reference as a row records it: the stored reference when it is
 * one of the class's own (a repository path, or a `media://` reference), and
 * only that the cover is an outside address otherwise (an address someone
 * pasted may carry a token in its query).
 */
export function coverRefData(url: string, key: 'url' | 'prior_url'): Record<string, unknown> {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(url) && !url.startsWith('media://')
    ? { [key === 'url' ? 'external' : 'prior_external']: true }
    : { [key]: url };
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
