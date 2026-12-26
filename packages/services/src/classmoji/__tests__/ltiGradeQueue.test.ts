/**
 * Queueing the LMS grade passback (ltiGradeQueue.ts), over a fake database and
 * a fake Trigger client:
 *   - nothing is queued when Trigger is not configured or no target matches;
 *   - up to 25 pairs: one `lti-grade-sync` run per pair, ids only, with the
 *     pair's concurrency key and trailing debounce; above 25: one fan-out run
 *     carrying the scope;
 *   - a rejected trigger or a failed read never reaches the caller;
 *   - the scope's `where` (assignment, quiz, classroom, page; users deduped);
 *   - `submissionScopes` expands a team repo to every team member;
 *   - a first launch queues its course's sync, debounced per link, only on
 *     Canvas with the gradebook sync on; a failure never reaches the launch;
 *   - the fan-out task's body batches at most 500 pairs per batch, each with
 *     the same per-pair options.
 */

import { describe, expect, it, vi } from 'vitest';
import {
  DIRECT_PAIR_LIMIT,
  isGradeSyncScope,
  LTI_COURSE_SYNC_TASK_ID,
  LTI_GRADE_FANOUT_TASK_ID,
  LTI_GRADE_SYNC_TASK_ID,
  pairsFor,
  queueGradeSync,
  queueLaunchCourseSync,
  queueSubmissionSync,
  scopeWhere,
  submissionScopes,
  syncTriggerOptions,
  withTimeLimit,
  type GradePair,
} from '../ltiGradeQueue.ts';

type Row = { assignment_id: string | null; page_id: string | null; user_id: string };

/** A fake `ltiGradeTarget` that answers `rows` (honouring `take`) and records each query. */
function fakeTargets(rows: Row[] | (() => Promise<Row[]>)) {
  const calls: Record<string, unknown>[] = [];
  const db = {
    ltiGradeTarget: {
      findMany: vi.fn(async (args: Record<string, unknown>) => {
        calls.push(args);
        const all = typeof rows === 'function' ? await rows() : rows;
        const take = args.take as number | undefined;
        return take ? all.slice(0, take) : all;
      }),
    },
  };
  return { db: db as never, calls };
}

const assignmentRows = (n: number, assignmentId = 'a1'): Row[] =>
  Array.from({ length: n }, (_, i) => ({
    assignment_id: assignmentId,
    page_id: null,
    user_id: `u${String(i).padStart(4, '0')}`,
  }));

describe('syncTriggerOptions', () => {
  it('keys an assignment pair and a page pair apart, with a trailing 5s/1m debounce', () => {
    expect(syncTriggerOptions({ assignmentId: 'a1', userId: 'u1' })).toEqual({
      concurrencyKey: 'a:a1:u1',
      debounce: { key: 'lti-grade:a:a1:u1', delay: '5s', maxDelay: '1m', mode: 'trailing' },
    });
    expect(syncTriggerOptions({ pageId: 'p1', userId: 'u1' })).toEqual({
      concurrencyKey: 'p:p1:u1',
      debounce: { key: 'lti-grade:p:p1:u1', delay: '5s', maxDelay: '1m', mode: 'trailing' },
    });
  });
});

describe('queueLaunchCourseSync', () => {
  const link = (over: { gradebook_sync?: boolean; kind?: string } = {}) => ({
    id: 'link-1',
    gradebook_sync: over.gradebook_sync ?? true,
    platform: { kind: over.kind ?? 'canvas' },
  });
  const deps = () => ({ configured: () => true, trigger: vi.fn(async () => ({ id: 'run_1' })) });

  it('starts one run per course, debounced, one at a time per link', async () => {
    const d = deps();
    await queueLaunchCourseSync(link(), d);
    expect(d.trigger.mock.calls).toEqual([
      [
        LTI_COURSE_SYNC_TASK_ID,
        { courseLinkId: 'link-1' },
        {
          concurrencyKey: 'lti-course:link-1',
          debounce: {
            key: 'lti-course-launch:link-1',
            delay: '5m',
            maxDelay: '30m',
            mode: 'trailing',
          },
        },
      ],
    ]);
  });

  it('starts nothing with the gradebook sync off, on Coursera, or with no Trigger', async () => {
    const d = deps();
    await queueLaunchCourseSync(link({ gradebook_sync: false }), d);
    await queueLaunchCourseSync(link({ kind: 'coursera' }), d);
    await queueLaunchCourseSync(link(), { ...d, configured: () => false });
    expect(d.trigger).not.toHaveBeenCalled();
  });

  it('a trigger that fails never reaches the launch', async () => {
    const trigger = vi.fn(async () => {
      throw new Error('Trigger is down');
    });
    await expect(
      queueLaunchCourseSync(link(), { configured: () => true, trigger })
    ).resolves.toBeUndefined();
    expect(trigger).toHaveBeenCalledTimes(1);
  });
});

