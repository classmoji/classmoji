/**
 * The LMS grade passback: what one (item, student) pair's score is, and
 * posting it to every grade target of the pair. Run by the `lti-grade-sync`
 * task (queued by `ltiGradeQueue.ts`), never in a request.
 *
 * The score is the gradebook's own number (`gradebookCellValue`), out of 100,
 * rounded to one decimal as the gradebook export rounds:
 * - a REPO assignment, once its grades are released; unreleasing posts
 *   nothing, so the LMS keeps what it had. An open submission past its
 *   deadline is the gradebook's "Missing" 0; a student with no submission row
 *   (no repo made for them, a team repo's student on no team) gets nothing,
 *   as the gradebook shows that cell empty and the course grade leaves it out;
 * - a QUIZ assignment, as soon as an attempt counts (a quiz shows its score at
 *   completion; there is no release), while quizzes are visible in the class;
 * - a SUBMISSION assignment (hand-ins), once its grades are released: the
 *   student's hand-in, or their team's. Nothing handed in by the deadline (the
 *   team's, with the most hours any member bought) is the gradebook's
 *   "Missing" 0, a student on no team included;
 * - a FORM assignment: nothing (forms carry no grade);
 * - a page: 100 once complete (every checkable heading and student check list
 *   item ticked; a page whose body has none is complete once opened from the
 *   LMS). A page whose body cannot be read (no `content.json`, a legacy HTML
 *   page, a read that fails) posts nothing.
 * With the score goes when the work was handed in: the time Classmoji measures
 * its lateness from (`gradedAs`), so the LMS does not date it by the grading.
 * An unpublished assignment or a draft page posts nothing. A score that went
 * away (a removed grade) clears the LMS score, only when one was sent.
 *
 * Each target is checked again when the run posts: its course link, install
 * and platform approved and not disabled, the item in the link's classroom,
 * the student an accepted STUDENT there, the line item on the install's API
 * origin. A score equal to the last one sent to that target is not posted
 * again. A posted score is stored with its computation time under a
 * conditional write (an older computation never overwrites a newer one) and
 * recorded as a system audit row. A score the LMS refused as such (a 4xx
 * other than 401 and 403, `refusesScore`) is stored on the target for staff
 * to see, and the daily reconcile run sends it again; an auth or permission
 * answer is not stored. A 404 or 422 whose line item a read answers 404 means
 * the LMS removed it, and nothing is sent to it: a column is marked gone
 * (`column_gone`) until a course sync finds it again or staff have it made
 * again; a launch target's refusal is stored as `gone` (`line_item_gone`)
 * until a launch names a line item again.
 */

import { randomUUID } from 'node:crypto';
import getPrisma from '@classmoji/database';
import { Prisma } from '@classmoji/database/client';
import { checkTargetIds } from '@classmoji/page-schema/sections';
import {
  gradebookCellValue,
  openToStudents,
  type GitRepoAssignment,
  type OrganizationSettings,
} from '@classmoji/utils';
import { recordSystem } from './audit.service.ts';
import { getClassroomSettingsForServer } from './classroom.service.ts';
import { findByClassroomId as findEmojiMappingsByClassroomId } from './emojiMapping.service.ts';
import { quizzesVisible } from './entitlement.service.ts';
import {
  AgsError,
  SCORE_MAXIMUM,
  lineItemExists,
  postScore,
  refusesScore,
  type AgsFetchSeams,
} from './ltiAgs.ts';
import {
  isGradeSyncScope,
  LTI_GRADE_SYNC_TASK_ID,
  pairKey,
  pairsFor,
  scopeWhere,
  syncTriggerOptions,
  withTimeLimit,
  type GradePair,
  type GradeSyncScope,
} from './ltiGradeQueue.ts';
import { lmsCallOrigin } from './ltiLaunch.service.ts';
import { platformStamp } from './lti.service.ts';
import { loadPageContent, type PageWithContentRepo } from './pageContent.service.ts';
import { loadHandInGradeItems } from './assignmentSubmission.service.ts';
import { loadQuizGradeItems } from './quizGradeItems.service.ts';

export const LTI_GRADE_AUDIT_SOURCE = LTI_GRADE_SYNC_TASK_ID;
/** A page's score once complete. */
export const PAGE_COMPLETE_SCORE = 100;

type Db = ReturnType<typeof getPrisma>;

const round1 = (value: number) => Math.round(value * 10) / 10;

/** The assignment types a grade is posted for (a form carries none). */
const GRADED_TYPES: readonly string[] = ['REPO', 'QUIZ', 'SUBMISSION'];

/** Why a pair or a target posted nothing. */
export type SkipReason =
  | 'item_gone'
  | 'unpublished'
  | 'unreleased'
  | 'quizzes_hidden'
  | 'no_grade'
  | 'unreadable'
  | 'not_set_up'
  | 'other_classroom'
  | 'not_student'
  | 'off_origin'
  | 'sync_off'
  | 'placed_item'
  | 'unmatched'
  | 'column_gone'
  | 'line_item_gone'
  | 'same_score'
  | 'stale';

/**
 * What a pair posts: its score (null clears it) and when the scored work was
 * handed in, null when there is none (no score, a missed deadline's 0, staff
 * grading work never handed in).
 */
export type PairScore = { score: number | null; handedInAt: Date | null } | { skip: SkipReason };

/** Seams for tests: the clock, the page body, the AGS call. */
export interface PassbackDeps {
  db?: Db;
  now?: () => Date;
  /** The page's BlockNote blocks (`pageBlocks`): null when it has none; a failed read rejects. */
  loadBlocks?: (page: PageWithContentRepo) => Promise<unknown>;
  post?: typeof postScore;
  /** Whether a target's line item is in the LMS (`lineItemExists`), read after a 404 or 422. */
  lineItemExists?: typeof lineItemExists;
  agsSeams?: AgsFetchSeams;
}

/**
 * A page's body: the block list its `content.json` holds. Null when it has
 * none (no file, a legacy HTML page, a body that is not a block list); a read
 * that fails rejects (a body that is not JSON included).
 */
export async function pageBlocks(page: PageWithContentRepo): Promise<unknown[] | null> {
  const content = await loadPageContent(page, { skipCache: true });
  return content.format === 'json' && Array.isArray(content.blocks) ? content.blocks : null;
}

/**
 * A page body read that failed (a 5xx, a body that is not JSON): thrown, so the
 * sync task's retry reads it again. A page with no body is a skip instead.
 */
export class PageReadError extends Error {
  readonly pageId: string;
  constructor(pageId: string, cause: unknown) {
    super('The page body could not be read', { cause });
    this.name = 'PageReadError';
    this.pageId = pageId;
  }
}

/** The item of a pair: an assignment or a page. */
type Item = { assignmentId: string } | { pageId: string };

const itemOf = (pair: GradePair): Item =>
  'assignmentId' in pair ? { assignmentId: pair.assignmentId } : { pageId: pair.pageId };

