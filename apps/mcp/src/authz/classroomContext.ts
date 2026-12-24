/**
 * Viewer → classroom context resolution (plan §4.1).
 *
 * Resolves a composite `org/slug` classroom reference (locked decision 1),
 * loads the caller's membership via the same service the webapp's
 * assertClassroomAccess uses, and applies the pure gates from ./pure.ts:
 * role set, entry gate (UNPUBLISHED blocks non-owners; LOCKED does not
 * block entry), and — for writes — the mutation gate (non-owners mutate
 * only when ACTIVE).
 *
 * All DECISIONS are made by the pure functions in ./pure.ts; this module
 * only fetches their inputs. Internal ownership checks (S1) must compare
 * `classroomId` — never re-resolve by slug.
 */

import { ClassmojiService } from '@classmoji/services';
import { resolveEffectiveTimeZone, type EffectiveTimeZone } from '@classmoji/utils';
import type { ClassroomStatus, Role } from '@classmoji/database/client';
import { equalsIgnoringCase } from '@classmoji/database/text-match';
import { ToolError } from '../mcp/errors.ts';
import type { Viewer } from '../auth/resolveViewer.ts';
import {
  applyRoleCeiling,
  assertEntryAllowed,
  confinedRoles,
  parseClassroomRef,
  requireRole,
} from './pure.ts';
import { markRefusedClassroom } from '../mcp/refusalAudit.ts';

type Classroom = NonNullable<Awaited<ReturnType<typeof ClassmojiService.classroom.findById>>>;
type Membership = NonNullable<
  Awaited<ReturnType<typeof ClassmojiService.classroomMembership.findByClassroomAndUser>>
>;

export interface ClassroomContext {
  /** Canonical id for all S1 ownership comparisons. */
  classroomId: string;
  /**
   * Classroom sanitized via getClassroomForUI (SAFE_SETTINGS_FIELDS whitelist;
   * API keys replaced with has_* booleans) — never expose raw settings.
   */
  classroom: ReturnType<typeof ClassmojiService.classroom.getClassroomForUI<Classroom>>;
  /** Raw status kept alongside because handlers need it for mutation gating. */
  status: ClassroomStatus;
  /**
   * The classroom's OWN time zone setting (`classroom_settings.timezone`), or
   * null when none is set.
   */
  timezone: string | null;
  /**
   * The zone this request renders in, and where it came from: the classroom's
   * setting, else the caller's validated `X-Classmoji-Timezone` hint (Ask
   * Moji), else UTC (`source: 'default'`, labelled as UTC). Every `_local`
   * field and every calendar window uses this.
   */
  effectiveTimezone: EffectiveTimeZone;
  /** The membership that satisfied the tool's role requirement. */
  membership: Membership;
  /**
   * The caller's HIGHEST-privilege role among those satisfying the gate (and
   * the viewer's role ceiling, when one is set).
   */
  role: Role;
  /**
   * Every role the caller holds that satisfies the surface's role gate (and
   * the role ceiling), highest-privilege first (ClassroomMembership is unique on
   * (classroom_id, user_id, role) — multi-role users are normal).
   */
  roles: Role[];
}

/** Privilege order for deterministic multi-role resolution (highest first). */
const ROLE_PRIORITY: readonly Role[] = ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'];

/**
 * Resolve the caller's authorization context in the classroom addressed by
 * `classroomRef` (`org/slug`).
 *
 * @throws ToolError('invalid_params') malformed reference
 * @throws ToolError('not_found')      no such classroom
 * @throws ToolError('forbidden')      not a member / insufficient role / unpublished entry
 */
