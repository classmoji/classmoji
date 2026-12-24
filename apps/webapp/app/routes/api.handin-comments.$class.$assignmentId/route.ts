import { ClassmojiService } from '@classmoji/services';
import { HANDIN_COMMENTS_MAX_PER_THREAD, HANDIN_COMMENT_MAX_CHARS } from '@classmoji/utils';
import { UploadTooLargeError, readLimitedBody } from '@classmoji/utils/upload-limit';
import { recordMutationRefusal, recordRefusal } from '@classmoji/auth/refusal-audit';
import { assertClassroomAccess, assertClassroomMutationAllowed } from '~/utils/helpers';
import { auditActor } from '~/utils/auditActor.server';
import { canMutate } from '~/utils/mutationRefusal.server';
import { recordView } from '~/utils/viewAudit.server';
import type { Route } from './+types/route';

/**
 * The comment thread of a file upload assignment (SUBMISSION): the private
 * conversation between one student and the classroom's teaching team about
 * that student's work on it. Rules: `ClassmojiService.assignmentSubmissionComment`.
 *
 *   GET  ?student=<id>                         → { ok, thread }
 *   POST { intent: 'add', body, studentId? }   → { ok, comment }
 *   POST { intent: 'delete', commentId }       → { ok }
 *
 * Who: the four classroom roles. A student addresses their own thread only
 * (their team's on a team assignment): the student is the session user, and
 * a student id in the request is not read. The teaching team names the
 * student (on a team assignment, the team), and the service answers a
 * student who is not in this classroom as a missing thread (404). A staff read
 * of a student's thread writes a VIEW row; a person reading their own writes
 * none. Writes are refused in a classroom that is read-only for the caller,
 * while viewing as someone, and for a member whose invite is not accepted.
 */

const TEACHING_TEAM = new Set(['OWNER', 'TEACHER', 'ASSISTANT']);
const ROLES = ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'] as const;
const TOOL = 'web:handins.comment';

/** The most a request body may send: a comment at its cap in 4-byte characters, and the other fields. */
const REQUEST_MAX_BYTES = HANDIN_COMMENT_MAX_CHARS * 4 + 4 * 1024;

const VIEW_AS_MESSAGE = 'Commenting is not available while viewing as someone.';

const REFUSALS: Record<string, { status: number; error: string }> = {
  not_found: { status: 404, error: 'This comment thread was not found.' },
  pending: { status: 403, error: 'Accept your class invitation to comment.' },
  empty: { status: 400, error: 'Write a comment first.' },
  too_long: {
    status: 400,
    error: `A comment can be at most ${HANDIN_COMMENT_MAX_CHARS.toLocaleString('en-US')} characters.`,
  },
  thread_full: {
    status: 409,
    error: `This thread has reached its limit of ${HANDIN_COMMENTS_MAX_PER_THREAD} comments.`,
  },
  not_allowed: { status: 403, error: 'You can only delete your own comments.' },
};

const refuse = (reason: string) => {
  const { status, error } = REFUSALS[reason] ?? { status: 400, error: 'Could not save.' };
  return Response.json({ ok: false, error }, { status });
};

/** Whose thread: the student or team staff named (their own with none named), the session user for a student. */
const threadStudent = (role: string | undefined, userId: string, named: unknown): string =>
  TEACHING_TEAM.has(role ?? '') && typeof named === 'string' && named !== '' ? named : userId;

