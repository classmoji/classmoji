/**
 * The caller's classroom memberships for the identity surface (`whoami`, the
 * `me` resource and its `my_classrooms` mirror): ONE entry per classroom,
 * with every role held there in `roles`, highest first (#846). The service
 * returns a row per membership, and a user may hold several roles in one
 * classroom (an owner who also tests as a student), which read as duplicate
 * classrooms. `role` stays as the highest of them for readers of the old
 * shape.
 */

import type { Role } from '@classmoji/database/client';
import { confinedRoles, withinRoleCeiling } from './authz/pure.ts';
import { classroomUrl } from './links.ts';

export interface MembershipSummary {
  classroom: string;
  name: string;
  /** The highest role held here (OWNER > TEACHER > ASSISTANT > STUDENT). */
  role: Role;
  /** Every role held here, highest first. */
  roles: Role[];
  status: string;
  is_archived: boolean;
  /**
   * The classroom's home in the app, in the tree of the highest role held
   * within the role ceiling; null when the ceiling leaves no role here.
   */
  url: string | null;
}

const ROLE_ORDER: readonly Role[] = ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'];
const rank = (role: Role) => {
  const i = ROLE_ORDER.indexOf(role);
  return i === -1 ? ROLE_ORDER.length : i;
};

interface MembershipRow {
  id: string;
  slug: string;
  name: string;
  status: string;
  is_archived: boolean;
  git_organization?: { login: string | null } | null;
  membership: { role: Role };
}

/**
 * The membership rows a viewer may see listed: every row, unless the viewer
 * is confined to one classroom by a launch session (an LMS learner's turn),
 * in which case only its STUDENT row there (the rule `authz/pure.ts`'s
 * `confinedRoles` states). The identity surface (`whoami`, `me`,
 * `my_classrooms`) and the resources/list callbacks read through this.
 */
export function visibleMemberships<R extends { id: string; membership: { role: Role } }>(
  rows: readonly R[],
  confined: { classroomId: string } | null | undefined
): R[] {
  if (!confined) return [...rows];
  return rows.filter(row => {
    const allowed = confinedRoles(confined, row.id, []);
    return allowed !== undefined && allowed !== 'none' && allowed.includes(row.membership.role);
  });
}

/**
 * Group membership rows by classroom, keeping the first-seen classroom order.
 * `roleCeiling` (the viewer's) only picks the tree each `url` opens in, as
 * every classroom tool's links do; `role` and `roles` stay what is held.
 */
export function summarizeMemberships(
  rows: readonly MembershipRow[],
  roleCeiling?: Role | null
): MembershipSummary[] {
  const byClassroom = new Map<string, Omit<MembershipSummary, 'url'> & { slug: string }>();
  for (const row of rows) {
    const existing = byClassroom.get(row.id);
    if (existing) {
      if (!existing.roles.includes(row.membership.role)) existing.roles.push(row.membership.role);
      continue;
    }
    byClassroom.set(row.id, {
      classroom: `${row.git_organization?.login ?? 'unknown'}/${row.slug}`,
      name: row.name,
      role: row.membership.role,
      roles: [row.membership.role],
      status: row.status,
      is_archived: row.is_archived,
      slug: row.slug,
    });
  }
  return [...byClassroom.values()].map(({ slug, ...m }) => {
    const roles = [...m.roles].sort((a, b) => rank(a) - rank(b));
    const linkRole = roles.find(role => withinRoleCeiling(role, roleCeiling));
    return { ...m, roles, role: roles[0], url: linkRole ? classroomUrl(linkRole, slug) : null };
  });
}
