/**
 * Gradebook → LMS (`admin.$class.grades_.lms`, re-exported at
 * `teacher.$class_.grades_.lms`): its own staff gate on the loader and the
 * action, then the accepted roles' rule (`rosterViewer`):
 *   - an ASSISTANT or STUDENT is refused by the gate itself, which records it;
 *   - a pending invite is refused by the accepted roles' rule and recorded as
 *     `role`, with nothing read;
 *   - each load records one VIEW row for what it shows (the roster, or the
 *     sync state), ids only, and none for a HEAD request;
 *   - View as: the screen read-only, every action refused and recorded as
 *     `impersonating`;
 *   - the mutation gate's recorder runs before the gate (a LOCKED classroom),
 *     both on the accepted role `rosterViewer` answers;
 *   - a pick of anyone but the account the LMS user opened the class as is
 *     invalid input: answered with the service's sentence, recorded nowhere;
 *   - the change and view rows record the accepted role `rosterViewer`
 *     answers, as the refusals do;
 *   - a sync Trigger did not start answers its sentence; any other failure
 *     is thrown on;
 *   - each intent calls the service with the gate's classroom (never one the
 *     request names) and the actor for its tool; the route writes no row;
 *   - a row or course link of another classroom answers like a missing one
 *     and is recorded as `other_classroom`.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireClassroomStaff: vi.fn(),
  assertClassroomMutationAllowed: vi.fn(),
  recordRefusal: vi.fn(),
  recordMutationRefusal: vi.fn(),
  requestImpersonator: vi.fn(),
  recordView: vi.fn(),
  rosterViewer: vi.fn(),
  courseLinksForStaff: vi.fn(),
  rosterForStaff: vi.fn(),
  gradeSyncStatus: vi.fn(),
  gradeSyncAssignments: vi.fn(),
  matchableStudents: vi.fn(),
  matchRosterMember: vi.fn(),
  requestCourseSync: vi.fn(),
  remakeColumns: vi.fn(),
}));

vi.mock('~/utils/routeAuth.server', () => ({
  requireClassroomStaff: (...a: unknown[]) => mocks.requireClassroomStaff(...a),
  assertClassroomMutationAllowed: (...a: unknown[]) => mocks.assertClassroomMutationAllowed(...a),
}));
vi.mock('@classmoji/auth/refusal-audit', () => ({
  recordRefusal: (...a: unknown[]) => mocks.recordRefusal(...a),
  recordMutationRefusal: (...a: unknown[]) => mocks.recordMutationRefusal(...a),
}));
vi.mock('~/utils/viewAudit.server', () => ({
  recordView: (...a: unknown[]) => mocks.recordView(...a),
}));
vi.mock('@classmoji/auth/request-impersonator', () => ({
  requestImpersonator: (...a: unknown[]) => mocks.requestImpersonator(...a),
}));
vi.mock('@classmoji/services/lti-gradebook', async () => {
  const real = await vi.importActual<typeof import('@classmoji/services/lti-gradebook')>(
    '@classmoji/services/lti-gradebook'
  );
  return {
    ...real,
    rosterViewer: (...a: unknown[]) => mocks.rosterViewer(...a),
    courseLinksForStaff: (...a: unknown[]) => mocks.courseLinksForStaff(...a),
    rosterForStaff: (...a: unknown[]) => mocks.rosterForStaff(...a),
    gradeSyncStatus: (...a: unknown[]) => mocks.gradeSyncStatus(...a),
    gradeSyncAssignments: (...a: unknown[]) => mocks.gradeSyncAssignments(...a),
    matchableStudents: (...a: unknown[]) => mocks.matchableStudents(...a),
    matchRosterMember: (...a: unknown[]) => mocks.matchRosterMember(...a),
    requestCourseSync: (...a: unknown[]) => mocks.requestCourseSync(...a),
    remakeColumns: (...a: unknown[]) => mocks.remakeColumns(...a),
  };
});
vi.mock('~/components', () => ({
  BackNavLink: () => null,
  EmptyState: () => null,
  PageTitle: () => null,
}));
vi.mock('~/hooks', () => ({
  useGlobalFetcher: () => ({ fetcher: null, notify: () => {} }),
}));

const { CourseSyncNotStarted, LtiGradebookRefusal } =
  await import('@classmoji/services/lti-gradebook');
const { loader, action } = await import('../route');
const teacherRoute = await import('../../teacher.$class_.grades_.lms/route');

const OWNER = { role: 'OWNER', canRead: true, isOwner: true };
const TEACHER = { role: 'TEACHER', canRead: true, isOwner: false };
const PENDING = { role: null, canRead: false, isOwner: false };

const LINK = '55555555-5555-4555-8555-555555555555';
const ASG = '44444444-4444-4444-8444-444444444444';

const gate = (over: Record<string, unknown> = {}, classroom: Record<string, unknown> = {}) => ({
  userId: 'teacher-1',
  classroom: { id: 'class-x', slug: 'x', status: 'ACTIVE', ...classroom },
  membership: { role: 'TEACHER' },
  impersonatedBy: null,
  ...over,
});

const load = (query = '', method = 'GET') => {
  const url = new URL(`http://x/teacher/x/grades/lms${query}`);
  return loader({
    params: { class: 'x' },
    request: new Request(url, { method }),
    url,
  } as never) as Promise<Record<string, unknown>>;
};

type Answer = { success?: string; error?: string; action?: string };
const post = async (intent: string, body: unknown) => {
  const result = await action({
    params: { class: 'x' },
    request: new Request(`http://x/teacher/x/grades/lms?/${intent}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  } as never);
  const shaped = result as {
    type?: string;
    data?: Answer;
    init?: { status?: number };
  };
  if (shaped && shaped.type === 'DataWithResponseInit') {
    return { status: shaped.init?.status ?? 200, body: shaped.data as Answer };
  }
  return { status: 200, body: result as Answer };
};

const caught = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (thrown) {
    return thrown;
  }
  throw new Error('expected a throw');
};

/** A TEACHER's roster page, shaped as the service hands it to a non-owner. */
const TEACHER_ROSTER = {
  rows: [
    {
      id: 'm1',
      course_link_id: 'l1',
      lms_name: 'Ada L',
      match: 'proposed',
      student: null,
      proposed: { id: 'u1', name: 'Ada' },
      proposal_flagged: false,
      candidates: [],
      confirmed_at: null,
      dropped_at: null,
    },
  ],
  next_cursor: null,
  count: 1,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.assertClassroomMutationAllowed.mockReset();
  mocks.recordMutationRefusal.mockReset();
  mocks.requireClassroomStaff.mockResolvedValue(gate());
  mocks.rosterViewer.mockResolvedValue(TEACHER);
  mocks.requestImpersonator.mockResolvedValue(null);
  mocks.recordRefusal.mockResolvedValue(undefined);
  mocks.recordMutationRefusal.mockResolvedValue(undefined);
  mocks.recordView.mockResolvedValue(undefined);
  mocks.gradeSyncAssignments.mockResolvedValue([{ id: ASG, title: 'Lab 1' }]);
  mocks.courseLinksForStaff.mockResolvedValue([{ id: 'l1', syncs: true }]);
  mocks.rosterForStaff.mockResolvedValue(TEACHER_ROSTER);
  mocks.gradeSyncStatus.mockResolvedValue({
    rows: [{ id: 't1' }, { id: 't2' }],
    next_cursor: null,
  });
  mocks.matchableStudents.mockResolvedValue([{ id: 'u1', name: 'Ada' }]);
  mocks.matchRosterMember.mockResolvedValue({
    audit: { written: 1, missed: 0 },
  });
  mocks.requestCourseSync.mockResolvedValue({
    requested: true,
    repeated: false,
  });
  mocks.remakeColumns.mockResolvedValue({ remade: 1, syncStarted: true });
});

