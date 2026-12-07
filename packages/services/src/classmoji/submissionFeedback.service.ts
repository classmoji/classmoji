/**
 * Submission feedback: the teaching team's one shared feedback text on a
 * submission (`submission_feedback`, 1:1 with GitRepoAssignment), for
 * assignments whose feedback place is In Classmoji (`feedback_place` IN_APP).
 * Not the platform feedback board (`feedback.service.ts`).
 *
 * The text lives in its own table so it never rides along in the many
 * includes of the submission row: every read here is on purpose.
 *
 *   - `setForSubmission`: write or clear the text (staff; the caller's gate
 *     decides who may call it). Scoped to the classroom, under the submission
 *     row's lock; refused on the caller's own submission; audited after the
 *     change, never with the text.
 *   - `findForStaff` / `findManyForStaff` / `idsWithFeedbackForStaff`: staff
 *     reads, scoped to the classroom. A text is shown only while the
 *     assignment's feedback place is IN_APP (a text kept from before a place
 *     change is not). A staff member's own submission (they are its student,
 *     or on its team) is withheld while the assignment's grades are
 *     unreleased (`withholdsOwnFeedback` in @classmoji/utils).
 *   - `releasedTextsForStudent`: a student's own released texts, for
 *     `studentFeedbackView` (@classmoji/utils), the one builder of what a
 *     student reads.
 */

import { isTestStudent } from './classroomMembership.service.ts';
import getPrisma from '@classmoji/database';
import type { Prisma } from '@classmoji/database/client';
import {
  SUBMISSION_FEEDBACK_MAX_CHARS,
  isOwnSubmission,
  normalizeSubmissionFeedback,
  withholdsOwnFeedback,
  type FeedbackPlace,
  type StoredSubmissionFeedback,
} from '@classmoji/utils';
import {
  NO_SERVICE_AUDIT,
  recordForActor,
  type AuditActor,
  type ServiceAudit,
} from './audit.service.ts';

const isId = (value: unknown): value is string => typeof value === 'string' && value !== '';

/** The text as a staff read returns it. */
export interface StaffSubmissionFeedback {
  gitRepoAssignmentId: string;
  body: string;
  /** Who last changed it; null once that account is gone. */
  author: { id: string; name: string | null } | null;
  createdAt: Date;
  updatedAt: Date;
}

/** One submission's feedback as a staff member may read it. */
export interface StaffFeedbackRead {
  gitRepoAssignmentId: string;
  /** The viewer is the submission's student, or a current member of its team. */
  isOwnSubmission: boolean;
  /**
   * The viewer's own submission while its grades are unreleased: `feedback`
   * is null whether or not a text exists, and no editor should be offered.
   */
  withheld: boolean;
  /**
   * The text, or null when there is none, it is withheld, or the
   * assignment's feedback place is not IN_APP (a kept text stays hidden).
   */
  feedback: StaffSubmissionFeedback | null;
}

/**
 * Why a write was refused, for each surface to word itself:
 *   - `not_found`: no such submission in this classroom (another classroom's
 *     id answers exactly the same);
 *   - `self`: the caller is the submission's student or on its team;
 *   - `wrong_place`: the assignment's feedback does not go In Classmoji
 *     (`place` says where it goes);
 *   - `too_long`: over `SUBMISSION_FEEDBACK_MAX_CHARS` once normalized
 *     (`normalizeSubmissionFeedback`).
 */
export type SubmissionFeedbackRefusal = 'not_found' | 'self' | 'wrong_place' | 'too_long';

export type SetSubmissionFeedbackOutcome =
  | {
      ok: true;
      /** False when the text was already what was sent (nothing written, no audit row). */
      changed: boolean;
      /** The text is now gone (an empty or blank text cleared it). */
      cleared: boolean;
      /** The text as stored after the call, or null when there is none. */
      feedback: StaffSubmissionFeedback | null;
      audit: ServiceAudit;
    }
  | {
      ok: false;
      reason: SubmissionFeedbackRefusal;
      /** `wrong_place` only: where the assignment's feedback goes. */
      place?: FeedbackPlace;
      audit: ServiceAudit;
    };

const STAFF_FEEDBACK_SELECT = {
  git_repo_assignment_id: true,
  body: true,
  created_at: true,
  updated_at: true,
  author: { select: { id: true, name: true } },
} satisfies Prisma.SubmissionFeedbackSelect;

type StaffFeedbackRow = Prisma.SubmissionFeedbackGetPayload<{
  select: typeof STAFF_FEEDBACK_SELECT;
}>;

