/**
 * The Teaching Staff remove action (admin.$class.staff, ?/removeStaff) and the
 * choice for a removed grader's ungraded submissions.
 *
 * Pinned here:
 *   - the choice posted by the dialog (reassign / unassign / keep) reaches the
 *     shared entry point, HelperService.startStaffRemoval, with the classroom
 *     the OWNER gate authorized — never a classroom from the body;
 *   - slots are settled only AFTER the removal run has succeeded; a failed run
 *     moves nothing and reports the removal failure;
 *   - no choice posted means null (the service keeps the slots, as removal
 *     always did) and the page is never refused for it; a made-up value is
 *     refused before anything is removed;
 *   - the callout says what became of the slots for each choice, including the
 *     no-other-grader fallback, background runs, ineligible graders and
 *     failures;
 *   - the gate is the action's own OWNER gate;
 *   - the removal, the plan-owner hand-off it may cause and the grader moves
 *     are recorded for the owner (the actor built from the gate, with the
 *     admin viewing as them), and the removal's row states the role, where
 *     the run stood and counts of what became of the slots — never a
 *     follow-up marker, no row when the removal failed, and none when it
 *     completed with nothing at stake (the run's own row records that).
 *
 * Whether the choice applies at all (no grader-flagged ASSISTANT/TEACHER role
 * left) and the moves themselves are pinned in packages/services
 * (helper/__tests__/ungradedSlots.test.ts, classmoji/__tests__/ungradedSlots.test.ts).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireClassroomAdmin: vi.fn(),
  assertClassroomMutationAllowed: vi.fn(),
  startStaffRemoval: vi.fn(),
  settleUngradedSlots: vi.fn(),
  waitForRunCompletion: vi.fn(),
  recordStaffRemoval: vi.fn(),
  requestImpersonator: vi.fn(),
  staffRemovalAppliesBlock: vi.fn(async (): Promise<string | null> => null),
}));

vi.mock('@classmoji/auth/request-impersonator', () => ({
  requestImpersonator: (...a: unknown[]) => mocks.requestImpersonator(...a),
}));

vi.mock('~/utils/routeAuth.server', () => ({
  requireClassroomAdmin: (...a: unknown[]) => mocks.requireClassroomAdmin(...a),
  requireClassroomTeachingTeam: vi.fn(),
  assertClassroomMutationAllowed: (...a: unknown[]) => mocks.assertClassroomMutationAllowed(...a),
}));

vi.mock('@classmoji/services', async () => {
  const { ungradedCountsBeforeSettling, ungradedOutcomeCounts } = await vi.importActual<
    typeof import('@classmoji/services/staff-audit')
  >('@classmoji/services/staff-audit');
  return {
    ClassmojiService: {
      staff: { recordStaffRemoval: (...a: unknown[]) => mocks.recordStaffRemoval(...a) },
      ltiBlock: { staffRemovalAppliesBlock: () => mocks.staffRemovalAppliesBlock() },
    },
    ungradedCountsBeforeSettling,
    ungradedOutcomeCounts,
    HelperService: {
      startStaffRemoval: (...a: unknown[]) => mocks.startStaffRemoval(...a),
      settleUngradedSlots: (...a: unknown[]) => mocks.settleUngradedSlots(...a),
    },
    StaffServiceError: class StaffServiceError extends Error {},
  };
});

vi.mock('~/utils/helpers', () => ({
  waitForRunCompletion: (...a: unknown[]) => mocks.waitForRunCompletion(...a),
}));

vi.mock('~/constants', () => ({
  ActionTypes: { SAVE_USER: 'save-user', REMOVE_USER: 'remove-user' },
}));

const { action } = await import('../admin.$class.staff/action');

/** The owner, as the gate resolved them: who every row is recorded for. */
const ACTOR = { userId: 'owner-1', role: 'OWNER', tool: 'web:staff.remove', impersonatedBy: null };

const CLASS_SLUG = 'cs52-26f';
const CLASSROOM = { id: 'class-1', slug: CLASS_SLUG, status: 'ACTIVE' };