/**
 * The score one pair posts now, read in `classroomId` only: the item must be
 * that classroom's. `{ skip }` when nothing is to be posted (the LMS keeps
 * what it has).
 */
export async function pairScore(
  pair: GradePair,
  classroomId: string,
  deps: PassbackDeps = {}
): Promise<PairScore> {
  const scores = await itemScores(itemOf(pair), classroomId, [pair.userId], deps);
  return scores.get(pair.userId)!;
}

/**
 * `pairScore` for several students of one item at once (the reconcile run
 * reads a whole item's targets in one go): one answer per user id.
 */
export async function itemScores(
  item: Item,
  classroomId: string,
  userIds: readonly string[],
  deps: PassbackDeps = {}
): Promise<Map<string, PairScore>> {
  const db = deps.db ?? getPrisma();
  const users = [...new Set(userIds)];
  const all = (value: PairScore) => new Map(users.map(id => [id, value]));
  if (users.length === 0) return new Map();
  if ('pageId' in item) return pageScores(item.pageId, classroomId, users, db, deps);

  const assignment = await db.assignment.findFirst({
    where: { id: item.assignmentId, module: { classroom_id: classroomId } },
    select: {
      id: true,
      type: true,
      is_published: true,
      release_at: true,
      repository: { select: { is_published: true } },
      grades_released: true,
      student_deadline: true,
    },
  });
  if (!assignment) return all({ skip: 'item_gone' });
  if (!GRADED_TYPES.includes(assignment.type)) return all({ skip: 'no_grade' });
  if (assignment.type === 'QUIZ' && !(await quizzesVisible(classroomId))) {
    return all({ skip: 'quizzes_hidden' });
  }
  // Only what students can see (the coursework rule every student surface
  // reads): the assignment published, a REPO's repository published, a QUIZ
  // or a SUBMISSION released.
  const now = deps.now?.() ?? new Date();
  if (!openToStudents(assignment, now, { quizzesVisible: true })) {
    return all({ skip: 'unpublished' });
  }

  if (assignment.type === 'QUIZ') {
    const items = await loadQuizGradeItems({ classroomId, quizzesVisible: true, userIds: users });
    return new Map(
      users.map(id => {
        const graded = (items.get(id) ?? []).find(i => i.assignment_id === assignment.id);
        return [
          id,
          gradedAs(
            cell({ type: 'QUIZ', item: graded, emojiMappings: {}, settings: {} as never }),
            graded?.handed_in_at
          ),
        ];
      })
    );
  }
  if (!assignment.grades_released) return all({ skip: 'unreleased' });
  if (assignment.type === 'SUBMISSION') {
    const items = await loadHandInGradeItems({
      classroomId,
      userIds: users,
      releasedOnly: true,
      now,
    });
    return new Map(
      users.map(id => {
        const item = (items.get(id) ?? []).find(i => i.assignment_id === assignment.id);
        const score = cell({
          type: 'SUBMISSION',
          item,
          emojiMappings: {},
          settings: {} as never,
        });
        return [id, gradedAs(score, item?.handed_in_at)];
      })
    );
  }

  // Each student's submission: their own repo's, or a team's they are in, in
  // this classroom, the oldest. The includes are the ones the gradebook reads,
  // so the database client adds the same late and zero fields.
  const [submissions, emojiMappings, settingsRow] = await Promise.all([
    db.gitRepoAssignment.findMany({
      where: {
        assignment_id: assignment.id,
        git_repo: {
          classroom_id: classroomId,
          OR: [
            { student_id: { in: users } },
            {
              team: {
                classroom_id: classroomId,
                memberships: { some: { user_id: { in: users } } },
              },
            },
          ],
        },
      },
      include: {
        assignment: true,
        grades: true,
        token_transactions: true,
        git_repo: {
          select: {
            student_id: true,
            team: { select: { classroom_id: true, memberships: { select: { user_id: true } } } },
          },
        },
      },
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
    }),
    findEmojiMappingsByClassroomId(classroomId) as Promise<Record<string, number>>,
    getClassroomSettingsForServer(classroomId),
  ]);
  const settings = {
    late_penalty_points_per_hour: Number(settingsRow?.late_penalty_points_per_hour ?? 0),
  } as OrganizationSettings;
  const scores = new Map<string, PairScore>();
  for (const id of users) {
    const submission = submissions.find(
      s =>
        s.git_repo.student_id === id ||
        (s.git_repo.team?.classroom_id === classroomId &&
          s.git_repo.team.memberships.some(m => m.user_id === id))
    );
    // No submission row: the gradebook's "–", so nothing (a clear where a
    // score was sent, as when a team or repo is deleted).
    const score = submission
      ? cell({
          type: 'REPO',
          submission: submission as unknown as GitRepoAssignment,
          emojiMappings,
          settings,
        })
      : null;
    scores.set(id, gradedAs(score, submission?.closed_at));
  }
  return scores;
}

/** The cell's value as a score: between 0 and the maximum (an emoji mapped past 100 posts 100), to 0.1. */
function cell(input: Parameters<typeof gradebookCellValue>[0]): number | null {
  const value = gradebookCellValue(input);
  return value === null || !Number.isFinite(value)
    ? null
    : round1(Math.min(SCORE_MAXIMUM, Math.max(0, value)));
}

/** A score with when its work was handed in; a clear has no such time. */
const gradedAs = (
  score: number | null,
  handedInAt: Date | string | null | undefined
): { score: number | null; handedInAt: Date | null } => ({
  score,
  handedInAt: score !== null && handedInAt ? new Date(handedInAt) : null,
});

async function pageScores(
  pageId: string,
  classroomId: string,
  users: string[],
  db: Db,
  deps: PassbackDeps
): Promise<Map<string, PairScore>> {
  const all = (value: PairScore) => new Map(users.map(id => [id, value]));
  const page = await db.page.findFirst({
    where: { id: pageId, classroom_id: classroomId },
    include: { classroom: { include: { git_organization: true } } },
  });
  if (!page) return all({ skip: 'item_gone' });
  if (page.is_draft) return all({ skip: 'unpublished' });
  // Read from the whole body (locked sections included): a check target
  // inside a locked section counts once the student has unlocked and ticked it.
  // Only a body read can be complete: none, or a read that fails, posts nothing.
  // A read that fails throws `PageReadError`: the sync task is retried, and the
  // reconcile run counts it as `unreadable`.
  let blocks: unknown;
  try {
    blocks = await (deps.loadBlocks ?? pageBlocks)(page as unknown as PageWithContentRepo);
  } catch (error) {
    throw new PageReadError(page.id, error);
  }
  if (!Array.isArray(blocks)) return all({ skip: 'unreadable' });
  const targets = [...new Set(checkTargetIds(blocks))];
  if (targets.length === 0) {
    // Complete once opened from the LMS: the first launch of the page.
    const opened = await db.ltiGradeTarget.groupBy({
      by: ['user_id'],
      where: { page_id: page.id, user_id: { in: users } },
      _min: { created_at: true },
    });
    const at = new Map(opened.map(row => [row.user_id, row._min.created_at]));
    return new Map(users.map(id => [id, gradedAs(PAGE_COMPLETE_SCORE, at.get(id))]));
  }
  const ticked = await db.pageSectionCheck.groupBy({
    by: ['user_id'],
    where: { page_id: page.id, user_id: { in: users }, block_id: { in: targets } },
    _count: { _all: true },
    _max: { checked_at: true },
  });
  const checks = new Map(ticked.map(row => [row.user_id, row]));
  return new Map(
    users.map(id => {
      const own = checks.get(id);
      const complete = (own?._count._all ?? 0) >= targets.length;
      return [id, gradedAs(complete ? PAGE_COMPLETE_SCORE : null, own?._max.checked_at)];
    })
  );
}