const toStaffFeedback = (row: StaffFeedbackRow): StaffSubmissionFeedback => ({
  gitRepoAssignmentId: row.git_repo_assignment_id,
  body: row.body,
  author: row.author ? { id: row.author.id, name: row.author.name ?? null } : null,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const refused = (
  reason: SubmissionFeedbackRefusal,
  place?: FeedbackPlace
): SetSubmissionFeedbackOutcome => ({
  ok: false,
  reason,
  ...(place ? { place } : {}),
  audit: NO_SERVICE_AUDIT,
});

/**
 * Write, replace or clear the feedback text of one submission of ONE
 * classroom.
 *
 * The text is normalized (`normalizeSubmissionFeedback`: line endings to `\n`, NUL
 * removed, trimmed); an empty or blank text clears it (deletes the row).
 * Refused, with nothing written, when it is longer than
 * `SUBMISSION_FEEDBACK_MAX_CHARS`, when the submission is not in
 * `classroomId` (`not_found`, the same for an id of another classroom), when
 * `actor` is the submission's student or a current member of its team
 * (`self`), or when the assignment's feedback place is not IN_APP
 * (`wrong_place`; changing the place never deletes a stored text, so one may
 * remain from before).
 *
 * Read and written in one transaction under the submission row's lock
 * (`FOR NO KEY UPDATE`, the lock the push and issue webhook writers of the
 * row take too; it does not wait for a transaction that only inserts a row
 * referencing the submission), so two saves of one submission queue and each
 * sees the other's result. The
 * author and time move only when the text changes; the same text again writes
 * nothing and records nothing.
 *
 * Once the change has committed, one audit row for `actor`
 * (GIT_REPO_ASSIGNMENT / UPDATE on the submission: `field: 'feedback'`,
 * `cleared`, the new and previous `length`), never the text. The actor is
 * required: it is checked for `self` and stamped as the author.
 */
export const setForSubmission = async ({
  classroomId,
  gitRepoAssignmentId,
  body,
  actor,
}: {
  classroomId: string;
  gitRepoAssignmentId: string;
  /** The new text; empty or blank clears it. */
  body: string | null | undefined;
  /** Who the change is made, checked (`self`) and recorded for. */
  actor: AuditActor;
}): Promise<SetSubmissionFeedbackOutcome> => {
  const text = normalizeSubmissionFeedback(body);
  if (text.length > SUBMISSION_FEEDBACK_MAX_CHARS) return refused('too_long');
  // Prisma drops an undefined id from a `where`; never let that widen a read.
  if (!isId(classroomId) || !isId(gitRepoAssignmentId)) return refused('not_found');

  type TxResult =
    | { refusal: SubmissionFeedbackRefusal; place?: FeedbackPlace }
    | {
        refusal: null;
        changed: boolean;
        cleared: boolean;
        previous: string | null;
        stored: StaffFeedbackRow | null;
      };
  const result = await getPrisma().$transaction(async (tx): Promise<TxResult> => {
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT gra.id FROM git_repo_assignments gra
      JOIN git_repos gr ON gr.id = gra.git_repo_id
      WHERE gra.id = ${gitRepoAssignmentId} AND gr.classroom_id = ${classroomId}
      FOR NO KEY UPDATE OF gra`;
    if (locked.length !== 1) return { refusal: 'not_found' };

    const row = await tx.gitRepoAssignment.findFirst({
      where: { id: gitRepoAssignmentId, git_repo: { classroom_id: classroomId } },
      select: {
        assignment: { select: { feedback_place: true } },
        git_repo: { select: { student_id: true, team_id: true } },
        feedback: { select: { body: true } },
      },
    });
    if (!row) return { refusal: 'not_found' };

    const teamMemberIds = row.git_repo.team_id
      ? (
          await tx.teamMembership.findMany({
            where: { team_id: row.git_repo.team_id, user_id: actor.userId },
            select: { user_id: true },
          })
        ).map(m => m.user_id)
      : [];
    if (
      isOwnSubmission(actor.userId, { studentId: row.git_repo.student_id, teamMemberIds }) &&
      !(await isTestStudent(classroomId, actor.userId, tx))
    ) {
      return { refusal: 'self' };
    }
    if (row.assignment.feedback_place !== 'IN_APP') {
      return { refusal: 'wrong_place', place: row.assignment.feedback_place };
    }

    const previous = row.feedback?.body ?? null;
    if (text === '') {
      if (previous === null)
        return { refusal: null, changed: false, cleared: true, previous, stored: null };
      await tx.submissionFeedback.deleteMany({
        where: { git_repo_assignment_id: gitRepoAssignmentId },
      });
      return { refusal: null, changed: true, cleared: true, previous, stored: null };
    }
    if (previous === text) {
      const stored = await tx.submissionFeedback.findUnique({
        where: { git_repo_assignment_id: gitRepoAssignmentId },
        select: STAFF_FEEDBACK_SELECT,
      });
      return { refusal: null, changed: false, cleared: false, previous, stored };
    }
    const stored = await tx.submissionFeedback.upsert({
      where: { git_repo_assignment_id: gitRepoAssignmentId },
      create: {
        git_repo_assignment_id: gitRepoAssignmentId,
        body: text,
        author_id: actor.userId,
      },
      update: { body: text, author_id: actor.userId },
      select: STAFF_FEEDBACK_SELECT,
    });
    return { refusal: null, changed: true, cleared: false, previous, stored };
  });

  if (result.refusal !== null) return refused(result.refusal, result.place);

  const audit = result.changed
    ? await recordForActor(actor, {
        classroomId,
        resourceType: 'GIT_REPO_ASSIGNMENT',
        resourceId: gitRepoAssignmentId,
        action: 'UPDATE',
        data: {
          field: 'feedback',
          cleared: result.cleared,
          length: text.length,
          previous_length: result.previous?.length ?? 0,
        },
      })
    : NO_SERVICE_AUDIT;

  return {
    ok: true,
    changed: result.changed,
    cleared: result.cleared,
    feedback: result.stored ? toStaffFeedback(result.stored) : null,
    audit,
  };
};

/**
 * The submissions of `ids` that are in `classroomId`, with what decides a
 * viewer's own-submission withholding (whether the viewer is the student or
 * on the team, one membership query for the whole batch, and the release)
 * and whether a stored text may be shown at all (`inApp`: the assignment's
 * feedback place is IN_APP).
 */
const scopedSubmissions = async (classroomId: string, ids: string[], viewerId: string) => {
  const rows = await getPrisma().gitRepoAssignment.findMany({
    where: { id: { in: ids }, git_repo: { classroom_id: classroomId } },
    select: {
      id: true,
      assignment: { select: { grades_released: true, feedback_place: true } },
      git_repo: { select: { student_id: true, team_id: true } },
    },
  });
  const teamIds = [...new Set(rows.map(r => r.git_repo.team_id).filter(isId))];
  const viewerTeams = new Set(
    isId(viewerId) && teamIds.length > 0
      ? (
          await getPrisma().teamMembership.findMany({
            where: { user_id: viewerId, team_id: { in: teamIds } },
            select: { team_id: true },
          })
        ).map(m => m.team_id)
      : []
  );
  // A creator's own test student's work reads like anyone's (not withheld).
  const viewerIsTestStudent = isId(viewerId) && (await isTestStudent(classroomId, viewerId));
  return rows.map(row => {
    const own = !viewerIsTestStudent && isOwnSubmission(viewerId, {
      studentId: row.git_repo.student_id,
      teamMemberIds:
        row.git_repo.team_id && viewerTeams.has(row.git_repo.team_id) ? [viewerId] : [],
    });
    return {
      id: row.id,
      isOwnSubmission: own,
      withheld: withholdsOwnFeedback({
        isOwnSubmission: own,
        gradesReleased: row.assignment.grades_released,
      }),
      inApp: row.assignment.feedback_place === 'IN_APP',
    };
  });
};

/**
 * Staff read of many submissions' feedback (a grading page's roster): one
 * entry per id that is in `classroomId` (others are left out, as missing
 * ones are). A text is returned only while the assignment's feedback place
 * is IN_APP. A viewer's own submission is withheld while its grades are
 * unreleased (`withheld`, no text, whether or not one exists). Writes no
 * audit row: the caller's view row covers its read.
 */
export const findManyForStaff = async ({
  classroomId,
  gitRepoAssignmentIds,
  viewerId,
}: {
  classroomId: string;
  gitRepoAssignmentIds: readonly string[];
  /** The staff member reading (the session's user, never a client-sent id). */
  viewerId: string;
}): Promise<Map<string, StaffFeedbackRead>> => {
  const ids = [...new Set(gitRepoAssignmentIds.filter(isId))];
  const out = new Map<string, StaffFeedbackRead>();
  if (!isId(classroomId) || ids.length === 0) return out;

  const submissions = await scopedSubmissions(classroomId, ids, viewerId);
  const readable = submissions.filter(s => !s.withheld && s.inApp).map(s => s.id);
  const texts =
    readable.length > 0
      ? await getPrisma().submissionFeedback.findMany({
          where: { git_repo_assignment_id: { in: readable } },
          select: STAFF_FEEDBACK_SELECT,
        })
      : [];
  const byId = new Map(texts.map(t => [t.git_repo_assignment_id, toStaffFeedback(t)]));
  for (const s of submissions) {
    out.set(s.id, {
      gitRepoAssignmentId: s.id,
      isOwnSubmission: s.isOwnSubmission,
      withheld: s.withheld,
      feedback: s.withheld ? null : (byId.get(s.id) ?? null),
    });
  }
  return out;
};

/**
 * Staff read of one submission's feedback (the gradebook panel, MCP
 * `get_submission`): null when the submission is not in `classroomId`,
 * otherwise as `findManyForStaff` answers it.
 */
export const findForStaff = async ({
  classroomId,
  gitRepoAssignmentId,
  viewerId,
}: {
  classroomId: string;
  gitRepoAssignmentId: string;
  viewerId: string;
}): Promise<StaffFeedbackRead | null> =>
  (
    await findManyForStaff({
      classroomId,
      gitRepoAssignmentIds: [gitRepoAssignmentId],
      viewerId,
    })
  ).get(gitRepoAssignmentId) ?? null;

/**
 * The submissions of `gitRepoAssignmentIds` in `classroomId` that have a
 * feedback text the viewer may read: the marker a staff list shows (no text
 * is read). A withheld submission (the viewer's own, unreleased), or one whose
 * assignment's feedback place is not IN_APP, is never in it.
 */
export const idsWithFeedbackForStaff = async ({
  classroomId,
  gitRepoAssignmentIds,
  viewerId,
}: {
  classroomId: string;
  gitRepoAssignmentIds: readonly string[];
  viewerId: string;
}): Promise<Set<string>> => {
  const ids = [...new Set(gitRepoAssignmentIds.filter(isId))];
  if (!isId(classroomId) || ids.length === 0) return new Set();
  const readable = (await scopedSubmissions(classroomId, ids, viewerId))
    .filter(s => !s.withheld && s.inApp)
    .map(s => s.id);
  if (readable.length === 0) return new Set();
  const rows = await getPrisma().submissionFeedback.findMany({
    where: { git_repo_assignment_id: { in: readable } },
    select: { git_repo_assignment_id: true },
  });
  return new Set(rows.map(r => r.git_repo_assignment_id));
};

/** A submission row as the student read takes it (`assignment: true` rows fit). */
export interface StudentFeedbackSubmission {
  id: string;
  assignment?: { grades_released?: boolean | null; feedback_place?: string | null } | null;
}

/**
 * The released in-app feedback texts of a student's own submissions, keyed by
 * submission id, for `studentFeedbackView`. Only submissions whose assignment
 * has released grades and feedback In Classmoji are asked for, and the query
 * itself requires both again and that `userId` is the submission's student or
 * a current member of its team, so nothing unreleased or anyone else's can
 * come back whatever the caller passes. No query when no row qualifies.
 */
export const releasedTextsForStudent = async ({
  userId,
  submissions,
}: {
  /** The student (the session's user). */
  userId: string;
  submissions: readonly StudentFeedbackSubmission[];
}): Promise<Map<string, StoredSubmissionFeedback>> => {
  const ids = [
    ...new Set(
      submissions
        .filter(
          s =>
            isId(s.id) &&
            s.assignment?.grades_released === true &&
            s.assignment?.feedback_place === 'IN_APP'
        )
        .map(s => s.id)
    ),
  ];
  if (!isId(userId) || ids.length === 0) return new Map();

  const rows = await getPrisma().submissionFeedback.findMany({
    where: {
      git_repo_assignment_id: { in: ids },
      git_repo_assignment: {
        assignment: { grades_released: true, feedback_place: 'IN_APP' },
        git_repo: {
          OR: [{ student_id: userId }, { team: { memberships: { some: { user_id: userId } } } }],
        },
      },
    },
    select: {
      git_repo_assignment_id: true,
      body: true,
      updated_at: true,
      author: { select: { name: true } },
    },
  });
  return new Map(
    rows.map(r => [
      r.git_repo_assignment_id,
      { body: r.body, authorName: r.author?.name ?? null, updatedAt: r.updated_at },
    ])
  );
};
