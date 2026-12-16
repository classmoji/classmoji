/**
 * Who may pick items for an LMS deep linking request: the bound class's
 * accepted OWNER or TEACHER (`canEditPages`, the page edit rule: placing a
 * class's pages and quizzes in the LMS course is course authoring, which an
 * ASSISTANT does not do), with a full session of their own (not View as), in
 * a class its status lets them enter (`canEnterClassroom`). The picker
 * screen, the tab's response and the frame's finish all read it.
 */

import getPrisma from '@classmoji/database';
import { getAuthSession } from '@classmoji/auth/server';
import { canEditPages, findClassroomRole } from '@classmoji/auth/classroom-role';
import { sessionImpersonator } from '@classmoji/auth/request-impersonator';
import { recordMemberOrNonMemberRefusal } from '@classmoji/auth/refusal-audit';
import { canEnterClassroom } from '@classmoji/utils/classroom-entry';

/** The audit tool of every deep linking row (the response, and refusals). */
export const DEEP_LINK_TOOL = 'web:lti.deep_link';

export type DeepLinkGate =
  | { ok: true; userId: string; role: 'OWNER' | 'TEACHER' }
  | { ok: false; reason: 'signed_out' | 'impersonating' | 'role' | 'class_not_open' };

/**
 * Whether `userId` (or the request's own full session) may pick for
 * `classroomId`. A refusal of a signed-in person is recorded (ACCESS_DENIED,
 * or the day's non-member row).
 */
export async function deepLinkGate(
  request: Request,
  classroomId: string,
  { userId: given }: { userId?: string } = {}
): Promise<DeepLinkGate> {
  let userId = given ?? null;
  let impersonatedBy: string | null = null;
  if (!userId) {
    // A full session only: a confined launch session reads as signed out.
    const session = await getAuthSession(request);
    if (!session) return { ok: false, reason: 'signed_out' };
    userId = session.userId;
    impersonatedBy = sessionImpersonator(session);
  }
  const role = await findClassroomRole({ userId, classroomId, acceptedOnly: true });
  const refuse = async (reason: 'impersonating' | 'role' | 'class_not_open') => {
    await recordMemberOrNonMemberRefusal(
      request,
      { userId, classroom: { id: classroomId }, role, impersonatedBy },
      { tool: DEEP_LINK_TOOL, reason }
    );
    return { ok: false as const, reason };
  };
  if (impersonatedBy) return refuse('impersonating');
  if (!canEditPages(role)) return refuse('role');
  const classroom = await getPrisma().classroom.findUnique({
    where: { id: classroomId },
    select: { status: true },
  });
  if (!classroom || !canEnterClassroom({ status: classroom.status, role })) {
    return refuse('class_not_open');
  }
  return { ok: true, userId, role: role as 'OWNER' | 'TEACHER' };
}
