/**
 * Pure authorization predicates — no DB, no I/O, no env (plan §4, §8.1).
 *
 * Every authorization DECISION lives here as a pure function over plain
 * inputs so unit tests can cover the whole matrix without Prisma.
 * The DB lookups feeding these live in ./classroomContext.ts.
 *
 * The status gates are the webapp's own: the entry rule `canEnterClassroom`
 * (`@classmoji/utils/classroom-entry`) and `canMutateClassroom` (the
 * side-effect-free `@classmoji/auth/predicates`), each shared with
 * `packages/auth/src/server.ts`. This module only adds the MCP error
 * presentation (`ToolError`) on top.
 */

import type { Role } from '@classmoji/database/client';
import { canMutateClassroom, type ClassroomStatusInput } from '@classmoji/auth/predicates';
import { canEnterClassroom } from '@classmoji/utils/classroom-entry';
import { ToolError } from '../mcp/errors.ts';

export { canMutateClassroom, type ClassroomStatusInput };

// ─── Classroom addressing (locked decision 1: composite `org/slug`) ─────────

export interface ClassroomRef {
  org: string;
  slug: string;
}

/**
 * Parse a composite classroom reference of the form `org/slug`
 * (e.g. `dev-org/classmoji-dev-winter-2025`). The composite form is the locked
 * addressing contract: Classroom.slug is globally unique (schema.prisma:
 * `slug String @unique`) and would resolve on its own, but naming the owning
 * org keeps a reference self-describing and makes a caller who means another
 * org's classroom fail loudly instead of landing somewhere unexpected.
 *
 * The org is everything before the LAST `/`: a Gitlab class's organization
 * login is its group's full path, so a class in the nested group `school/dept`
 * is `school/dept/slug`. A slug never contains `/`. Every org segment must be
 * non-empty (`a//b/slug` is refused).
 */
export function parseClassroomRef(ref: unknown): ClassroomRef {
  if (typeof ref !== 'string') {
    throw new ToolError(
      'invalid_params',
      "Classroom reference must be a string of the form 'org/slug'"
    );
  }
  const at = ref.lastIndexOf('/');
  const org = ref.slice(0, Math.max(at, 0)).trim();
  const slug = ref.slice(at + 1).trim();
  const orgSegments = org.split('/');
  if (at === -1 || !slug || orgSegments.some(segment => !segment.trim())) {
    throw new ToolError(
      'invalid_params',
      `Invalid classroom reference '${ref}' — expected 'org/slug' (e.g. 'cs-dept/cs101-fall-2025'), where a Gitlab org is its group's full path ('school/dept/cs101-fall-2025')`
    );
  }
  return { org: orgSegments.map(segment => segment.trim()).join('/'), slug };
}

// ─── Classroom status gates ──────────────────────────────────────────────────

/** Throwing wrapper over canEnterClassroom with the webapp's typed error codes. */
export function assertEntryAllowed(input: ClassroomStatusInput): void {
  if (canEnterClassroom(input)) return;
  throw new ToolError(
    'forbidden',
    'This class has been unpublished by the owner.',
    'CLASSROOM_UNPUBLISHED'
  );
}

/** Throwing wrapper over canMutateClassroom with the webapp's typed error codes. */
export function assertMutationAllowed(input: ClassroomStatusInput): void {
  if (canMutateClassroom(input)) return;
  if (input.status === 'LOCKED') {
    throw new ToolError(
      'forbidden',
      'This class is in read-only mode. The owner has locked it.',
      'CLASSROOM_LOCKED'
    );
  }
  throw new ToolError(
    'forbidden',
    'This class has been unpublished by the owner.',
    'CLASSROOM_UNPUBLISHED'
  );
}

// ─── Role gating ─────────────────────────────────────────────────────────────

export interface MembershipLike {
  role: Role;
}

