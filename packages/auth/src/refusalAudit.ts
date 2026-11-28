/**
 * ACCESS_DENIED rows for refusals a classroom gate's caller makes after the
 * gate let them in: the classroom is read-only (LOCKED) for their role, the
 * classroom's plan does not include what they asked for, the record is
 * someone else's, the caller's role does not allow this one act. The gates
 * themselves (`assertClassroomAccess`, `assertSlideAccess`, ./server.ts)
 * record their own refusals; these are the ones that come after.
 *
 * Every row has the same shape, so a repeated refusal is the identical row the
 * audit service counts on the first (`count`) within its window: the
 * caller's role in the classroom, resource CLASSROOM on the classroom itself
 * (unless the caller names the record), and `data: { tool, reason }` (plus
 * `impersonated_by` under View as). `reason` is a code from REFUSAL_REASONS:
 * never the message, never anything from the request.
 *
 * The refusal stands whatever happens to the row: every function here catches
 * and reports its own failures, and none of them decides anything. The gate
 * line it sits next to is unchanged:
 *
 *   await recordMutationRefusal(request, { classroom, role: membership?.role }, 'web:x');
 *   assertClassroomMutationAllowed({ status: classroom.status, role: membership!.role });
 *
 * A forgotten `await` costs the row, never the gate.
 */

import * as auditService from '@classmoji/services/audit';
import type { AuditResourceType } from '@classmoji/services/audit-resource-types';
import { reportError } from '@classmoji/utils/error-report';
import { canMutateClassroom, type ClassroomStatusInput } from './predicates.ts';
import { requestImpersonator } from './requestImpersonator.ts';

/** Why a member was refused: the same codes the MCP records (apps/mcp/src/mcp/errors.ts). */
export const WEB_REFUSAL_REASONS = [
  'role',
  'classroom_locked',
  'classroom_unpublished',
  'plan',
  'feature_off',
  'not_owner',
  'other_classroom',
  'self',
  'impersonating',
] as const;

export type WebRefusalReason = (typeof WEB_REFUSAL_REASONS)[number];

/** Who was refused, where: the gate's caller and classroom. */
export interface RefusedCaller {
  /** The caller, when the route holds it; otherwise read from the session. */
  userId?: string | null;
  classroom: { id: string };
  /** The role the gate resolved for the caller (`membership.role`). */
  role: string | null | undefined;
  /** The admin viewing as the caller, when the gate handed it back; otherwise read from the session. */
  impersonatedBy?: string | null;
}

export interface RefusalRow {
  /** The surface: `web:<route>` (or the pages / slides app's own name). */
  tool: string;
  reason: WebRefusalReason;
  /** Defaults to CLASSROOM, on the classroom. */
  resourceType?: AuditResourceType;
  /** The record refused, when the row names it (an id the server derived, never one the client sent). */
  resourceId?: string | null;
}

/** The caller's user id: the one given, else the session's (read only on a refusal). */
async function callerId(request: Request, given: string | null | undefined) {
  if (given) return given;
  const { getAuthSession } = await import('./server.ts');
  return (await getAuthSession(request))?.userId ?? null;
}

/**
 * Write the ACCESS_DENIED row of a refusal the caller is about to answer.
 * Never throws; writes nothing without a caller, a classroom or a role (a
 * refusal of someone with no role in the classroom is the gate's, recorded
 * there).
 */
export async function recordRefusal(
  request: Request,
  caller: RefusedCaller,
  row: RefusalRow
): Promise<void> {
  try {
    if (!caller.role || !caller.classroom?.id) return;
    const userId = await callerId(request, caller.userId);
    if (!userId) return;
    await auditService.record({
      user_id: userId,
      classroom_id: caller.classroom.id,
      role: caller.role,
      resource_type: row.resourceType ?? 'CLASSROOM',
      resource_id: row.resourceId ?? caller.classroom.id,
      action: 'ACCESS_DENIED',
      data: auditService.withImpersonator(
        { tool: row.tool, reason: row.reason },
        caller.impersonatedBy !== undefined
          ? caller.impersonatedBy
          : await requestImpersonator(request)
      ),
    });
  } catch (error: unknown) {
    console.error(`[audit] refusal row (${row.tool}) failed`, error);
    reportError(error, { surface: 'audit.refusal', tags: { tool: row.tool } });
  }
}

/**
 * Record a refusal of a signed-in caller who may hold no role in the
 * classroom (a gate of its own, such as the pages app's page access): a
 * member's ACCESS_DENIED row as `recordRefusal` writes it, else the day's one
 * non-member row (`recordNonMemberRefusal`, the shape every gate writes).
 * Writes nothing without a signed-in caller. Never throws.
 */
export async function recordMemberOrNonMemberRefusal(
  request: Request,
  caller: RefusedCaller,
  row: RefusalRow
): Promise<void> {
  if (caller.role) return recordRefusal(request, caller, row);
  try {
    if (!caller.userId || !caller.classroom?.id) return;
    const impersonatedBy =
      caller.impersonatedBy !== undefined
        ? caller.impersonatedBy
        : await requestImpersonator(request);
    await auditService.recordNonMemberRefusal({
      userId: caller.userId,
      classroomId: caller.classroom.id,
      ...(impersonatedBy ? { impersonatedBy } : {}),
    });
  } catch (error: unknown) {
    console.error(`[audit] refusal row (${row.tool}) failed`, error);
    reportError(error, { surface: 'audit.refusal', tags: { tool: row.tool } });
  }
}

/**
 * Record the refusal `assertClassroomMutationAllowed` is about to make for
 * this caller, when it will make one (the same predicate, `canMutateClassroom`):
 * `classroom_locked` (or `classroom_unpublished`). Writes nothing when the
 * caller may mutate. Call it on the line before the gate.
 */
export async function recordMutationRefusal(
  request: Request,
  caller: RefusedCaller & { classroom: { id: string; status?: string | null } },
  tool: string
): Promise<void> {
  const status = caller.classroom?.status as ClassroomStatusInput['status'] | undefined;
  const role = caller.role as ClassroomStatusInput['role'] | undefined;
  if (!status || !role || canMutateClassroom({ status, role })) return;
  await recordRefusal(request, caller, {
    tool,
    reason: status === 'LOCKED' ? 'classroom_locked' : 'classroom_unpublished',
  });
}

/**
 * Run a check that refuses with a thrown 403 Response (`assertProTier`, say),
 * and record that refusal as `reason` before it goes on. The check's answer,
 * thrown or returned, is passed on unchanged; anything else it throws is
 * passed on without a row.
 */
export async function refusalRecorded<T>(
  request: Request,
  caller: RefusedCaller,
  row: RefusalRow,
  check: () => T | Promise<T>
): Promise<T> {
  try {
    return await check();
  } catch (thrown: unknown) {
    if (thrown instanceof Response && thrown.status === 403) {
      await recordRefusal(request, caller, row);
    }
    throw thrown;
  }
}

/**
 * A refusal a route RETURNS rather than throws (`formMutationBlocked`, a
 * pages-app mutation check): records it when `refused` is one (a 403
 * Response), and hands it back unchanged.
 */
export async function recordReturnedRefusal<T>(
  request: Request,
  caller: RefusedCaller,
  row: RefusalRow,
  refused: T
): Promise<T> {
  if (refused instanceof Response && refused.status === 403) {
    await recordRefusal(request, caller, row);
  }
  return refused;
}
