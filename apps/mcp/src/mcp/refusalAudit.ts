/**
 * The audit row of a refused call: the registry's error path (mcp/registry.ts)
 * hands every failed tool call and resource read here, and a refusal of a
 * signed-in caller in a classroom is recorded, as the web gates record theirs
 * (packages/auth/src/server.ts):
 *
 * - a caller who holds a role in the classroom: one ACCESS_DENIED row with
 *   their role (the one the call was enforced as: after the Ask Moji role
 *   ceiling), resource CLASSROOM on the classroom itself, and data
 *   `{ via: 'mcp', tool, reason, client_id }` (plus `impersonated_by` under
 *   View as). `reason` is a code from REFUSAL_REASONS, never the message and
 *   never anything from the call, so a repeated refusal is an identical row
 *   the audit service counts on the first (`count`) within its window;
 * - a caller who holds no role there: `recordNonMemberRefusal`, the one
 *   fixed-shape row per person, classroom and UTC day the web gates write.
 *
 * Which errors are refusals: a ToolError that carries a `refusal` (a
 * `forbidden` one, or the not_found of a row in another classroom:
 * `foreignNotFound`, tools/shared.ts), or a `forbidden` one whose `code` names
 * one (REFUSAL_BY_CODE). Everything else writes nothing:
 * an unknown classroom, input validation, not found, a rate limit, an upstream
 * failure, a refusal before any classroom is resolved (the token's scope, a
 * tool hidden from the client), and a surface that is not classroom-bound.
 *
 * The answer to the caller never depends on this: the write is the audit
 * service's `record` (a failed write leaves an `audit_miss` line), and
 * anything this module throws is caught and reported here.
 */

import { ClassmojiService } from '@classmoji/services';
import { reportError } from '@classmoji/utils/error-report';
import type { Role } from '@classmoji/database/client';
import type { Viewer } from '../auth/viewer.ts';
import type { ClassroomContext } from '../authz/classroomContext.ts';
import { withinRoleCeiling } from '../authz/pure.ts';
import { rowData } from './audit.ts';
import { ToolError, type RefusalReason } from './errors.ts';

/** The caller holds no role in the classroom: recorded with `recordNonMemberRefusal`. */
const NOT_A_MEMBER = 'not_member';

/**
 * The refusal a `forbidden` ToolError's code stands for, when the throw site
 * set no `refusal` of its own. A code not listed here writes nothing.
 */
export const REFUSAL_BY_CODE: Readonly<Record<string, RefusalReason | typeof NOT_A_MEMBER>> = {
  NOT_A_MEMBER,
  INSUFFICIENT_ROLE: 'role',
  CLASSROOM_LOCKED: 'classroom_locked',
  CLASSROOM_UNPUBLISHED: 'classroom_unpublished',
  PRO_REQUIRED: 'plan',
  IMPERSONATED: 'impersonating',
  // page comments (pageComments.service)
  NOT_AUTHOR: 'not_owner',
  NOT_TEACHING_TEAM: 'role',
  // quiz grade adjustment (quizGradeAdjust.service): its forbidden refusals
  // are told apart only by their sentences.
  QUIZ_GRADE_FORBIDDEN: 'not_allowed',
};

/**
 * The classroom a refusal raised while resolving the classroom happened in
 * (`resolveClassroomContext` refuses before the call has a ClassroomContext).
 * Keyed by the error object, so the error the caller is sent is unchanged.
 */
const refusedIn = new WeakMap<object, string>();

/** Note the classroom `error` refuses the caller in (before a context exists). */
export function markRefusedClassroom(error: unknown, classroomId: string): void {
  if (error instanceof ToolError && error.kind === 'forbidden') refusedIn.set(error, classroomId);
}

/** The refusal `error` is, or null when it is not one this module records. */
export function refusalOf(error: unknown): RefusalReason | typeof NOT_A_MEMBER | null {
  if (!(error instanceof ToolError)) return null;
  // Set by the throw site: a refusal of any kind (`other_classroom` is a
  // not_found, so a row of another classroom answers like a missing one).
  if (error.refusal) return error.refusal;
  if (error.kind !== 'forbidden') return null;
  return (error.code && REFUSAL_BY_CODE[error.code]) || null;
}

/** Privilege order, highest first. */
const ROLE_PRIORITY: readonly Role[] = ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'];

/**
 * The role a caller refused while their classroom was being resolved is
 * recorded under: their highest role at or below the viewer's role ceiling,
 * else (the ceiling admits none of them) their highest role; null when they
 * hold none. Read only on this path, one lookup per role (the membership
 * service's lookup is an unordered findFirst over the roles it is given).
 */
async function enforcedRole(classroomId: string, viewer: Viewer): Promise<Role | null> {
  const held = await Promise.all(
    ROLE_PRIORITY.map(async role =>
      (await ClassmojiService.classroomMembership.findByClassroomAndUser(
        classroomId,
        viewer.userId,
        [role]
      ))
        ? role
        : null
    )
  );
  const roles = held.filter((role): role is Role => role !== null);
  return roles.find(role => withinRoleCeiling(role, viewer.roleCeiling)) ?? roles[0] ?? null;
}

/**
 * Record the refusal `error` is, for the call of `surface` (the tool or
 * resource name) by `viewer`. `classroom`: the call's resolved context, when
 * the refusal came after it. Never throws.
 */
export async function recordRefusal(
  error: unknown,
  { surface, viewer, classroom }: { surface: string; viewer: Viewer; classroom?: ClassroomContext }
): Promise<void> {
  try {
    const reason = refusalOf(error);
    if (!reason) return;
    const classroomId = classroom?.classroomId ?? refusedIn.get(error as object);
    if (!classroomId) return;
    const role =
      reason === NOT_A_MEMBER
        ? null
        : (classroom?.role ?? (await enforcedRole(classroomId, viewer)));
    if (!role) {
      await ClassmojiService.audit.recordNonMemberRefusal({
        userId: viewer.userId,
        classroomId,
        ...(viewer.impersonatedBy ? { impersonatedBy: viewer.impersonatedBy } : {}),
      });
      return;
    }
    await ClassmojiService.audit.record({
      user_id: viewer.userId,
      classroom_id: classroomId,
      role,
      resource_type: 'CLASSROOM',
      resource_id: classroomId,
      action: 'ACCESS_DENIED',
      data: rowData(viewer, { tool: surface, reason }),
    });
  } catch (failure) {
    console.warn(`[mcp] refusal audit (${surface}) failed:`, failure);
    reportError(failure, { surface: 'mcp.refusal_audit', tags: { tool: surface } });
  }
}
