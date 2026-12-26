/**
 * Queueing the LMS grade passback: every path that changes what a student's
 * gradebook cell (or a page's completion) would be calls one of these after
 * its write has committed. They only queue: the `lti-grade-sync` task reads
 * the score when it runs, so the latest state is what reaches the LMS, and a
 * burst of changes to one (item, student) pair is one debounced run.
 *
 * A pair is an assignment or a page with one student. Only pairs that have an
 * LMS grade target (a learner launched that item from an LMS whose launch
 * named a line item) are queued. A classroom with no grade target costs one
 * indexed read a call and loads nothing: a function that must first look up
 * whom a change touches (submissions, teams, attempts, hand-ins) asks for the
 * target in its first read, so without one it finds no row and stops.
 *
 * A learner's first launch in a course also queues that course's sync
 * (`queueLaunchCourseSync`), which gives them their gradebook columns.
 *
 * Nothing here throws to its caller: a failed queue costs one stale LMS score
 * until the pair's next change, never the grade write that called it.
 *
 * Payloads carry ids only. This module is light on purpose (Prisma and the
 * Trigger client): the services that call it are imported everywhere.
 */

import getPrisma from '@classmoji/database';
import type { Prisma } from '@classmoji/database/client';
import { reportError } from '@classmoji/utils/error-report';
import { tasks } from '@trigger.dev/sdk';
import { isTriggerConfigured } from '../helper/triggerConfig.ts';

export const LTI_GRADE_SYNC_TASK_ID = 'lti-grade-sync';
export const LTI_GRADE_FANOUT_TASK_ID = 'lti-grade-sync-fanout';
export const LTI_COURSE_SYNC_TASK_ID = 'lti-course-sync';

/** One (item, student) pair: what one sync run posts. */
export type GradePair =
  | { assignmentId: string; userId: string }
  | { pageId: string; userId: string };

/**
 * The pairs a change touches. `classroomId` covers every assignment target of
 * the classroom (a scale or late-penalty change); pages are never in it.
 */
export type GradeSyncScope =
  | { assignmentId: string; userIds?: string[] }
  | { quizId: string; userIds?: string[] }
  | { classroomId: string; userIds?: string[] }
  | { pageId: string; userIds: string[] };

/** Up to this many pairs are triggered here; more go through the fan-out task. */
export const DIRECT_PAIR_LIMIT = 25;
/** The quiet time a pair waits for more changes before its run starts. */
export const SYNC_DEBOUNCE_DELAY = '5s';
/** The longest a stream of changes can push a pair's run back. */
export const SYNC_DEBOUNCE_MAX_DELAY = '1m';
/** The quiet time a course waits for more first launches before its sync starts. */
export const LAUNCH_SYNC_DELAY = '5m';
/**
 * The longest a stream of first launches can push that sync back. Longer than
 * a run may take, so a steady stream does not queue runs behind each other:
 * each holds one of the two places every course shares.
 */
export const LAUNCH_SYNC_MAX_DELAY = '30m';

export const pairKey = (pair: GradePair): string =>
  'assignmentId' in pair
    ? `a:${pair.assignmentId}:${pair.userId}`
    : `p:${pair.pageId}:${pair.userId}`;

/**
 * The trigger options of one pair's run: a trailing debounce per pair (a burst
 * posts once), and the pair as the concurrency key, one run per key, so two
 * runs of a pair never overlap and the later one reads the later state.
 */
export const syncTriggerOptions = (pair: GradePair) => ({
  concurrencyKey: pairKey(pair),
  debounce: {
    key: `lti-grade:${pairKey(pair)}`,
    delay: SYNC_DEBOUNCE_DELAY,
    maxDelay: SYNC_DEBOUNCE_MAX_DELAY,
    mode: 'trailing' as const,
  },
});

const isId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 200;

/**
 * Whether `value` is a scope: exactly one of the ids, a non-empty string, and
 * `userIds` (required for a page) a list of them. A scope whose id is missing
 * would name every target, so the queue and the fan-out task check it first.
 */
export function isGradeSyncScope(value: unknown): value is GradeSyncScope {
  if (!value || typeof value !== 'object') return false;
  const scope = value as Record<string, unknown>;
  const keys = ['assignmentId', 'quizId', 'classroomId', 'pageId'].filter(key => key in scope);
  if (keys.length !== 1 || !isId(scope[keys[0]!])) return false;
  if (scope.userIds === undefined) return keys[0] !== 'pageId';
  return Array.isArray(scope.userIds) && scope.userIds.every(isId);
}