export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const gate = await assertClassroomAccess({
    request,
    classroomSlug: params.class!,
    allowedRoles: [...ROLES],
    resourceType: 'ASSIGNMENT_SUBMISSION',
    attemptedAction: 'view_handin_comments',
  });
  const { userId, classroom, membership } = gate;
  const thread = await ClassmojiService.assignmentSubmissionComment.listThread({
    classroomId: classroom.id,
    assignmentId: params.assignmentId!,
    ownerId: threadStudent(
      membership?.role,
      userId,
      new URL(request.url).searchParams.get('student')
    ),
    viewerId: userId,
    viewerRole: membership?.role,
  });
  if (!thread) return refuse('not_found');

  // A staff read, or an admin reading as this student (View as).
  if (!thread.isOwn || gate.impersonatedBy) {
    await recordView(request, gate, {
      resourceType: 'ASSIGNMENT_SUBMISSION',
      tool: 'web:handins.comments',
      data: {
        assignment_id: thread.assignmentId,
        ...(thread.teamId ? { team_id: thread.teamId } : { student_id: thread.studentId }),
        count: thread.comments.length,
      },
    });
  }

  // What the service allows, and what this request's own state does not.
  const writable = canMutate(classroom, membership?.role) && !gate.impersonatedBy;
  return Response.json(
    {
      ok: true,
      thread: {
        studentId: thread.studentId,
        teamId: thread.teamId,
        canWrite: thread.canWrite && writable,
        comments: thread.comments.map(c => ({ ...c, canDelete: c.canDelete && writable })),
      },
    },
    { headers: { 'Cache-Control': 'private, no-store' } }
  );
};

export const action = async ({ params, request }: Route.ActionArgs) => {
  if (request.method !== 'POST') {
    return Response.json({ ok: false, error: 'Method not allowed' }, { status: 405 });
  }
  const gate = await assertClassroomAccess({
    request,
    classroomSlug: params.class!,
    allowedRoles: [...ROLES],
    resourceType: 'ASSIGNMENT_SUBMISSION',
    attemptedAction: 'handin_comment',
  });
  const { userId, classroom, membership } = gate;
  const caller = {
    userId,
    classroom,
    role: membership?.role,
    impersonatedBy: gate.impersonatedBy ?? null,
  };
  await recordMutationRefusal(request, caller, TOOL);
  assertClassroomMutationAllowed({
    status: classroom.status,
    role: membership!.role,
  });
  if (gate.impersonatedBy) {
    await recordRefusal(request, caller, { tool: TOOL, reason: 'impersonating' });
    return Response.json({ ok: false, error: VIEW_AS_MESSAGE }, { status: 403 });
  }

  let input: { intent?: unknown; body?: unknown; studentId?: unknown; commentId?: unknown };
  try {
    if (!request.body) throw new Error('no body');
    const bytes = await readLimitedBody(request.body, REQUEST_MAX_BYTES);
    input = JSON.parse(new TextDecoder().decode(bytes)) as typeof input;
    if (typeof input !== 'object' || input === null) throw new Error('not an object');
  } catch (error: unknown) {
    if (error instanceof UploadTooLargeError) return refuse('too_long');
    return Response.json({ ok: false, error: 'Invalid request.' }, { status: 400 });
  }
  const intent = input.intent;

  if (intent === 'add') {
    const result = await ClassmojiService.assignmentSubmissionComment.addComment({
      classroomId: classroom.id,
      assignmentId: params.assignmentId!,
      ownerId: threadStudent(membership?.role, userId, input.studentId),
      authorId: userId,
      viewerRole: membership?.role,
      body: input.body,
      actor: await auditActor(request, gate, TOOL),
    });
    if (!result.ok) return refuse(result.reason);
    return Response.json({ ok: true, comment: result.comment });
  }

  if (intent === 'delete') {
    const result = await ClassmojiService.assignmentSubmissionComment.deleteComment({
      classroomId: classroom.id,
      assignmentId: params.assignmentId!,
      commentId: typeof input.commentId === 'string' ? input.commentId : '',
      callerId: userId,
      viewerRole: membership?.role,
      actor: await auditActor(request, gate, 'web:handins.comment_delete'),
    });
    if (!result.ok) return refuse(result.reason);
    return Response.json({ ok: true });
  }

  return Response.json({ ok: false, error: 'Unknown action.' }, { status: 400 });
};