/** A grade target with the course link, install, platform and column its gates read. */
type TargetWithLink = Prisma.LtiGradeTargetGetPayload<{
  include: {
    course_link: { include: { install: true; platform: true } };
    column: { select: { gone_at: true } };
  };
}>;

const TARGET_INCLUDE = {
  course_link: { include: { install: true, platform: true } },
  column: { select: { gone_at: true } },
} as const;

/**
 * Why a target posts nothing whatever its score: its course link, install or
 * platform not approved or switched off (`not_set_up`), a gradebook column's
 * target while its link's gradebook sync is off (`sync_off`), its refusal
 * stored as `gone` (`line_item_gone`: the LMS removed its line item), or its
 * line item on no origin `lmsCallOrigin` calls (`off_origin`, recorded by the sync
 * task's log and counted by the reconcile run). Null when it is open.
 */
function targetGate(target: TargetWithLink): SkipReason | null {
  const link = target.course_link;
  if (
    !link.approved_at ||
    link.disabled_at ||
    !link.install.approved_at ||
    link.install.disabled_at ||
    link.platform.disabled_at
  ) {
    return 'not_set_up';
  }
  if (target.column_id && !link.gradebook_sync) return 'sync_off';
  if (target.refused_reason === 'gone') return 'line_item_gone';
  return lmsCallOrigin(target.lineitem_url, link.install, link.platform) ? null : 'off_origin';
}

/**
 * The gradebook column targets among `targets` that post nothing whatever
 * their score, each with why:
 * - `placed_item`: the student launched that assignment as an LMS item of
 *   the same course link (a launch target), so the item gets the score. A
 *   launch target whose line item the LMS removed (refused `gone`) places
 *   nothing: the column gets the score until a launch makes a live one;
 * - `column_gone`: the LMS answered that the column's line item is gone;
 * - `unmatched`: the roster does not pair the target's LMS user with its
 *   student. Its row (the link, the target's user key) is not matched by a
 *   launch or staff to that student, is dropped, or names another LMS user;
 *   or a launch in the course paired the student with another LMS user; or a
 *   launch in the class paired the LMS user with another student.
 * Read when a pair's targets are read and again for each column target just
 * before its post, and by the reconcile run (the deadline run's query holds
 * the same rule), so a score never reaches an LMS user a newer launch or
 * match moved away from before the next course sync deletes the target.
 */
async function closedColumnTargets(
  db: Pick<Db, 'ltiGradeTarget' | 'ltiRosterMember' | 'ltiCourseIdentity' | 'ltiClassroomIdentity'>,
  targets: readonly Pick<
    TargetWithLink,
    | 'id'
    | 'column_id'
    | 'column'
    | 'course_link_id'
    | 'course_link'
    | 'assignment_id'
    | 'user_id'
    | 'user_key'
    | 'lms_user_id'
  >[]
): Promise<Map<string, SkipReason>> {
  const closed = new Map<string, SkipReason>();
  const columns = targets.filter(t => t.column_id && t.assignment_id);
  if (columns.length === 0) return closed;
  const [launched, rows, courseIds, classIds] = await Promise.all([
    db.ltiGradeTarget.findMany({
      where: {
        resource_link_id: { not: null },
        OR: columns.map(t => ({
          course_link_id: t.course_link_id,
          assignment_id: t.assignment_id,
          user_id: t.user_id,
        })),
      },
      select: { course_link_id: true, assignment_id: true, user_id: true, refused_reason: true },
    }),
    db.ltiRosterMember.findMany({
      where: {
        OR: columns.map(t => ({ course_link_id: t.course_link_id, user_key: t.user_key })),
      },
      select: {
        course_link_id: true,
        user_key: true,
        lms_user_id: true,
        match: true,
        matched_user_id: true,
        dropped_at: true,
      },
    }),
    db.ltiCourseIdentity.findMany({
      where: {
        OR: columns.map(t => ({ course_link_id: t.course_link_id, user_id: t.user_id })),
      },
      select: { course_link_id: true, user_id: true, user_key: true },
    }),
    db.ltiClassroomIdentity.findMany({
      where: {
        user_id: { not: null },
        OR: columns.map(t => ({
          classroom_id: t.course_link.classroom_id,
          user_key: t.user_key,
        })),
      },
      select: { classroom_id: true, user_id: true, user_key: true },
    }),
  ]);
  const placed = new Set(
    launched
      .filter(t => t.refused_reason !== 'gone')
      .map(t => `${t.course_link_id}:${t.assignment_id}:${t.user_id}`)
  );
  const row = new Map(rows.map(r => [`${r.course_link_id}:${r.user_key}`, r]));
  const courseKey = new Map(courseIds.map(c => [`${c.course_link_id}:${c.user_id}`, c.user_key]));
  const classUser = new Map(classIds.map(c => [`${c.classroom_id}:${c.user_key}`, c.user_id]));
  for (const t of columns) {
    if (placed.has(`${t.course_link_id}:${t.assignment_id}:${t.user_id}`)) {
      closed.set(t.id, 'placed_item');
      continue;
    }
    if (t.column?.gone_at) {
      closed.set(t.id, 'column_gone');
      continue;
    }
    const member = row.get(`${t.course_link_id}:${t.user_key}`);
    const launchedAs = courseKey.get(`${t.course_link_id}:${t.user_id}`);
    const pairedTo = classUser.get(`${t.course_link.classroom_id}:${t.user_key}`);
    const matched =
      !!member &&
      (member.match === 'launch' || member.match === 'confirmed') &&
      member.matched_user_id === t.user_id &&
      member.dropped_at === null &&
      member.lms_user_id === t.lms_user_id &&
      (launchedAs === undefined || launchedAs === t.user_key) &&
      (pairedTo === undefined || pairedTo === t.user_id);
    if (!matched) closed.set(t.id, 'unmatched');
  }
  return closed;
}

/** The gate of a target, then whatever closes its column (`closedColumnTargets`). */
const closedBy = (target: TargetWithLink, closed: Map<string, SkipReason>): SkipReason | null =>
  targetGate(target) ?? closed.get(target.id) ?? null;

/**
 * Whether the LMS removed the target's line item: a read of it answers 404.
 * Asked after a send answered 404 or 422, with the read-only line-item scope. A read
 * that fails otherwise (a token refused for a scope the install was not
 * granted included) answers false, so nothing is marked and the next send
 * asks again.
 */
