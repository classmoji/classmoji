/**
 * Free text a person typed (a file name, a scale's label) as an audit row may
 * carry it: without control characters and at most `max` characters (code
 * points). The settings audit records its labels through it, and the media
 * rows their file names, in the service and in the MCP's own rows.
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
