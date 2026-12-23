/**
 * Hand-in comments: the private thread between one student and the
 * classroom's teaching team about that student's work on a SUBMISSION
 * assignment (`assignment_submission_comments`). A thread is the (assignment,
 * student) pair, not the hand-in row, so a student can ask before handing in.
 *
 * The one rule source for every surface (the web today):
 *
 *   - Who reads and writes a thread: its student (their own thread only, on
 *     an assignment open to students), and the classroom's teaching team
 *     (OWNER, TEACHER, ASSISTANT) for a student who holds a STUDENT membership
 *     there. Anyone else, another classroom's assignment or a student of
 *     another classroom answers `not_found`, as a missing thread does.
 *   - Writing needs an accepted membership (`pending` otherwise).
 *   - A comment shows to both sides at once: it is not held back until the
 *     grades are released, and carries no grade.
 *   - The body is plain text, `normalizeHandInComment`, 1 to
 *     `HANDIN_COMMENT_MAX_CHARS`; a thread holds at most
 *     `HANDIN_COMMENTS_MAX_PER_THREAD`.
 *   - Deleting: the author deletes their own; an accepted OWNER or TEACHER
 *     deletes anyone's in their classroom.
 *
 * The roles are read from the database here (the caller passes the session
 * user, never a role), and every read and write is scoped to the classroom.
 * The caller's gate still decides View as, a read-only classroom and the VIEW
 * row of a staff read. Each change is recorded for the `actor` its caller
 * passes (ASSIGNMENT_SUBMISSION, the comment's id): ids and the body's length,
 * never the text.
 */

import getPrisma from '@classmoji/database';
import type { Prisma } from '@classmoji/database/client';
import {
  HANDIN_COMMENTS_MAX_PER_THREAD,
  HANDIN_COMMENT_MAX_CHARS,
  normalizeHandInComment,
  openToStudents,
} from '@classmoji/utils';
import {
  NO_SERVICE_AUDIT,
  recordForActor,
  type AuditActor,
  type ServiceAudit,
} from './audit.service.ts';

const isId = (value: unknown): value is string => typeof value === 'string' && value !== '';

const TEACHING_TEAM: ReadonlySet<string> = new Set(['OWNER', 'TEACHER', 'ASSISTANT']);
const MODERATORS: ReadonlySet<string> = new Set(['OWNER', 'TEACHER']);

/** What the viewer's memberships in the classroom allow on one thread. */
interface ThreadAccess {
  /** The viewer reads it as teaching team (not as its student). */
  asStaff: boolean;
  /** An accepted membership on the side they read it from. */
  canWrite: boolean;
  /** An accepted OWNER or TEACHER: may delete anyone's comment. */
  canModerate: boolean;
}

/**
 * What `viewerId` may do on the thread of `studentId` on a hand-in assignment
 * of `classroomId`, or null when the thread is not theirs to see (or there is
 * no such assignment or student in this classroom).
 */
const threadAccess = async ({
  classroomId,
  assignmentId,
  studentId,
  viewerId,
  now,
}: {
  classroomId: string;
  assignmentId: string;
  studentId: string;
  viewerId: string;
  now: Date;
}): Promise<ThreadAccess | null> => {
  if (!isId(classroomId) || !isId(assignmentId) || !isId(studentId) || !isId(viewerId)) {
    return null;
  }
  const prisma = getPrisma();
  const [assignment, memberships] = await Promise.all([
    prisma.assignment.findFirst({
      where: { id: assignmentId, type: 'SUBMISSION', module: { classroom_id: classroomId } },
      select: { id: true, type: true, is_published: true, release_at: true },
    }),
    prisma.classroomMembership.findMany({
      where: { classroom_id: classroomId, user_id: { in: [...new Set([viewerId, studentId])] } },
      select: { user_id: true, role: true, has_accepted_invite: true },
    }),
  ]);
  if (!assignment) return null;
  // The thread's student is a student of this classroom.
  if (!memberships.some(m => m.user_id === studentId && m.role === 'STUDENT')) return null;

  const own = memberships.filter(m => m.user_id === viewerId);
  const staff = own.filter(m => TEACHING_TEAM.has(m.role));
  if (staff.length > 0) {
    return {
      asStaff: true,
      canWrite: staff.some(m => m.has_accepted_invite),
      canModerate: staff.some(m => m.has_accepted_invite && MODERATORS.has(m.role)),
    };
  }
  // A student: their own thread only, once the assignment is open to them.
  if (viewerId !== studentId) return null;
  if (!openToStudents(assignment, now, { quizzesVisible: false })) return null;
  return {
    asStaff: false,
    canWrite: own.some(m => m.role === 'STUDENT' && m.has_accepted_invite),
    canModerate: false,
  };
};