async function lineItemGone(target: TargetWithLink, deps: PassbackDeps, at: Date) {
  const link = target.course_link;
  const db = deps.db ?? getPrisma();
  try {
    return !(await (deps.lineItemExists ?? lineItemExists)(
      {
        install: {
          id: link.install.id,
          client_id: link.install.client_id,
          token_url: link.install.token_url ?? link.platform.token_url,
          stamp: platformStamp(link.platform),
        },
        apiOrigin: lmsCallOrigin(target.lineitem_url, link.install, link.platform)!,
        lineitemUrl: target.lineitem_url,
      },
      { now: at, db, ...(deps.agsSeams ? { __testOnly: deps.agsSeams } : {}) }
    ));
  } catch {
    return false;
  }
}

/** Marks a column gone (`lineItemGone`): nothing is sent to it again; the column stays. */
async function markColumnGone(target: TargetWithLink, db: Db, at: Date) {
  await db.ltiGradeColumn.updateMany({
    where: { id: target.column_id!, lineitem_url: target.lineitem_url, gone_at: null },
    data: { gone_at: at },
  });
}

/** Which of `userIds` are accepted STUDENTs of `classroomId`. */
async function acceptedStudents(
  db: Db,
  classroomId: string,
  userIds: readonly string[]
): Promise<Set<string>> {
  const rows = await db.classroomMembership.findMany({
    where: {
      classroom_id: classroomId,
      user_id: { in: [...new Set(userIds)] },
      role: 'STUDENT',
      has_accepted_invite: true,
    },
    select: { user_id: true },
  });
  return new Set(rows.map(row => row.user_id));
}

/**
 * What one open target of an accepted student posts, given its pair's score
 * computed at `at`: the score, or why nothing (the score's own skip, an equal
 * score already sent, a newer send already stored).
 */
function targetScore(
  target: Pick<TargetWithLink, 'last_score_sent' | 'last_sent_at'>,
  value: PairScore,
  at: Date
): PairScore {
  if ('skip' in value) {
    return { skip: value.skip === 'item_gone' ? 'other_classroom' : value.skip };
  }
  // Equal to what this target was last sent. Null equals null: a clear
  // already sent, or nothing ever sent and still nothing to send.
  if (value.score === target.last_score_sent) return { skip: 'same_score' };
  // A newer score has been sent already (by a run that computed later).
  if (target.last_sent_at && target.last_sent_at >= at) return { skip: 'stale' };
  return value;
}

/** The conditional write's match: still the line item, LMS user and item this run posted to. */
const sameTarget = (target: TargetWithLink) => ({
  id: target.id,
  // A relaunch that moved the target meanwhile keeps its reset.
  lineitem_url: target.lineitem_url,
  lms_user_id: target.lms_user_id,
  course_link_id: target.course_link_id,
  assignment_id: target.assignment_id,
  page_id: target.page_id,
});

export interface TargetOutcome {
  targetId: string;
  result: 'posted' | 'skipped' | 'refused';
  reason?: string;
  status?: number;
}

/**
 * Post one pair's score to each of its grade targets. Throws a retryable
 * `AgsError` (after trying every target) when an LMS may accept later; a
 * refusal (an auditor who cannot be graded, a gone line item) is answered as
 * `refused` and not retried. A refusal of the score itself (`refusesScore`) is
 * stored on the target (`refused_score`), for staff to see; the daily
 * reconcile run sends that score again, unless the refusal is a removed line
 * item (`refused_reason: 'gone'`, `line_item_gone`). A page body read that
 * fails throws `PageReadError`, so the task is retried.
 */
export async function syncGradePair(
  pair: GradePair,
  deps: PassbackDeps = {}
): Promise<TargetOutcome[]> {
  const db = deps.db ?? getPrisma();
  const now = deps.now ?? (() => new Date());
  const post = deps.post ?? postScore;

  const targets = await db.ltiGradeTarget.findMany({
    where: scopeWhere(
      'assignmentId' in pair
        ? { assignmentId: pair.assignmentId, userIds: [pair.userId] }
        : { pageId: pair.pageId, userIds: [pair.userId] }
    ),
    include: TARGET_INCLUDE,
    orderBy: { created_at: 'asc' },
  });

  const outcomes: TargetOutcome[] = [];
  const scores = new Map<string, { at: Date; value: PairScore }>();
  let retry: AgsError | null = null;
  const closed = await closedColumnTargets(db, targets);

  for (const target of targets) {
    const skip = (reason: SkipReason) =>
      outcomes.push({ targetId: target.id, result: 'skipped', reason });
    const link = target.course_link;
    const gate = closedBy(target, closed);
    if (gate) {
      skip(gate);
      continue;
    }
    if (!(await acceptedStudents(db, link.classroom_id, [target.user_id])).has(target.user_id)) {
      skip('not_student');
      continue;
    }

    let computed = scores.get(link.classroom_id);
    if (!computed) {
      const at = now();
      computed = { at, value: await pairScore(pair, link.classroom_id, { ...deps, db }) };
      scores.set(link.classroom_id, computed);
    }
    const decided = targetScore(target, computed.value, computed.at);
    if ('skip' in decided) {
      // Back to the score last sent, which the LMS holds: a refusal stored
      // since (of another score) no longer stands. A removed line item's
      // refusal stays (its gate skips it before this).
      if (decided.skip === 'same_score' && target.refused_at) {
        await db.ltiGradeTarget.updateMany({
          where: {
            ...sameTarget(target),
            refused_at: { lte: computed.at },
            OR: [{ refused_reason: null }, { refused_reason: { not: 'gone' } }],
          },
          data: { refused_score: null, refused_at: null, refused_reason: null },
        });
      }
      skip(decided.skip);
      continue;
    }
    const score = decided.score;
    // Every target is read and checked again just before its post (its gate,
    // and for a column its removal and the match as they are now), so a link
    // or switch turned off, a column marked gone or a match changed while the
    // score was worked out sends nothing. A target moved or deleted meanwhile
    // is stale.
    const fresh = await db.ltiGradeTarget.findFirst({
      where: sameTarget(target),
      include: TARGET_INCLUDE,
    });
    const reason = fresh ? closedBy(fresh, await closedColumnTargets(db, [fresh])) : 'stale';
    if (reason) {
      skip(reason);
      continue;
    }

    let outcome;
    try {
      outcome = await post(
        {
          install: {
            id: link.install.id,
            client_id: link.install.client_id,
            token_url: link.install.token_url ?? link.platform.token_url,
            stamp: platformStamp(link.platform),
          },
          apiOrigin: lmsCallOrigin(target.lineitem_url, link.install, link.platform)!,
          lineitemUrl: target.lineitem_url,
          lmsUserId: target.lms_user_id,
          score,
          handedInAt: decided.handedInAt,
          canvas: link.platform.kind === 'canvas',
          timestamp: computed.at,
        },
        { now: computed.at, db, ...(deps.agsSeams ? { __testOnly: deps.agsSeams } : {}) }
      );
    } catch (error) {
      if (error instanceof AgsError && error.retry) {
        retry ??= error;
        outcomes.push({ targetId: target.id, result: 'skipped', reason: error.code });
        continue;
      }
      // This LMS refused the token for good (its client removed, say): the
      // pair's targets on other installs still post. No tool key to sign
      // with fails every target alike, so it ends the run.
      if (error instanceof AgsError && error.code !== 'no_tool_key') {
        outcomes.push({
          targetId: target.id,
          result: 'refused',
          reason: error.code,
          ...(error.status ? { status: error.status } : {}),
        });
        continue;
      }
      throw error;
    }
    if (!outcome.posted) {
      // A 404 or a 422 may mean the line item is gone (Canvas answers a score
      // for a deleted assignment with the 422 of an unpublished one, and for
      // an unknown user with a 422 too): it is once a read of it answers 404.
      // A column is marked gone; a launch target keeps the refusal as `gone`.
      const gone =
        (outcome.status === 404 || outcome.status === 422) &&
        (await lineItemGone(target, deps, computed.at));
      if (gone && target.column_id) await markColumnGone(target, db, computed.at);
      // The LMS refused this score for this user (an auditor, a gone line
      // item): stored for staff to see; the reconcile run sends it again
      // unless the line item is gone. An auth or permission answer is about
      // the call, not the score, and is not stored.
      if (refusesScore(outcome)) {
        await db.ltiGradeTarget.updateMany({
          where: {
            ...sameTarget(target),
            OR: [{ refused_at: null }, { refused_at: { lt: computed.at } }],
          },
          data: {
            refused_score: score,
            refused_at: computed.at,
            // Why, when it is one the screen shows: a removed line item (a
            // column's shows on the column instead), or the reason the LMS named.
            refused_reason: gone
              ? target.column_id
                ? null
                : 'gone'
              : outcome.refused === 'unpublished'
                ? 'unpublished'
                : null,
          },
        });
      }
      outcomes.push({
        targetId: target.id,
        result: 'refused',
        reason: outcome.refused,
        ...(outcome.status ? { status: outcome.status } : {}),
      });
      continue;
    }

    const { count } = await db.ltiGradeTarget.updateMany({
      where: {
        ...sameTarget(target),
        OR: [{ last_sent_at: null }, { last_sent_at: { lt: computed.at } }],
      },
      data: {
        last_score_sent: score,
        last_sent_at: computed.at,
        refused_score: null,
        refused_at: null,
        refused_reason: null,
      },
    });
    outcomes.push({ targetId: target.id, result: 'posted' });
    if (count === 1) {
      await recordSystem({
        classroomId: link.classroom_id,
        action: 'UPDATE',
        resourceType: 'LTI_GRADE',
        resourceId: target.user_id,
        source: LTI_GRADE_AUDIT_SOURCE,
        data: {
          target_id: target.id,
          course_link_id: link.id,
          ...('assignmentId' in pair
            ? { assignment_id: pair.assignmentId }
            : { page_id: pair.pageId }),
          ...(score === null ? { cleared: true } : { score }),
        },
      });
    }
  }

  if (retry) throw retry;
  return outcomes;
}

