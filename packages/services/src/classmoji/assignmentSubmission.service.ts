/**
 * Hand-ins: the work a student hands in on a SUBMISSION assignment (text
 * and/or files, through Classmoji itself, no git), and the teaching team's
 * grade, feedback and late override on it. One `assignment_submissions` row
 * per (assignment, student); its files in `assignment_submission_files`, which
 * keeps each file's name, type, size and key, the bytes being in the
 * media bucket at `h/{classroom}/{submission}/{file}` (`handInObjectKey`). A
 * deployment with no bucket takes text-only hand-ins and refuses files
 * (`storage_not_configured`).
 *
 * The bytes never pass through this server. `startUpload` reserves a file
 * (`assignment_submission_uploads`, counted toward the classroom's cap) and
 * answers a signed URL the browser puts it to (`h/{classroom}/u/{upload}`);
 * `submitOwn` then copies each uploaded object to the hand-in's own key and
 * names it in a file row. The copy is what is handed in: the signed URL can
 * write its key again until it expires, and never the copy.
 *
 * The one rule source for every surface (the web today; the MCP to come):
 *
 *   - `startUpload`: a student reserves one file to upload, under the same
 *     rules as handing in. Writes no audit row: nothing is handed in yet.
 *   - `submitOwn`: a student hands in or replaces their own work. Only on an
 *     assignment of their classroom that is open to students, only with an
 *     accepted STUDENT membership, and not once it is graded (a graded
 *     hand-in is frozen, as a graded repo submission is). Work handed in
 *     after the due date (plus the hours bought) is taken and marked late.
 *   - `findOwn`: what the student reads of their own hand-in. The grade and
 *     feedback only once the assignment's `grades_released`.
 *   - `listForStaff` / `findForStaff`: the teaching team's reads, scoped to
 *     the classroom, current STUDENT members only. The viewer's own hand-in
 *     (a staff member also enrolled as a student) carries no grade or
 *     feedback while its grades are unreleased (`withholdsOwnFeedback`).
 *   - `setGrade` / `setFeedback` / `setLateOverride`: staff writes, scoped to
 *     the classroom, under the row's lock, refused on the caller's own
 *     hand-in (`self`). The grade must be an emoji of the classroom's scale.
 *   - `findFileForDownload` / `openFile`: a file, for its student or the
 *     classroom's teaching team only (a current student's hand-in), streamed
 *     from the bucket.
 *   - `gradingProgressForStaff` / `waitingForStaff`: the staff dashboards'
 *     counts, test students left out.
 *   - `loadHandInGradeItems` / `loadGradeItems`: what the course grade counts
 *     (`handInGradeItem` in @classmoji/utils, a `GradedItem` as quizzes are).
 *
 * The caller's gate decides who may call each (the student gate for the
 * student calls, the teaching-team gate for the staff ones); this service
 * re-checks only what it can from the database (classroom, membership,
 * ownership). Each change is recorded for the `actor` its caller passes
 * (ASSIGNMENT_SUBMISSION): ids, codes, counts and lengths, never the text or
 * a file name.
 */

import { randomUUID } from 'node:crypto';
import getPrisma from '@classmoji/database';
import type { Prisma } from '@classmoji/database/client';
import { reportError } from '@classmoji/utils/error-report';
import { isMediaConfigured } from '../media/mediaConfig.ts';
import { handInObjectKey, handInUploadKey } from '../media/storedFileKeys.ts';
import { normalizeDownloadFilename } from '@classmoji/content-signing';
import {
  HANDIN_CLASSROOM_MAX_BYTES,
  HANDIN_FILE_MAX_BYTES,
  HANDIN_MAX_FILES,
  HANDIN_PENDING_UPLOADS_MAX,
  HANDIN_PENDING_UPLOAD_BYTES_MAX,
  HANDIN_SUBMISSION_MAX_BYTES,
  HANDIN_TEXT_MAX_CHARS,
  SUBMISSION_FEEDBACK_MAX_CHARS,
  effectiveDeadline,
  handInGradeItem,
  handInLateHours,
  normalizeHandInText,
  normalizeSubmissionFeedback,
  openToStudents,
  withholdsOwnFeedback,
  type GradedItem,
} from '@classmoji/utils';
import {
  NO_SERVICE_AUDIT,
  recordForActor,
  type AuditActor,
  type ServiceAudit,
} from './audit.service.ts';
import { findScaleByClassroomId } from './emojiMapping.service.ts';
import { learnerNamerFor } from './learnerName.ts';
import { queueHandInSync } from './ltiGradeQueue.ts';
import { isTestStudent } from './classroomMembership.service.ts';
import { realStudentMembership } from './classroomStudents.ts';
import { loadQuizGradeItems, netQuizExtensionHoursByStudent } from './quizGradeItems.service.ts';

/** The SDK half, loaded on first use (the render path must not load the AWS SDK). */
const storedFiles = () => import('../media/storedFiles.ts');

/** Whether this deployment can store hand-in files (a media bucket is configured). */
export const handInFilesAvailable = (): boolean => isMediaConfigured();

/** Delete hand-in file objects, best effort (a failure is reported; the classroom purge is the backstop). */
export const deleteHandInObjects = async (keys: readonly string[]): Promise<void> => {
  if (keys.length === 0 || !isMediaConfigured()) return;
  try {
    await (await storedFiles()).deleteObjectsQuietly(keys, 'handin.delete-objects');
  } catch (error) {
    reportError(error, { surface: 'handin.delete-objects' });
  }
};

/**
 * Those of `keys` no hand-in file row names (for a failed hand-in's cleanup).
 * When the rows cannot be read, none: an orphan object is left to the
 * classroom purge rather than risk deleting one a committed row names.
 *
 * One race remains, and it is narrow: a COMMIT whose acknowledgement was lost
 * and that becomes visible only after this read would have its objects
 * deleted. Postgres makes a commit visible before acknowledging it, so the
 * window is a commit still in flight when the client gave up on it.
 */
const unnamedHandInKeys = async (keys: readonly string[]): Promise<string[]> => {
  if (keys.length === 0) return [];
  try {
    const named = await getPrisma().assignmentSubmissionFile.findMany({
      where: { storage_key: { in: [...keys] } },
      select: { storage_key: true },
    });
    const taken = new Set(named.map(row => row.storage_key));
    return keys.filter(key => !taken.has(key));
  } catch (error) {
    reportError(error, { surface: 'handin.cleanup-read' });
    return [];
  }
};

/** The object keys of every file a team handed in (read before the team is deleted). */
export const handInObjectKeysForTeam = async (
  classroomId: string,
  slug: string
): Promise<string[]> => {
  if (!isId(classroomId) || !isId(slug)) return [];
  try {
    const files = await getPrisma().assignmentSubmissionFile.findMany({
      where: {
        submission: { classroom_id: classroomId, team: { classroom_id: classroomId, slug } },
      },
      select: { storage_key: true },
    });
    return files.map(row => row.storage_key);
  } catch (error) {
    reportError(error, { surface: 'handin.cleanup-read' });
    return [];
  }
};

/** The object keys of every file handed in, or being uploaded, on these assignments (read before they are deleted). */
export const handInObjectKeysForAssignments = async (
  assignmentIds: readonly string[]
): Promise<string[]> => {
  const ids = assignmentIds.filter(isId);
  if (ids.length === 0) return [];
  const [files, uploads] = await Promise.all([
    getPrisma().assignmentSubmissionFile.findMany({
      where: { submission: { assignment_id: { in: ids } } },
      select: { storage_key: true },
    }),
    // Files still being uploaded: their rows go with the assignment too.
    getPrisma().assignmentSubmissionUpload.findMany({
      where: { assignment_id: { in: ids } },
      select: { storage_key: true },
    }),
  ]);
  return [...files, ...uploads].map(row => row.storage_key);
};

const isId = (value: unknown): value is string => typeof value === 'string' && value !== '';

/** The assignment fields every rule here reads. */
const ASSIGNMENT_SELECT = {
  id: true,
  type: true,
  title: true,
  module_id: true,
  weight: true,
  is_extra_credit: true,
  is_published: true,
  release_at: true,
  student_deadline: true,
  grades_released: true,
  team_tag_id: true,
} satisfies Prisma.AssignmentSelect;

type HandInAssignment = Prisma.AssignmentGetPayload<{
  select: typeof ASSIGNMENT_SELECT;
}>;

/** File metadata, never the bytes. */
const FILE_SELECT = {
  id: true,
  filename: true,
  content_type: true,
  size_bytes: true,
  created_at: true,
} satisfies Prisma.AssignmentSubmissionFileSelect;

/**
 * A grader's order: the newest upload first, so of two files with one name the
 * latest opens. Files of one submission share a time; the name settles those.
 */
const NEWEST_FILE_FIRST = [
  { created_at: 'desc' },
  { filename: 'asc' },
  { id: 'asc' },
] satisfies Prisma.AssignmentSubmissionFileOrderByWithRelationInput[];

export interface HandInFile {
  id: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  createdAt: Date;
}

const toFile = (
  row: Prisma.AssignmentSubmissionFileGetPayload<{
    select: typeof FILE_SELECT;
  }>
) => ({
  id: row.id,
  filename: row.filename,
  contentType: row.content_type,
  sizeBytes: row.size_bytes,
  createdAt: row.created_at,
});

/** The assignment of `classroomId` with this id, if it is a hand-in. */
const findHandInAssignment = async (
  classroomId: string,
  assignmentId: string,
  db: Prisma.TransactionClient | ReturnType<typeof getPrisma> = getPrisma()
): Promise<HandInAssignment | null> => {
  if (!isId(classroomId) || !isId(assignmentId)) return null;
  return db.assignment.findFirst({
    where: {
      id: assignmentId,
      type: 'SUBMISSION',
      module: { classroom_id: classroomId },
    },
    select: ASSIGNMENT_SELECT,
  });
};

// ─── Teams ─────────────────────────────────────────────────────────────────

/** A team that hands in together on a team assignment. */
export interface HandInTeam {
  id: string;
  name: string;
  /** Its members' user ids, in the order they joined. */
  memberIds: string[];
}

/** The teams of one team set (tag): each team, and the team each member hands in with. */
export interface HandInTeams {
  teams: Map<string, HandInTeam>;
  /** user id → team id. Someone in two teams of the set: the one they joined first. */
  teamOf: Map<string, string>;
}

const NO_TEAMS: HandInTeams = { teams: new Map(), teamOf: new Map() };

/**
 * tag id → the classroom's teams carrying that tag (`HandInTeams`), for the
 * team sets of team assignments. Read inside the classroom: a tag or a team of
 * another classroom gives nothing.
 */
