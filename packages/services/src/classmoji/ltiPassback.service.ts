/**
 * The LMS grade passback: what one (item, student) pair's score is, and
 * posting it to every grade target of the pair. Run by the `lti-grade-sync`
 * task (queued by `ltiGradeQueue.ts`), never in a request.
 *
 * The score is the gradebook's own number (`gradebookCellValue`), out of 100,
 * rounded to one decimal as the gradebook export rounds:
 * - a REPO assignment, once its grades are released; unreleasing posts
 *   nothing, so the LMS keeps what it had;
 * - a QUIZ assignment, as soon as an attempt counts (a quiz shows its score at
 *   completion; there is no release), while quizzes are visible in the class;
 * - a FORM assignment: nothing (forms carry no grade);
 * - a page: 100 once complete (every checkable heading and student check list
 *   item ticked; a page with none is complete once opened from the LMS).
 * An unpublished assignment or a draft page posts nothing. A score that went
 * away (a removed grade) clears the LMS score, only when one was sent.
 *
 * Each target is checked again when the run posts: its course link, install
 * and platform approved and not disabled, the item in the link's classroom,
 * the student an accepted STUDENT there, the line item on the install's API
 * origin. A score equal to the last one sent to that target is not posted
 * again. A posted score is stored with its computation time under a
 * conditional write (an older computation never overwrites a newer one) and
 * recorded as a system audit row.
 */

import getPrisma from '@classmoji/database';
import { Prisma } from '@classmoji/database/client';
import { checkTargetIds } from '@classmoji/page-schema/sections';
import {
  gradebookCellValue,
  type GitRepoAssignment,
  type OrganizationSettings,
} from '@classmoji/utils';
import { recordSystem } from './audit.service.ts';
import { getClassroomSettingsForServer } from './classroom.service.ts';
import { findByClassroomId as findEmojiMappingsByClassroomId } from './emojiMapping.service.ts';
import { quizzesVisible } from './entitlement.service.ts';
import { AgsError, postScore, type AgsFetchSeams } from './ltiAgs.ts';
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
import { lmsApiOrigin, onLmsApiOrigin } from './ltiLaunch.service.ts';
import { platformStamp } from './lti.service.ts';
import { loadPageContent, type PageWithContentRepo } from './pageContent.service.ts';
import { loadQuizGradeItems } from './quizGradeItems.service.ts';

export const LTI_GRADE_AUDIT_SOURCE = LTI_GRADE_SYNC_TASK_ID;
/** A page's score once complete. */
export const PAGE_COMPLETE_SCORE = 100;

type Db = ReturnType<typeof getPrisma>;

const round1 = (value: number) => Math.round(value * 10) / 10;

/** Why a pair or a target posted nothing. */
export type SkipReason =
  | 'item_gone'
  | 'unpublished'
  | 'unreleased'
  | 'quizzes_hidden'
  | 'no_grade'
  | 'not_set_up'
  | 'other_classroom'
  | 'not_student'
  | 'off_origin'
  | 'same_score'
  | 'stale';

export type PairScore = { score: number | null } | { skip: SkipReason };

/** Seams for tests: the clock, the page body, the AGS call. */
export interface PassbackDeps {
  db?: Db;
  now?: () => Date;
  /** The page's BlockNote blocks, or null when the page has no JSON body. */
  loadBlocks?: (page: PageWithContentRepo) => Promise<unknown>;
  post?: typeof postScore;
  agsSeams?: AgsFetchSeams;
}