/** Fan-out batches: Trigger.dev takes at most 1,000 items per batch. */
const FANOUT_BATCH = 500;

/**
 * Queue a sync of every pair `scope` names (the fan-out task's body, for a
 * change that touches more pairs than one call queues directly).
 */
export async function fanOutGradeSync(
  scope: GradeSyncScope,
  {
    batchTrigger,
    db = getPrisma(),
  }: {
    batchTrigger: (
      id: string,
      items: { payload: GradePair; options: ReturnType<typeof syncTriggerOptions> }[]
    ) => Promise<unknown>;
    db?: Db;
  }
): Promise<{ pairs: number }> {
  // A payload, so checked: a scope missing its id would name every target.
  if (!isGradeSyncScope(scope)) throw new Error('Not a grade sync scope');
  const pairs = await pairsFor(scope, { db });
  for (let i = 0; i < pairs.length; i += FANOUT_BATCH) {
    await batchTrigger(
      LTI_GRADE_SYNC_TASK_ID,
      pairs
        .slice(i, i + FANOUT_BATCH)
        .map(pair => ({ payload: pair, options: syncTriggerOptions(pair) }))
    );
  }
  return { pairs: pairs.length };
}

// ─── Missing work at a passed deadline ────────────────────────────────────────

/** The hourly task that queues the sync of missing work once its deadline passes. */
export const LTI_GRADE_DEADLINE_TASK_ID = 'lti-grade-deadline-sync';
/** Grade targets one deadline run handles at most; the rest wait for the next run. */
export const DEADLINE_RUN_LIMIT = 2000;
/** Pairs a deadline run marks and queues in one transaction. */
const DEADLINE_BATCH = 100;
/** How long one batch of a deadline run waits on Trigger.dev before the run stops. */
const DEADLINE_BATCH_LIMIT_MS = 10_000;

/** A time as `timestamp(3)` (UTC, like Prisma's own writes), whatever the session's zone. */
const sqlTime = (date: Date) => Prisma.sql`${date.toISOString()}::timestamp`;

interface DueTarget {
  id: string;
  userId: string;
  assignmentId: string;
  effective: Date;
  missing: boolean;
}

/**
 * Marks each target with its deadline where no run has yet (a conditional
 * update: a run that marks the same rows first is waited for, and its marks
 * stand). The ids this call marked.
 */