const COMMENT_SELECT = {
  id: true,
  student_id: true,
  author_id: true,
  body: true,
  created_at: true,
  author: { select: { id: true, name: true, image: true } },
} satisfies Prisma.AssignmentSubmissionCommentSelect;

export interface HandInComment {
  id: string;
  body: string;
  createdAt: Date;
  author: { id: string; name: string | null; image: string | null };
  /** Written by the teaching team (anyone but the thread's student). */
  fromStaff: boolean;
  /** The viewer wrote it, or is an accepted OWNER or TEACHER of the classroom. */
  canDelete: boolean;
}

const toComment = (
  row: Prisma.AssignmentSubmissionCommentGetPayload<{ select: typeof COMMENT_SELECT }>,
  viewerId: string,
  access: ThreadAccess
): HandInComment => ({
  id: row.id,
  body: row.body,
  createdAt: row.created_at,
  author: {
    id: row.author.id,
    name: row.author.name ?? null,
    image: row.author.image ?? null,
  },
  fromStaff: row.author_id !== row.student_id,
  canDelete: row.author_id === viewerId || access.canModerate,
});

export interface HandInCommentThread {
  assignmentId: string;
  studentId: string;
  /** The viewer is the thread's student (their own data: not a staff read). */
  isOwn: boolean;
  /** The viewer holds an accepted membership on the side they read it from. */
  canWrite: boolean;
  /** Oldest first. */
  comments: HandInComment[];
}

/**
 * The thread of `studentId` on a hand-in assignment of `classroomId`, as
 * `viewerId` may read it, or null (the same answer for a missing assignment,
 * another classroom's, a student not in the class and a thread that is not
 * the viewer's to see).
 */
export const listThread = async ({
  classroomId,
  assignmentId,
  studentId,
  viewerId,
  now = new Date(),
}: {
  classroomId: string;
  assignmentId: string;
  /** Whose thread: the session user for a student, the one staff named. */
  studentId: string;
  /** The session user. */
  viewerId: string;
  now?: Date;
}): Promise<HandInCommentThread | null> => {
  const access = await threadAccess({ classroomId, assignmentId, studentId, viewerId, now });
  if (!access) return null;
  const rows = await getPrisma().assignmentSubmissionComment.findMany({
    where: { classroom_id: classroomId, assignment_id: assignmentId, student_id: studentId },
    select: COMMENT_SELECT,
    orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
    take: HANDIN_COMMENTS_MAX_PER_THREAD,
  });
  return {
    assignmentId,
    studentId,
    isOwn: studentId === viewerId,
    canWrite: access.canWrite,
    comments: rows.map(row => toComment(row, viewerId, access)),
  };
};

/**
 * Why a comment was not added or deleted:
 *   - `not_found`: no such thread (or comment) for this caller in this
 *     classroom;
 *   - `pending`: the caller's membership is not accepted yet;
 *   - `empty` / `too_long`: the body, after `normalizeHandInComment`;
 *   - `thread_full`: the thread holds `HANDIN_COMMENTS_MAX_PER_THREAD`;
 *   - `not_allowed`: someone else's comment, and the caller is not an
 *     accepted OWNER or TEACHER.
 */
export type HandInCommentRefusal =
  | 'not_found'
  | 'pending'
  | 'empty'
  | 'too_long'
  | 'thread_full'
  | 'not_allowed';

export type AddHandInCommentOutcome =
  | { ok: true; comment: HandInComment; audit: ServiceAudit }
  | { ok: false; reason: HandInCommentRefusal; audit: ServiceAudit };

export type DeleteHandInCommentOutcome =
  | { ok: true; audit: ServiceAudit }
  | { ok: false; reason: HandInCommentRefusal; audit: ServiceAudit };

const refused = (reason: HandInCommentRefusal) => ({
  ok: false as const,
  reason,
  audit: NO_SERVICE_AUDIT,
});