export const loadHandInTeams = async (
  classroomId: string,
  tagIds: readonly (string | null | undefined)[],
  db: Prisma.TransactionClient | ReturnType<typeof getPrisma> = getPrisma()
): Promise<Map<string, HandInTeams>> => {
  const out = new Map<string, HandInTeams>();
  const ids = [...new Set(tagIds.filter(isId))];
  if (!isId(classroomId) || ids.length === 0) return out;
  const teams = await db.team.findMany({
    where: {
      classroom_id: classroomId,
      tags: { some: { tag_id: { in: ids }, tag: { classroom_id: classroomId } } },
    },
    select: {
      id: true,
      name: true,
      tags: { select: { tag_id: true } },
      memberships: {
        select: { user_id: true, created_at: true },
        orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
      },
    },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  });
  for (const tagId of ids) {
    const set: HandInTeams = { teams: new Map(), teamOf: new Map() };
    const joined = new Map<string, number>();
    for (const team of teams) {
      if (!team.tags.some(t => t.tag_id === tagId)) continue;
      set.teams.set(team.id, {
        id: team.id,
        name: team.name,
        memberIds: team.memberships.map(m => m.user_id),
      });
      for (const m of team.memberships) {
        const at = m.created_at.getTime();
        const before = joined.get(m.user_id);
        if (before === undefined || at < before) {
          joined.set(m.user_id, at);
          set.teamOf.set(m.user_id, team.id);
        }
      }
    }
    out.set(tagId, set);
  }
  return out;
};

/** The teams of one assignment's team set; none for an individual assignment. */
const teamsOfAssignment = async (
  classroomId: string,
  assignment: { team_tag_id: string | null },
  db: Prisma.TransactionClient | ReturnType<typeof getPrisma> = getPrisma()
): Promise<HandInTeams> =>
  assignment.team_tag_id
    ? ((await loadHandInTeams(classroomId, [assignment.team_tag_id], db)).get(
        assignment.team_tag_id
      ) ?? NO_TEAMS)
    : NO_TEAMS;

/**
 * Whose hand-in a student's is on an assignment: their own, their team's on a
 * team assignment, or `none` (a team assignment, and no team of its set has
 * them).
 */
type HandInOwner =
  | { kind: 'student'; studentId: string }
  | { kind: 'team'; team: HandInTeam }
  | { kind: 'none' };

const ownerOf = (
  assignment: { team_tag_id: string | null },
  teams: HandInTeams,
  studentId: string
): HandInOwner => {
  if (!assignment.team_tag_id) return { kind: 'student', studentId };
  const team = teams.teams.get(teams.teamOf.get(studentId) ?? '');
  return team ? { kind: 'team', team } : { kind: 'none' };
};

/** The hand-in row of an owner on an assignment (never `none`). */
const ownerWhere = (assignmentId: string, owner: Exclude<HandInOwner, { kind: 'none' }>) =>
  owner.kind === 'team'
    ? { assignment_id: assignmentId, team_id: owner.team.id }
    : { assignment_id: assignmentId, team_id: null, student_id: owner.studentId };

/**
 * A hand-in whose owner is still in the classroom: a current STUDENT member's
 * own, or a team's (the team is the classroom's).
 */
const currentOwnerWhere = (classroomId: string): Prisma.AssignmentSubmissionWhereInput => ({
  OR: [
    {
      team_id: null,
      student: {
        classroom_memberships: { some: { classroom_id: classroomId, role: 'STUDENT' } },
      },
    },
    { team: { classroom_id: classroomId } },
  ],
});

/**
 * `currentOwnerWhere` without test students' work (a class creator's own
 * "Student view"), for counts and grading queues: a real student's own, or a
 * team's unless every member is a test student (`isTestOnly`).
 */
const realOwnerWhere = (classroomId: string): Prisma.AssignmentSubmissionWhereInput => ({
  OR: [
    {
      team_id: null,
      student: {
        classroom_memberships: { some: realStudentMembership(classroomId) },
      },
    },
    {
      team: {
        classroom_id: classroomId,
        OR: [
          { memberships: { none: {} } },
          {
            memberships: {
              some: {
                user: {
                  classroom_memberships: {
                    none: { classroom_id: classroomId, role: 'STUDENT', is_test_student: true },
                  },
                },
              },
            },
          },
        ],
      },
    },
  ],
});

/** Whether a row's people are test students and nobody else (none at all is not). */
const isTestOnly = (memberIds: readonly string[], testStudentIds: ReadonlySet<string>): boolean =>
  memberIds.length > 0 && memberIds.every(id => testStudentIds.has(id));

/**
 * Whether a team hand-in's team still carries its assignment's tag (true for
 * a student's own hand-in). A team taken out of the set keeps its stored
 * work, but nobody lists, opens or grades it until the tag is back.
 */
const teamInSet = async (
  teamId: string | null,
  tagId: string | null,
  db: Prisma.TransactionClient | ReturnType<typeof getPrisma> = getPrisma()
): Promise<boolean> =>
  !teamId ||
  (tagId !== null && (await db.teamTag.count({ where: { team_id: teamId, tag_id: tagId } })) > 0);

/** Whether the user is a member of the team (a team hand-in is theirs too). */
const isTeamMember = async (
  teamId: string,
  userId: string,
  db: Prisma.TransactionClient | ReturnType<typeof getPrisma> = getPrisma()
): Promise<boolean> =>
  (await db.teamMembership.count({ where: { team_id: teamId, user_id: userId } })) > 0;

/**
 * The hours past the deadline an owner has: a student's own, or the most any
 * member of the team bought.
 */
const ownerExtensionHours = async (
  classroomId: string,
  assignmentId: string,
  owner: Exclude<HandInOwner, { kind: 'none' }>
): Promise<number> => {
  const studentIds = owner.kind === 'team' ? owner.team.memberIds : [owner.studentId];
  if (studentIds.length === 0) return 0;
  const byStudent = await netQuizExtensionHoursByStudent({
    classroomId,
    studentIds,
    assignmentIds: [assignmentId],
  });
  return Math.max(0, ...studentIds.map(id => byStudent.get(id)?.get(assignmentId) ?? 0));
};

// ─── Student: who may hand in ──────────────────────────────────────────────

/** Whether the user holds an accepted STUDENT membership in the classroom (who may hand in). */
export const isAcceptedStudent = async (classroomId: string, userId: string): Promise<boolean> =>
  isId(classroomId) &&
  isId(userId) &&
  (await getPrisma().classroomMembership.count({
    where: {
      classroom_id: classroomId,
      user_id: userId,
      role: 'STUDENT',
      has_accepted_invite: true,
    },
  })) > 0;

/**
 * Why a hand-in, or the start of an upload for one, was refused, for each
 * surface to word itself:
 *   - `not_found`: no hand-in assignment of this classroom open to students
 *     with this id (another classroom's id answers the same);
 *   - `not_student`: the caller has no accepted STUDENT membership here;
 *   - `no_team`: a team assignment, and no team of its set has the caller;
 *   - `graded`: the hand-in is graded, so it no longer changes;
 *   - `empty`: neither text nor a file;
 *   - `too_long`: the text is over `HANDIN_TEXT_MAX_CHARS`;
 *   - `too_many_files`: over `HANDIN_MAX_FILES`, kept and new together;
 *   - `file_too_large`: a file over `HANDIN_FILE_MAX_BYTES`, or empty;
 *   - `submission_too_large`: the files, kept and new together, are over
 *     `HANDIN_SUBMISSION_MAX_BYTES`;
 *   - `classroom_full`: the classroom's hand-in files, with the uploads under
 *     way, would pass `HANDIN_CLASSROOM_MAX_BYTES`;
 *   - `too_many_uploads`: the student has `HANDIN_PENDING_UPLOADS_MAX`
 *     uploads, or `HANDIN_PENDING_UPLOAD_BYTES_MAX` bytes, under way in the
 *     classroom;
 *   - `upload_missing`: an upload named is not this student's on this
 *     assignment, was swept, or its bytes are not all in the bucket;
 *   - `storage_not_configured`: files, on a deployment with no media bucket
 *     (`FILE_UPLOADS_UNAVAILABLE_MESSAGE`); text alone is still taken.
 */
export type HandInRefusal =
  | 'not_found'
  | 'not_student'
  | 'no_team'
  | 'graded'
  | 'empty'
  | 'too_long'
  | 'too_many_files'
  | 'file_too_large'
  | 'submission_too_large'
  | 'classroom_full'
  | 'too_many_uploads'
  | 'upload_missing'
  | 'storage_not_configured';

// ─── Student: upload a file ────────────────────────────────────────────────

/** How long the signed URL of an upload may be written to. */
export const HANDIN_UPLOAD_URL_TTL_SECONDS = 15 * 60;

/**
 * How long an upload that was never handed in keeps its row (and its share of
 * the classroom's cap): well past its URL's life, so no write can follow the
 * sweep that deletes its object.
 */
const HANDIN_UPLOAD_ROW_TTL_MS = 60 * 60 * 1000;

