/**
 * Hand-in comments: the private thread between one student and the
 * classroom's teaching team about that student's work on a SUBMISSION
 * assignment (`assignment_submission_comments`). A thread is the (assignment,
 * student) pair, not the hand-in row, so a student can ask before handing in.
 *
 * On a team assignment (`Assignment.team_tag_id`) the thread is the team's:
 * one thread per assignment and team, read and written by the team's current
 * members and the teaching team. A student no team of the set has gets none.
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
 *   - An author's name is what the classroom shows the reader
 *     (`learnerNamerFor`): the teaching team reads every name in full, a
 *     learner their classmates' as the class shows them.
 *   - The body is plain text, `normalizeHandInComment`, 1 to
 *     `HANDIN_COMMENT_MAX_CHARS`; a thread holds at most
 *     `HANDIN_COMMENTS_MAX_PER_THREAD`.
 *   - Deleting: the author deletes their own; an accepted OWNER or TEACHER
 *     deletes anyone's in their classroom.
 *
 * The roles are read from the database here, and every read and write is
 * scoped to the classroom. `viewerRole` is the role the caller's gate read: it
 * never adds one, and roles above it do not count, so a request held to a
 * lower role than the person's own (the MCP's role ceiling) acts as that role
 * here too.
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
import { loadHandInTeams } from './assignmentSubmission.service.ts';
import { learnerNamerFor, type LearnerNamer } from './learnerName.ts';
import * as notificationService from './notification.service.ts';

const isId = (value: unknown): value is string => typeof value === 'string' && value !== '';

const TEACHING_TEAM: ReadonlySet<string> = new Set(['OWNER', 'TEACHER', 'ASSISTANT']);
const MODERATORS: ReadonlySet<string> = new Set(['OWNER', 'TEACHER']);

/** Highest first. */
const ROLES = ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'];
/** Whether a role the viewer holds counts under the role their gate read. */
const countsUnder = (role: string, viewerRole: string | null | undefined): boolean =>
  viewerRole == null || ROLES.indexOf(role) >= ROLES.indexOf(viewerRole);

/** What the viewer's memberships in the classroom allow on one thread. */
interface ThreadAccess {
  /** The viewer reads it as teaching team (not as its student). */
  asStaff: boolean;
  /** An accepted membership on the side they read it from. */
  canWrite: boolean;
  /** An accepted OWNER or TEACHER: may delete anyone's comment. */
  canModerate: boolean;
  /** The thread: a student's own, or a team's (exactly one is set). */
  studentId: string | null;
  teamId: string | null;
  /** The thread's side: its student, or the team's current members. */
  ownerIds: string[];
}

/** The rows of one thread. */
const threadWhere = (
  classroomId: string,
  assignmentId: string,
  access: Pick<ThreadAccess, 'studentId' | 'teamId'>
): Prisma.AssignmentSubmissionCommentWhereInput => ({
  classroom_id: classroomId,
  assignment_id: assignmentId,
  ...(access.teamId ? { team_id: access.teamId } : { team_id: null, student_id: access.studentId }),
});

/**
 * What `viewerId` may do on the thread `ownerId` names on a hand-in assignment
 * of `classroomId`, or null when the thread is not theirs to see (or there is
 * no such assignment, student or team in this classroom). `ownerId` is a
 * student; on a team assignment a team of its set, or one of its members. A
 * student's own thread is found from `viewerId` alone (their team's on a team
 * assignment), whatever `ownerId` says for a team.
 */
