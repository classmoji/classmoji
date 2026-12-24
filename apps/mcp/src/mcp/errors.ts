/**
 * Typed errors for the MCP server.
 *
 * Two families:
 * - `UnauthorizedError` — HTTP-level: the bearer token is missing/invalid/expired.
 *   The HTTP layer converts it to a 401 with a WWW-Authenticate challenge
 *   pointing at our protected-resource metadata (RFC 9728).
 *   `TokenStoreUnavailableError` is its sibling for when the token could not be
 *   checked at all (the database is down or its tables are missing): a 503
 *   with Retry-After and NO challenge, so clients try again later instead of
 *   asking the person to sign in again.
 * - `ToolError` — tool-call-level: authorization, validation, and rate-limit
 *   failures inside a tool/resource handler. The registry's error wrapper (S5)
 *   converts these to structured `isError` tool results so a thrown error can
 *   never hang the request or crash the process.
 */

import type { Role } from '@classmoji/database/client';

export type ToolErrorKind =
  | 'invalid_params'
  | 'forbidden'
  | 'not_found'
  | 'rate_limited'
  | 'internal';

/**
 * Why a member's call was refused, as the audit row records it
 * (`data.reason` of an ACCESS_DENIED row, mcp/refusalAudit.ts). A closed list
 * of codes: never the message, never anything from the call.
 *
 *   role                 — the caller's role does not allow it
 *   role_ceiling         — allowed for a role the caller holds, but not in the
 *                          view the Ask Moji chat was opened in
 *   classroom_locked     — the classroom is read-only (LOCKED) for non-owners
 *   classroom_unpublished — the owner has unpublished the classroom
 *   plan                 — the classroom's plan does not include it
 *   feature_off          — the feature is switched off or not available in the
 *                          classroom (quizzes, Ask Moji)
 *   not_owner            — someone else's record (an event, a comment, a deck)
 *   other_classroom      — an id of a row in another classroom (answered as
 *                          not found, like a row that does not exist)
 *   self                 — an act a person may not take on their own record
 *   impersonating        — refused while a platform admin views as the user
 *   not_allowed          — a service refusal whose cause the tool cannot tell
 *   open_regrade         — grade_add/grade_remove/grade_remove_all refused: the
 *                          submission has an open regrade request, resolved
 *                          only through regrade_resolve's final_grades
 */
export const REFUSAL_REASONS = [
  'role',
  'role_ceiling',
  'classroom_locked',
  'classroom_unpublished',
  'plan',
  'feature_off',
  'not_owner',
  'other_classroom',
  'self',
  'open_regrade',
  'impersonating',
  'not_allowed',
] as const;

export type RefusalReason = (typeof REFUSAL_REASONS)[number];

export class ToolError extends Error {
  kind: ToolErrorKind;
  /** Optional machine-readable code (e.g. CLASSROOM_LOCKED) mirroring the webapp's typed 403s. */
  code?: string;
  /**
   * Optional structured payload merged into the serialized error JSON
   * (e.g. `{ ids: [...] }` from a PreviewResolutionError), so MCP clients get
   * the same machine-readable details the web actions return.
   */
  data?: Record<string, unknown>;
  /**
   * The refusal this error is, for the audit row the registry writes
   * (mcp/refusalAudit.ts). Never part of what the caller is sent. A
   * `forbidden` error without one is recorded only when its `code` names the
   * reason (REFUSAL_BY_CODE there); otherwise it writes nothing. Set on a
   * `not_found` (or the `invalid_params` a missing id in a field answers) only
   * for an id of a row in another classroom (`other_classroom`).
   */
  refusal?: RefusalReason;
  /**
   * The role the refusing check read, when the handler decided from something
   * stricter than the registry's membership (e.g. the ACCEPTED role a lexicon
   * tool acts as): the audit row is recorded as it instead of the role the
   * call runs as. Never part of what the caller is sent.
   */
  refusalRole?: Role;

  /**
   * `options.cause`: the failure an `internal` ToolError stands for. The
   * registry reports the cause instead of the ToolError (mcp/registry.ts);
   * it is never part of what the caller is sent. `options.refusal` and
   * `options.refusalRole`: see those fields.
   */
  constructor(
    kind: ToolErrorKind,
    message: string,
    code?: string,
    data?: Record<string, unknown>,
    options?: { cause?: unknown; refusal?: RefusalReason; refusalRole?: Role }
  ) {
    super(message, options && 'cause' in options ? { cause: options.cause } : undefined);
    this.name = 'ToolError';
    this.kind = kind;
    this.code = code;
    this.data = data;
    if (options?.refusal) this.refusal = options.refusal;
    if (options?.refusalRole) this.refusalRole = options.refusalRole;
  }
}

export class UnauthorizedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnauthorizedError';
  }
}

/**
 * The token lookup itself failed because the store behind it is unavailable —
 * nothing was learned about the token. See `auth/tokenStoreErrors.ts` for what
 * counts; everything else stays an `UnauthorizedError`.
 */
export class TokenStoreUnavailableError extends Error {
  constructor(options?: { cause?: unknown }) {
    super('Token store unavailable', options);
    this.name = 'TokenStoreUnavailableError';
  }
}