/** The lock every reservation of one classroom's hand-in storage takes. */
const lockClassroomHandInStorage = (tx: Prisma.TransactionClient, classroomId: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`handin-storage:${classroomId}`}, 0))`;

/**
 * Delete the uploads of `classroomId` nobody handed in within
 * `HANDIN_UPLOAD_ROW_TTL_MS`, objects first (their URLs are long dead). Best
 * effort: a failure is reported and the next start tries again.
 */
const sweepStaleUploads = async (classroomId: string, now: Date): Promise<void> => {
  try {
    const stale = await getPrisma().assignmentSubmissionUpload.findMany({
      where: {
        classroom_id: classroomId,
        created_at: { lt: new Date(now.getTime() - HANDIN_UPLOAD_ROW_TTL_MS) },
      },
      select: { id: true, storage_key: true },
      take: 100,
    });
    if (stale.length === 0) return;
    await deleteHandInObjects(stale.map(row => row.storage_key));
    await getPrisma().assignmentSubmissionUpload.deleteMany({
      where: { id: { in: stale.map(row => row.id) } },
    });
  } catch (error) {
    reportError(error, { surface: 'handin.sweep-uploads' });
  }
};

export type StartUploadOutcome =
  | {
      ok: true;
      uploadId: string;
      /** Where the browser PUTs the file: exactly `sizeBytes`, until `expiresAt`. */
      uploadUrl: string;
      expiresAt: Date;
    }
  | { ok: false; reason: HandInRefusal };

/**
 * Reserve one file the caller is about to upload for their hand-in on a
 * hand-in assignment of `classroomId`, and sign the URL its bytes go to. The
 * same people as `submitOwn` (an assignment open to students, an accepted
 * STUDENT membership, a hand-in not graded yet).
 *
 * The reservation counts toward the classroom's cap from here on, under one
 * lock per classroom, so two students starting at once cannot pass it
 * together. Nothing is handed in until `submitOwn` names the upload.
 */
export const startUpload = async ({
  classroomId,
  assignmentId,
  studentId,
  filename,
  contentType,
  sizeBytes,
  now = new Date(),
}: {
  classroomId: string;
  assignmentId: string;
  /** The session user: never an id the client sent. */
  studentId: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  now?: Date;
}): Promise<StartUploadOutcome> => {
  const assignment = await findHandInAssignment(classroomId, assignmentId);
  if (!assignment || !openToStudents(assignment, now, { quizzesVisible: false })) {
    return { ok: false, reason: 'not_found' };
  }
  if (!(await isAcceptedStudent(classroomId, studentId))) {
    return { ok: false, reason: 'not_student' };
  }
  const owner = ownerOf(assignment, await teamsOfAssignment(classroomId, assignment), studentId);
  if (owner.kind === 'none') return { ok: false, reason: 'no_team' };
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0 || sizeBytes > HANDIN_FILE_MAX_BYTES) {
    return { ok: false, reason: 'file_too_large' };
  }
  if (!handInFilesAvailable()) return { ok: false, reason: 'storage_not_configured' };

  await sweepStaleUploads(classroomId, now);

  const uploadId = randomUUID();
  const key = handInUploadKey(classroomId, uploadId);
  const refusal = await getPrisma().$transaction(async (tx): Promise<HandInRefusal | null> => {
    await lockClassroomHandInStorage(tx, classroomId);
    const graded = await tx.assignmentSubmission.count({
      where: { ...ownerWhere(assignmentId, owner), grade_emoji: { not: null } },
    });
    if (graded > 0) return 'graded';
    // What this student holds reserved across the classroom, whatever the
    // assignment: one student never holds more than a few hand-ins' worth.
    const underWay = await tx.assignmentSubmissionUpload.aggregate({
      where: { classroom_id: classroomId, student_id: studentId, used_at: null },
      _count: { _all: true },
      _sum: { size_bytes: true },
    });
    if (
      underWay._count._all >= HANDIN_PENDING_UPLOADS_MAX ||
      (underWay._sum.size_bytes ?? 0) + sizeBytes > HANDIN_PENDING_UPLOAD_BYTES_MAX
    ) {
      return 'too_many_uploads';
    }
    const [stored, reserved] = await Promise.all([
      tx.assignmentSubmissionFile.aggregate({
        where: { submission: { classroom_id: classroomId } },
        _sum: { size_bytes: true },
      }),
      tx.assignmentSubmissionUpload.aggregate({
        where: { classroom_id: classroomId, used_at: null },
        _sum: { size_bytes: true },
      }),
    ]);
    const held = (stored._sum.size_bytes ?? 0) + (reserved._sum.size_bytes ?? 0);
    if (held + sizeBytes > HANDIN_CLASSROOM_MAX_BYTES) return 'classroom_full';
    await tx.assignmentSubmissionUpload.create({
      data: {
        id: uploadId,
        classroom_id: classroomId,
        assignment_id: assignmentId,
        student_id: studentId,
        filename: handInFilename(filename),
        content_type: safeContentType(contentType),
        size_bytes: sizeBytes,
        storage_key: key,
      },
      select: { id: true },
    });
    return null;
  });
  if (refusal) return { ok: false, reason: refusal };

  try {
    const { signPutUrl } = await storedFiles();
    const uploadUrl = await signPutUrl(key, sizeBytes, HANDIN_UPLOAD_URL_TTL_SECONDS);
    return {
      ok: true,
      uploadId,
      uploadUrl,
      expiresAt: new Date(now.getTime() + HANDIN_UPLOAD_URL_TTL_SECONDS * 1000),
    };
  } catch (error) {
    // No URL went out: the reservation holds nothing.
    await getPrisma()
      .assignmentSubmissionUpload.deleteMany({ where: { id: uploadId } })
      .catch(cleanupError => reportError(cleanupError, { surface: 'handin.start-upload' }));
    throw error;
  }
};

// ─── Student: hand in ──────────────────────────────────────────────────────

export type SubmitOwnOutcome =
  | {
      ok: true;
      submissionId: string;
      /** True the first time the student hands it in. */
      created: boolean;
      lateHours: number;
      audit: ServiceAudit;
    }
  | { ok: false; reason: HandInRefusal; audit: ServiceAudit };

const refusedHandIn = (reason: HandInRefusal): SubmitOwnOutcome => ({
  ok: false,
  reason,
  audit: NO_SERVICE_AUDIT,
});

/** Thrown inside the hand-in's transaction to roll it back and answer a refusal. */
class HandInRolledBack extends Error {
  readonly reason: HandInRefusal;
  constructor(reason: HandInRefusal) {
    super(reason);
    this.reason = reason;
  }
}

/**
 * Hand in, or replace, the caller's own work on a hand-in assignment of
 * `classroomId`. The text replaces the stored one; the files kept are those
 * of `keepFileIds` that belong to this hand-in (any other id is ignored), and
 * the uploads of `uploadIds` (`startUpload`, this student's on this
 * assignment, their bytes all in the bucket) are added. Late work is taken;
 * its lateness is read from `submitted_at` against the due date plus the hours
 * bought.
 *
 * Each upload is copied to the hand-in's own key before the transaction, and
 * the copy is what the file row names; the uploaded objects are deleted after.
 *
 * Recorded for `actor` (ASSIGNMENT_SUBMISSION, CREATE the first time, UPDATE
 * after): the assignment, the text's length, the file counts and the late
 * hours. Never the text or a file name.
 */
export const submitOwn = async ({
  classroomId,
  assignmentId,
  studentId,
  body,
  keepFileIds = [],
  uploadIds = [],
  actor,
  now = new Date(),
}: {
  classroomId: string;
  assignmentId: string;
  /** The session user: never an id the client sent. */
  studentId: string;
  body: string;
  keepFileIds?: readonly string[];
  uploadIds?: readonly string[];
  actor: AuditActor | null;
  now?: Date;
}): Promise<SubmitOwnOutcome> => {
  const prisma = getPrisma();
  const assignment = await findHandInAssignment(classroomId, assignmentId);
  if (!assignment || !openToStudents(assignment, now, { quizzesVisible: false })) {
    return refusedHandIn('not_found');
  }
  if (!(await isAcceptedStudent(classroomId, studentId))) return refusedHandIn('not_student');
  // A team assignment: the caller's team hands in, and any member may.
  const owner = ownerOf(assignment, await teamsOfAssignment(classroomId, assignment), studentId);
  if (owner.kind === 'none') return refusedHandIn('no_team');
  const ownerKey = owner.kind === 'team' ? `team:${owner.team.id}` : `student:${studentId}`;

  const text = normalizeHandInText(typeof body === 'string' ? body : '');
  if (text.length > HANDIN_TEXT_MAX_CHARS) return refusedHandIn('too_long');
  const wanted = [...new Set(uploadIds.filter(isId))];
  if (wanted.length > HANDIN_MAX_FILES) return refusedHandIn('too_many_files');
  if (wanted.length > 0 && !handInFilesAvailable()) return refusedHandIn('storage_not_configured');
  const keep = new Set(keepFileIds.filter(isId));

  // The uploads named: this student's, on this assignment, in this classroom.
  const uploads =
    wanted.length > 0
      ? await prisma.assignmentSubmissionUpload.findMany({
          where: {
            id: { in: wanted },
            classroom_id: classroomId,
            assignment_id: assignmentId,
            student_id: studentId,
            used_at: null,
          },
          select: {
            id: true,
            filename: true,
            content_type: true,
            size_bytes: true,
            storage_key: true,
          },
          orderBy: { created_at: 'asc' },
        })
      : [];
  if (uploads.length !== wanted.length) return refusedHandIn('upload_missing');
  const addedBytes = uploads.reduce((sum, upload) => sum + upload.size_bytes, 0);

  // What the transaction decides again under the row's lock, decided here
  // first so a hand-in that will be refused copies nothing.
  const before = await prisma.assignmentSubmission.findFirst({
    where: { ...ownerWhere(assignmentId, owner), classroom_id: classroomId },
    select: { id: true, grade_emoji: true, files: { select: { id: true, size_bytes: true } } },
  });
  const refusalFor = (
    existing: {
      grade_emoji: string | null;
      files: { id: string; size_bytes: number }[];
    } | null
  ): HandInRefusal | null => {
    if (existing?.grade_emoji) return 'graded';
    const kept = (existing?.files ?? []).filter(f => keep.has(f.id));
    if (kept.length + uploads.length > HANDIN_MAX_FILES) return 'too_many_files';
    if (text === '' && kept.length + uploads.length === 0) return 'empty';
    const keptBytes = kept.reduce((sum, f) => sum + f.size_bytes, 0);
    if (uploads.length > 0 && keptBytes + addedBytes > HANDIN_SUBMISSION_MAX_BYTES) {
      return 'submission_too_large';
    }
    return null;
  };
  const early = refusalFor(before);
  if (early) return refusedHandIn(early);

  const extensionHours = await ownerExtensionHours(classroomId, assignmentId, owner);

  // The hand-in's id: the stored one, or the one its first hand-in creates.
  const submissionId = before?.id ?? randomUUID();
  // Objects this hand-in copied: deleted again unless a committed row names them.
  const putKeys: string[] = [];
  const copies: { key: string; id: string; upload: (typeof uploads)[number] }[] = [];

  type TxOutcome = {
    submissionId: string;
    created: boolean;
    kept: number;
    removed: number;
    removedKeys: string[];
  };
  let outcome: TxOutcome;
  try {
    if (uploads.length > 0) {
      const { objectSize, copyObject } = await storedFiles();
      for (const upload of uploads) {
        // All of it, and nothing else: the URL was signed for this length.
        if ((await objectSize(upload.storage_key)) !== upload.size_bytes) {
          throw new HandInRolledBack('upload_missing');
        }
        const id = randomUUID();
        const key = handInObjectKey(classroomId, submissionId, id);
        putKeys.push(key);
        await copyObject(upload.storage_key, key);
        // The copy is what is handed in. Its source could still be written
        // while it was copied: a copy of another length is not taken.
        if ((await objectSize(key)) !== upload.size_bytes) {
          throw new HandInRolledBack('upload_missing');
        }
        copies.push({ key, id, upload });
      }
    }

    outcome = await prisma.$transaction(
      async (tx): Promise<TxOutcome> => {
        // Locked so two hand-ins of the same student (two tabs) never interleave,
        // and a grade written meanwhile is seen before this one replaces the work.
        // The owner's lock first: with no row yet there is nothing to lock, and
        // two members of a team (or two tabs) would each create one.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`handin-owner:${assignmentId}:${ownerKey}`}, 0))`;
        const found = await tx.assignmentSubmission.findFirst({
          where: { ...ownerWhere(assignmentId, owner), classroom_id: classroomId },
          select: { id: true },
        });
        const locked = found
          ? await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM assignment_submissions WHERE id = ${found.id} FOR UPDATE`
          : [];
        const existing = locked[0]
          ? await tx.assignmentSubmission.findUnique({
              where: { id: locked[0].id },
              select: {
                id: true,
                grade_emoji: true,
                files: { select: { id: true, size_bytes: true, storage_key: true } },
              },
            })
          : null;
        const refusal = refusalFor(existing);
        if (refusal) throw new HandInRolledBack(refusal);

        const keptIds = (existing?.files ?? []).map(f => f.id).filter(id => keep.has(id));
        const removed = (existing?.files ?? []).filter(f => !keep.has(f.id));
        const removedIds = removed.map(f => f.id);

        let rowId: string;
        if (existing) {
          rowId = existing.id;
          await tx.assignmentSubmission.update({
            where: { id: existing.id },
            data: {
              body: text,
              submitted_at: now,
              submit_count: { increment: 1 },
              // A team's hand-in names the member who handed it in last.
              ...(owner.kind === 'team' ? { student_id: studentId } : {}),
            },
            select: { id: true },
          });
          if (removedIds.length > 0) {
            await tx.assignmentSubmissionFile.deleteMany({
              where: { submission_id: existing.id, id: { in: removedIds } },
            });
          }
        } else {
          const created = await tx.assignmentSubmission.create({
            data: {
              id: submissionId,
              assignment_id: assignmentId,
              student_id: studentId,
              team_id: owner.kind === 'team' ? owner.team.id : null,
              classroom_id: classroomId,
              body: text,
              submitted_at: now,
              first_submitted_at: now,
            },
            select: { id: true },
          });
          rowId = created.id;
        }
        if (copies.length > 0) {
          // The reservations become files. One already used (handed in from
          // another tab) or swept takes the whole hand-in back. A used row
          // stays until the sweep: its signed URL can still write its key
          // until it expires, and the sweep deletes that key once more.
          const { count } = await tx.assignmentSubmissionUpload.updateMany({
            where: {
              id: { in: copies.map(c => c.upload.id) },
              student_id: studentId,
              used_at: null,
            },
            data: { used_at: now },
          });
          if (count !== copies.length) throw new HandInRolledBack('upload_missing');
          await tx.assignmentSubmissionFile.createMany({
            data: copies.map(({ id, key, upload }) => ({
              id,
              submission_id: rowId,
              // Made safe when the upload was reserved (`startUpload`).
              filename: upload.filename,
              content_type: upload.content_type,
              size_bytes: upload.size_bytes,
              storage_key: key,
            })),
          });
        }
        return {
          submissionId: rowId,
          created: !existing,
          kept: keptIds.length,
          removed: removedIds.length,
          removedKeys: removed.map(f => f.storage_key),
        };
      },
      { maxWait: 10_000, timeout: 15_000 }
    );
  } catch (error) {
    // Only the objects no row names: the commit may have landed even though
    // this call saw an error (a lost response), and then its rows are real.
    await deleteHandInObjects(await unnamedHandInKeys(putKeys));
    if (error instanceof HandInRolledBack) return refusedHandIn(error.reason);
    throw error;
  }
  // The uploaded objects (their copies are the files now), and the files this
  // hand-in replaced, now that no row names them.
  await deleteHandInObjects([...uploads.map(u => u.storage_key), ...outcome.removedKeys]);

  await queueHandInSync({
    assignment_id: assignmentId,
    student_id: studentId,
    team_id: owner.kind === 'team' ? owner.team.id : null,
  });

  const lateHours = handInLateHours({
    submittedAt: now,
    deadline: assignment.student_deadline,
    extensionHours,
  });
  const audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'ASSIGNMENT_SUBMISSION',
    resourceId: outcome.submissionId,
    action: outcome.created ? 'CREATE' : 'UPDATE',
    data: {
      event: 'handed_in',
      assignment_id: assignmentId,
      ...(owner.kind === 'team' ? { team_id: owner.team.id } : {}),
      body_length: text.length,
      file_count: outcome.kept + uploads.length,
      files_added: uploads.length,
      files_removed: outcome.removed,
      late_hours: lateHours,
    },
  });
  return {
    ok: true,
    submissionId: outcome.submissionId,
    created: outcome.created,
    lateHours,
    audit,
  };
};

/**
 * A file name as stored and offered back for download: the download rule
 * (`normalizeDownloadFilename`: the base name, NFC, no control, bidi or
 * invisible format characters, bounded with its extension kept). A name that
 * rule refuses becomes `file` with its extension when that alone passes, else
 * `file`.
 */
export const handInFilename = (name: unknown): string => {
  const raw = typeof name === 'string' ? name.trim() : '';
  const accepted = normalizeDownloadFilename(raw);
  if (accepted) return accepted;
  const base = raw.split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  const extension = dot > 0 ? base.slice(dot) : '';
  return (extension && normalizeDownloadFilename(`file${extension}`)) || 'file';
};

/** A content type safe to store and serve back: a plain `type/subtype`, else octet-stream. */
const safeContentType = (value: string | null | undefined): string => {
  const type = String(value ?? '')
    .split(';')[0]!
    .trim()
    .toLowerCase();
  return /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/.test(type)
    ? type
    : 'application/octet-stream';
};

// ─── Student: read their own ───────────────────────────────────────────────

export interface OwnHandIn {
  assignment: {
    id: string;
    title: string;
    /** The instructions: only ever read for an assignment open to students. */
    description: string;
    studentDeadline: Date | null;
    gradesReleased: boolean;
  };
  extensionHours: number;
  /**
   * A team assignment: the caller's team with its members' names, or
   * `noTeam` when no team of its set has them (they cannot hand in). Null on
   * an individual assignment.
   */
  team: { id: string; name: string; members: { id: string; name: string | null }[] } | null;
  noTeam: boolean;
  submission: {
    id: string;
    /** A team's hand-in: the member who handed it in last. Null on a student's own. */
    submittedBy: { id: string; name: string | null } | null;
    body: string;
    submittedAt: Date;
    firstSubmittedAt: Date;
    submitCount: number;
    lateHours: number;
    isLateOverride: boolean;
    /**
     * True once graded, released or not: the hand-in no longer changes. Says
     * nothing of why, so a student is not told it is graded before release.
     */
    frozen: boolean;
    /** Only once the assignment's grades are released. */
    gradeEmoji: string | null;
    feedback: {
      text: string;
      authorName: string | null;
      updatedAt: Date;
    } | null;
    files: HandInFile[];
  } | null;
}

/**
 * The caller's own hand-in on a hand-in assignment of `classroomId` that is
 * open to students, or null when there is no such assignment. The grade and
 * the feedback are left out until the assignment's grades are released.
 * Teammates are named as the classroom shows learners to each other
 * (`learnerNamerFor`), whatever else the student holds in the class.
 */
export const findOwn = async ({
  classroomId,
  assignmentId,
  studentId,
  now = new Date(),
}: {
  classroomId: string;
  assignmentId: string;
  studentId: string;
  now?: Date;
}): Promise<OwnHandIn | null> => {
  const assignment = await findHandInAssignment(classroomId, assignmentId);
  if (!assignment || !openToStudents(assignment, now, { quizzesVisible: false })) return null;
  const owner = ownerOf(assignment, await teamsOfAssignment(classroomId, assignment), studentId);
  // A team's work is read by its members who have joined the class: being
  // put on a team is not accepting the invite.
  const mayRead = owner.kind !== 'team' || (await isAcceptedStudent(classroomId, studentId));
  const [instructions, row, extensionHours, members] = await Promise.all([
    getPrisma().assignment.findUnique({
      where: { id: assignment.id },
      select: { description: true },
    }),
    owner.kind === 'none' || !mayRead
      ? null
      : getPrisma().assignmentSubmission.findFirst({
          where: { ...ownerWhere(assignmentId, owner), classroom_id: classroomId },
          select: {
            id: true,
            body: true,
            submitted_at: true,
            first_submitted_at: true,
            submit_count: true,
            is_late_override: true,
            grade_emoji: true,
            feedback: true,
            feedback_at: true,
            feedback_by: { select: { name: true } },
            student: { select: { id: true, name: true } },
            files: { select: FILE_SELECT, orderBy: { created_at: 'asc' } },
          },
        }),
    owner.kind === 'none' ? 0 : ownerExtensionHours(classroomId, assignmentId, owner),
    owner.kind === 'team'
      ? getPrisma().user.findMany({
          where: { id: { in: owner.team.memberIds } },
          select: { id: true, name: true },
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
        })
      : [],
  ]);
  const released = assignment.grades_released === true;
  const namer =
    owner.kind === 'team'
      ? await learnerNamerFor({ classroomId, viewerId: studentId, viewerRole: 'STUDENT' })
      : null;
  const nameOf = (person: { id: string; name: string | null }) =>
    namer ? namer.name(person) : person.name;
  return {
    assignment: {
      id: assignment.id,
      title: assignment.title,
      description: instructions?.description ?? '',
      studentDeadline: assignment.student_deadline,
      gradesReleased: released,
    },
    extensionHours,
    team:
      owner.kind === 'team'
        ? {
            id: owner.team.id,
            name: owner.team.name,
            members: members.map(m => ({ id: m.id, name: nameOf(m) })),
          }
        : null,
    noTeam: owner.kind === 'none',
    submission: row
      ? {
          id: row.id,
          submittedBy:
            owner.kind === 'team' ? { id: row.student.id, name: nameOf(row.student) } : null,
          body: row.body,
          submittedAt: row.submitted_at,
          firstSubmittedAt: row.first_submitted_at,
          submitCount: row.submit_count,
          lateHours: handInLateHours({
            submittedAt: row.submitted_at,
            deadline: assignment.student_deadline,
            extensionHours,
            isLateOverride: row.is_late_override,
          }),
          isLateOverride: row.is_late_override,
          frozen: row.grade_emoji != null,
          gradeEmoji: released ? row.grade_emoji : null,
          feedback:
            released && row.feedback
              ? {
                  text: row.feedback,
                  authorName: row.feedback_by?.name ?? null,
                  updatedAt: row.feedback_at ?? row.submitted_at,
                }
              : null,
          files: row.files.map(toFile),
        }
      : null,
  };
};

/**
 * This student's hand-in state per hand-in assignment, for their coursework
 * rows: assignment id → submission time, late hours, and the released grade
 * with when it was given.
 * Scoped to the classroom; a student with none on an assignment has no key.
 */
/**
 * assignment id → the hours past the deadline this student has on it: their
 * own, or on a team assignment the most any member of their team bought (the
 * owner rule, `ownerExtensionHours`). `teamSets` and `tagged` are passed by a
 * caller that has read them already.
 */
export const handInHoursForStudent = async ({
  classroomId,
  studentId,
  assignmentIds,
  teamSets,
  tagged,
}: {
  classroomId: string;
  studentId: string;
  assignmentIds: readonly string[];
  teamSets?: Map<string, HandInTeams>;
  tagged?: readonly { id: string; team_tag_id: string | null }[];
}): Promise<Map<string, number>> => {
  const out = new Map<string, number>();
  const ids = assignmentIds.filter(isId);
  if (ids.length === 0) return out;
  const teamAssignments =
    tagged ??
    (await getPrisma().assignment.findMany({
      where: { id: { in: ids }, module: { classroom_id: classroomId }, team_tag_id: { not: null } },
      select: { id: true, team_tag_id: true },
    }));
  const sets =
    teamSets ??
    (await loadHandInTeams(
      classroomId,
      teamAssignments.map(a => a.team_tag_id)
    ));
  const membersByAssignment = new Map<string, string[]>();
  for (const a of teamAssignments) {
    const set = a.team_tag_id ? sets.get(a.team_tag_id) : undefined;
    const team = set?.teams.get(set.teamOf.get(studentId) ?? '');
    if (team) membersByAssignment.set(a.id, team.memberIds);
  }
  const studentIds = [...new Set([studentId, ...[...membersByAssignment.values()].flat()])];
  const byStudent = await netQuizExtensionHoursByStudent({
    classroomId,
    studentIds,
    assignmentIds: ids,
  });
  for (const id of ids) {
    const who = membersByAssignment.get(id) ?? [studentId];
    out.set(id, Math.max(0, ...who.map(s => byStudent.get(s)?.get(id) ?? 0)));
  }
  return out;
};

/** The later of two dates; the other one when either is null. */
const laterOf = (a: Date | null, b: Date | null): Date | null =>
  a && b ? (a > b ? a : b) : (a ?? b);

export const ownStatesForStudent = async ({
  classroomId,
  studentId,
  assignments,
}: {
  classroomId: string;
  studentId: string;
  assignments: readonly {
    id: string;
    student_deadline: Date | string | null;
    grades_released?: boolean | null;
    grades_released_at?: Date | null;
  }[];
}): Promise<
  Map<
    string,
    {
      submittedAt: Date;
      lateHours: number;
      isLateOverride: boolean;
      gradeEmoji: string | null;
      gradeShownAt: Date | null;
    }
  >
> => {
  const out = new Map<
    string,
    {
      submittedAt: Date;
      lateHours: number;
      isLateOverride: boolean;
      gradeEmoji: string | null;
      gradeShownAt: Date | null;
    }
  >();
  if (assignments.length === 0) return out;
  const ids = assignments.map(a => a.id);
  // Which of them are team assignments, and the caller's team on each.
  const tagged = await getPrisma().assignment.findMany({
    where: { id: { in: ids }, module: { classroom_id: classroomId }, team_tag_id: { not: null } },
    select: { id: true, team_tag_id: true },
  });
  const teamSets = await loadHandInTeams(
    classroomId,
    tagged.map(a => a.team_tag_id)
  );
  const teamIdByAssignment = new Map<string, string | null>();
  for (const a of tagged) {
    teamIdByAssignment.set(a.id, teamSets.get(a.team_tag_id!)?.teamOf.get(studentId) ?? null);
  }
  const teamAssignmentIds = [...teamIdByAssignment.keys()];
  const myTeamIds = [...new Set([...teamIdByAssignment.values()].filter(isId))];
  const [found, hours] = await Promise.all([
    getPrisma().assignmentSubmission.findMany({
      where: {
        classroom_id: classroomId,
        assignment_id: { in: ids },
        OR: [
          { team_id: null, student_id: studentId, assignment_id: { notIn: teamAssignmentIds } },
          ...(myTeamIds.length > 0 ? [{ team_id: { in: myTeamIds } }] : []),
        ],
      },
      select: {
        assignment_id: true,
        team_id: true,
        submitted_at: true,
        is_late_override: true,
        grade_emoji: true,
        graded_at: true,
      },
    }),
    handInHoursForStudent({ classroomId, studentId, assignmentIds: ids, teamSets, tagged }),
  ]);
  // A team's hand-in counts only on the assignment whose set has that team for them.
  const rows = found.filter(
    row => row.team_id === null || teamIdByAssignment.get(row.assignment_id) === row.team_id
  );
  const byId = new Map(assignments.map(a => [a.id, a]));
  for (const row of rows) {
    const a = byId.get(row.assignment_id);
    if (!a) continue;
    out.set(row.assignment_id, {
      submittedAt: row.submitted_at,
      lateHours: handInLateHours({
        submittedAt: row.submitted_at,
        deadline: a.student_deadline,
        extensionHours: hours.get(row.assignment_id) ?? 0,
        isLateOverride: row.is_late_override,
      }),
      isLateOverride: row.is_late_override,
      gradeEmoji: a.grades_released ? row.grade_emoji : null,
      // Withheld with the grade: a date alone says the work is graded.
      gradeShownAt:
        a.grades_released && row.grade_emoji
          ? laterOf(row.graded_at, a.grades_released_at ?? null)
          : null,
    });
  }
  return out;
};

// ─── Staff: read ───────────────────────────────────────────────────────────

export interface StaffHandInRow {
  /**
   * Whose row it is. On a team assignment a team's row carries the team here
   * (its id and name, no image) and its members in `team`.
   */
  student: { id: string; name: string | null; image: string | null };
  /** A team's row: the team and its members. Null for a student's row. */
  team: {
    id: string;
    name: string;
    members: { id: string; name: string | null; image: string | null }[];
  } | null;
  /** A team assignment, and no team of its set has this student. */
  noTeam: boolean;
  /**
   * A test student (a class creator's own "Student view"), or a team of test
   * students only: listed and opened like any row, and left out of every count.
   */
  isTestStudent: boolean;
  /** The viewer is this student, or a member of this team (staff also enrolled). */
  isOwn: boolean;
  /**
   * This student's due date: the deadline plus the hours they bought, as the
   * grade counts a missing hand-in (`handInGradeItem`). Null with no deadline.
   */
  dueAt: Date | null;
  /** How many comments this student's or team's thread holds. */
  comments: number;
  submission: {
    id: string;
    submittedAt: Date;
    submitCount: number;
    lateHours: number;
    isLateOverride: boolean;
    fileCount: number;
    bodyLength: number;
    /** Null while withheld (the viewer's own, unreleased). */
    gradeEmoji: string | null;
    hasFeedback: boolean;
    withheld: boolean;
  } | null;
}

/**
 * Every current STUDENT member of the classroom with their hand-in on one of
 * its hand-in assignments, or null when there is no such assignment. A test
 * student is listed and marked (`isTestStudent`); a caller that counts leaves
 * those rows out. Text and file bytes are never read here.
 */
export const listForStaff = async ({
  classroomId,
  assignmentId,
  viewerId,
}: {
  classroomId: string;
  assignmentId: string;
  viewerId: string;
}): Promise<{
  assignment: HandInAssignment;
  rows: StaffHandInRow[];
} | null> => {
  const assignment = await findHandInAssignment(classroomId, assignmentId);
  if (!assignment) return null;
  const prisma = getPrisma();
  const roster = await prisma.classroomMembership.findMany({
    where: { classroom_id: classroomId, role: 'STUDENT' },
    select: { is_test_student: true, user: { select: { id: true, name: true, image: true } } },
    orderBy: { user: { name: 'asc' } },
  });
  const testStudentIds = new Set(roster.filter(m => m.is_test_student).map(m => m.user.id));
  const studentIds = [...new Set(roster.map(m => m.user.id))];
  const teams = await teamsOfAssignment(classroomId, assignment);
  const [rows, hours] = await Promise.all([
    prisma.assignmentSubmission.findMany({
      where: {
        classroom_id: classroomId,
        assignment_id: assignmentId,
        ...(assignment.team_tag_id
          ? { team_id: { in: [...teams.teams.keys()] } }
          : { team_id: null, student_id: { in: studentIds } }),
      },
      select: {
        id: true,
        student_id: true,
        team_id: true,
        submitted_at: true,
        submit_count: true,
        is_late_override: true,
        grade_emoji: true,
        feedback: true,
        body: true,
        _count: { select: { files: true } },
      },
    }),
    netQuizExtensionHoursByStudent({
      classroomId,
      studentIds,
      assignmentIds: [assignmentId],
    }),
  ]);
  type Row = (typeof rows)[number];
  // How many comments each thread holds (a student may ask before handing in).
  const counted = await prisma.assignmentSubmissionComment.groupBy({
    by: ['student_id', 'team_id'],
    where: { classroom_id: classroomId, assignment_id: assignmentId },
    _count: { _all: true },
  });
  const commentsOf = new Map(counted.map(c => [c.team_id ?? c.student_id ?? '', c._count._all]));
  // A creator's own test student's hand-in reads like anyone's (not withheld).
  const viewerIsTestStudent = await isTestStudent(classroomId, viewerId);
  const hoursOf = (ids: readonly string[]) =>
    Math.max(0, ...ids.map(id => hours.get(id)?.get(assignmentId) ?? 0));
  const submissionOf = (row: Row | undefined, extensionHours: number, withheld: boolean) =>
    row
      ? {
          id: row.id,
          submittedAt: row.submitted_at,
          submitCount: row.submit_count,
          lateHours: handInLateHours({
            submittedAt: row.submitted_at,
            deadline: assignment.student_deadline,
            extensionHours,
            isLateOverride: row.is_late_override,
          }),
          isLateOverride: row.is_late_override,
          fileCount: row._count.files,
          bodyLength: row.body.length,
          gradeEmoji: withheld ? null : row.grade_emoji,
          hasFeedback: withheld ? false : Boolean(row.feedback),
          withheld,
        }
      : null;
  const out: StaffHandInRow[] = [];
  const people = new Map<string, { id: string; name: string | null; image: string | null }>();
  for (const { user } of roster) {
    if (!people.has(user.id)) {
      people.set(user.id, { id: user.id, name: user.name ?? null, image: user.image ?? null });
    }
  }

  if (assignment.team_tag_id) {
    // One row per team of the set, then the students no team of it has.
    const byTeam = new Map(rows.map(r => [r.team_id, r]));
    for (const team of teams.teams.values()) {
      // Its members who are students of the class now.
      const members = team.memberIds.flatMap(id => people.get(id) ?? []);
      const isOwn = !viewerIsTestStudent && team.memberIds.includes(viewerId);
      const withheld = withholdsOwnFeedback({
        isOwnSubmission: isOwn,
        gradesReleased: assignment.grades_released,
      });
      const extensionHours = hoursOf(team.memberIds);
      out.push({
        student: { id: team.id, name: team.name, image: null },
        team: { id: team.id, name: team.name, members },
        noTeam: false,
        isTestStudent: isTestOnly(team.memberIds, testStudentIds),
        isOwn,
        dueAt: effectiveDeadline(assignment.student_deadline, extensionHours),
        comments: commentsOf.get(team.id) ?? 0,
        submission: submissionOf(byTeam.get(team.id), extensionHours, withheld),
      });
    }
    for (const person of people.values()) {
      if (teams.teamOf.has(person.id)) continue;
      out.push({
        student: person,
        team: null,
        noTeam: true,
        isTestStudent: testStudentIds.has(person.id),
        isOwn: !viewerIsTestStudent && person.id === viewerId,
        dueAt: effectiveDeadline(assignment.student_deadline, hoursOf([person.id])),
        comments: 0,
        submission: null,
      });
    }
    return { assignment, rows: out };
  }

  const byStudent = new Map(rows.map(r => [r.student_id, r]));
  for (const person of people.values()) {
    const isOwn = !viewerIsTestStudent && person.id === viewerId;
    const withheld = withholdsOwnFeedback({
      isOwnSubmission: isOwn,
      gradesReleased: assignment.grades_released,
    });
    const extensionHours = hoursOf([person.id]);
    out.push({
      student: person,
      team: null,
      noTeam: false,
      isTestStudent: testStudentIds.has(person.id),
      isOwn,
      dueAt: effectiveDeadline(assignment.student_deadline, extensionHours),
      comments: commentsOf.get(person.id) ?? 0,
      submission: submissionOf(byStudent.get(person.id), extensionHours, withheld),
    });
  }
  return { assignment, rows: out };
};

export interface StaffHandInDetail {
  id: string;
  assignmentId: string;
  /** Whose hand-in: the student, or on a team's hand-in the team (id and name). */
  student: { id: string; name: string | null; image: string | null };
  /** A team's hand-in: the team, its members, and who handed it in last. */
  team: {
    id: string;
    name: string;
    members: { id: string; name: string | null; image: string | null }[];
    submittedBy: { id: string; name: string | null };
  } | null;
  isOwn: boolean;
  withheld: boolean;
  body: string;
  submittedAt: Date;
  firstSubmittedAt: Date;
  submitCount: number;
  lateHours: number;
  isLateOverride: boolean;
  gradeEmoji: string | null;
  gradedBy: { id: string; name: string | null } | null;
  gradedAt: Date | null;
  feedback: string | null;
  feedbackBy: { id: string; name: string | null } | null;
  feedbackAt: Date | null;
  files: HandInFile[];
}

/**
 * One hand-in of one hand-in assignment of the classroom, for its teaching
 * team, or null (another classroom's id, or a student no longer on the
 * roster, answers the same as a missing one).
 */
export const findForStaff = async ({
  classroomId,
  submissionId,
  viewerId,
}: {
  classroomId: string;
  submissionId: string;
  viewerId: string;
}): Promise<StaffHandInDetail | null> => {
  if (!isId(classroomId) || !isId(submissionId)) return null;
  const row = await getPrisma().assignmentSubmission.findFirst({
    where: {
      id: submissionId,
      classroom_id: classroomId,
      assignment: { type: 'SUBMISSION', module: { classroom_id: classroomId } },
      ...currentOwnerWhere(classroomId),
    },
    select: {
      id: true,
      assignment_id: true,
      student_id: true,
      team: {
        select: {
          id: true,
          name: true,
          memberships: {
            select: { user: { select: { id: true, name: true, image: true } } },
            orderBy: { user: { name: 'asc' } },
          },
        },
      },
      body: true,
      submitted_at: true,
      first_submitted_at: true,
      submit_count: true,
      is_late_override: true,
      grade_emoji: true,
      graded_at: true,
      feedback: true,
      feedback_at: true,
      graded_by: { select: { id: true, name: true } },
      feedback_by: { select: { id: true, name: true } },
      student: { select: { id: true, name: true, image: true } },
      team_id: true,
      assignment: { select: { student_deadline: true, grades_released: true, team_tag_id: true } },
      files: { select: FILE_SELECT, orderBy: NEWEST_FILE_FIRST },
    },
  });
  if (!row || !(await teamInSet(row.team_id, row.assignment.team_tag_id))) return null;
  const memberIds = row.team?.memberships.map(m => m.user.id) ?? [];
  const extensionHours = await ownerExtensionHours(
    classroomId,
    row.assignment_id,
    row.team
      ? { kind: 'team', team: { id: row.team.id, name: row.team.name, memberIds } }
      : { kind: 'student', studentId: row.student_id }
  );
  const isOwn =
    (row.team ? memberIds.includes(viewerId) : row.student_id === viewerId) &&
    !(await isTestStudent(classroomId, viewerId));
  const withheld = withholdsOwnFeedback({
    isOwnSubmission: isOwn,
    gradesReleased: row.assignment.grades_released,
  });
  return {
    id: row.id,
    assignmentId: row.assignment_id,
    student: row.team
      ? { id: row.team.id, name: row.team.name, image: null }
      : {
          id: row.student.id,
          name: row.student.name ?? null,
          image: row.student.image ?? null,
        },
    team: row.team
      ? {
          id: row.team.id,
          name: row.team.name,
          members: row.team.memberships.map(m => ({
            id: m.user.id,
            name: m.user.name ?? null,
            image: m.user.image ?? null,
          })),
          submittedBy: { id: row.student.id, name: row.student.name ?? null },
        }
      : null,
    isOwn,
    withheld,
    body: row.body,
    submittedAt: row.submitted_at,
    firstSubmittedAt: row.first_submitted_at,
    submitCount: row.submit_count,
    lateHours: handInLateHours({
      submittedAt: row.submitted_at,
      deadline: row.assignment.student_deadline,
      extensionHours,
      isLateOverride: row.is_late_override,
    }),
    isLateOverride: row.is_late_override,
    gradeEmoji: withheld ? null : row.grade_emoji,
    gradedBy: withheld ? null : row.graded_by,
    gradedAt: withheld ? null : row.graded_at,
    feedback: withheld ? null : row.feedback,
    feedbackBy: withheld ? null : row.feedback_by,
    feedbackAt: withheld ? null : row.feedback_at,
    files: row.files.map(toFile),
  };
};

// ─── Staff: write ──────────────────────────────────────────────────────────

/**
 * Why a staff write was refused:
 *   - `not_found`: no hand-in of a current student in this classroom;
 *   - `self`: the caller is the hand-in's student;
 *   - `not_on_scale`: the grade is not an emoji of the classroom's scale;
 *   - `too_long`: feedback over `SUBMISSION_FEEDBACK_MAX_CHARS`.
 */
export type HandInStaffRefusal = 'not_found' | 'self' | 'not_on_scale' | 'too_long';

export type HandInStaffOutcome =
  | { ok: true; changed: boolean; audit: ServiceAudit }
  | { ok: false; reason: HandInStaffRefusal; audit: ServiceAudit };

const refusedStaff = (reason: HandInStaffRefusal): HandInStaffOutcome => ({
  ok: false,
  reason,
  audit: NO_SERVICE_AUDIT,
});

/**
 * Lock one hand-in of the classroom (a current student's) inside `tx` and
 * read it back, or null. With `assignmentId`, only a hand-in of that
 * assignment (the grading page's own) answers.
 */
/**
 * Whether a hand-in is the caller's own: theirs, or their team's. The creator
 * may work on their own test student ("Student view").
 */
const isOwnForStaff = async (
  tx: Prisma.TransactionClient,
  classroomId: string,
  row: { student_id: string; team_id: string | null },
  callerId: string
): Promise<boolean> =>
  (row.team_id ? await isTeamMember(row.team_id, callerId, tx) : row.student_id === callerId) &&
  !(await isTestStudent(classroomId, callerId, tx));

const lockForStaff = async (
  tx: Prisma.TransactionClient,
  classroomId: string,
  submissionId: string,
  assignmentId?: string
) => {
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM assignment_submissions
     WHERE id = ${submissionId} AND classroom_id = ${classroomId}
     FOR UPDATE`;
  if (!locked[0]) return null;
  const row = await tx.assignmentSubmission.findFirst({
    where: {
      id: submissionId,
      classroom_id: classroomId,
      ...(assignmentId !== undefined ? { assignment_id: assignmentId } : {}),
      assignment: { type: 'SUBMISSION', module: { classroom_id: classroomId } },
      ...currentOwnerWhere(classroomId),
    },
    select: {
      id: true,
      assignment_id: true,
      student_id: true,
      team_id: true,
      grade_emoji: true,
      feedback: true,
      is_late_override: true,
      assignment: { select: { team_tag_id: true } },
    },
  });
  if (!row || !(await teamInSet(row.team_id, row.assignment.team_tag_id, tx))) return null;
  return row;
};