/** The grade targets a scope names. */
export function scopeWhere(scope: GradeSyncScope): Prisma.LtiGradeTargetWhereInput {
  const users = scope.userIds ? { user_id: { in: [...new Set(scope.userIds)] } } : {};
  if ('pageId' in scope) return { page_id: scope.pageId, ...users };
  if ('assignmentId' in scope) return { assignment_id: scope.assignmentId, ...users };
  if ('quizId' in scope) {
    return { assignment: { quiz_id: scope.quizId }, ...users };
  }
  return {
    assignment_id: { not: null },
    course_link: { classroom_id: scope.classroomId },
    ...users,
  };
}

/** The assignments with a grade target: the condition a lookup carries (see the header). */
const TARGETED_ASSIGNMENT = {
  lti_grade_targets: { some: {} },
} satisfies Prisma.AssignmentWhereInput;
/** The classrooms with an assignment target. */
const TARGETED_CLASSROOM = {
  lti_course_links: { some: { grade_targets: { some: { assignment_id: { not: null } } } } },
} satisfies Prisma.ClassroomWhereInput;

type TargetRow = { assignment_id: string | null; page_id: string | null; user_id: string };

const toPair = (row: TargetRow): GradePair =>
  row.assignment_id
    ? { assignmentId: row.assignment_id, userId: row.user_id }
    : { pageId: row.page_id!, userId: row.user_id };

/**
 * The assignment columns a student's score depends on: whether it counts at
 * all (published, released to students, grades released), its deadline (the
 * late penalty, a missing submission's zero) and, for a team hand-in, which
 * teams hand in together.
 */
export const ASSIGNMENT_SCORE_FIELDS = [
  'grades_released',
  'is_published',
  'release_at',
  'student_deadline',
  'team_tag_id',
] as const;

/** Whether an assignment write names a column its scores depend on. */
export const touchesAssignmentScore = (updates: object | null | undefined): boolean =>
  !!updates && ASSIGNMENT_SCORE_FIELDS.some(field => field in updates);

/** The distinct pairs of a scope, at most `take`. */
export async function pairsFor(
  scope: GradeSyncScope,
  {
    take,
    db = getPrisma(),
  }: { take?: number; db?: Pick<ReturnType<typeof getPrisma>, 'ltiGradeTarget'> } = {}
): Promise<GradePair[]> {
  if (scope.userIds && scope.userIds.length === 0) return [];
  const rows = await db.ltiGradeTarget.findMany({
    where: scopeWhere(scope),
    distinct: ['assignment_id', 'page_id', 'user_id'],
    select: { assignment_id: true, page_id: true, user_id: true },
    orderBy: [{ assignment_id: 'asc' }, { page_id: 'asc' }, { user_id: 'asc' }],
    ...(take ? { take } : {}),
  });
  return rows.map(toPair);
}

/** The Trigger client calls, injectable for tests. */
export interface QueueDeps {
  configured?: () => boolean;
  trigger?: (id: string, payload: unknown, options: Record<string, unknown>) => Promise<unknown>;
  db?: Pick<ReturnType<typeof getPrisma>, 'ltiGradeTarget'>;
}

/**
 * How long a grade write waits on Trigger.dev before it goes on without the
 * sync (reported). Its client retries for many seconds by default; a grade
 * write, a page check or a launch should not wait that long for an LMS score.
 */
export const TRIGGER_CALL_LIMIT_MS = 4000;