async function defaultLoadBlocks(page: PageWithContentRepo): Promise<unknown> {
  const content = await loadPageContent(page, { skipCache: true });
  return content.format === 'json' ? content.blocks : null;
}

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
  const db = deps.db ?? getPrisma();
  if ('pageId' in pair) return pageScore(pair, classroomId, db, deps);

  const assignment = await db.assignment.findFirst({
    where: { id: pair.assignmentId, module: { classroom_id: classroomId } },
    select: { id: true, type: true, is_published: true, grades_released: true },
  });
  if (!assignment) return { skip: 'item_gone' };
  if (!assignment.is_published) return { skip: 'unpublished' };

  if (assignment.type === 'QUIZ') {
    if (!(await quizzesVisible(classroomId))) return { skip: 'quizzes_hidden' };
    const items = await loadQuizGradeItems({
      classroomId,
      quizzesVisible: true,
      userIds: [pair.userId],
    });
    const item = (items.get(pair.userId) ?? []).find(i => i.assignment_id === assignment.id);
    return { score: cell({ type: 'QUIZ', item, emojiMappings: {}, settings: {} as never }) };
  }
  if (assignment.type !== 'REPO') return { skip: 'no_grade' };
  if (!assignment.grades_released) return { skip: 'unreleased' };

  // The student's submission: their own repo's, or a team's they are in, in
  // this classroom. The includes are the ones the gradebook reads, so the
  // database client adds the same late and zero fields.
  const [submission, emojiMappings, settingsRow] = await Promise.all([
    db.gitRepoAssignment.findFirst({
      where: {
        assignment_id: assignment.id,
        git_repo: {
          classroom_id: classroomId,
          OR: [
            { student_id: pair.userId },
            {
              team: { classroom_id: classroomId, memberships: { some: { user_id: pair.userId } } },
            },
          ],
        },
      },
      include: { assignment: true, grades: true, token_transactions: true },
      orderBy: { created_at: 'asc' },
    }),
    findEmojiMappingsByClassroomId(classroomId) as Promise<Record<string, number>>,
    getClassroomSettingsForServer(classroomId),
  ]);
  const settings = {
    late_penalty_points_per_hour: Number(settingsRow?.late_penalty_points_per_hour ?? 0),
  } as OrganizationSettings;
  return {
    score: cell({
      type: 'REPO',
      submission: submission as unknown as GitRepoAssignment | null,
      emojiMappings,
      settings,
    }),
  };
}

function cell(input: Parameters<typeof gradebookCellValue>[0]): number | null {
  const value = gradebookCellValue(input);
  return value === null || !Number.isFinite(value) ? null : round1(Math.max(0, value));
}