/**
 * Set (or, with null, clear) the grade of one hand-in: one emoji of the
 * classroom's scale, replacing any grade before it. Recorded for `actor`
 * (ASSIGNMENT_SUBMISSION, UPDATE: `field: 'grade'`, the emoji and the one it
 * replaced) when it changed.
 */
export const setGrade = async ({
  classroomId,
  submissionId,
  assignmentId,
  graderId,
  emoji,
  actor,
}: {
  classroomId: string;
  submissionId: string;
  /** The page's assignment: a hand-in of another one answers `not_found`. */
  assignmentId?: string;
  /** The session user. */
  graderId: string;
  emoji: string | null;
  actor: AuditActor | null;
}): Promise<HandInStaffOutcome> => {
  if (!isId(classroomId) || !isId(submissionId)) return refusedStaff('not_found');
  if (emoji !== null) {
    const scale = await findScaleByClassroomId(classroomId);
    if (typeof emoji !== 'string' || typeof scale[emoji] !== 'number') {
      return refusedStaff('not_on_scale');
    }
  }
  const result = await getPrisma().$transaction(async tx => {
    const row = await lockForStaff(tx, classroomId, submissionId, assignmentId);
    if (!row) return { refusal: 'not_found' as const };
    if (await isOwnForStaff(tx, classroomId, row, graderId)) return { refusal: 'self' as const };
    if (row.grade_emoji === emoji) return { row, changed: false };
    await tx.assignmentSubmission.update({
      where: { id: row.id },
      data:
        emoji === null
          ? { grade_emoji: null, graded_by_id: null, graded_at: null }
          : {
              grade_emoji: emoji,
              graded_by_id: graderId,
              graded_at: new Date(),
            },
      select: { id: true },
    });
    return { row, changed: true };
  });
  if ('refusal' in result) return refusedStaff(result.refusal!);
  if (!result.changed) return { ok: true, changed: false, audit: NO_SERVICE_AUDIT };
  await queueHandInSync(result.row);
  const audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'ASSIGNMENT_SUBMISSION',
    resourceId: submissionId,
    action: 'UPDATE',
    data: {
      field: 'grade',
      assignment_id: result.row.assignment_id,
      student_id: result.row.student_id,
      ...(result.row.team_id ? { team_id: result.row.team_id } : {}),
      emoji,
      previous: result.row.grade_emoji,
      cleared: emoji === null,
    },
  });
  return { ok: true, changed: true, audit };
};