const actor = (tool: string) => ({
  userId: 'teacher-1',
  role: 'TEACHER',
  tool,
  impersonatedBy: null,
});

describe('the gate', () => {
  it('serves /teacher the admin route’s own loader and action', () => {
    expect(teacherRoute.loader).toBe(loader);
    expect(teacherRoute.action).toBe(action);
  });

  it('runs the staff gate on the loader and the action, then the accepted roles’ rule', async () => {
    await load();
    await post('sync', { course_link_id: 'l1' });
    expect(mocks.requireClassroomStaff).toHaveBeenCalledTimes(2);
    for (const call of mocks.requireClassroomStaff.mock.calls) {
      expect(call[1]).toBe('x');
      expect(call[2]).toMatchObject({ resourceType: 'LTI_ROSTER' });
    }
    expect(mocks.rosterViewer).toHaveBeenCalledWith({
      classroomId: 'class-x',
      userId: 'teacher-1',
    });
  });

  it('passes on the gate’s refusal of an ASSISTANT or a STUDENT (the gate records it)', async () => {
    const refusal = new Response('Forbidden', { status: 403 });
    mocks.requireClassroomStaff.mockRejectedValue(refusal);
    expect(await caught(() => load())).toBe(refusal);
    expect(await caught(() => post('match', { member_id: 'm1', change: 'confirm' }))).toBe(refusal);
    expect(mocks.rosterForStaff).not.toHaveBeenCalled();
    expect(mocks.matchRosterMember).not.toHaveBeenCalled();
    expect(mocks.recordRefusal).not.toHaveBeenCalled();
  });

  it('refuses a pending invite, recorded as role, reading and changing nothing', async () => {
    mocks.rosterViewer.mockResolvedValue(PENDING);
    const thrown = (await caught(() => load())) as Response;
    expect(thrown.status).toBe(403);
    const answer = await post('match', { member_id: 'm1', change: 'confirm' });
    expect(answer.status).toBe(403);
    expect(mocks.courseLinksForStaff).not.toHaveBeenCalled();
    expect(mocks.rosterForStaff).not.toHaveBeenCalled();
    expect(mocks.matchRosterMember).not.toHaveBeenCalled();
    expect(mocks.recordView).not.toHaveBeenCalled();
    expect(mocks.recordRefusal.mock.calls.map(c => c[2])).toEqual([
      { tool: 'web:grades.lms', reason: 'role' },
      { tool: 'web:grades.lms', reason: 'role' },
    ]);
    expect(mocks.recordRefusal.mock.calls[0][1]).toMatchObject({
      userId: 'teacher-1',
      role: 'TEACHER',
      classroom: { id: 'class-x' },
    });
  });

  it('records nothing for a pending invite’s HEAD request', async () => {
    mocks.rosterViewer.mockResolvedValue(PENDING);
    await caught(() => load('', 'HEAD'));
    expect(mocks.recordRefusal).not.toHaveBeenCalled();
  });

  it('shows the screen read-only under View as, recording the read; refuses every action', async () => {
    const viewed = gate({ userId: 'owner-1', impersonatedBy: 'admin-9' });
    mocks.requireClassroomStaff.mockResolvedValue(viewed);
    mocks.rosterViewer.mockResolvedValue(OWNER);
    expect(await load()).toMatchObject({ writable: false, isOwner: true });
    expect(await load('?view=sync')).toMatchObject({ writable: false, view: 'sync' });
    // The viewed person's own rule, and each read recorded with the gate that
    // names the admin viewing (the funnel writes it as `impersonated_by`).
    expect(mocks.rosterViewer).toHaveBeenCalledWith({
      classroomId: 'class-x',
      userId: 'owner-1',
    });
    expect(mocks.recordView.mock.calls.map(c => [c[1].impersonatedBy, c[2].resourceType])).toEqual([
      ['admin-9', 'LTI_ROSTER'],
      ['admin-9', 'LTI_GRADE'],
    ]);
    for (const [intent, body] of [
      ['match', { member_id: 'm1', change: 'unmatch' }],
      ['sync', { course_link_id: 'l1' }],
      ['remake', { course_link_id: 'l1', column_id: 'c1' }],
    ] as const) {
      const answer = await post(intent, body);
      expect(answer.status).toBe(403);
      // Each action's refusal names View as, not one action.
      expect(answer.body.error).toMatch(/viewing as another user/);
      expect(answer.body.error).not.toMatch(/matches/i);
    }
    expect(mocks.matchRosterMember).not.toHaveBeenCalled();
    expect(mocks.requestCourseSync).not.toHaveBeenCalled();
    expect(mocks.remakeColumns).not.toHaveBeenCalled();
    expect(mocks.recordRefusal.mock.calls.map(c => c[2])).toEqual([
      { tool: 'web:grades.lms', reason: 'impersonating' },
      { tool: 'web:grades.lms', reason: 'impersonating' },
      { tool: 'web:grades.lms', reason: 'impersonating' },
    ]);
  });

  it('runs the mutation gate’s recorder before the gate; a LOCKED refusal changes nothing', async () => {
    const order: string[] = [];
    const locked = new Response('Locked', { status: 403 });
    mocks.recordMutationRefusal.mockImplementation(async () => order.push('record'));
    mocks.assertClassroomMutationAllowed.mockImplementation(() => {
      order.push('gate');
      throw locked;
    });
    mocks.requireClassroomStaff.mockResolvedValue(gate({}, { status: 'LOCKED' }));
    expect(await caught(() => post('sync', { course_link_id: 'l1' }))).toBe(locked);
    expect(order).toEqual(['record', 'gate']);
    expect(mocks.recordMutationRefusal.mock.calls[0][2]).toBe('web:grades.lms');
    expect(mocks.assertClassroomMutationAllowed).toHaveBeenCalledWith({
      status: 'LOCKED',
      role: 'TEACHER',
    });
    expect(mocks.requestCourseSync).not.toHaveBeenCalled();
    // Reading stays open in a LOCKED classroom.
    expect(await load()).toMatchObject({ view: 'roster' });
  });

  it('reads the mutation rule on the accepted role rosterViewer answers', async () => {
    // The gate and `rosterViewer` answer different roles here.
    mocks.requireClassroomStaff.mockResolvedValue(
      gate({ membership: { role: 'OWNER' } }, { status: 'LOCKED' })
    );
    mocks.rosterViewer.mockResolvedValue(TEACHER);
    const locked = new Response('Locked', { status: 403 });
    mocks.assertClassroomMutationAllowed.mockImplementation(() => {
      throw locked;
    });
    expect(await caught(() => post('match', { member_id: 'm1', change: 'unmatch' }))).toBe(locked);
    expect(mocks.assertClassroomMutationAllowed).toHaveBeenCalledWith({
      status: 'LOCKED',
      role: 'TEACHER',
    });
    expect(mocks.recordMutationRefusal.mock.calls[0][1]).toMatchObject({ role: 'TEACHER' });
    expect(mocks.matchRosterMember).not.toHaveBeenCalled();
  });
});