async function pageScore(
  pair: { pageId: string; userId: string },
  classroomId: string,
  db: Db,
  deps: PassbackDeps
): Promise<PairScore> {
  const page = await db.page.findFirst({
    where: { id: pair.pageId, classroom_id: classroomId },
    include: { classroom: { include: { git_organization: true } } },
  });
  if (!page) return { skip: 'item_gone' };
  if (page.is_draft) return { skip: 'unpublished' };
  // Read from the whole body (locked sections included): a check target
  // inside a locked section counts once the student has unlocked and ticked it.
  const blocks = await (deps.loadBlocks ?? defaultLoadBlocks)(
    page as unknown as PageWithContentRepo
  );
  const targets = [...new Set(checkTargetIds(blocks))];
  if (targets.length === 0) return { score: PAGE_COMPLETE_SCORE };
  const ticked = await db.pageSectionCheck.count({
    where: { page_id: page.id, user_id: pair.userId, block_id: { in: targets } },
  });
  return { score: ticked >= targets.length ? PAGE_COMPLETE_SCORE : null };
}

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
 * `refused` and not retried.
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
    include: { course_link: { include: { install: true, platform: true } } },
    orderBy: { created_at: 'asc' },
  });

  const outcomes: TargetOutcome[] = [];
  const scores = new Map<string, { at: Date; value: PairScore }>();
  let retry: AgsError | null = null;

  for (const target of targets) {
    const skip = (reason: SkipReason) =>
      outcomes.push({ targetId: target.id, result: 'skipped', reason });
    const link = target.course_link;
    if (
      !link.approved_at ||
      link.disabled_at ||
      !link.install.approved_at ||
      link.install.disabled_at ||
      link.platform.disabled_at
    ) {
      skip('not_set_up');
      continue;
    }
    const origin = lmsApiOrigin(link.install, link.platform);
    if (!onLmsApiOrigin(target.lineitem_url, origin)) {
      skip('off_origin');
      continue;
    }
    const member = await db.classroomMembership.findFirst({
      where: {
        classroom_id: link.classroom_id,
        user_id: target.user_id,
        role: 'STUDENT',
        has_accepted_invite: true,
      },
      select: { id: true },
    });
    if (!member) {
      skip('not_student');
      continue;
    }

    let computed = scores.get(link.classroom_id);
    if (!computed) {
      const at = now();
      computed = { at, value: await pairScore(pair, link.classroom_id, { ...deps, db }) };
      scores.set(link.classroom_id, computed);
    }
    if ('skip' in computed.value) {
      skip(computed.value.skip === 'item_gone' ? 'other_classroom' : computed.value.skip);
      continue;
    }
    const score = computed.value.score;
    // Equal to what this target was last sent. Null equals null: a clear
    // already sent, or nothing ever sent and still nothing to send.
    if (score === target.last_score_sent) {
      skip('same_score');
      continue;
    }
    // A newer score has been sent already (by a run that computed later).
    if (target.last_sent_at && target.last_sent_at >= computed.at) {
      skip('stale');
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
          apiOrigin: origin!,
          lineitemUrl: target.lineitem_url,
          lmsUserId: target.lms_user_id,
          score,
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
        id: target.id,
        // Still the line item, LMS user and item this run posted to: a
        // relaunch that moved the target meanwhile keeps its reset.
        lineitem_url: target.lineitem_url,
        lms_user_id: target.lms_user_id,
        course_link_id: target.course_link_id,
        assignment_id: target.assignment_id,
        page_id: target.page_id,
        OR: [{ last_sent_at: null }, { last_sent_at: { lt: computed.at } }],
      },
      data: { last_score_sent: score, last_sent_at: computed.at },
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
 * with no write reaches the LMS. Once a REPO or QUIZ assignment's deadline,
 * plus the hours that student bought, has passed, a student with no
 * submission (a REPO submission still open, a quiz with no completed attempt)
 * gets their pair's sync queued, and the sync posts what the gradebook shows:
 * its 0, under the same gates as every score (a REPO once its grades are
 * released, a quiz while quizzes are visible). A later submission, grade or
 * extension queues the pair itself and replaces it.
 *
 * Each grade target is marked with the deadline handled (`deadline_handled_for`)
 * by a conditional update, so two runs never queue the same deadline and a
 * re-run queues nothing new; a moved deadline or newly bought hours make a
 * new one. Every target whose deadline passed is marked, queued or not: a
 * submitted student needs nothing, and an unreleased REPO assignment's pairs
 * are queued by its release. At most `limit` targets per run, oldest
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
  // The submission is the one `pairScore` reads (the student's own repo, or a
  // team's they are in, in this classroom; the oldest); its bought hours are
  // on it. A quiz's bought hours are the student's on that assignment.
  const due = await db.$queryRaw<DueTarget[]>`
    WITH candidates AS (
      SELECT t.id, t.user_id, t.assignment_id, t.deadline_handled_for AS previous,
             a.student_deadline
               + make_interval(hours => GREATEST(COALESCE(h.hours, 0), 0)::int) AS effective,
             CASE
               WHEN a.type = 'QUIZ' THEN NOT EXISTS (
                 SELECT 1 FROM quiz_attempts qa
                  WHERE qa.quiz_id = a.quiz_id AND qa.user_id = t.user_id
                    AND qa.completed_at IS NOT NULL)
               ELSE COALESCE(a.grades_released AND g.status = 'OPEN', false)
             END AS missing
        FROM lti_grade_targets t
        JOIN assignments a ON a.id = t.assignment_id
        JOIN modules m ON m.id = a.module_id
        JOIN lti_course_links l ON l.id = t.course_link_id AND l.classroom_id = m.classroom_id
        LEFT JOIN LATERAL (
          SELECT gra.id, gra.status
            FROM git_repo_assignments gra
            JOIN git_repos r ON r.id = gra.git_repo_id
           WHERE a.type = 'REPO' AND gra.assignment_id = a.id AND r.classroom_id = m.classroom_id
             AND (r.student_id = t.user_id OR EXISTS (
                   SELECT 1 FROM team_memberships tm JOIN teams tt ON tt.id = tm.team_id
                    WHERE tm.team_id = r.team_id AND tm.user_id = t.user_id
                      AND tt.classroom_id = m.classroom_id))
           ORDER BY gra.created_at ASC
           LIMIT 1
        ) g ON true
        LEFT JOIN LATERAL (
          SELECT SUM(x.hours_purchased) AS hours
            FROM token_transactions x
           WHERE (a.type = 'REPO' AND x.git_repo_assignment_id = g.id)
              OR (a.type = 'QUIZ' AND x.assignment_id = a.id AND x.student_id = t.user_id
                  AND x.classroom_id = m.classroom_id)
        ) h ON true
       WHERE a.type IN ('REPO', 'QUIZ')
         AND a.is_published
         AND a.student_deadline IS NOT NULL
         AND a.student_deadline <= ${at}
         ${inClassrooms}
    )
    SELECT c.id, c.user_id AS "userId", c.assignment_id AS "assignmentId", c.effective, c.missing
      FROM candidates c
     WHERE c.effective <= ${at} AND c.previous IS DISTINCT FROM c.effective
     ORDER BY c.effective, c.id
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