/** Settles with `promise`, or rejects once `ms` have passed. */
export function withTimeLimit<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Trigger.dev call took over ${ms} ms`)), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

const defaultTrigger: NonNullable<QueueDeps['trigger']> = (id, payload, options) =>
  withTimeLimit(
    tasks.trigger(id, payload as never, options as never, {
      retry: { maxAttempts: 2, minTimeoutInMs: 250, maxTimeoutInMs: 500 },
    }),
    TRIGGER_CALL_LIMIT_MS
  );

/**
 * Queue a sync of every pair `scope` names that has a grade target: each pair
 * directly when there are few, else one fan-out run that queues them all.
 * Never throws.
 */
export async function queueGradeSync(scope: GradeSyncScope, deps: QueueDeps = {}): Promise<void> {
  const configured = deps.configured ?? isTriggerConfigured;
  const trigger = deps.trigger ?? defaultTrigger;
  try {
    if (!configured()) return;
    if (!isGradeSyncScope(scope)) throw new Error('Not a grade sync scope');
    const pairs = await pairsFor(scope, { take: DIRECT_PAIR_LIMIT + 1, db: deps.db });
    if (pairs.length === 0) return;
    if (pairs.length <= DIRECT_PAIR_LIMIT) {
      await Promise.all(
        pairs.map(pair => trigger(LTI_GRADE_SYNC_TASK_ID, pair, syncTriggerOptions(pair)))
      );
      return;
    }
    await trigger(LTI_GRADE_FANOUT_TASK_ID, scope, {
      debounce: {
        key: `lti-grade-fanout:${scopeKey(scope)}`,
        delay: SYNC_DEBOUNCE_DELAY,
        maxDelay: SYNC_DEBOUNCE_MAX_DELAY,
        mode: 'trailing',
      },
    });
  } catch (error) {
    reportError(error, { surface: 'lti.grade_queue' });
  }
}

/** The trigger options of a link's course sync: one run at a time per link. */
export const courseSyncOptions = (courseLinkId: string) => ({
  concurrencyKey: `lti-course:${courseLinkId}`,
});

/**
 * Queue a course sync after a learner's first launch in an LMS course whose
 * gradebook sync is on (Canvas): it matches the learner on the roster, makes
 * their column targets and posts what is graded already. Until then their
 * scores reach no gradebook column. Launches less than the delay apart share
 * one run; one made while a run is under way waits for the next. The task
 * checks everything else about the link, and the daily run covers one that
 * failed. Never throws.
 */
export async function queueLaunchCourseSync(
  link: { id: string; gradebook_sync: boolean; platform: { kind: string } },
  deps: Pick<QueueDeps, 'configured' | 'trigger'> = {}
): Promise<void> {
  if (!link.gradebook_sync || link.platform.kind !== 'canvas') return;
  const configured = deps.configured ?? isTriggerConfigured;
  const trigger = deps.trigger ?? defaultTrigger;
  try {
    if (!configured()) return;
    await trigger(
      LTI_COURSE_SYNC_TASK_ID,
      { courseLinkId: link.id },
      {
        ...courseSyncOptions(link.id),
        debounce: {
          key: `lti-course-launch:${link.id}`,
          delay: LAUNCH_SYNC_DELAY,
          maxDelay: LAUNCH_SYNC_MAX_DELAY,
          mode: 'trailing',
        },
      }
    );
  } catch (error) {
    reportError(error, { surface: 'lti.course_queue' });
  }
}

/** A stable key for a scope (its kind, id and sorted users), bounded for Trigger's 512 characters. */
function scopeKey(scope: GradeSyncScope): string {
  const [kind, id] =
    'pageId' in scope
      ? ['p', scope.pageId]
      : 'assignmentId' in scope
        ? ['a', scope.assignmentId]
        : 'quizId' in scope
          ? ['q', scope.quizId]
          : ['c', scope.classroomId];
  const users = scope.userIds ? [...new Set(scope.userIds)].sort().join(',') : '*';
  const key = `${kind}:${id}:${users}`;
  return key.length <= 400 ? key : `${kind}:${id}:${users.length}:${hash(users)}`;
}

function hash(value: string): string {
  let h = 0;
  for (let i = 0; i < value.length; i++) h = (Math.imul(h, 31) + value.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

/** The scopes of the submissions `where` names, on assignments with a grade target. */
async function scopesOf(
  where: Prisma.GitRepoAssignmentWhereInput,
  db: Pick<ReturnType<typeof getPrisma>, 'gitRepoAssignment'>
): Promise<GradeSyncScope[]> {
  const targeted = { ...where, assignment: TARGETED_ASSIGNMENT };
  // On its own first: a `findMany` reads its relations even when it finds no row.
  if (!(await db.gitRepoAssignment.findFirst({ where: targeted, select: { id: true } }))) return [];
  const rows = await db.gitRepoAssignment.findMany({
    where: targeted,
    select: {
      assignment_id: true,
      git_repo: {
        select: {
          student_id: true,
          team: { select: { memberships: { select: { user_id: true } } } },
        },
      },
    },
  });
  const byAssignment = new Map<string, Set<string>>();
  for (const row of rows) {
    const users = byAssignment.get(row.assignment_id) ?? new Set<string>();
    if (row.git_repo.student_id) users.add(row.git_repo.student_id);
    for (const m of row.git_repo.team?.memberships ?? []) users.add(m.user_id);
    byAssignment.set(row.assignment_id, users);
  }
  return [...byAssignment].map(([assignmentId, users]) => ({ assignmentId, userIds: [...users] }));
}

/**
 * The scopes of submissions (`GitRepoAssignment` ids): each one's assignment
 * with the students it counts for (the repo's student, or its team's current
 * members); an assignment with no grade target has none. Read before a
 * delete; queue the scopes after it.
 */
export async function submissionScopes(
  gitRepoAssignmentIds: string[],
  db: Pick<ReturnType<typeof getPrisma>, 'gitRepoAssignment'> = getPrisma()
): Promise<GradeSyncScope[]> {
  const ids = [...new Set(gitRepoAssignmentIds.filter(Boolean))];
  return ids.length === 0 ? [] : scopesOf({ id: { in: ids } }, db);
}

/**
 * The scopes of every submission on these git repos (as `submissionScopes`),
 * read before the repos are deleted: queue them after the delete, so a grade
 * that went with a repo is cleared in the LMS. Empty when triggering is not
 * configured or the read fails; never throws.
 */
export async function repoScopes(
  gitRepoIds: string[],
  db: Pick<ReturnType<typeof getPrisma>, 'gitRepoAssignment'> = getPrisma()
): Promise<GradeSyncScope[]> {
  try {
    if (!isTriggerConfigured() || gitRepoIds.length === 0) return [];
    return await scopesOf({ git_repo_id: { in: [...new Set(gitRepoIds)] } }, db);
  } catch (error) {
    reportError(error, { surface: 'lti.grade_queue' });
    return [];
  }
}

/** `submissionScopes` read before a delete: empty when triggering is off or the read fails. Never throws. */
export async function scopesBeforeDelete(
  gitRepoAssignmentIds: string[],
  db: Pick<ReturnType<typeof getPrisma>, 'gitRepoAssignment'> = getPrisma()
): Promise<GradeSyncScope[]> {
  try {
    if (!isTriggerConfigured() || gitRepoAssignmentIds.length === 0) return [];
    return await submissionScopes(gitRepoAssignmentIds, db);
  } catch (error) {
    reportError(error, { surface: 'lti.grade_queue' });
    return [];
  }
}

/** Queue a list of scopes: several are first asked for any target at all, in one read. Never throws. */
export async function queueScopes(scopes: GradeSyncScope[], deps: QueueDeps = {}): Promise<void> {
  try {
    if (scopes.length > 1) {
      if (!(deps.configured ?? isTriggerConfigured)()) return;
      const target = await (deps.db ?? getPrisma()).ltiGradeTarget.findFirst({
        where: { OR: scopes.map(scopeWhere) },
        select: { id: true },
      });
      if (!target) return;
    }
  } catch (error) {
    reportError(error, { surface: 'lti.grade_queue' });
    return;
  }
  await Promise.all(scopes.map(scope => queueGradeSync(scope, deps)));
}

/** Queue the pair of a quiz attempt that changed (its quiz's assignment, its student). Never throws. */
export async function queueAttemptSync(attemptId: string, deps: QueueDeps = {}): Promise<void> {
  try {
    if (!(deps.configured ?? isTriggerConfigured)()) return;
    const attempt = await getPrisma().quizAttempt.findUnique({
      where: { id: attemptId, quiz: { assignment: TARGETED_ASSIGNMENT } },
      select: { quiz_id: true, user_id: true },
    });
    if (attempt)
      await queueGradeSync({ quizId: attempt.quiz_id, userIds: [attempt.user_id] }, deps);
  } catch (error) {
    reportError(error, { surface: 'lti.grade_queue' });
  }
}

/**
 * The scopes of the teams `where` names: each one's current members, and
 * `alsoUserIds`, over the whole classroom, which is what changes when someone
 * joins or leaves the team, a tag goes on or off it, or it is deleted. Its
 * repositories' and hand-ins' grades are its members', and a team hand-in
 * counts the most hours any member bought, so one member's move can change
 * every teammate's score. Read before a delete. Empty when triggering is not
 * configured, the classroom has no grade target or the read fails; never throws.
 */
export async function teamScopes(
  where: Prisma.TeamWhereInput,
  alsoUserIds: string[] = []
): Promise<GradeSyncScope[]> {
  try {
    if (!isTriggerConfigured()) return [];
    const targeted = { ...where, classroom: TARGETED_CLASSROOM };
    // On its own first, as in `scopesOf`.
    if (!(await getPrisma().team.findFirst({ where: targeted, select: { id: true } }))) return [];
    const teams = await getPrisma().team.findMany({
      where: targeted,
      select: { classroom_id: true, memberships: { select: { user_id: true } } },
    });
    return teams
      .map(team => ({
        classroomId: team.classroom_id,
        userIds: [...new Set([...team.memberships.map(m => m.user_id), ...alsoUserIds])],
      }))
      .filter(scope => scope.userIds.length > 0);
  } catch (error) {
    reportError(error, { surface: 'lti.grade_queue' });
    return [];
  }
}

/** Queue everything changed teams touch (`teamScopes`). Never throws. */
export async function queueTeamSync(
  teamId: string | string[],
  alsoUserIds: string[] = []
): Promise<void> {
  const ids = Array.isArray(teamId) ? teamId : [teamId];
  if (ids.length > 0) await queueScopes(await teamScopes({ id: { in: ids } }, alsoUserIds));
}

/**
 * Queue the pairs of one hand-in (`AssignmentSubmission`) that changed: its
 * student, or every current member of its team. Never throws.
 */
export async function queueHandInSync(
  handIn: { assignment_id: string; student_id: string; team_id: string | null },
  deps: QueueDeps = {}
): Promise<void> {
  try {
    if (!(deps.configured ?? isTriggerConfigured)()) return;
    const userIds = handIn.team_id
      ? (
          await getPrisma().teamMembership.findMany({
            where: { team_id: handIn.team_id, team: { classroom: TARGETED_CLASSROOM } },
            select: { user_id: true },
          })
        ).map(m => m.user_id)
      : [handIn.student_id];
    await queueGradeSync({ assignmentId: handIn.assignment_id, userIds }, deps);
  } catch (error) {
    reportError(error, { surface: 'lti.grade_queue' });
  }
}

/**
 * Queue the pairs that hours bought on an assignment (a quiz or a hand-in)
 * move: the buyer's, and for a team hand-in their teammates' (the team has the
 * most hours any member bought). Never throws.
 */
export async function queueAssignmentHoursSync(
  assignmentId: string,
  studentId: string,
  deps: QueueDeps = {}
): Promise<void> {
  try {
    if (!(deps.configured ?? isTriggerConfigured)()) return;
    const assignment = await getPrisma().assignment.findUnique({
      where: { id: assignmentId, ...TARGETED_ASSIGNMENT },
      select: { team_tag_id: true },
    });
    if (!assignment) return;
    const teammates = assignment.team_tag_id
      ? await getPrisma().teamMembership.findMany({
          where: {
            team: {
              tags: { some: { tag_id: assignment.team_tag_id } },
              memberships: { some: { user_id: studentId } },
            },
          },
          select: { user_id: true },
        })
      : [];
    const userIds = [...new Set([studentId, ...teammates.map(m => m.user_id)])];
    await queueGradeSync({ assignmentId, userIds }, deps);
  } catch (error) {
    reportError(error, { surface: 'lti.grade_queue' });
  }
}

/** Queue the pairs of submissions (`GitRepoAssignment` ids) that changed. Never throws. */
export async function queueSubmissionSync(
  gitRepoAssignmentIds: string | string[],
  deps: QueueDeps = {}
): Promise<void> {
  try {
    if (!(deps.configured ?? isTriggerConfigured)()) return;
    const ids = Array.isArray(gitRepoAssignmentIds) ? gitRepoAssignmentIds : [gitRepoAssignmentIds];
    await queueScopes(await submissionScopes(ids), deps);
  } catch (error) {
    reportError(error, { surface: 'lti.grade_queue' });
  }
}