const remove = (body: Record<string, unknown>) =>
  action({
    params: { class: CLASS_SLUG },
    request: new Request(`http://localhost/admin/${CLASS_SLUG}/staff?/removeStaff`, {
      method: 'DELETE',
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' },
    }),
  } as unknown as Parameters<typeof action>[0]) as Promise<{
    error?: string;
    success?: string;
    action?: string;
  }>;

/** A started removal: `count` ungraded slots at stake, `choice` to apply after. */
const started = (count: number, choice: string | null) => ({
  userId: 'u-gone',
  login: 'ta-gone',
  name: 'Gone Person',
  role: 'ASSISTANT',
  runId: 'run-1',
  ungradedCount: count,
  heldUngradedCount: count,
  choice,
});

const outcome = (over: Record<string, unknown>) => ({
  choice: 'reassign',
  total: 9,
  reassigned: [],
  unassigned: 0,
  unassignedIneligible: 0,
  alreadyCovered: 0,
  kept: 0,
  failed: 0,
  queued: false,
  fallback: null,
  ...over,
});

const settleWith = (count: number, choice: string, result: Record<string, unknown>) => {
  mocks.startStaffRemoval.mockResolvedValue(started(count, choice));
  mocks.settleUngradedSlots.mockResolvedValue(outcome({ choice, total: count, ...result }));
};

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.requireClassroomAdmin.mockResolvedValue({
    userId: 'owner-1',
    classroom: CLASSROOM,
    membership: { id: 'm-1', role: 'OWNER' },
  });
  mocks.startStaffRemoval.mockResolvedValue(started(0, null));
  mocks.waitForRunCompletion.mockResolvedValue({ status: 'COMPLETED' });
  mocks.recordStaffRemoval.mockResolvedValue({ written: 1, missed: 0 });
  mocks.requestImpersonator.mockResolvedValue(null);
});

