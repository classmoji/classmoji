/**
 * Who may pick items for an LMS deep linking request: the bound class's
 * accepted OWNER or TEACHER (`canEditPages`, the page edit rule: placing a
 * class's pages, decks and assignments in the LMS course is course authoring,
 * which an ASSISTANT does not do), with a full session of their own (not View
 * as), in a class that is not archived or an example (as owner LTI setup
 * requires) and that their role may change (the mutation rule: a LOCKED or
 * UNPUBLISHED class is read-only for a TEACHER), and whose account has a
 * confirmed address and a name (`needsRegistration`). The picker screen, the tab's
 * response and the frame's finish all read it.
 */

import getPrisma from '@classmoji/database';
import { getAuthSession } from '@classmoji/auth/server';
import { canEditPages, findClassroomRole } from '@classmoji/auth/classroom-role';
import { canMutateClassroom } from '@classmoji/auth/predicates';
import { sessionImpersonator } from '@classmoji/auth/request-impersonator';
import {
  recordMemberOrNonMemberRefusal,
  type WebRefusalReason,
} from '@classmoji/auth/refusal-audit';
import { needsRegistration } from '@classmoji/utils';
import { DEEP_LINK_TOOL } from './respond.server';

export type DeepLinkRefusal =
  | 'signed_out'
  | 'impersonating'
  | 'role'
  | 'archived'
  | 'example'
  | 'locked'
  | 'unpublished'
  | 'unconfirmed';

export type DeepLinkGate =
  | { ok: true; userId: string; role: 'OWNER' | 'TEACHER' }
  | { ok: false; reason: 'signed_out'; confined: boolean }
  | { ok: false; reason: Exclude<DeepLinkRefusal, 'signed_out'> };

/**
 * What each refusal is recorded as (ACCESS_DENIED `reason`). An account with
 * registration left to do is sent to finish it, which is no refusal.
 */
const RECORDED: Record<Exclude<DeepLinkRefusal, 'signed_out' | 'unconfirmed'>, WebRefusalReason> = {
  impersonating: 'impersonating',
  role: 'role',
  archived: 'class_not_open',
  example: 'class_not_open',
  locked: 'classroom_locked',
  unpublished: 'classroom_unpublished',
};

/** What the person is told for each refusal. */
export const DEEP_LINK_REFUSAL_TEXT: Record<DeepLinkRefusal, string> = {
  signed_out: 'Sign in to Classmoji, then add the items again from your LMS.',
  impersonating:
    "You're viewing as someone else. Stop viewing as them to add this class's items to your LMS.",
  role: "Only the class's owners and teachers can add its items to your LMS.",
  archived: "This class is archived, so its items can't be added to your LMS.",
  example: "This is an example class, so its items can't be added to your LMS.",
  locked: 'This class is locked. Only its owners can add its items to your LMS.',
  unpublished: "This class isn't published yet. Only its owners can add its items to your LMS.",
  unconfirmed: 'Finish setting up your Classmoji account, then add the items again from your LMS.',
};

/**
 * Whether `userId` (or the request's own full session) may pick for
 * `classroomId`. A confined launch session reads as signed out, marked
 * `confined` (the picker's "Sign in" then signs it out first). A refusal of a
 * signed-in person is recorded (ACCESS_DENIED, or the day's non-member row).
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
    const current = await getAuthSession(request, { allowConfined: true });
    if (!current || current.confined) {
      return { ok: false, reason: 'signed_out', confined: Boolean(current?.confined) };
    }
    userId = current.userId;
    impersonatedBy = sessionImpersonator(current);
  }
  const role = await findClassroomRole({
    userId,
    classroomId,
    acceptedOnly: true,
  });
  const refuse = async (reason: keyof typeof RECORDED) => {
    await recordMemberOrNonMemberRefusal(
      request,
      { userId, classroom: { id: classroomId }, role, impersonatedBy },
      { tool: DEEP_LINK_TOOL, reason: RECORDED[reason] }
    );
    return { ok: false as const, reason };
  };
  if (impersonatedBy) return refuse('impersonating');
  if (!role || !canEditPages(role)) return refuse('role');
  const classroom = await getPrisma().classroom.findUnique({
    where: { id: classroomId },
    select: { status: true, is_archived: true, is_example: true },
  });
  if (!classroom || classroom.is_archived) return refuse('archived');
  if (classroom.is_example) return refuse('example');
  if (!canMutateClassroom({ status: classroom.status, role })) {
    return refuse(classroom.status === 'LOCKED' ? 'locked' : 'unpublished');
  }
  const user = await getPrisma().user.findUnique({
    where: { id: userId },
    select: { email: true, emailVerified: true, name: true },
  });
  if (!user || needsRegistration(user)) return { ok: false, reason: 'unconfirmed' };
  return { ok: true, userId, role: role as 'OWNER' | 'TEACHER' };
}