describe('scopeWhere', () => {
  it('an assignment scope names the assignment, its users deduplicated', () => {
    expect(scopeWhere({ assignmentId: 'a1', userIds: ['u1', 'u2', 'u1'] })).toEqual({
      assignment_id: 'a1',
      user_id: { in: ['u1', 'u2'] },
    });
  });

  it('a quiz scope names the assignments of the quiz', () => {
    expect(scopeWhere({ quizId: 'q1' })).toEqual({ assignment: { quiz_id: 'q1' } });
  });

  it('a classroom scope names assignment targets of the classroom’s course links only (no pages)', () => {
    expect(scopeWhere({ classroomId: 'c1' })).toEqual({
      assignment_id: { not: null },
      course_link: { classroom_id: 'c1' },
    });
  });

  it('a page scope names the page and its users', () => {
    expect(scopeWhere({ pageId: 'p1', userIds: ['u1'] })).toEqual({
      page_id: 'p1',
      user_id: { in: ['u1'] },
    });
  });
});

describe('pairsFor', () => {
  it('asks for distinct (item, user) pairs and maps assignment and page rows', async () => {
    const { db, calls } = fakeTargets([
      { assignment_id: 'a1', page_id: null, user_id: 'u1' },
      { assignment_id: null, page_id: 'p1', user_id: 'u2' },
    ]);
    const pairs = await pairsFor({ classroomId: 'c1' }, { db, take: 7 });
    expect(pairs).toEqual([
      { assignmentId: 'a1', userId: 'u1' },
      { pageId: 'p1', userId: 'u2' },
    ]);
    expect(calls[0]).toMatchObject({
      distinct: ['assignment_id', 'page_id', 'user_id'],
      take: 7,
      select: { assignment_id: true, page_id: true, user_id: true },
    });
  });

  it('an empty user list reads nothing', async () => {
    const { db, calls } = fakeTargets(assignmentRows(3));
    expect(await pairsFor({ assignmentId: 'a1', userIds: [] }, { db })).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});

describe('isGradeSyncScope', () => {
  it('takes exactly one id, a non-empty string, with an optional list of users (required for a page)', () => {
    expect(isGradeSyncScope({ assignmentId: 'a1' })).toBe(true);
    expect(isGradeSyncScope({ classroomId: 'c1', userIds: ['u1'] })).toBe(true);
    expect(isGradeSyncScope({ pageId: 'p1', userIds: ['u1'] })).toBe(true);
    for (const bad of [
      null,
      {},
      { classroomId: undefined },
      { assignmentId: '' },
      { assignmentId: 'a1', quizId: 'q1' },
      { pageId: 'p1' },
      { assignmentId: 'a1', userIds: 'u1' },
      { assignmentId: 'a1', userIds: [''] },
      { assignmentId: 42 },
    ]) {
      expect(isGradeSyncScope(bad), JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('withTimeLimit', () => {
  it('passes a prompt answer through, and gives up on a slow one', async () => {
    await expect(withTimeLimit(Promise.resolve('ok'), 50)).resolves.toBe('ok');
    await expect(withTimeLimit(new Promise(() => {}), 20)).rejects.toThrow(/took over 20 ms/);
  });
});

describe('queueGradeSync', () => {
  it('refuses a scope missing its id (it would name every target): no read, no trigger', async () => {
    const { db, calls } = fakeTargets(assignmentRows(2));
    const trigger = vi.fn(async () => undefined);
    await queueGradeSync({ classroomId: undefined } as never, {
      configured: () => true,
      trigger,
      db,
    });
    expect(calls).toHaveLength(0);
    expect(trigger).not.toHaveBeenCalled();
  });

  it('does nothing when Trigger is not configured (not even a read)', async () => {
    const { db, calls } = fakeTargets(assignmentRows(2));
    const trigger = vi.fn(async () => undefined);
    await queueGradeSync({ assignmentId: 'a1' }, { configured: () => false, trigger, db });
    expect(calls).toHaveLength(0);
    expect(trigger).not.toHaveBeenCalled();
  });

  it('does nothing when no grade target matches', async () => {
    const { db } = fakeTargets([]);
    const trigger = vi.fn(async () => undefined);
    await queueGradeSync({ assignmentId: 'a1' }, { configured: () => true, trigger, db });
    expect(trigger).not.toHaveBeenCalled();
  });

  it('triggers one sync per pair, payload ids only, with that pair’s options', async () => {
    const rows: Row[] = [
      { assignment_id: 'a1', page_id: null, user_id: 'u1' },
      { assignment_id: 'a1', page_id: null, user_id: 'u2' },
      { assignment_id: null, page_id: 'p9', user_id: 'u3' },
    ];
    const { db } = fakeTargets(rows);
    const trigger = vi.fn(async (..._args: unknown[]) => undefined);
    await queueGradeSync({ classroomId: 'c1' }, { configured: () => true, trigger, db });
    expect(trigger).toHaveBeenCalledTimes(3);
    const expected: GradePair[] = [
      { assignmentId: 'a1', userId: 'u1' },
      { assignmentId: 'a1', userId: 'u2' },
      { pageId: 'p9', userId: 'u3' },
    ];
    for (const pair of expected) {
      expect(trigger).toHaveBeenCalledWith(LTI_GRADE_SYNC_TASK_ID, pair, syncTriggerOptions(pair));
    }
    for (const [, payload] of trigger.mock.calls) {
      expect(Object.keys(payload as object).sort()).toEqual(
        'assignmentId' in (payload as object) ? ['assignmentId', 'userId'] : ['pageId', 'userId']
      );
    }
  });

  it(`triggers directly at exactly ${DIRECT_PAIR_LIMIT} pairs, and reads at most one more`, async () => {
    const { db, calls } = fakeTargets(assignmentRows(DIRECT_PAIR_LIMIT));
    const trigger = vi.fn(async () => undefined);
    await queueGradeSync({ assignmentId: 'a1' }, { configured: () => true, trigger, db });
    expect(trigger).toHaveBeenCalledTimes(DIRECT_PAIR_LIMIT);
    expect(calls[0]!.take).toBe(DIRECT_PAIR_LIMIT + 1);
    expect((trigger.mock.calls as unknown[][]).every(c => c[0] === LTI_GRADE_SYNC_TASK_ID)).toBe(
      true
    );
  });

  it(`above ${DIRECT_PAIR_LIMIT} pairs triggers one fan-out run carrying the scope`, async () => {
    const { db } = fakeTargets(assignmentRows(400));
    const trigger = vi.fn(async (..._args: unknown[]) => undefined);
    const scope = { assignmentId: 'a1', userIds: ['u2', 'u1'] };
    await queueGradeSync(scope, { configured: () => true, trigger, db });
    expect(trigger).toHaveBeenCalledTimes(1);
    const [id, payload, options] = trigger.mock.calls[0]!;
    expect(id).toBe(LTI_GRADE_FANOUT_TASK_ID);
    expect(payload).toEqual(scope);
    expect(options).toEqual({
      debounce: {
        key: 'lti-grade-fanout:a:a1:u1,u2',
        delay: '5s',
        maxDelay: '1m',
        mode: 'trailing',
      },
    });
  });

  it('never throws when the trigger rejects', async () => {
    const { db } = fakeTargets(assignmentRows(3));
    const trigger = vi.fn(async () => {
      throw new Error('trigger down');
    });
    await expect(
      queueGradeSync({ assignmentId: 'a1' }, { configured: () => true, trigger, db })
    ).resolves.toBeUndefined();
    expect(trigger).toHaveBeenCalled();
  });

  it('never throws when the fan-out trigger rejects', async () => {
    const { db } = fakeTargets(assignmentRows(30));
    const trigger = vi.fn(async () => {
      throw new Error('trigger down');
    });
    await expect(
      queueGradeSync({ assignmentId: 'a1' }, { configured: () => true, trigger, db })
    ).resolves.toBeUndefined();
  });

  it('never throws when the read fails', async () => {
    const { db } = fakeTargets(async () => {
      throw new Error('db down');
    });
    const trigger = vi.fn(async () => undefined);
    await expect(
      queueGradeSync({ assignmentId: 'a1' }, { configured: () => true, trigger, db })
    ).resolves.toBeUndefined();
    expect(trigger).not.toHaveBeenCalled();
  });
});

describe('submissionScopes', () => {
  it('expands a team repo to every team member, and an individual repo to its student', async () => {
    const db = {
      gitRepoAssignment: {
        findFirst: vi.fn(async () => ({ id: 'g1' })),
        findMany: vi.fn(async () => [
          {
            assignment_id: 'team-lab',
            git_repo: {
              student_id: null,
              team: { memberships: [{ user_id: 't1' }, { user_id: 't2' }, { user_id: 't3' }] },
            },
          },
          { assignment_id: 'solo-lab', git_repo: { student_id: 's1', team: null } },
          { assignment_id: 'solo-lab', git_repo: { student_id: 's2', team: null } },
        ]),
      },
    };
    const scopes = await submissionScopes(['g1', 'g2', 'g3', 'g1', ''], db as never);
    expect(db.gitRepoAssignment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: { in: ['g1', 'g2', 'g3'] },
          assignment: { lti_grade_targets: { some: {} } },
        },
      })
    );
    expect(scopes).toEqual([
      { assignmentId: 'team-lab', userIds: ['t1', 't2', 't3'] },
      { assignmentId: 'solo-lab', userIds: ['s1', 's2'] },
    ]);
  });

  it('no ids reads nothing', async () => {
    const db = { gitRepoAssignment: { findFirst: vi.fn(), findMany: vi.fn() } };
    expect(await submissionScopes([], db as never)).toEqual([]);
    expect(db.gitRepoAssignment.findFirst).not.toHaveBeenCalled();
    expect(db.gitRepoAssignment.findMany).not.toHaveBeenCalled();
  });
});

describe('queueSubmissionSync', () => {
  it('does nothing when Trigger is not configured', async () => {
    const trigger = vi.fn(async () => undefined);
    await expect(
      queueSubmissionSync(['g1'], { configured: () => false, trigger })
    ).resolves.toBeUndefined();
    expect(trigger).not.toHaveBeenCalled();
  });
});

describe('fanOutGradeSync', () => {
  it('batches at most 500 pairs per batch, each item with its pair’s options', async () => {
    const { fanOutGradeSync } = await import('../ltiPassback.service.ts');
    const { db } = fakeTargets(assignmentRows(1201));
    const batchTrigger = vi.fn(async (..._args: unknown[]) => undefined);
    const result = await fanOutGradeSync({ assignmentId: 'a1' }, { batchTrigger, db });
    expect(result).toEqual({ pairs: 1201 });
    expect(batchTrigger.mock.calls.map(c => (c[1] as unknown[]).length)).toEqual([500, 500, 201]);
    for (const [id, items] of batchTrigger.mock.calls) {
      expect(id).toBe(LTI_GRADE_SYNC_TASK_ID);
      for (const item of items as { payload: GradePair; options: unknown }[]) {
        expect(item.options).toEqual(syncTriggerOptions(item.payload));
      }
    }
    const firstItems = batchTrigger.mock.calls[0]![1] as { payload: GradePair }[];
    expect(firstItems[0]!.payload).toEqual({ assignmentId: 'a1', userId: 'u0000' });
  });

  it('a scope with no targets triggers nothing', async () => {
    const { fanOutGradeSync } = await import('../ltiPassback.service.ts');
    const { db } = fakeTargets([]);
    const batchTrigger = vi.fn(async () => undefined);
    expect(await fanOutGradeSync({ classroomId: 'c1' }, { batchTrigger, db })).toEqual({
      pairs: 0,
    });
    expect(batchTrigger).not.toHaveBeenCalled();
  });
});