/**
 * Write, replace or clear (blank) the feedback text of one hand-in, normalized
 * as submission feedback is (`normalizeSubmissionFeedback`). Recorded for
 * `actor` when it changed: `field: 'feedback'`, its length and the previous
 * one, never the text.
 */
export const setFeedback = async ({
  classroomId,
  submissionId,
  assignmentId,
  authorId,
  text,
  actor,
}: {
  classroomId: string;
  submissionId: string;
  /** The page's assignment: a hand-in of another one answers `not_found`. */
  assignmentId?: string;
  authorId: string;
  text: unknown;
  actor: AuditActor | null;
}): Promise<HandInStaffOutcome> => {
  if (!isId(classroomId) || !isId(submissionId)) return refusedStaff('not_found');
  const body = normalizeSubmissionFeedback(text);
  if (body.length > SUBMISSION_FEEDBACK_MAX_CHARS) return refusedStaff('too_long');
  const next = body === '' ? null : body;
  const result = await getPrisma().$transaction(async tx => {
    const row = await lockForStaff(tx, classroomId, submissionId, assignmentId);
    if (!row) return { refusal: 'not_found' as const };
    if (await isOwnForStaff(tx, classroomId, row, authorId)) return { refusal: 'self' as const };
    if ((row.feedback ?? null) === next) return { row, changed: false };
    await tx.assignmentSubmission.update({
      where: { id: row.id },
      data:
        next === null
          ? { feedback: null, feedback_by_id: null, feedback_at: null }
          : {
              feedback: next,
              feedback_by_id: authorId,
              feedback_at: new Date(),
            },
      select: { id: true },
    });
    return { row, changed: true };
  });
  if ('refusal' in result) return refusedStaff(result.refusal!);
  if (!result.changed) return { ok: true, changed: false, audit: NO_SERVICE_AUDIT };
  const audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'ASSIGNMENT_SUBMISSION',
    resourceId: submissionId,
    action: 'UPDATE',
    data: {
      field: 'feedback',
      assignment_id: result.row.assignment_id,
      student_id: result.row.student_id,
      ...(result.row.team_id ? { team_id: result.row.team_id } : {}),
      cleared: next === null,
      length: body.length,
      previous_length: result.row.feedback?.length ?? 0,
    },
  });
  return { ok: true, changed: true, audit };
};