/**
 * Add `authorId`'s comment to the thread of `studentId` on a hand-in
 * assignment of `classroomId`. Recorded for `actor` (ASSIGNMENT_SUBMISSION,
 * CREATE, the comment's id): the assignment, the thread's student and the
 * body's length, never the text.
 */
export const addComment = async ({
  classroomId,
  assignmentId,
  studentId,
  authorId,
  body,
  actor,
  now = new Date(),
}: {
  classroomId: string;
  assignmentId: string;
  /** Whose thread: the session user for a student, the one staff named. */
  studentId: string;
  /** The session user: never an id the client sent. */
  authorId: string;
  body: unknown;
  actor: AuditActor | null;
  now?: Date;
}): Promise<AddHandInCommentOutcome> => {
  const access = await threadAccess({
    classroomId,
    assignmentId,
    studentId,
    viewerId: authorId,
    now,
  });
  if (!access) return refused('not_found');
  if (!access.canWrite) return refused('pending');
  const text = normalizeHandInComment(typeof body === 'string' ? body : '');
  if (text === '') return refused('empty');
  if (text.length > HANDIN_COMMENT_MAX_CHARS) return refused('too_long');

  const row = await getPrisma().$transaction(async tx => {
    // One writer per thread at a time, so the cap holds.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`handin-comments:${assignmentId}:${studentId}`}, 0))`;
    const held = await tx.assignmentSubmissionComment.count({
      where: { classroom_id: classroomId, assignment_id: assignmentId, student_id: studentId },
    });
    if (held >= HANDIN_COMMENTS_MAX_PER_THREAD) return null;
    return tx.assignmentSubmissionComment.create({
      data: {
        classroom_id: classroomId,
        assignment_id: assignmentId,
        student_id: studentId,
        author_id: authorId,
        body: text,
        created_at: now,
      },
      select: COMMENT_SELECT,
    });
  });
  if (!row) return refused('thread_full');

  const audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'ASSIGNMENT_SUBMISSION',
    resourceId: row.id,
    action: 'CREATE',
    data: {
      event: 'comment_added',
      assignment_id: assignmentId,
      student_id: studentId,
      body_length: text.length,
    },
  });
  return { ok: true, comment: toComment(row, authorId, access), audit };
};

/**
 * Delete one comment of a hand-in assignment of `classroomId`: the caller's
 * own, or anyone's for an accepted OWNER or TEACHER. A comment of a thread
 * the caller may not see answers `not_found`. Recorded for `actor`
 * (ASSIGNMENT_SUBMISSION, DELETE, the comment's id) when a row was deleted:
 * the assignment, the thread's student, the author, the body's length and
 * whether it was someone else's (`moderated`).
 */
export const deleteComment = async ({
  classroomId,
  assignmentId,
  commentId,
  callerId,
  actor,
  now = new Date(),
}: {
  classroomId: string;
  /** The route's assignment: a comment of another one answers `not_found`. */
  assignmentId: string;
  commentId: string;
  /** The session user. */
  callerId: string;
  actor: AuditActor | null;
  now?: Date;
}): Promise<DeleteHandInCommentOutcome> => {
  if (!isId(classroomId) || !isId(assignmentId) || !isId(commentId) || !isId(callerId)) {
    return refused('not_found');
  }
  const prisma = getPrisma();
  const row = await prisma.assignmentSubmissionComment.findFirst({
    where: { id: commentId, classroom_id: classroomId, assignment_id: assignmentId },
    select: { id: true, student_id: true, author_id: true, body: true },
  });
  if (!row) return refused('not_found');
  const access = await threadAccess({
    classroomId,
    assignmentId,
    studentId: row.student_id,
    viewerId: callerId,
    now,
  });
  if (!access) return refused('not_found');
  if (row.author_id !== callerId && !access.canModerate) return refused('not_allowed');

  const { count } = await prisma.assignmentSubmissionComment.deleteMany({
    where: { id: row.id, classroom_id: classroomId },
  });
  // Deleted meanwhile (another tab): nothing changed, nothing recorded.
  if (count === 0) return refused('not_found');

  const audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'ASSIGNMENT_SUBMISSION',
    resourceId: row.id,
    action: 'DELETE',
    data: {
      event: 'comment_deleted',
      assignment_id: assignmentId,
      student_id: row.student_id,
      author_id: row.author_id,
      body_length: row.body.length,
      moderated: row.author_id !== callerId,
    },
  });
  return { ok: true, audit };
};