async function markDeadlines(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  rows: DueTarget[]
): Promise<Set<string>> {
  if (rows.length === 0) return new Set();
  // In id order, so two writers of overlapping rows lock them in one order.
  const sorted = [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const ids = sorted.map(row => row.id);
  const deadlines = sorted.map(row => row.effective.toISOString());
  const marked = await db.$queryRaw<{ id: string }[]>`
    UPDATE lti_grade_targets t
       SET deadline_handled_for = v.effective
      FROM unnest(${ids}::text[], ${deadlines}::timestamp[]) AS v(id, effective)
     WHERE t.id = v.id AND t.deadline_handled_for IS DISTINCT FROM v.effective
    RETURNING t.id`;
  return new Set(marked.map(row => row.id));
}

/**
 * The hourly deadline run (`lti-grade-deadline-sync`): a score that changes
 * with no write reaches the LMS. Once a REPO, QUIZ or SUBMISSION assignment's
 * deadline, plus the hours that student (for a team hand-in, any member)
 * bought, has passed, a student with missing work (a REPO submission still
 * open, a quiz with no completed attempt, nothing handed in) gets their
 * pair's sync queued, and the sync posts what the gradebook shows: its 0, under the same gates as every score (a REPO or a SUBMISSION once its grades are
 * released, a quiz while quizzes are visible). A later submission, grade or
 * extension queues the pair itself and replaces it.
 *
 * Each grade target is marked with the deadline handled (`deadline_handled_for`)
 * by a conditional update, so two runs never queue the same deadline and a
 * re-run queues nothing new; a moved deadline or newly bought hours make a
 * new one. Every target whose deadline passed is marked, queued or not: a
 * submitted student needs nothing, and an unreleased REPO or SUBMISSION
 * assignment's pairs are queued by its release. A target behind a closed gate (its course link,
 * install or platform not approved or switched off, the student not an
 * accepted STUDENT of the class, a quiz while quizzes are hidden there) is
 * left unmarked, so the first run after the gate opens again queues its 0.
 * A REPO student with no submission row is not picked (the gradebook shows
 * nothing there) and stays unmarked, so a repo made for them after the
 * deadline has its 0 queued by the next run. At most `limit` targets per run, oldest
 * deadline first. Pairs to queue are marked and queued in batches, each in
 * one transaction: a batch that fails, or a run that stops part way, leaves
 * that batch and the ones after it unmarked, so the next run queues them; the
 * batches before it stand.
 */
export async function queueDeadlineSyncs({
  batchTrigger,
  db = getPrisma(),
  now = new Date(),
  limit = DEADLINE_RUN_LIMIT,
  batchSize = DEADLINE_BATCH,
  classroomIds,
}: {
  batchTrigger: (
    id: string,
    items: { payload: GradePair; options: ReturnType<typeof syncTriggerOptions> }[]
  ) => Promise<unknown>;
  db?: Db;
  now?: Date;
  limit?: number;
  /** Pairs marked and queued in one transaction. */
  batchSize?: number;
  /** Only these classrooms' targets (a one-off run); every classroom when omitted. */
  classroomIds?: string[];
}): Promise<{ handled: number; queued: number }> {
  if (classroomIds && classroomIds.length === 0) return { handled: 0, queued: 0 };
  const inClassrooms = classroomIds
    ? Prisma.sql`AND m.classroom_id IN (${Prisma.join(classroomIds)})`
    : Prisma.empty;
  const at = sqlTime(now);
  // Every target whose deadline (plus the hours its student bought) has
  // passed, through open gates, with no mark for that deadline yet. The
  // submission is the one `pairScore` reads (the student's own repo, or a
  // team's they are in, in this classroom; the oldest, then the lowest id); its bought hours are
  // on it. A quiz's bought hours are the student's on that assignment, a team
  // hand-in's the most any member bought on it.
  const unhandled = Prisma.sql`
    WITH candidates AS (
      SELECT t.id, t.user_id, t.assignment_id, a.type, m.classroom_id,
             t.deadline_handled_for AS previous,
             a.student_deadline
               + make_interval(hours => GREATEST(COALESCE(h.hours, 0), 0)::int) AS effective,
             CASE
               WHEN a.type = 'QUIZ' THEN NOT EXISTS (
                 SELECT 1 FROM quiz_attempts qa
                  WHERE qa.quiz_id = a.quiz_id AND qa.user_id = t.user_id
                    AND qa.completed_at IS NOT NULL)
               -- A hand-in: the student's own, or their team's; on no team of
               -- a team hand-in, there is none.
               WHEN a.type = 'SUBMISSION' THEN a.grades_released AND NOT EXISTS (
                 SELECT 1 FROM assignment_submissions s
                  WHERE s.assignment_id = a.id
                    AND ((a.team_tag_id IS NULL AND s.team_id IS NULL AND s.student_id = t.user_id)
                      OR (a.team_tag_id IS NOT NULL AND s.team_id = ht.team_id)))
               ELSE a.grades_released AND g.status = 'OPEN'
             END AS missing
        FROM lti_grade_targets t
        JOIN assignments a ON a.id = t.assignment_id
        JOIN modules m ON m.id = a.module_id
        -- The sync's gates, so a target behind a closed one stays unmarked
        -- (and takes no place under the limit) until it opens again.
        JOIN lti_course_links l ON l.id = t.course_link_id AND l.classroom_id = m.classroom_id
             AND l.approved_at IS NOT NULL AND l.disabled_at IS NULL
        JOIN lti_installs i ON i.id = l.install_id
             AND i.approved_at IS NOT NULL AND i.disabled_at IS NULL
        JOIN lti_platforms p ON p.id = l.platform_id AND p.disabled_at IS NULL
        -- A target whose line item the LMS removed (refused as gone) gets nothing.
        AND t.refused_reason IS DISTINCT FROM 'gone'
        -- A gradebook column's target: only while gradebook sync is on, and
        -- open by the rule of closedColumnTargets: not where the student
        -- launched the assignment in that course (a launch target not gone),
        -- its column not gone, and
        -- the roster still pairing its LMS user with its student.
        AND (t.column_id IS NULL OR (l.gradebook_sync AND NOT EXISTS (
              SELECT 1 FROM lti_grade_targets lt
               WHERE lt.course_link_id = t.course_link_id
                 AND lt.assignment_id = t.assignment_id
                 AND lt.user_id = t.user_id
                 AND lt.resource_link_id IS NOT NULL
                 AND lt.refused_reason IS DISTINCT FROM 'gone')
             AND EXISTS (
              SELECT 1 FROM lti_grade_columns gc
               WHERE gc.id = t.column_id AND gc.gone_at IS NULL)
             AND EXISTS (
              SELECT 1 FROM lti_roster_members rm
               WHERE rm.course_link_id = t.course_link_id AND rm.user_key = t.user_key
                 AND rm.match IN ('launch', 'confirmed') AND rm.matched_user_id = t.user_id
                 AND rm.dropped_at IS NULL AND rm.lms_user_id = t.lms_user_id)
             AND NOT EXISTS (
              SELECT 1 FROM lti_course_identities ci
               WHERE ci.course_link_id = t.course_link_id AND ci.user_id = t.user_id
                 AND ci.user_key <> t.user_key)
             AND NOT EXISTS (
              SELECT 1 FROM lti_classroom_identities di
               WHERE di.classroom_id = l.classroom_id AND di.user_key = t.user_key
                 AND di.user_id IS NOT NULL AND di.user_id <> t.user_id)))
        LEFT JOIN LATERAL (
          SELECT gra.id, gra.status
            FROM git_repo_assignments gra
            JOIN git_repos r ON r.id = gra.git_repo_id
           WHERE a.type = 'REPO' AND gra.assignment_id = a.id AND r.classroom_id = m.classroom_id
             AND (r.student_id = t.user_id OR EXISTS (
                   SELECT 1 FROM team_memberships tm JOIN teams tt ON tt.id = tm.team_id
                    WHERE tm.team_id = r.team_id AND tm.user_id = t.user_id
                      AND tt.classroom_id = m.classroom_id))
           ORDER BY gra.created_at ASC, gra.id ASC
           LIMIT 1
        ) g ON true
        -- The team a team hand-in counts for (loadHandInTeams): of the
        -- student's teams under the assignment's tag, the one joined first.
        LEFT JOIN LATERAL (
          SELECT tm.team_id
            FROM team_memberships tm
            JOIN teams tt ON tt.id = tm.team_id AND tt.classroom_id = m.classroom_id
            JOIN team_tags tg ON tg.team_id = tt.id AND tg.tag_id = a.team_tag_id
           WHERE a.type = 'SUBMISSION' AND tm.user_id = t.user_id
           ORDER BY tm.created_at ASC, tt.name ASC, tt.id ASC
           LIMIT 1
        ) ht ON true
        LEFT JOIN LATERAL (
          SELECT CASE WHEN a.type = 'SUBMISSION' THEN (
            -- A hand-in: the student's hours, or the most any member of the
            -- team bought (ownerExtensionHours).
            SELECT MAX(b.hours) FROM (
              SELECT SUM(x.hours_purchased) AS hours
                FROM token_transactions x
               WHERE x.assignment_id = a.id AND x.classroom_id = m.classroom_id
                 AND ((ht.team_id IS NULL AND x.student_id = t.user_id)
                   OR x.student_id IN (
                        SELECT tm.user_id FROM team_memberships tm WHERE tm.team_id = ht.team_id))
               GROUP BY x.student_id) b
          ) ELSE (
            SELECT SUM(x.hours_purchased)
              FROM token_transactions x
             WHERE (a.type = 'REPO' AND x.git_repo_assignment_id = g.id)
                OR (a.type = 'QUIZ' AND x.assignment_id = a.id AND x.student_id = t.user_id
                    AND x.classroom_id = m.classroom_id)
          ) END AS hours
        ) h ON true
       WHERE a.type IN ('REPO', 'QUIZ', 'SUBMISSION')
         -- A REPO student with no submission row has no score to post.
         AND (a.type <> 'REPO' OR g.id IS NOT NULL)
         AND a.is_published
         -- What students can see (openToStudents): a REPO's repository
         -- published, a QUIZ or a SUBMISSION released.
         AND (a.type <> 'REPO' OR EXISTS (
               SELECT 1 FROM repositories rp WHERE rp.id = a.repository_id AND rp.is_published))
         AND (a.type = 'REPO' OR a.release_at IS NULL OR a.release_at <= ${at})
         AND a.student_deadline IS NOT NULL
         AND a.student_deadline <= ${at}
         AND EXISTS (
               SELECT 1 FROM classroom_memberships cm
                WHERE cm.classroom_id = m.classroom_id AND cm.user_id = t.user_id
                  AND cm.role = 'STUDENT' AND cm.has_accepted_invite)
         ${inClassrooms}
    )
    SELECT * FROM candidates c
     WHERE c.effective <= ${at} AND c.previous IS DISTINCT FROM c.effective`;

  // A quiz's 0 waits while quizzes are hidden in its class: its targets stay
  // unmarked, and the first run after they show again queues them. Only the
  // classes with a quiz target still to handle are asked.
  const quizClassrooms = await db.$queryRaw<{ classroom_id: string }[]>`
    SELECT DISTINCT u.classroom_id FROM (${unhandled}) u WHERE u.type = 'QUIZ'`;
  const hidden: string[] = [];
  for (const { classroom_id } of quizClassrooms) {
    if (!(await quizzesVisible(classroom_id))) hidden.push(classroom_id);
  }
  const quizzesShown =
    hidden.length > 0
      ? Prisma.sql`AND NOT (u.type = 'QUIZ' AND u.classroom_id IN (${Prisma.join(hidden)}))`
      : Prisma.empty;
  const due = await db.$queryRaw<DueTarget[]>`
    SELECT u.id, u.user_id AS "userId", u.assignment_id AS "assignmentId", u.effective, u.missing
      FROM (${unhandled}) u
     WHERE true ${quizzesShown}
     ORDER BY u.effective, u.id
     LIMIT ${limit}`;

  // A submitted student's target needs nothing queued: only marked.
  let handled = (
    await markDeadlines(
      db,
      due.filter(row => !row.missing)
    )
  ).size;
  const byPair = new Map<string, { pair: GradePair; rows: DueTarget[] }>();
  for (const row of due) {
    if (!row.missing) continue;
    const pair: GradePair = { assignmentId: row.assignmentId, userId: row.userId };
    const entry = byPair.get(pairKey(pair)) ?? { pair, rows: [] };
    entry.rows.push(row);
    byPair.set(pairKey(pair), entry);
  }
  const groups = [...byPair.values()];
  let queued = 0;
  for (let i = 0; i < groups.length; i += batchSize) {
    const batch = groups.slice(i, i + batchSize);
    const done = await db.$transaction(
      async tx => {
        const marked = await markDeadlines(
          tx,
          batch.flatMap(group => group.rows)
        );
        // Only pairs this run marked: another run's marks are its own to queue.
        const pairs = batch
          .filter(group => group.rows.some(row => marked.has(row.id)))
          .map(group => group.pair);
        if (pairs.length > 0) {
          await withTimeLimit(
            batchTrigger(
              LTI_GRADE_SYNC_TASK_ID,
              pairs.map(pair => ({ payload: pair, options: syncTriggerOptions(pair) }))
            ),
            DEADLINE_BATCH_LIMIT_MS
          );
        }
        return { marked: marked.size, queued: pairs.length };
      },
      { timeout: DEADLINE_BATCH_LIMIT_MS + 10_000 }
    );
    handled += done.marked;
    queued += done.queued;
  }
  return { handled, queued };
}

// ─── The daily reconcile run ──────────────────────────────────────────────────

/** The daily task that queues the sync of every target whose score moved with nothing queued. */
export const LTI_GRADE_RECONCILE_TASK_ID = 'lti-grade-reconcile';
/** Grade targets the reconcile run reads, scores and queues at a time. */
const RECONCILE_PAGE = 500;
/** How long one reconcile batch waits on Trigger.dev before the run stops. */
const RECONCILE_BATCH_LIMIT_MS = 10_000;

/** What one reconcile run did: targets read, pairs queued, and why the rest were not. */
export interface ReconcileReport {
  checked: number;
  queued: number;
  /** Targets not queued, by reason (`score_failed`: their item could not be scored this run). */
  skipped: Record<string, number>;
  /** False when the run stopped at its time budget before reading every target. */
  complete: boolean;
}

/**
 * The daily reconcile run (`lti-grade-reconcile`): every grade target's score
 * is computed again, and its pair's sync queued where it differs from the
 * last score sent. It catches what moved with nothing queued: a page published
 * or its check targets edited, a course link, install or platform switched
 * back on, Pro or the quiz runtime regained, a student added back, a deadline
 * 0 whose gate was closed, a sync that failed every retry or was never queued.
 *
 * It reads each target through the sync's own rules (`targetGate`, the
 * accepted-STUDENT check, `itemScores`, `targetScore`), so it queues what the
 * sync would post, a score the LMS refused included (an assignment published
 * in the LMS since, an auditor who upgraded), but not one whose line item the
 * LMS removed (`line_item_gone`). A page body that cannot be read
 * counts as `unreadable`. It writes
 * nothing: queueing twice is harmless (the sync skips a score the LMS has),
 * so a run cut short or failed is done again the next day. An item it cannot
 * score (a read that fails) is counted as `score_failed`, handed to
 * `onScoreError`, and the run goes on.
 *
 * Bounded: targets are read `pageSize` at a time in id order, from a random
 * id round to it again, so a run stopped by its budget leaves a different
 * part to the next. Each page's scores are read once per item, and its pairs
 * queued in one batch (at most `pageSize`). A page body is read once per run;
 * a read that failed is tried again by the next item that needs it.
 */
export async function reconcileGradeTargets({
  batchTrigger,
  db = getPrisma(),
  now = () => new Date(),
  pageSize = RECONCILE_PAGE,
  budgetMs = Infinity,
  startAfter = randomUUID(),
  classroomIds,
  loadBlocks = pageBlocks,
  onScoreError,
}: {
  batchTrigger: (
    id: string,
    items: { payload: GradePair; options: ReturnType<typeof syncTriggerOptions> }[]
  ) => Promise<unknown>;
  db?: Db;
  now?: () => Date;
  pageSize?: number;
  /** Stop before reading another page once this many milliseconds have passed. */
  budgetMs?: number;
  /** The id the run starts after (wrapping round to it). Random unless a test names one. */
  startAfter?: string;
  /** Only targets through these classrooms' course links (a one-off run); every one when omitted. */
  classroomIds?: string[];
  loadBlocks?: NonNullable<PassbackDeps['loadBlocks']>;
  /** Told of each item the run could not score (counted as `score_failed`). */
  onScoreError?: (error: unknown, item: { classroomId: string } & Item) => void;
}): Promise<ReconcileReport> {
  const report: ReconcileReport = { checked: 0, queued: 0, skipped: {}, complete: true };
  if (classroomIds && classroomIds.length === 0) return report;
  const started = Date.now();
  // A page's body is read once per run, however many of its targets there
  // are; a read that failed is not kept, so the next item tries again.
  const bodies = new Map<string, Promise<unknown>>();
  const deps = {
    db,
    now,
    loadBlocks: (page: PageWithContentRepo) => {
      // A content repo's name is unique within its git organization only.
      const key = `${String(page.classroom.git_org_id)}/${page.classroom.content_repo}/${page.content_path}`;
      let body = bodies.get(key);
      if (!body) {
        const read = loadBlocks(page);
        bodies.set(key, read);
        read.catch(() => {
          if (bodies.get(key) === read) bodies.delete(key);
        });
        body = read;
      }
      return body;
    },
  };
  const queued = new Set<string>();
  const skip = (reason: string) => {
    report.skipped[reason] = (report.skipped[reason] ?? 0) + 1;
  };
  const inClassrooms = classroomIds ? { course_link: { classroom_id: { in: classroomIds } } } : {};

  // Two legs: after the start id to the end, then from the first id to it.
  for (const leg of [{ gt: startAfter }, { lte: startAfter }]) {
    let cursor: string | null = null;
    for (;;) {
      if (Date.now() - started > budgetMs) {
        report.complete = false;
        return report;
      }
      const targets: TargetWithLink[] = await db.ltiGradeTarget.findMany({
        where: { id: cursor ? { ...leg, gt: cursor } : leg, ...inClassrooms },
        include: TARGET_INCLUDE,
        orderBy: { id: 'asc' },
        take: pageSize,
      });
      if (targets.length === 0) break;
      cursor = targets[targets.length - 1]!.id;
      report.checked += targets.length;

      const pairs = (await reconcilePage(targets, deps, skip, onScoreError)).filter(
        pair => !queued.has(pairKey(pair))
      );
      if (pairs.length > 0) {
        await withTimeLimit(
          batchTrigger(
            LTI_GRADE_SYNC_TASK_ID,
            pairs.map(pair => ({ payload: pair, options: syncTriggerOptions(pair) }))
          ),
          RECONCILE_BATCH_LIMIT_MS
        );
        for (const pair of pairs) queued.add(pairKey(pair));
        report.queued += pairs.length;
      }
      if (targets.length < pageSize) break;
    }
  }
  return report;
}

/** The pairs of one page of targets whose sync would post now (each pair once). */
async function reconcilePage(
  targets: TargetWithLink[],
  deps: PassbackDeps & { db: Db; now: () => Date },
  skip: (reason: string) => void,
  onScoreError?: (error: unknown, item: { classroomId: string } & Item) => void
): Promise<GradePair[]> {
  // Open targets, by the class their link is in and their item.
  const groups = new Map<string, { classroomId: string; item: Item; targets: TargetWithLink[] }>();
  const closed = await closedColumnTargets(deps.db, targets);
  for (const target of targets) {
    const gate = closedBy(target, closed);
    if (gate) {
      skip(gate);
      continue;
    }
    const classroomId = target.course_link.classroom_id;
    const item: Item = target.assignment_id
      ? { assignmentId: target.assignment_id }
      : { pageId: target.page_id! };
    const key = `${classroomId}:${target.assignment_id ?? ''}:${target.page_id ?? ''}`;
    const group = groups.get(key) ?? { classroomId, item, targets: [] };
    group.targets.push(target);
    groups.set(key, group);
  }

  const byClassroom = new Map<string, string[]>();
  for (const group of groups.values()) {
    const users = byClassroom.get(group.classroomId) ?? [];
    users.push(...group.targets.map(t => t.user_id));
    byClassroom.set(group.classroomId, users);
  }
  const students = new Map<string, Set<string>>();
  for (const [classroomId, users] of byClassroom) {
    students.set(classroomId, await acceptedStudents(deps.db, classroomId, users));
  }

  const pairs = new Map<string, GradePair>();
  for (const group of groups.values()) {
    const accepted = students.get(group.classroomId)!;
    const open: TargetWithLink[] = [];
    for (const target of group.targets) {
      if (accepted.has(target.user_id)) open.push(target);
      else skip('not_student');
    }
    if (open.length === 0) continue;
    const at = deps.now();
    let scores: Map<string, PairScore>;
    try {
      scores = await itemScores(
        group.item,
        group.classroomId,
        open.map(t => t.user_id),
        deps
      );
    } catch (error) {
      // A page body that could not be read is a skip; the next run reads it again.
      if (error instanceof PageReadError) {
        open.forEach(() => skip('unreadable'));
        continue;
      }
      // One item that cannot be scored never stops the rest of the run.
      open.forEach(() => skip('score_failed'));
      onScoreError?.(error, { classroomId: group.classroomId, ...group.item });
      continue;
    }
    for (const target of open) {
      const decided = targetScore(target, scores.get(target.user_id)!, at);
      if ('skip' in decided) {
        skip(decided.skip);
        continue;
      }
      const pair: GradePair =
        'assignmentId' in group.item
          ? { assignmentId: group.item.assignmentId, userId: target.user_id }
          : { pageId: group.item.pageId, userId: target.user_id };
      pairs.set(pairKey(pair), pair);
    }
  }
  return [...pairs.values()];
}