/**
 * Waive (or restore) the late penalty of one hand-in. Recorded for `actor`
 * when it changed: `field: 'is_late_override'`, the value and the previous.
 */
export const setLateOverride = async ({
  classroomId,
  submissionId,
  assignmentId,
  callerId,
  value,
  actor,
}: {
  classroomId: string;
  submissionId: string;
  /** The page's assignment: a hand-in of another one answers `not_found`. */
  assignmentId?: string;
  callerId: string;
  value: boolean;
  actor: AuditActor | null;
}): Promise<HandInStaffOutcome> => {
  if (!isId(classroomId) || !isId(submissionId)) return refusedStaff('not_found');
  const result = await getPrisma().$transaction(async tx => {
    const row = await lockForStaff(tx, classroomId, submissionId, assignmentId);
    if (!row) return { refusal: 'not_found' as const };
    if (await isOwnForStaff(tx, classroomId, row, callerId)) return { refusal: 'self' as const };
    if (row.is_late_override === value) return { row, changed: false };
    await tx.assignmentSubmission.update({
      where: { id: row.id },
      data: { is_late_override: value },
      select: { id: true },
    });
    return { row, changed: true };
  });
  if ('refusal' in result) return refusedStaff(result.refusal!);
  if (!result.changed) return { ok: true, changed: false, audit: NO_SERVICE_AUDIT };
  await queueHandInSync(result.row);
  const audit = await recordForActor(actor, {
    classroomId,
    resourceType: 'ASSIGNMENT_SUBMISSION',
    resourceId: submissionId,
    action: 'UPDATE',
    data: {
      field: 'is_late_override',
      assignment_id: result.row.assignment_id,
      student_id: result.row.student_id,
      ...(result.row.team_id ? { team_id: result.row.team_id } : {}),
      value,
      previous: result.row.is_late_override,
    },
  });
  return { ok: true, changed: true, audit };
};

