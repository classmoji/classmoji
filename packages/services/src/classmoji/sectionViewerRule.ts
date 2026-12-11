/**
 * What a member is on a classroom's pages, from their membership rows alone:
 * the pure rule behind `pageSections.sectionViewer` and
 * `lexicon.lexiconViewer`. No database or provider imports, so a service that
 * reads it does not pull in the page sections service.
 */
import type { Role } from '@classmoji/database/client';

/** Roles that make a member part of the teaching team. */
export const TEACHING_TEAM_ROLES: readonly Role[] = ['OWNER', 'TEACHER', 'ASSISTANT'];

/** Higher is more privileged (same order as `@classmoji/auth`'s classroomRole). */
const ROLE_PRIORITY: Record<Role, number> = {
  OWNER: 4,
  TEACHER: 3,
  ASSISTANT: 2,
  STUDENT: 1,
};

export type MembershipRow = { role: Role; has_accepted_invite: boolean };

function highestRole(roles: readonly Role[]): Role | null {
  let best: Role | null = null;
  for (const role of roles) {
    if (best === null || (ROLE_PRIORITY[role] ?? 0) > (ROLE_PRIORITY[best] ?? 0)) best = role;
  }
  return best;
}

/**
 * Every row's role clamped down to `roleCeiling` (never raised); the rows as
 * they are without one. Same identity, a lower effective role: what lets an
 * owner or teacher browse as a lower role and get that role's capabilities.
 */
export function clampToCeiling<T extends MembershipRow>(
  rows: readonly T[],
  roleCeiling?: Role | null
): T[] {
  if (!roleCeiling) return [...rows];
  return rows.map(row =>
    (ROLE_PRIORITY[row.role] ?? 0) > (ROLE_PRIORITY[roleCeiling] ?? 0)
      ? { ...row, role: roleCeiling }
      : row
  );
}

/**
 * What a user is on a classroom's pages: the ONE rule every surface (the pages
 * loader, `/api/page-sections`, the MCP tools and `content_get`) reads, so the
 * UI and the MCP answer the same question the same way.
 */
export interface SectionViewer {
  /** Highest role in ANY invite state (what the classroom status gates read), or null. */
  role: Role | null;
  /** Highest role among the user's ACCEPTED memberships, or null. */
  acceptedRole: Role | null;
  /** Highest accepted role is OWNER, TEACHER or ASSISTANT. */
  teachingTeam: boolean;
  /** Highest accepted role is STUDENT. */
  student: boolean;
  /**
   * OWNER or TEACHER in any invite state: the page editor's rule. Such a user
   * opens the editor, so they must never receive a redacted document (saving
   * it would drop the locked bodies).
   */
  canEditAnyState: boolean;
  /** Receives every locked body and records no unlock: canEditAnyState or accepted teaching team. */
  revealAll: boolean;
  /** An accepted student who does not reveal all. */
  canUnlock: boolean;
  /** Accepted OWNER or TEACHER: may see other readers' checks and unlocks. */
  canSeeActivity: boolean;
  /**
   * OWNER, TEACHER or ASSISTANT in any invite state: may open draft pages.
   * The pages app's draft rule; a reader who opens a draft without revealAll
   * still gets it redacted.
   */
  canViewDrafts: boolean;
}

export const NO_SECTION_VIEWER: Readonly<SectionViewer> = Object.freeze({
  role: null,
  acceptedRole: null,
  teachingTeam: false,
  student: false,
  canEditAnyState: false,
  revealAll: false,
  canUnlock: false,
  canSeeActivity: false,
  canViewDrafts: false,
});

/** The rule itself, from a user's membership rows in one classroom. */
export function sectionViewerFromMemberships(rows: ReadonlyArray<MembershipRow>): SectionViewer {
  const role = highestRole(rows.map(row => row.role));
  const acceptedRole = highestRole(
    rows.filter(row => row.has_accepted_invite).map(row => row.role)
  );
  const teachingTeam = acceptedRole !== null && TEACHING_TEAM_ROLES.includes(acceptedRole);
  const student = acceptedRole === 'STUDENT';
  const canEditAnyState = role === 'OWNER' || role === 'TEACHER';
  const revealAll = canEditAnyState || teachingTeam;
  return {
    role,
    acceptedRole,
    teachingTeam,
    student,
    canEditAnyState,
    revealAll,
    canUnlock: student && !revealAll,
    canSeeActivity: acceptedRole === 'OWNER' || acceptedRole === 'TEACHER',
    canViewDrafts: role !== null && TEACHING_TEAM_ROLES.includes(role),
  };
}
