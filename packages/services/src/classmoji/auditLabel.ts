/**
 * Free text a person typed (a file name, a scale's label) as an audit row may
 * carry it: without control characters and at most `max` characters (code
 * points). The settings audit records its labels through it, the media rows
 * their file names, and a merge's row its conflict picks, in the service and
 * in the MCP's and the editors' own rows.
 *
 * No imports, so any surface can use it by subpath
 * (`@classmoji/services/audit-label`) without loading the audit service.
 */

/** Control characters (C0, DEL, C1): never part of a recorded label. */
const CONTROL = /\p{Cc}/gu;

/** The longest file name an audit row records. */
export const AUDIT_FILENAME_MAX = 200;

/** `text` without control characters, at most `max` characters (code points). */
export function auditLabel(text: string, max: number): string {
  return Array.from(text.replace(CONTROL, '')).slice(0, max).join('');
}

/** A file name as an audit row records it (`auditLabel`, `AUDIT_FILENAME_MAX`). */
export function auditFilename(filename: string): string {
  return auditLabel(filename, AUDIT_FILENAME_MAX);
}

/** The longest webhook sender login a system row records. */
export const AUDIT_SENDER_MAX = 100;

/**
 * The login of a webhook's sender (the account that acted on the provider's
 * side) as a system row records it: a non-empty string through `auditLabel`,
 * else null (the row then carries no `sender`).
 */
export function auditSender(login: unknown): string | null {
  if (typeof login !== 'string') return null;
  const label = auditLabel(login.trim(), AUDIT_SENDER_MAX);
  return label ? label : null;
}

/** The most conflict picks a merge's row lists (the MCP's cap on one accept). */
export const AUDIT_RESOLUTIONS_MAX = 100;

/** The longest conflict id a recorded pick carries. */
export const AUDIT_RESOLUTION_ID_MAX = 200;

/** One conflict pick: the unit's id, and which side was kept. */
export interface AuditResolution {
  id: string;
  choose: 'ours' | 'theirs';
}

/**
 * A merge's conflict picks as its audit row records them, the same on every
 * surface (the page and deck services, the pages and slides editors, the MCP):
 * the first `AUDIT_RESOLUTIONS_MAX` picks, each id through `auditLabel`, and
 * `resolutions_count`, the number of picks the merge applied.
 */
export function auditResolutions(picks: readonly AuditResolution[]): {
  resolutions: AuditResolution[];
  resolutions_count: number;
} {
  return {
    resolutions: picks
      .slice(0, AUDIT_RESOLUTIONS_MAX)
      .map(({ id, choose }) => ({ id: auditLabel(id, AUDIT_RESOLUTION_ID_MAX), choose })),
    resolutions_count: picks.length,
  };
}
