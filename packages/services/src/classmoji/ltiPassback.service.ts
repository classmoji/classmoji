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
  pairsFor,
  scopeWhere,
  syncTriggerOptions,
  type GradePair,
  type GradeSyncScope,
} from './ltiGradeQueue.ts';
import { lmsApiOrigin, onLmsApiOrigin } from './ltiLaunch.service.ts';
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