// ─── Files ─────────────────────────────────────────────────────────────────

export interface HandInFileDownload {
  filename: string;
  contentType: string;
  sizeBytes: number;
  /** Where the bytes are in the media bucket (`openFile`). */
  storageKey: string;
  submissionId: string;
  assignmentId: string;
  studentId: string;
  /** The viewer is the file's student (their own data: not a staff read). */
  isOwn: boolean;
}

/**
 * One file of a hand-in of the classroom with its bytes, for the hand-in's
 * student or a member of the teaching team (`viewerIsTeachingTeam`, as the
 * caller's gate found it), else null, the same answer as a missing file. A
 * student never gets another student's file; the teaching team gets only a
 * current STUDENT member's, as `findForStaff` reads them. The name is the
 * stored one made safe again (`handInFilename`), for the download header.
 */
export const findFileForDownload = async ({
  classroomId,
  fileId,
  viewerId,
  viewerIsTeachingTeam,
}: {
  classroomId: string;
  fileId: string;
  viewerId: string;
  viewerIsTeachingTeam: boolean;
}): Promise<HandInFileDownload | null> => {
  if (!isId(classroomId) || !isId(fileId)) return null;
  const file = await getPrisma().assignmentSubmissionFile.findFirst({
    where: {
      id: fileId,
      submission: {
        classroom_id: classroomId,
        assignment: {
          type: 'SUBMISSION',
          module: { classroom_id: classroomId },
        },
        ...(viewerIsTeachingTeam
          ? currentOwnerWhere(classroomId)
          : {
              // Their own, or their team's (a team of this classroom they are in now).
              OR: [
                { team_id: null, student_id: viewerId },
                {
                  team: {
                    classroom_id: classroomId,
                    memberships: { some: { user_id: viewerId } },
                  },
                },
              ],
            }),
      },
    },
    select: {
      filename: true,
      content_type: true,
      size_bytes: true,
      storage_key: true,
      submission: {
        select: {
          id: true,
          assignment_id: true,
          student_id: true,
          team_id: true,
          assignment: { select: { team_tag_id: true } },
          team: { select: { memberships: { where: { user_id: viewerId }, select: { id: true } } } },
        },
      },
    },
  });
  if (!file) return null;
  // A student gets a team's file only when that team is theirs on this
  // assignment (the team of its set they joined first), as every other read.
  if (!viewerIsTeachingTeam && file.submission.team_id) {
    const owner = ownerOf(
      file.submission.assignment,
      await teamsOfAssignment(classroomId, file.submission.assignment),
      viewerId
    );
    if (owner.kind !== 'team' || owner.team.id !== file.submission.team_id) return null;
    if (!(await isAcceptedStudent(classroomId, viewerId))) return null;
  }
  // Staff: a team's file only while the team is in the assignment's set.
  if (
    viewerIsTeachingTeam &&
    !(await teamInSet(file.submission.team_id, file.submission.assignment.team_tag_id))
  ) {
    return null;
  }
  return {
    filename: handInFilename(file.filename),
    contentType: file.content_type,
    sizeBytes: file.size_bytes,
    storageKey: file.storage_key,
    submissionId: file.submission.id,
    assignmentId: file.submission.assignment_id,
    studentId: file.submission.student_id,
    isOwn: file.submission.team
      ? file.submission.team.memberships.length > 0
      : file.submission.student_id === viewerId,
  };
};

/**
 * The bytes of a file `findFileForDownload` answered, as a stream, or null when
 * the bucket has no object at its key (reported). Throws a 503-shaped error on
 * a deployment with no bucket.
 */
export const openFile = async (
  file: Pick<HandInFileDownload, 'storageKey'>
): Promise<{ body: ReadableStream<Uint8Array>; length: number | null } | null> => {
  const opened = await (await storedFiles()).openObject(file.storageKey);
  if (!opened) {
    reportError(new Error('A hand-in file has no object in the bucket'), {
      surface: 'handin.open-file',
    });
  }
  return opened;
};

// ─── Dashboard ─────────────────────────────────────────────────────────────

/**
 * Each published hand-in assignment of the classroom that has work handed in,
 * with the share of it graded (a team's hand-in counts once): the staff
 * dashboard's "Needs grading". Counts only, no grade; scoped to the classroom
 * and to owners still in it, test students left out, and the viewer's own
 * hand-in or their team's too: its share would tell staff also enrolled that
 * theirs is graded before the release.
 */
export const gradingProgressForStaff = async (
  classroomId: string,
  viewerId: string
): Promise<{ id: string; title: string; progress: number }[]> => {
  if (!isId(classroomId) || !isId(viewerId)) return [];
  const prisma = getPrisma();
  const where = {
    classroom_id: classroomId,
    assignment: {
      type: 'SUBMISSION' as const,
      is_published: true,
      module: { classroom_id: classroomId },
    },
    AND: [
      realOwnerWhere(classroomId),
      {
        OR: [
          { team_id: null, student_id: { not: viewerId } },
          { team: { memberships: { none: { user_id: viewerId } } } },
        ],
      },
    ],
  };
  const [all, graded] = await Promise.all([
    prisma.assignmentSubmission.groupBy({ by: ['assignment_id'], where, _count: { _all: true } }),
    prisma.assignmentSubmission.groupBy({
      by: ['assignment_id'],
      where: { ...where, grade_emoji: { not: null } },
      _count: { _all: true },
    }),
  ]);
  if (all.length === 0) return [];
  const gradedOf = new Map(graded.map(g => [g.assignment_id, g._count._all]));
  const titles = await prisma.assignment.findMany({
    where: { id: { in: all.map(a => a.assignment_id) }, module: { classroom_id: classroomId } },
    select: { id: true, title: true },
    orderBy: [{ student_deadline: 'asc' }, { title: 'asc' }],
  });
  const total = new Map(all.map(a => [a.assignment_id, a._count._all]));
  return titles.map(a => ({
    id: a.id,
    title: a.title,
    progress: ((gradedOf.get(a.id) ?? 0) / (total.get(a.id) ?? 1)) * 100,
  }));
};

/** A hand-in assignment with work a grader can grade now. */
export interface WaitingHandIns {
  id: string;
  title: string;
  /** Hand-ins with no grade (a team's counts once). */
  waiting: number;
  /** When the one waiting longest was handed in. */
  oldestSubmittedAt: Date;
}

/**
 * Each published hand-in assignment of the classroom with ungraded work, the
 * longest waiting first: the assistant dashboard's "To grade". Hand-ins have no
 * assigned grader, so every member of the teaching team gets the same list,
 * less their own hand-in or their team's (nobody grades their own). Only work
 * its grading page lists: owners still in the classroom, a team still in the
 * assignment's set. Test students left out. Counts and dates only; no name, no
 * text.
 */