export async function resolveClassroomContext(
  viewer: Viewer,
  classroomRef: string,
  { allowedRoles = null }: { allowedRoles?: readonly Role[] | null } = {}
): Promise<ClassroomContext> {
  const { org, slug } = parseClassroomRef(classroomRef);

  // Classroom.slug is GLOBALLY unique (schema.prisma: `slug String @unique`,
  // migration 20260818103726_classroom_slug_global_unique). The org login is
  // still part of the lookup so a reference has to name the org that actually
  // owns the classroom — matched case-insensitively, as GitHub logins are.
  const matches = (await ClassmojiService.classroom.findAll({
    slug,
    git_organization: { login: equalsIgnoringCase(org) },
  })) as Classroom[];
  // Defense in depth: the global unique index means a slug cannot match more
  // than one classroom, so this cannot fire today. It stays because resolving
  // through findAll returns a list, and a list of surprising length must never
  // be silently reduced to matches[0]. A zero-match stays indistinguishable
  // from it, so a probe never leaks whether a classroom exists (S1).
  if (matches.length !== 1) {
    throw new ToolError('not_found', `Classroom '${org}/${slug}' not found`);
  }
  const classroom = matches[0];

  // Role-filtered membership lookup — the same idiom as assertClassroomAccess
  // (packages/auth/src/server.ts). A user can hold several roles in one
  // classroom (ClassroomMembership is unique on (classroom_id, user_id, role)),
  // and findByClassroomAndUser is an UNORDERED findFirst — a single filtered
  // lookup would hand back an arbitrary matching role. Resolve each allowed
  // role explicitly, in privilege order, so multi-role callers deterministically
  // get their HIGHEST matching role (an OWNER+ASSISTANT reading a role-tiered
  // resource is genuinely an OWNER) and role-conditional read payloads (e.g.
  // roster's OWNER-only fields) never under-resolve.
  const rolesFilter = allowedRoles && allowedRoles.length > 0 ? [...allowedRoles] : null;
  // A confined launch session's token (an LMS learner's turn) sees only its
  // own classroom, as STUDENT: any other classroom reads as one it is not a
  // member of, and a role above STUDENT as one it does not hold.
  const confinedTo = (lookup: readonly Role[]) => (role: Role) => {
    const allowed = confinedRoles(viewer.confined, classroom.id, lookup);
    return allowed === undefined || (allowed !== 'none' && allowed.includes(role));
  };
  const candidateRoles = (
    rolesFilter ? ROLE_PRIORITY.filter(role => rolesFilter.includes(role)) : [...ROLE_PRIORITY]
  ).filter(confinedTo(rolesFilter ?? []));
  const [found, timezone] = await Promise.all([
    Promise.all(
      candidateRoles.map(role =>
        ClassmojiService.classroomMembership.findByClassroomAndUser(classroom.id, viewer.userId, [
          role,
        ])
      )
    ),
    ClassmojiService.classroom.getTimeZone(classroom.id),
  ]);
  // Ask Moji's role ceiling (null for every other client): keep only the
  // roles at or below the view the chat was opened in, so a TA who is also
  // enrolled resolves as STUDENT on `/student/`. It narrows the roles found and
  // is never folded into `allowedRoles`, where an empty list means "any
  // member". It refuses when it removes every role the gate admitted, before
  // the lookups of the caller's other roles below, which would read as
  // "insufficient role" instead.
  //
  // Tool role resolution only. Locked-section reveal (`sectionViewer`) and the
  // in-handler `holdsRole` sub-gates still read the caller's real memberships.
  // A refusal below is marked with the classroom it happened in and the role
  // the refusing check read, so the registry can record it
  // (mcp/refusalAudit.ts); the error is rethrown as is.
  const held = found.filter((m): m is Membership => Boolean(m));
  let effective: Membership;
  let memberships: Membership[];
  // A role_ceiling refusal: the highest role held that the gate admits.
  let refusedAs: Role | null = held[0]?.role ?? null;
  try {
    memberships = applyRoleCeiling(held, viewer.roleCeiling);
    if (memberships.length === 0 && rolesFilter) {
      // The caller holds none of the roles the gate admits. Their other roles,
      // one lookup each in privilege order, tell "not a member" from
      // "insufficient role" for the error message, and give the role a
      // wrong-role refusal is recorded under.
      const others = ROLE_PRIORITY.filter(role => !candidateRoles.includes(role)).filter(
        confinedTo([])
      );
      memberships = (
        await Promise.all(
          others.map(role =>
            ClassmojiService.classroomMembership.findByClassroomAndUser(
              classroom.id,
              viewer.userId,
              [role]
            )
          )
        )
      ).filter((m): m is Membership => Boolean(m));
      refusedAs = memberships[0]?.role ?? null;
    }

    // Pure decisions: role gate (memberships arrive highest-privilege first, so
    // the pick is deterministic), then entry gate, which reads the role picked.
    effective = requireRole(memberships, allowedRoles);
    refusedAs = effective.role;
    assertEntryAllowed({ status: classroom.status, role: effective.role });
  } catch (error) {
    markRefusedClassroom(error, classroom.id, refusedAs);
    throw error;
  }

  return {
    classroomId: classroom.id,
    classroom: ClassmojiService.classroom.getClassroomForUI(classroom),
    status: classroom.status,
    timezone,
    effectiveTimezone: resolveEffectiveTimeZone(timezone, viewer.timezoneHint),
    membership: effective,
    role: effective.role,
    roles: memberships.map(m => m.role),
  };
}