describe('the reads', () => {
  it('reads the roster of the gated classroom with the caller’s viewer and the URL’s filters', async () => {
    const page = await load('?link=l1&match=proposed&cursor=m0&classroom=class-y');
    expect(mocks.rosterForStaff).toHaveBeenCalledWith({
      classroomId: 'class-x',
      viewer: TEACHER,
      courseLinkId: 'l1',
      match: 'proposed',
      cursor: 'm0',
    });
    expect(mocks.matchableStudents).toHaveBeenCalledWith('class-x', { withEmails: false });
    expect(mocks.gradeSyncStatus).not.toHaveBeenCalled();
    expect(page).toMatchObject({
      view: 'roster',
      isOwner: false,
      writable: true,
      sync: null,
    });
  });

  it('is read-only for a TEACHER in a LOCKED classroom, as its actions are', async () => {
    mocks.requireClassroomStaff.mockResolvedValue(gate({}, { status: 'LOCKED' }));
    expect(await load()).toMatchObject({ writable: false, impersonating: false });
  });

  it('ignores a match filter it does not know', async () => {
    await load('?match=everyone');
    expect(mocks.rosterForStaff.mock.calls[0][0].match).toBeUndefined();
  });

  it('records the roster read as one LTI_ROSTER VIEW row on the classroom, as the MCP does', async () => {
    const viewed = gate();
    mocks.requireClassroomStaff.mockResolvedValue(viewed);
    await load(`?link=${LINK}&match=proposed`);
    expect(mocks.recordView).toHaveBeenCalledTimes(1);
    expect(mocks.recordView.mock.calls[0][1]).toMatchObject({
      ...viewed,
      membership: { role: 'TEACHER' },
    });
    expect(mocks.recordView.mock.calls[0][2]).toEqual({
      resourceType: 'LTI_ROSTER',
      tool: 'web:grades.lms.roster',
      resourceId: 'class-x',
      data: { course_link_id: LINK, match: 'proposed' },
    });
    // A course link that is not an id is never written to the row.
    await load('?link=not-a-link');
    expect(mocks.recordView.mock.calls[1][2].data).toEqual({});
  });

  it('reads and records the sync state on its own view, filtered by course and assignment', async () => {
    const page = await load(`?view=sync&refused=1&link=${LINK}&assignment=${ASG}`);
    expect(mocks.gradeSyncStatus).toHaveBeenCalledWith({
      classroomId: 'class-x',
      viewer: TEACHER,
      courseLinkId: LINK,
      assignmentId: ASG,
      refusedOnly: true,
      cursor: undefined,
    });
    expect(mocks.gradeSyncAssignments).toHaveBeenCalledWith('class-x');
    expect(mocks.rosterForStaff).not.toHaveBeenCalled();
    expect(page).toMatchObject({
      view: 'sync',
      roster: null,
      assignments: [{ id: ASG, title: 'Lab 1' }],
    });
    expect(mocks.recordView.mock.calls[0][2]).toEqual({
      resourceType: 'LTI_GRADE',
      tool: 'web:grades.lms.sync_state',
      resourceId: 'class-x',
      data: { course_link_id: LINK, assignment_id: ASG, refused_only: 1 },
    });
  });

  it('a TEACHER’s payload carries no email address', async () => {
    const page = await load();
    expect(JSON.stringify(page)).not.toContain('@');
  });

  it('hands the OWNER’s viewer to the roster read, and asks the pick list for emails', async () => {
    mocks.rosterViewer.mockResolvedValue(OWNER);
    mocks.requireClassroomStaff.mockResolvedValue(gate({ membership: { role: 'OWNER' } }));
    expect(await load()).toMatchObject({ isOwner: true });
    expect(mocks.rosterForStaff.mock.calls[0][0].viewer).toBe(OWNER);
    expect(mocks.matchableStudents).toHaveBeenCalledWith('class-x', { withEmails: true });
  });
});