const threadAccess = async ({
  classroomId,
  assignmentId,
  ownerId,
  viewerId,
  viewerRole,
  now,
}: {
  classroomId: string;
  assignmentId: string;
  ownerId: string;
  viewerId: string;
  viewerRole?: string | null;
  now: Date;
}): Promise<ThreadAccess | null> => {
  if (!isId(classroomId) || !isId(assignmentId) || !isId(ownerId) || !isId(viewerId)) {
    return null;
  }
  const prisma = getPrisma();
  const [assignment, memberships] = await Promise.all([
    prisma.assignment.findFirst({
      where: { id: assignmentId, type: 'SUBMISSION', module: { classroom_id: classroomId } },
      select: { id: true, type: true, is_published: true, release_at: true, team_tag_id: true },
    }),
    prisma.classroomMembership.findMany({
      where: { classroom_id: classroomId, user_id: { in: [...new Set([viewerId, ownerId])] } },
      select: { user_id: true, role: true, has_accepted_invite: true },
    }),
  ]);
  if (!assignment) return null;

  const own = memberships.filter(m => m.user_id === viewerId && countsUnder(m.role, viewerRole));
  const staff = own.filter(m => TEACHING_TEAM.has(m.role));
  const isStaff = staff.length > 0;

  // Whose thread it is.
  let thread: Pick<ThreadAccess, 'studentId' | 'teamId' | 'ownerIds'>;
  if (assignment.team_tag_id) {
    const set = (await loadHandInTeams(classroomId, [assignment.team_tag_id])).get(
      assignment.team_tag_id
    );
    // Staff name a team (or a member); a student gets their own team's.
    const team = isStaff
      ? (set?.teams.get(ownerId) ?? set?.teams.get(set.teamOf.get(ownerId) ?? ''))
      : set?.teams.get(set.teamOf.get(viewerId) ?? '');
    if (!team) return null;
    thread = { studentId: null, teamId: team.id, ownerIds: team.memberIds };
  } else {
    // The thread's student is a student of this classroom.
    if (!memberships.some(m => m.user_id === ownerId && m.role === 'STUDENT')) return null;
    if (!isStaff && viewerId !== ownerId) return null;
    thread = { studentId: ownerId, teamId: null, ownerIds: [ownerId] };
  }

  if (isStaff) {
    return {
      asStaff: true,
      canWrite: staff.some(m => m.has_accepted_invite),
      canModerate: staff.some(m => m.has_accepted_invite && MODERATORS.has(m.role)),
      ...thread,
    };
  }
  // A student: their own thread only, once the assignment is open to them.
  if (!openToStudents(assignment, now, { quizzesVisible: false })) return null;
  // A team's thread is read by its members who have joined the class.
  if (thread.teamId && !own.some(m => m.role === 'STUDENT' && m.has_accepted_invite)) return null;
  return {
    asStaff: false,
    canWrite: own.some(m => m.role === 'STUDENT' && m.has_accepted_invite),
    canModerate: false,
    ...thread,
  };
};

const COMMENT_SELECT = {
  id: true,
  student_id: true,
  team_id: true,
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
  /** Written by the teaching team (anyone but the thread's student, or its team's members). */
  fromStaff: boolean;
  /** The viewer wrote it, or is an accepted OWNER or TEACHER of the classroom. */
  canDelete: boolean;
}

const toComment = (
  row: Prisma.AssignmentSubmissionCommentGetPayload<{ select: typeof COMMENT_SELECT }>,
  viewerId: string,
  access: ThreadAccess,
  namer: LearnerNamer
): HandInComment => ({
  id: row.id,
  body: row.body,
  createdAt: row.created_at,
  author: {
    id: row.author.id,
    name: namer.name(row.author),
    image: row.author.image ?? null,
  },
  fromStaff: !access.ownerIds.includes(row.author_id),
  canDelete: row.author_id === viewerId || access.canModerate,
});

export interface HandInCommentThread {
  assignmentId: string;
  /** The thread's student, or null for a team's thread (`teamId`). */
  studentId: string | null;
  teamId: string | null;
  /** The viewer is the thread's student, or a member of its team (their own data: not a staff read). */
  isOwn: boolean;
  /** The viewer holds an accepted membership on the side they read it from. */
  canWrite: boolean;
  /** Oldest first. */
  comments: HandInComment[];
}

/**
 * The thread `ownerId` names on a hand-in assignment of `classroomId`, as
 * `viewerId` may read it, or null (the same answer for a missing assignment,
 * another classroom's, a student or team not in the class and a thread that
 * is not the viewer's to see).
 */