describe('removeStaff — ungraded submissions', () => {
  it.each(['reassign', 'unassign', 'keep'] as const)(
    'passes %s through with the authorized classroom',
    async choice => {
      mocks.startStaffRemoval.mockResolvedValue(started(3, choice));
      mocks.settleUngradedSlots.mockResolvedValue(outcome({ choice, total: 3 }));
      await remove({
        login: 'ta-gone',
        role: 'ASSISTANT',
        ungradedSubmissions: choice,
        classroomId: 'someone-elses',
      });

      expect(mocks.startStaffRemoval).toHaveBeenCalledExactlyOnceWith({
        classroomId: 'class-1',
        login: 'ta-gone',
        role: 'ASSISTANT',
        ungradedSubmissions: choice,
        actor: ACTOR,
      });
      expect(mocks.settleUngradedSlots).toHaveBeenCalledExactlyOnceWith({
        classroomId: 'class-1',
        graderId: 'u-gone',
        choice,
        departingName: 'Gone Person',
        expectedCount: 3,
        // Each move is recorded as its grader rows, for the owner.
        actor: ACTOR,
      });
      // One row for the removal, counts only.
      expect(mocks.recordStaffRemoval).toHaveBeenCalledExactlyOnceWith(ACTOR, {
        classroomId: 'class-1',
        userId: 'u-gone',
        role: 'ASSISTANT',
        choice,
        removal: 'completed',
        ungraded: {
          choice,
          total: 3,
          reassigned: 0,
          unassigned: 0,
          kept: 0,
          failed: 0,
          queued: false,
        },
      });
    }
  );

  it('a removal seen complete leaves the run its completed row: none of its own, or one settled row', async () => {
    // The real row rule over a fake writer: what this route's calls write.
    const { recordStaffRemovalWith } = await vi.importActual<
      typeof import('@classmoji/services/staff-audit')
    >('@classmoji/services/staff-audit');
    const written: Array<{ data: Record<string, unknown> }> = [];
    mocks.recordStaffRemoval.mockImplementation((actor, record) =>
      recordStaffRemovalWith(
        async row => {
          written.push(row as never);
        },
        actor,
        record
      )
    );

    // Nothing at stake: no row from the route (the run's row says completed).
    mocks.startStaffRemoval.mockResolvedValue(started(0, null));
    await remove({ login: 'ta-gone', role: 'ASSISTANT' });
    expect(mocks.recordStaffRemoval).toHaveBeenCalledTimes(1);
    expect(written).toEqual([]);

    // Slots settled: one row, `settled`, with the counts; never `completed`.
    settleWith(3, 'keep', { kept: 3 });
    await remove({ login: 'ta-gone', role: 'ASSISTANT', ungradedSubmissions: 'keep' });
    expect(written).toHaveLength(1);
    expect(written[0].data).toMatchObject({
      tool: 'web:staff.remove',
      removal: 'settled',
      ungraded_submissions: { choice: 'keep', total: 3, kept: 3 },
    });
  });

  it('under View as, every actor names the admin', async () => {
    mocks.requestImpersonator.mockResolvedValue('admin-1');
    mocks.startStaffRemoval.mockResolvedValue(started(3, 'unassign'));
    mocks.settleUngradedSlots.mockResolvedValue(outcome({ choice: 'unassign', total: 3 }));
    await remove({ login: 'ta-gone', role: 'ASSISTANT', ungradedSubmissions: 'unassign' });

    const viewed = { ...ACTOR, impersonatedBy: 'admin-1' };
    expect(mocks.startStaffRemoval.mock.calls[0][0]).toMatchObject({ actor: viewed });
    expect(mocks.settleUngradedSlots.mock.calls[0][0]).toMatchObject({ actor: viewed });
    expect(mocks.recordStaffRemoval.mock.calls[0][0]).toEqual(viewed);
  });

  it('the row counts the slots moved, never names who took them', async () => {
    settleWith(9, 'reassign', {
      reassigned: [
        { graderId: 'u-bob', login: 'ta-bob', count: 5 },
        { graderId: 'u-cat', login: 'ta-cat', count: 4 },
      ],
      unassigned: 1,
      alreadyCovered: 1,
      fallback: 'no_eligible_graders',
    });
    await remove({ login: 'ta-gone', role: 'ASSISTANT', ungradedSubmissions: 'reassign' });
    const [, row] = mocks.recordStaffRemoval.mock.calls[0];
    expect(row.ungraded).toEqual({
      choice: 'reassign',
      total: 9,
      reassigned: 9,
      unassigned: 2,
      kept: 0,
      failed: 0,
      queued: false,
      fallback: 'no_eligible_graders',
    });
    expect(JSON.stringify(row)).not.toContain('ta-');
  });

  it('a row that cannot be written changes nothing the owner is told', async () => {
    mocks.recordStaffRemoval.mockResolvedValue({ written: 0, missed: 1 });
    const result = await remove({ login: 'ta-gone', role: 'ASSISTANT' });
    expect(result).toEqual({ success: 'Staff member removed', action: 'remove-user' });
  });

  it('settles only after the removal run has completed', async () => {
    const order: string[] = [];
    mocks.startStaffRemoval.mockImplementation(async () => {
      order.push('start');
      return started(3, 'reassign');
    });
    mocks.waitForRunCompletion.mockImplementation(async () => {
      order.push('wait');
      return { status: 'COMPLETED' };
    });
    mocks.settleUngradedSlots.mockImplementation(async () => {
      order.push('settle');
      return outcome({ total: 3 });
    });

    await remove({ login: 'ta-gone', role: 'ASSISTANT', ungradedSubmissions: 'reassign' });

    expect(order).toEqual(['start', 'wait', 'settle']);
    expect(mocks.waitForRunCompletion).toHaveBeenCalledWith('run-1');
  });

  it('still in progress, a student removal that never finished is said as what follows once the role goes', async () => {
    mocks.startStaffRemoval.mockResolvedValue(started(3, 'reassign'));
    mocks.waitForRunCompletion.mockResolvedValue(undefined);
    mocks.staffRemovalAppliesBlock.mockResolvedValueOnce('applies_enrolled');

    const result = await remove({
      login: 'ta-gone',
      role: 'ASSISTANT',
      ungradedSubmissions: 'reassign',
    });

    expect(result.error).toContain('still in progress');
    expect(result.error).toContain(
      "They're still on the roster as a student, and once the role is gone, their LMS " +
        'launches will be blocked.'
    );
    expect(result.error).not.toContain('now blocked');
  });

  it('a failed removal run moves nothing and reports the failure', async () => {
    mocks.startStaffRemoval.mockResolvedValue(started(3, 'reassign'));
    mocks.waitForRunCompletion.mockRejectedValue(new Error('Task failed with status: CRASHED'));

    const result = await remove({
      login: 'ta-gone',
      role: 'ASSISTANT',
      ungradedSubmissions: 'reassign',
    });

    expect(mocks.settleUngradedSlots).not.toHaveBeenCalled();
    expect(result).toEqual({
      action: 'remove-user',
      error: 'Failed to remove staff member. Please try again.',
    });
    // Nothing was removed: no row.
    expect(mocks.recordStaffRemoval).not.toHaveBeenCalled();
  });

  it.each([
    ['no final run (the subscription ended early)', undefined],
    ['a run that is not COMPLETED', { status: 'EXECUTING' }],
  ])('%s: moves nothing and says the removal is still in progress', async (_label, run) => {
    mocks.startStaffRemoval.mockResolvedValue(started(3, 'reassign'));
    mocks.waitForRunCompletion.mockResolvedValue(run);

    const result = await remove({
      login: 'ta-gone',
      role: 'ASSISTANT',
      ungradedSubmissions: 'reassign',
    });

    expect(mocks.settleUngradedSlots).not.toHaveBeenCalled();
    expect(result.error).toContain('still in progress');
    expect(result.error).toContain('ungraded submissions were not changed');
    expect(result.error).not.toContain('Students');
    // Recorded as still running, nothing moved, in the same counts a
    // completed removal's row carries; no follow-up is offered.
    expect(mocks.recordStaffRemoval).toHaveBeenCalledExactlyOnceWith(ACTOR, {
      classroomId: 'class-1',
      userId: 'u-gone',
      role: 'ASSISTANT',
      choice: 'reassign',
      removal: 'in_progress',
      ungraded: {
        choice: 'reassign',
        total: 3,
        reassigned: 0,
        unassigned: 0,
        kept: 0,
        failed: 0,
        queued: false,
      },
    });
    // One shape: the keys a completed removal's row carries.
    const { ungradedOutcomeCounts } = await vi.importActual<
      typeof import('@classmoji/services/staff-audit')
    >('@classmoji/services/staff-audit');
    expect(Object.keys(mocks.recordStaffRemoval.mock.calls[0][1].ungraded).sort()).toEqual(
      Object.keys(ungradedOutcomeCounts(outcome({ total: 3 }) as never)).sort()
    );
  });

  it('with nothing at stake, an unknown final run is reported as before', async () => {
    mocks.waitForRunCompletion.mockResolvedValue(undefined);
    const result = await remove({ login: 'ta-gone', role: 'ASSISTANT' });
    expect(result.success).toBe('Staff member removed');
    expect(mocks.recordStaffRemoval.mock.calls[0][1]).toMatchObject({
      choice: null,
      removal: 'in_progress',
      ungraded: null,
    });
  });

  it('sends null when the page offered no choice, and settles nothing at stake', async () => {
    const result = await remove({ login: 'ta-gone', role: 'ASSISTANT' });
    expect(mocks.startStaffRemoval.mock.calls[0][0]).toMatchObject({ ungradedSubmissions: null });
    expect(mocks.settleUngradedSlots).not.toHaveBeenCalled();
    expect(result.success).toBe('Staff member removed');
  });

  it('refuses a made-up choice before removing anything', async () => {
    const result = await remove({
      login: 'ta-gone',
      role: 'ASSISTANT',
      ungradedSubmissions: 'spread-thin',
    });
    expect(mocks.startStaffRemoval).not.toHaveBeenCalled();
    expect(mocks.recordStaffRemoval).not.toHaveBeenCalled();
    expect(result).toEqual({
      action: 'remove-user',
      error: 'Pick what happens to their ungraded submissions.',
    });
  });

  it('reassign: names who took how many', async () => {
    settleWith(9, 'reassign', {
      reassigned: [
        { graderId: 'u-bob', login: 'ta-bob', count: 5 },
        { graderId: 'u-cat', login: 'ta-cat', count: 4 },
      ],
    });
    const result = await remove({
      login: 'ta-gone',
      role: 'ASSISTANT',
      ungradedSubmissions: 'reassign',
    });
    expect(result.success).toBe(
      'Staff member removed. 9 ungraded submissions reassigned (ta-bob 5, ta-cat 4).'
    );
  });

  it('reassign with no other grader says it unassigned instead', async () => {
    settleWith(2, 'reassign', { unassigned: 2, fallback: 'no_eligible_graders' });
    const result = await remove({
      login: 'ta-gone',
      role: 'ASSISTANT',
      ungradedSubmissions: 'reassign',
    });
    expect(result.success).toContain('No other graders are available');
    expect(result.success).toContain('2 ungraded submissions unassigned.');
  });

  it('reassign: says when a planned grader had left the pool', async () => {
    settleWith(3, 'reassign', {
      reassigned: [{ graderId: 'u-bob', login: 'ta-bob', count: 2 }],
      unassigned: 1,
      unassignedIneligible: 1,
    });
    const result = await remove({
      login: 'ta-gone',
      role: 'ASSISTANT',
      ungradedSubmissions: 'reassign',
    });
    expect(result.success).toContain('1 ungraded submission unassigned.');
    expect(result.success).toContain('is no longer a grader');
    expect(result.success).not.toContain('could not be changed');
  });

  it('reassign above the inline limit says it is running in the background', async () => {
    settleWith(30, 'reassign', {
      queued: true,
      reassigned: [{ graderId: 'u-bob', login: 'ta-bob', count: 30 }],
    });
    const result = await remove({
      login: 'ta-gone',
      role: 'ASSISTANT',
      ungradedSubmissions: 'reassign',
    });
    expect(result.success).toBe(
      'Staff member removed. 30 ungraded submissions being reassigned in the background (ta-bob 30).'
    );
  });

  it('unassign: reports the count', async () => {
    settleWith(1, 'unassign', { unassigned: 1 });
    const result = await remove({
      login: 'ta-gone',
      role: 'ASSISTANT',
      ungradedSubmissions: 'unassign',
    });
    expect(result.success).toBe('Staff member removed. 1 ungraded submission unassigned.');
  });

  it('keep: says they are still assigned', async () => {
    settleWith(3, 'keep', { kept: 3 });
    const result = await remove({
      login: 'ta-gone',
      role: 'ASSISTANT',
      ungradedSubmissions: 'keep',
    });
    expect(result.success).toBe(
      'Staff member removed. 3 ungraded submissions still assigned to them.'
    );
  });

  it('reports slots that could not be moved', async () => {
    settleWith(3, 'reassign', {
      failed: 1,
      reassigned: [{ graderId: 'u-bob', login: 'ta-bob', count: 2 }],
    });
    const result = await remove({
      login: 'ta-gone',
      role: 'ASSISTANT',
      ungradedSubmissions: 'reassign',
    });
    expect(result.success).toContain('1 submission could not be changed');
  });

  it('is gated by the action’s own OWNER check', async () => {
    mocks.requireClassroomAdmin.mockRejectedValue(new Response('Forbidden', { status: 403 }));
    await expect(
      remove({ login: 'ta-gone', role: 'ASSISTANT', ungradedSubmissions: 'reassign' })
    ).rejects.toBeInstanceOf(Response);
    expect(mocks.startStaffRemoval).not.toHaveBeenCalled();
  });
});