describe('the actions', () => {
  it('confirms, picks and undoes a match in the gated classroom, for the actor', async () => {
    expect((await post('match', { member_id: 'm1', change: 'confirm' })).body).toEqual({
      success: 'Learner matched',
      action: 'match-lti-roster',
    });
    await post('match', {
      member_id: 'm1',
      change: 'pick',
      user_id: 'u1',
      classroom_id: 'y',
    });
    expect((await post('match', { member_id: 'm1', change: 'unmatch' })).body.success).toBe(
      'Match undone'
    );
    expect(mocks.matchRosterMember.mock.calls.map(c => c[0])).toEqual([
      {
        classroomId: 'class-x',
        memberId: 'm1',
        change: { kind: 'confirm' },
        callerId: 'teacher-1',
        actor: actor('web:grades.lms.match'),
      },
      {
        classroomId: 'class-x',
        memberId: 'm1',
        change: { kind: 'pick', userId: 'u1' },
        callerId: 'teacher-1',
        actor: actor('web:grades.lms.match'),
      },
      {
        classroomId: 'class-x',
        memberId: 'm1',
        change: { kind: 'unmatch' },
        callerId: 'teacher-1',
        actor: actor('web:grades.lms.match'),
      },
    ]);
    expect(mocks.recordRefusal).not.toHaveBeenCalled();
  });

  it('refuses a malformed match, calling nothing', async () => {
    for (const body of [
      {},
      { member_id: 'm1', change: 'adopt' },
      { member_id: 'm1', change: 'pick' },
      { member_id: 5, change: 'confirm' },
    ]) {
      expect((await post('match', body)).status).toBe(400);
    }
    expect(mocks.matchRosterMember).not.toHaveBeenCalled();
  });

  it('answers a service refusal with its sentence', async () => {
    mocks.matchRosterMember.mockRejectedValueOnce(new LtiGradebookRefusal('launch_match'));
    const answer = await post('match', { member_id: 'm1', change: 'unmatch' });
    expect(answer.status).toBe(400);
    expect(answer.body.error).toBe(new LtiGradebookRefusal('launch_match').message);
    expect(mocks.recordRefusal).not.toHaveBeenCalled();
  });

  it('refuses a match of the caller’s own account, recorded as self', async () => {
    mocks.matchRosterMember.mockRejectedValueOnce(new LtiGradebookRefusal('self'));
    const answer = await post('match', { member_id: 'm1', change: 'unmatch' });
    expect(answer.status).toBe(403);
    expect(answer.body.error).toBe(new LtiGradebookRefusal('self').message);
    expect(mocks.recordRefusal.mock.calls[0][2]).toEqual({
      tool: 'web:grades.lms',
      reason: 'self',
    });
  });

  it('answers a pick of anyone but the account the LMS user opened the class as with its sentence, recording nothing', async () => {
    const sentence =
      'This LMS learner already opened the class from the LMS as Ada L: only Ada L can be matched to them.';
    mocks.matchRosterMember.mockRejectedValueOnce(
      new LtiGradebookRefusal('launch_paired', { message: sentence })
    );
    const answer = await post('match', { member_id: 'm1', change: 'pick', user_id: 'u2' });
    expect(answer.status).toBe(400);
    expect(answer.body.error).toBe(sentence);
    expect(mocks.recordRefusal).not.toHaveBeenCalled();
  });

  it('records each change and read as the accepted role, not a higher pending one', async () => {
    // A pending OWNER invite over an accepted TEACHER row: the gate reads OWNER.
    mocks.requireClassroomStaff.mockResolvedValue(gate({ membership: { role: 'OWNER' } }));
    mocks.rosterViewer.mockResolvedValue(TEACHER);
    await post('match', { member_id: 'm1', change: 'unmatch' });
    await post('sync', { course_link_id: 'l1' });
    await post('remake', { course_link_id: 'l1', column_id: 'c1' });
    expect(mocks.matchRosterMember.mock.calls[0][0].actor).toEqual(actor('web:grades.lms.match'));
    expect(mocks.requestCourseSync.mock.calls[0][0].actor).toEqual(actor('web:grades.lms.sync'));
    expect(mocks.remakeColumns.mock.calls[0][0].actor).toEqual(actor('web:grades.lms.remake'));
    await load();
    await load('?view=sync');
    expect(mocks.recordView.mock.calls.map(c => c[1].membership)).toEqual([
      { role: 'TEACHER' },
      { role: 'TEACHER' },
    ]);
  });

  it('starts a course sync for the actor, and says so when one already started', async () => {
    expect((await post('sync', { course_link_id: 'l1' })).body).toEqual({
      success: 'Course sync started',
      action: 'sync-lti-course',
    });
    expect(mocks.requestCourseSync).toHaveBeenCalledWith({
      classroomId: 'class-x',
      courseLinkId: 'l1',
      actor: actor('web:grades.lms.sync'),
    });
    mocks.requestCourseSync.mockResolvedValueOnce({
      requested: true,
      repeated: true,
    });
    expect((await post('sync', { course_link_id: 'l1' })).body.success).toBe(
      'A sync of this course already started'
    );
    expect((await post('sync', {})).status).toBe(400);
  });

  it('answers a sync Trigger did not start with a sentence, not the error page', async () => {
    mocks.requestCourseSync.mockRejectedValueOnce(
      new CourseSyncNotStarted({ cause: new Error('trigger down') })
    );
    expect(await post('sync', { course_link_id: 'l1' })).toEqual({
      status: 503,
      body: {
        error: 'The course sync could not be started. Try again.',
        action: 'sync-lti-course',
      },
    });
    expect(mocks.recordRefusal).not.toHaveBeenCalled();
  });

  it('throws any other failure of a sync request on, never naming it a start Trigger refused', async () => {
    const down = new Error('database down');
    mocks.requestCourseSync.mockRejectedValueOnce(down);
    expect(await caught(() => post('sync', { course_link_id: 'l1' }))).toBe(down);
  });

  it('makes a removed column again in the gated classroom, for the actor', async () => {
    expect((await post('remake', { course_link_id: 'l1', column_id: 'c1' })).body).toEqual({
      success: 'Course sync started: the column will be made again',
      action: 'remake-lti-column',
    });
    expect(mocks.remakeColumns).toHaveBeenCalledWith({
      classroomId: 'class-x',
      courseLinkId: 'l1',
      columnIds: ['c1'],
      actor: actor('web:grades.lms.remake'),
    });
    mocks.remakeColumns.mockResolvedValueOnce({ remade: 1, syncStarted: false });
    // The sync did not start: it says the next course sync makes it.
    expect((await post('remake', { course_link_id: 'l1', column_id: 'c1' })).body.success).toBe(
      'The column will be made again at the next course sync'
    );
    expect((await post('remake', { course_link_id: 'l1' })).status).toBe(400);
    expect((await post('remake', { column_id: 'c1' })).status).toBe(400);
    mocks.remakeColumns.mockRejectedValueOnce(new LtiGradebookRefusal('column_not_gone'));
    const live = await post('remake', { course_link_id: 'l1', column_id: 'c1' });
    expect(live).toEqual({
      status: 400,
      body: {
        error: new LtiGradebookRefusal('column_not_gone').message,
        action: 'remake-lti-column',
      },
    });
    mocks.remakeColumns.mockRejectedValueOnce(
      new LtiGradebookRefusal('not_found', { foreign: true })
    );
    expect((await post('remake', { course_link_id: 'l1', column_id: 'c-of-y' })).status).toBe(404);
    expect(mocks.recordRefusal.mock.calls.map(c => c[2])).toEqual([
      { tool: 'web:grades.lms', reason: 'other_classroom' },
    ]);
  });

  it('refuses a column made again with gradebook sync off, in its own words, recorded as feature_off', async () => {
    mocks.remakeColumns.mockRejectedValueOnce(new LtiGradebookRefusal('gradebook_off'));
    const answer = await post('remake', { course_link_id: 'l1', column_id: 'c1' });
    expect(answer.status).toBe(403);
    expect(answer.body.error).toBe(new LtiGradebookRefusal('gradebook_off').message);
    expect(mocks.recordRefusal.mock.calls[0][2]).toEqual({
      tool: 'web:grades.lms',
      reason: 'feature_off',
    });
  });

  it('refuses a sync of a course that does not sync, recorded as feature_off', async () => {
    mocks.requestCourseSync.mockRejectedValueOnce(new LtiGradebookRefusal('not_eligible'));
    const answer = await post('sync', { course_link_id: 'l1' });
    expect(answer.status).toBe(403);
    expect(mocks.recordRefusal.mock.calls[0][2]).toEqual({
      tool: 'web:grades.lms',
      reason: 'feature_off',
    });
  });

  it('answers the staff of Y about X’s row or link like a missing one, recorded as other_classroom', async () => {
    mocks.requireClassroomStaff.mockResolvedValue(gate({}, { id: 'class-y', slug: 'y' }));
    mocks.matchRosterMember.mockRejectedValueOnce(
      new LtiGradebookRefusal('not_found', { foreign: true })
    );
    const foreign = await post('match', {
      member_id: 'row-of-x',
      change: 'confirm',
    });
    mocks.matchRosterMember.mockRejectedValueOnce(new LtiGradebookRefusal('not_found'));
    const missing = await post('match', {
      member_id: 'no-such-row',
      change: 'confirm',
    });
    expect(foreign).toEqual(missing);
    expect(foreign.status).toBe(404);
    expect(mocks.matchRosterMember.mock.calls[0][0]).toMatchObject({
      classroomId: 'class-y',
    });

    mocks.requestCourseSync.mockRejectedValueOnce(
      new LtiGradebookRefusal('not_found', { foreign: true })
    );
    expect((await post('sync', { course_link_id: 'link-of-x' })).status).toBe(404);

    expect(mocks.recordRefusal.mock.calls.map(c => c[2])).toEqual([
      { tool: 'web:grades.lms', reason: 'other_classroom' },
      { tool: 'web:grades.lms', reason: 'other_classroom' },
    ]);
  });
});