export const listThread = async ({
  classroomId,
  assignmentId,
  ownerId,
  viewerId,
  viewerRole,
  now = new Date(),
}: {
  classroomId: string;
  assignmentId: string;
  /** Whose thread: the session user for a student, the student or team staff named. */
  ownerId: string;
  /** The session user. */
  viewerId: string;
  /** The role the caller's gate read. */
  viewerRole?: string | null;
  now?: Date;
}): Promise<HandInCommentThread | null> => {
  const access = await threadAccess({
    classroomId,
    assignmentId,
    ownerId,
    viewerId,
    viewerRole,
    now,
  });
  if (!access) return null;
  const rows = await getPrisma().assignmentSubmissionComment.findMany({
    where: threadWhere(classroomId, assignmentId, access),
    select: COMMENT_SELECT,
    orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
    take: HANDIN_COMMENTS_MAX_PER_THREAD,
  });
  const namer = await learnerNamerFor({ classroomId, viewerId, viewerRole });
  return {
    assignmentId,
    studentId: access.studentId,
    teamId: access.teamId,
    isOwn: !access.asStaff,
    canWrite: access.canWrite,
    comments: rows.map(row => toComment(row, viewerId, access, namer)),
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
 * Add `authorId`'s comment to the thread `ownerId` names on a hand-in
 * assignment of `classroomId`. Recorded for `actor` (ASSIGNMENT_SUBMISSION,
 * CREATE, the comment's id): the assignment, the thread's student and the
 * body's length, never the text.
 */
export const addComment = async ({
  classroomId,
  assignmentId,
  ownerId,
  authorId,
  body,
  viewerRole,
  actor,
  now = new Date(),
}: {
  classroomId: string;
  assignmentId: string;
  /** Whose thread: the session user for a student, the student or team staff named. */
  ownerId: string;
  /** The session user: never an id the client sent. */
  authorId: string;
  body: unknown;
  /** The role the caller's gate read. */
  viewerRole?: string | null;
  actor: AuditActor | null;
  now?: Date;
}): Promise<AddHandInCommentOutcome> => {
  const access = await threadAccess({
    classroomId,
    assignmentId,
    ownerId,
    viewerId: authorId,
    viewerRole,
    now,
  });
  if (!access) return refused('not_found');
  if (!access.canWrite) return refused('pending');
  const text = normalizeHandInComment(typeof body === 'string' ? body : '');
  if (text === '') return refused('empty');
  if (text.length > HANDIN_COMMENT_MAX_CHARS) return refused('too_long');

  const row = await getPrisma().$transaction(async tx => {
    // One writer per thread at a time, so the cap holds.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`handin-comments:${assignmentId}:${access.teamId ?? access.studentId}`}, 0))`;
    const held = await tx.assignmentSubmissionComment.count({
      where: threadWhere(classroomId, assignmentId, access),
    });
    if (held >= HANDIN_COMMENTS_MAX_PER_THREAD) return null;
    return tx.assignmentSubmissionComment.create({
      data: {
        classroom_id: classroomId,
        assignment_id: assignmentId,
        student_id: access.studentId,
        team_id: access.teamId,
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
      ...(access.teamId ? { team_id: access.teamId } : { student_id: access.studentId }),
      body_length: text.length,
    },
  });
  // A comment from the teaching team tells the thread's student, or the
  // team's members: a bell row and an email (their choice), naming the
  // assignment and never the text. A student's own comment notifies no one.
  if (access.asStaff) {
    await notificationService.runSafely('handin comment notice', async () => {
      const [assignment, students] = await Promise.all([
        getPrisma().assignment.findFirst({
          where: { id: assignmentId, module: { classroom_id: classroomId } },
          select: { title: true },
        }),
        getPrisma().classroomMembership.findMany({
          where: {
            classroom_id: classroomId,
            user_id: { in: access.ownerIds.filter(id => id !== authorId) },
            role: 'STUDENT',
            has_accepted_invite: true,
          },
          select: { user_id: true },
        }),
      ]);
      if (!assignment || students.length === 0) return;
      await notificationService.createNotifications({
        type: 'SUBMISSION_COMMENT',
        classroomId,
        recipientUserIds: students.map(s => s.user_id),
        resourceType: 'handin',
        resourceId: assignmentId,
        title: `New comment: ${assignment.title}`,
        metadata: { assignment_title: assignment.title },
      });
    });
  }
  // The author reads their own comment back: their name in full.
  const namer = await learnerNamerFor({ classroomId, viewerId: authorId, viewerRole });
  return { ok: true, comment: toComment(row, authorId, access, namer), audit };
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
  viewerRole,
  actor,
  now = new Date(),
}: {
  classroomId: string;
  /** The route's assignment: a comment of another one answers `not_found`. */
  assignmentId: string;
  commentId: string;
  /** The session user. */
  callerId: string;
  /** The role the caller's gate read. */
  viewerRole?: string | null;
  actor: AuditActor | null;
  now?: Date;
}): Promise<DeleteHandInCommentOutcome> => {
  if (!isId(classroomId) || !isId(assignmentId) || !isId(commentId) || !isId(callerId)) {
    return refused('not_found');
  }
  const prisma = getPrisma();
  const row = await prisma.assignmentSubmissionComment.findFirst({
    where: { id: commentId, classroom_id: classroomId, assignment_id: assignmentId },
    select: { id: true, student_id: true, team_id: true, author_id: true, body: true },
  });
  if (!row) return refused('not_found');
  const access = await threadAccess({
    classroomId,
    assignmentId,
    ownerId: row.team_id ?? row.student_id ?? '',
    viewerId: callerId,
    viewerRole,
    now,
  });
  // The thread the caller may see is the comment's own (a student who has
  // left the team no longer sees its thread).
  if (!access || access.teamId !== row.team_id || access.studentId !== row.student_id) {
    return refused('not_found');
  }
  if (row.author_id !== callerId && !access.canModerate) return refused('not_allowed');
  // A pending member writes nothing, a delete of their own comment included.
  if (!access.canWrite && !access.canModerate) return refused('pending');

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
      ...(row.team_id ? { team_id: row.team_id } : { student_id: row.student_id }),
      author_id: row.author_id,
      body_length: row.body.length,
      moderated: row.author_id !== callerId,
    },
  });
  return { ok: true, audit };
};
