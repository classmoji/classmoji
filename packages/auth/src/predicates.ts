/**
 * Pure classroom status-gate predicates — no I/O, no env, no side effects.
 *
 * This module holds the mutation rule for the status × role decision,
 * importable from any transport without dragging in the better-auth
 * instance that `./server.ts` constructs at module load. The entry rule is
 * `canEnterClassroom` (`@classmoji/utils/classroom-entry`), which every
 * caller imports from there. Consumers wrap these decisions in their own
 * error presentation:
 *   - webapp: `assertClassroomEntryAllowed` / `assertClassroomMutationAllowed`
 *     in `./server.ts` throw 403 `Response`s with typed JSON bodies
 *   - apps/mcp: `assertEntryAllowed` / `assertMutationAllowed` in
 *     `apps/mcp/src/authz/pure.ts` throw JSON-RPC `ToolError`s
 */

import type { ClassroomStatus, Role } from '@classmoji/database/client';

export type ClassroomStatusError = 'CLASSROOM_LOCKED' | 'CLASSROOM_UNPUBLISHED';

/** What a refused mutation or entry says, per typed code. */
export const CLASSROOM_STATUS_MESSAGES: Record<ClassroomStatusError, string> = {
  CLASSROOM_LOCKED: 'This class is in read-only mode. The owner has locked it.',
  CLASSROOM_UNPUBLISHED: 'This class has been unpublished by the owner.',
};

export interface ClassroomStatusInput {
  status: ClassroomStatus;
  role: Role;
}

/**
 * Mutation gate: owners may always mutate; non-owners only when ACTIVE
 * (both LOCKED and UNPUBLISHED block non-owner mutation).
 */
export function canMutateClassroom({ status, role }: ClassroomStatusInput): boolean {
  if (role === 'OWNER') return true;
  return status === 'ACTIVE';
}