export const waitingForStaff = async (
  classroomId: string,
  viewerId: string
): Promise<WaitingHandIns[]> => {
  if (!isId(classroomId) || !isId(viewerId)) return [];
  const rows = await getPrisma().assignmentSubmission.findMany({
    where: {
      classroom_id: classroomId,
      grade_emoji: null,
      assignment: {
        type: 'SUBMISSION',
        is_published: true,
        module: { classroom_id: classroomId },
      },
      ...realOwnerWhere(classroomId),
    },
    select: {
      student_id: true,
      submitted_at: true,
      team: {
        select: { tags: { select: { tag_id: true } }, memberships: { select: { user_id: true } } },
      },
      assignment: { select: { id: true, title: true, team_tag_id: true } },
    },
    orderBy: [{ submitted_at: 'asc' }, { id: 'asc' }],
  });
  const viewerIsTestStudent = await isTestStudent(classroomId, viewerId);
  const out = new Map<string, WaitingHandIns>();
  for (const { assignment, team, student_id, submitted_at } of rows) {
    // As the grading page lists it: a team's on a team assignment, while its
    // team is in the set; a student's on an individual one.
    const listed = team
      ? team.tags.some(t => t.tag_id === assignment.team_tag_id)
      : assignment.team_tag_id === null;
    const isOwn =
      !viewerIsTestStudent &&
      (team ? team.memberships.some(m => m.user_id === viewerId) : student_id === viewerId);
    if (!listed || isOwn) continue;
    const entry = out.get(assignment.id);
    if (entry) entry.waiting += 1;
    else {
      out.set(assignment.id, {
        id: assignment.id,
        title: assignment.title,
        waiting: 1,
        oldestSubmittedAt: submitted_at,
      });
    }
  }
  return [...out.values()];
};

// ─── Gradebook ─────────────────────────────────────────────────────────────

/**
 * assignment id → student id → whether that student handed in, for the
 * gradebook's hand-in cells (the grade itself comes from the grade items).
 * Ids and dates only, no text; scoped to the classroom. The viewer's own
 * hand-in (staff also enrolled) reads ungraded while its grades are
 * unreleased (`withholdsOwnFeedback`).
 */
export const submittedForGradebook = async (
  classroomId: string,
  { viewerId }: { viewerId?: string } = {}
): Promise<Record<string, Record<string, { submitted: true; graded: boolean }>>> => {
  if (!isId(classroomId)) return {};
  const rows = await getPrisma().assignmentSubmission.findMany({
    where: {
      classroom_id: classroomId,
      assignment: { module: { classroom_id: classroomId } },
    },
    select: {
      assignment_id: true,
      student_id: true,
      team_id: true,
      grade_emoji: true,
      assignment: { select: { grades_released: true, team_tag_id: true } },
    },
  });
  // A team's hand-in is each of its members': the members the set gives it now.
  const teamSets = await loadHandInTeams(
    classroomId,
    rows.map(row => row.assignment.team_tag_id)
  );
  const out: Record<string, Record<string, { submitted: true; graded: boolean }>> = {};
  // A creator's own test student's hand-ins are not withheld from them.
  const viewerIsTestStudent =
    viewerId !== undefined && isId(viewerId) && (await isTestStudent(classroomId, viewerId));
  for (const row of rows) {
    const set = row.assignment.team_tag_id ? teamSets.get(row.assignment.team_tag_id) : undefined;
    // A hand-in that does not match its assignment (a team's on an individual
    // one, or the reverse) is nobody's.
    if (Boolean(row.team_id) !== Boolean(row.assignment.team_tag_id)) continue;
    const owners = row.team_id
      ? [...(set?.teamOf ?? [])].filter(([, teamId]) => teamId === row.team_id).map(([id]) => id)
      : [row.student_id];
    for (const studentId of owners) {
      (out[row.assignment_id] ??= {})[studentId] = {
        submitted: true,
        graded:
          row.grade_emoji !== null &&
          !withholdsOwnFeedback({
            // Their own, or their team's: a teammate's cell carries the same grade.
            isOwnSubmission:
              viewerId !== undefined && owners.includes(viewerId) && !viewerIsTestStudent,
            gradesReleased: row.assignment.grades_released,
          }),
      };
    }
  }
  return out;
};

// ─── Grade items ───────────────────────────────────────────────────────────

/**
 * user id → that student's hand-in grade items (`handInGradeItem`), batched:
 * the classroom's published hand-in assignments open to students, its STUDENT
 * roster (or `userIds` among it), their hand-ins, the hours bought, the late
 * penalty and the scale. With `releasedOnly`, only assignments whose grades
 * are released count (a student's own estimate: an unreleased grade and an
 * unreleased missing-work zero are both left out). With `viewerId`, the same
 * holds for that one student (a staff member also enrolled reading the
 * gradebook: their own hand-ins count only once released, as
 * `withholdsOwnFeedback` decides). Every read is scoped to the classroom. A
 * student with no item has no key.
 */
export const loadHandInGradeItems = async ({
  classroomId,
  userIds,
  releasedOnly = false,
  viewerId,
  now = new Date(),
}: {
  classroomId: string;
  userIds?: readonly string[];
  releasedOnly?: boolean;
  viewerId?: string;
  now?: Date;
}): Promise<Map<string, GradedItem[]>> => {
  const byUser = new Map<string, GradedItem[]>();
  if (userIds && userIds.length === 0) return byUser;
  const prisma = getPrisma();
  const assignments = await prisma.assignment.findMany({
    where: {
      type: 'SUBMISSION',
      is_published: true,
      module: { classroom_id: classroomId },
      ...(releasedOnly ? { grades_released: true } : {}),
    },
    select: ASSIGNMENT_SELECT,
  });
  const open = assignments.filter(a => openToStudents(a, now, { quizzesVisible: false }));
  if (open.length === 0) return byUser;

  const [roster, settings, emojiScale] = await Promise.all([
    prisma.classroomMembership.findMany({
      where: {
        classroom_id: classroomId,
        role: 'STUDENT',
        ...(userIds ? { user_id: { in: [...userIds] } } : {}),
      },
      select: { user_id: true },
    }),
    prisma.classroomSettings.findUnique({
      where: { classroom_id: classroomId },
      select: { late_penalty_points_per_hour: true },
    }),
    findScaleByClassroomId(classroomId),
  ]);
  const studentIds = [...new Set(roster.map(m => m.user_id))];
  if (studentIds.length === 0) return byUser;
  const assignmentIds = open.map(a => a.id);
  const teamSets = await loadHandInTeams(
    classroomId,
    open.map(a => a.team_tag_id)
  );
  // Teammates outside `userIds` count too: a team's hours are the most any member bought.
  const hourStudentIds = [
    ...new Set([
      ...studentIds,
      ...[...teamSets.values()].flatMap(set => [...set.teams.values()].flatMap(t => t.memberIds)),
    ]),
  ];
  const [rows, hours] = await Promise.all([
    prisma.assignmentSubmission.findMany({
      where: {
        classroom_id: classroomId,
        assignment_id: { in: assignmentIds },
        OR: [{ team_id: null, student_id: { in: studentIds } }, { team_id: { not: null } }],
      },
      select: {
        assignment_id: true,
        student_id: true,
        team_id: true,
        submitted_at: true,
        grade_emoji: true,
        is_late_override: true,
      },
    }),
    netQuizExtensionHoursByStudent({ classroomId, studentIds: hourStudentIds, assignmentIds }),
  ]);
  const key = (a: string, b: string) => `${a}\u0000${b}`;
  // Keyed by assignment and owner: `s:<student id>` or `t:<team id>`.
  const rowByKey = new Map(
    rows.map(r => [key(r.assignment_id, r.team_id ? `t:${r.team_id}` : `s:${r.student_id}`), r])
  );
  const latePenaltyPerHour = settings?.late_penalty_points_per_hour ?? 0;
  // A creator's own test student's grades are not withheld from them.
  const viewerIsTestStudent =
    viewerId !== undefined && isId(viewerId) && (await isTestStudent(classroomId, viewerId));
  for (const studentId of studentIds) {
    const items: GradedItem[] = [];
    for (const assignment of open) {
      // A team assignment: the team's hand-in and hours. With no team, the
      // student has no hand-in (it counts as missing once past due).
      const set = assignment.team_tag_id ? teamSets.get(assignment.team_tag_id) : undefined;
      const team = set?.teams.get(set.teamOf.get(studentId) ?? '');
      // The viewer's own hand-in, or their team's (a teammate's item carries
      // the same grade), counts only once released.
      const isOwn =
        viewerId !== undefined &&
        !viewerIsTestStudent &&
        (studentId === viewerId || Boolean(team?.memberIds.includes(viewerId)));
      if (
        withholdsOwnFeedback({ isOwnSubmission: isOwn, gradesReleased: assignment.grades_released })
      ) {
        continue;
      }
      const ownerKey = assignment.team_tag_id ? (team ? `t:${team.id}` : null) : `s:${studentId}`;
      const hourIds = team ? team.memberIds : [studentId];
      const item = handInGradeItem({
        assignment,
        submission: ownerKey ? (rowByKey.get(key(assignment.id, ownerKey)) ?? null) : null,
        extensionHours: Math.max(0, ...hourIds.map(id => hours.get(id)?.get(assignment.id) ?? 0)),
        latePenaltyPerHour,
        emojiScale,
        now,
      });
      if (item) items.push(item);
    }
    if (items.length > 0) byUser.set(studentId, items);
  }
  return byUser;
};

/**
 * Every non-repo grade item the course grade counts, per student: quiz items
 * (`loadQuizGradeItems`) and hand-in items (`loadHandInGradeItems`), merged.
 * `releasedHandInsOnly` for a student's own estimate; `viewerId` for a staff
 * read of every student (the viewer's own hand-ins count only once released).
 */
export const loadGradeItems = async ({
  classroomId,
  quizzesVisible,
  userIds,
  releasedHandInsOnly = false,
  viewerId,
  now,
}: {
  classroomId: string;
  quizzesVisible: boolean;
  userIds?: readonly string[];
  releasedHandInsOnly?: boolean;
  viewerId?: string;
  now?: Date;
}): Promise<Map<string, GradedItem[]>> => {
  const [quiz, handIns] = await Promise.all([
    loadQuizGradeItems({ classroomId, quizzesVisible, userIds, now }),
    loadHandInGradeItems({
      classroomId,
      userIds,
      releasedOnly: releasedHandInsOnly,
      viewerId,
      now,
    }),
  ]);
  const merged = new Map<string, GradedItem[]>();
  for (const map of [quiz, handIns]) {
    for (const [userId, items] of map) {
      merged.set(userId, [...(merged.get(userId) ?? []), ...items]);
    }
  }
  return merged;
};