/**
 * Pure role gate: pick the membership that satisfies `allowedRoles`.
 *
 * `memberships` is the caller's memberships in the TARGET classroom (a user
 * can hold several roles — ClassroomMembership is unique on
 * (classroom_id, user_id, role)). `allowedRoles: null` means any member.
 *
 * Throws ToolError('forbidden') distinguishing "not a member" from
 * "insufficient role" — the same distinction assertClassroomAccess makes
 * (packages/auth/src/server.ts:627-682).
 */
export function requireRole<M extends MembershipLike>(
  memberships: readonly M[],
  allowedRoles: readonly Role[] | null
): M {
  if (memberships.length === 0) {
    throw new ToolError('forbidden', 'Not a member of this classroom', 'NOT_A_MEMBER');
  }
  if (!allowedRoles || allowedRoles.length === 0) {
    return memberships[0];
  }
  const match = memberships.find(m => allowedRoles.includes(m.role));
  if (!match) {
    throw new ToolError(
      'forbidden',
      `Required role: ${allowedRoles.join(' or ')}`,
      'INSUFFICIENT_ROLE'
    );
  }
  return match;
}

// ─── Role ceiling (Ask Moji's "view as") ─────────────────────────────────────

/** Privilege rank, highest first: OWNER > TEACHER > ASSISTANT > STUDENT. */
const ROLE_RANK: Record<Role, number> = { OWNER: 3, TEACHER: 2, ASSISTANT: 1, STUDENT: 0 };

/** The values a role ceiling may take — exactly the Role enum, uppercase. */
export const ROLE_CEILING_VALUES: readonly Role[] = ['STUDENT', 'ASSISTANT', 'TEACHER', 'OWNER'];

/** Parse a ceiling value; null for anything that is not exactly one Role. */
export function parseRoleCeiling(value: string): Role | null {
  return (ROLE_CEILING_VALUES as readonly string[]).includes(value) ? (value as Role) : null;
}

/**
 * Whether `role` is at or below `ceiling` in privilege order. No ceiling
 * (null/undefined) admits every role.
 */
export function withinRoleCeiling(role: Role, ceiling: Role | null | undefined): boolean {
  return !ceiling || ROLE_RANK[role] <= ROLE_RANK[ceiling];
}

/**
 * Pure ceiling gate: keep the memberships at or below `ceiling`. When the
 * caller held roles and the ceiling removes every one of them, refuse rather
 * than return an empty list — an empty list would read as "not a member" and
 * send the caller down the unfiltered lookup. No ceiling returns the input.
 */
export function applyRoleCeiling<M extends MembershipLike>(
  memberships: M[],
  ceiling: Role | null | undefined
): M[] {
  if (!ceiling) return memberships;
  const kept = memberships.filter(m => withinRoleCeiling(m.role, ceiling));
  if (memberships.length > 0 && kept.length === 0) {
    throw new ToolError(
      'forbidden',
      `Not available in the ${ceiling.toLowerCase()} view of this classroom`,
      'INSUFFICIENT_ROLE',
      undefined,
      { refusal: 'role_ceiling' }
    );
  }
  return kept;
}

// ─── Confined launch sessions (an LMS learner's turn) ────────────────────────

/**
 * The roles a confined viewer may be looked up in, in `classroomId`: the
 * webapp's rule (`confinedRoles`, packages/auth/src/server.ts), restated over
 * plain inputs so this module stays free of the auth server (a parity test
 * holds the two together). In its own classroom, STUDENT only (when the
 * lookup admits STUDENT, or any role); in any other classroom, none.
 * `undefined` for a viewer that is not confined: no change.
 */
export function confinedRoles(
  confined: { classroomId: string } | null | undefined,
  classroomId: string,
  rolesForLookup: readonly Role[]
): Role[] | 'none' | undefined {
  if (!confined) return undefined;
  if (confined.classroomId !== classroomId) return 'none';
  if (rolesForLookup.length > 0 && !rolesForLookup.includes('STUDENT')) return 'none';
  return ['STUDENT'];
}
