/**
 * The audit row of a refused call: the registry's error path (mcp/registry.ts)
 * hands every failed tool call and resource read here, and a refusal of a
 * signed-in caller in a classroom is recorded, as the web gates record theirs
 * (packages/auth/src/server.ts):
 *
 * - a caller who holds a role in the classroom: one ACCESS_DENIED row,
 *   resource CLASSROOM on the classroom itself, and data
 *   `{ via: 'mcp', tool, reason, client_id }` (plus `impersonated_by` under
 *   View as). `reason` is a code from REFUSAL_REASONS, never the message and
 *   never anything from the call, so a repeated refusal is an identical row
 *   the audit service counts on the first (`count`) within its window. Its
 *   `role` is the role the refusing check read:
 *     - a handler's refusal decided from a stricter rule than the registry's
 *       membership (the ACCEPTED role a lexicon tool acts as): the role the
 *       error names, `ToolError.refusalRole`;
 *     - otherwise, after the classroom is resolved (a handler's refusal, the
 *       mutation gate): the role the call runs as, `ClassroomContext.role`;
 *     - an entry refusal (UNPUBLISHED): that same role, the one the tool's
 *       role gate picked;
 *     - a wrong-role refusal: the caller's highest role in the classroom;
 *     - a `role_ceiling` refusal: the highest role held that the tool admits,
 *       the one the ceiling removed;
 * - a caller who holds no role there: `recordNonMemberRefusal`, the one
 *   fixed-shape row per person, classroom and UTC day the web gates write.
 *   Only a NOT_A_MEMBER refusal is taken as that without a look: any other
 *   refusal that carries no role (raised before the context, with none
 *   marked) reads the caller's roles first, so a member is never recorded on
 *   the non-member row; an unknown classroom then writes nothing.
 *
 * Which errors are refusals: a ToolError that carries a `refusal` (a
 * `forbidden` one, or the not_found of a row in another classroom:
 * `foreignNotFound`, tools/shared.ts), or a `forbidden` one whose `code` names
 * one (REFUSAL_BY_CODE). `NOT_A_MEMBER` is the caller's own non-membership
 * only while the classroom is being resolved; raised after it, it is about
 * someone else and writes nothing. Everything else writes nothing:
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
import { rowData } from './audit.ts';
import { ToolError, type RefusalReason } from './errors.ts';

/** The caller holds no role in the classroom: recorded with `recordNonMemberRefusal`. */
const NOT_A_MEMBER = 'not_member';

/** Highest first: a member refused with no role marked is recorded under their highest. */
const ROLE_PRIORITY: readonly Role[] = ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'];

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
 * Where a refusal raised while resolving the classroom happened, and the role
 * its check read (`resolveClassroomContext` refuses before the call has a
 * ClassroomContext; null when the caller holds no role there). Keyed by the
 * error object, so the error the caller is sent is unchanged.
 */
const refusedIn = new WeakMap<object, { classroomId: string; role: Role | null }>();

/**
 * Note the classroom `error` refuses the caller in, before a context exists,
 * and the role the refusing check read (see the header for which one).
 */
export function markRefusedClassroom(error: unknown, classroomId: string, role: Role | null): void {
  if (error instanceof ToolError && error.kind === 'forbidden') {
    refusedIn.set(error, { classroomId, role });
  }
}

/** The refusal `error` is, or null when it is not one this module records. */
export function refusalOf(error: unknown): RefusalReason | typeof NOT_A_MEMBER | null {
  if (!(error instanceof ToolError)) return null;
  // Set by the throw site: a refusal of any kind (`other_classroom` is a
  // not_found, so a row of another classroom answers like a missing one).
  if (error.refusal) return error.refusal;
  if (error.kind !== 'forbidden' || !error.code) return null;
  return Object.hasOwn(REFUSAL_BY_CODE, error.code) ? REFUSAL_BY_CODE[error.code] : null;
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
    // A NOT_A_MEMBER after the classroom resolved is about someone else (the
    // caller is a member: they got this far).
    if (reason === NOT_A_MEMBER && classroom) return;
    const marked = classroom ? null : refusedIn.get(error as object);
    const classroomId = classroom?.classroomId ?? marked?.classroomId;
    if (!classroomId) return;
    const named = error instanceof ToolError ? error.refusalRole : undefined;
    let role = reason === NOT_A_MEMBER ? null : (named ?? classroom?.role ?? marked?.role ?? null);
    if (!role && reason !== NOT_A_MEMBER) {
      // A refusal that marked no role is not the non-membership refusal, so
      // the caller may well be a member: their roles are read (here, on the
      // refusal path only), and a member's refusal is recorded with their
      // highest role. No classroom by that id: nothing to record it in.
      const held = await ClassmojiService.classroomMembership.rolesInClassroom(
        classroomId,
        viewer.userId
      );
      if (held === null) return;
      role = ROLE_PRIORITY.find(candidate => held.includes(candidate)) ?? null;
    }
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
