/**
 * The LMS gradebook tools (`lti_roster_list`, `lti_grade_sync_status`,
 * `lti_roster_match`, `lti_course_sync`), through the real registry:
 *   - OWNER and TEACHER only: an ASSISTANT and a STUDENT are refused by the
 *     role gate, recorded; a pending TEACHER invite is refused by the
 *     accepted roles' rule (`INVITE_NOT_ACCEPTED`), recorded as `role`;
 *   - the reads pass the viewer the rule built (only the OWNER `isOwner`, so
 *     only the OWNER gets the LMS email) and write one VIEW row each
 *     (`LTI_ROSTER`, `LTI_GRADE`) on the classroom, with the filters given;
 *   - the writes follow the mutation rule: a TEACHER is refused in a LOCKED
 *     classroom (recorded), the reads still answer;
 *   - refused under View as and for Ask Moji, which is never offered them;
 *   - each change goes through the gradebook service with the resolved
 *     classroom and the caller's actor; another classroom's row answers like
 *     a missing one, recorded as `other_classroom`; a link that does not sync
 *     is refused as `feature_off`.
 */

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { ASK_MOJI_CLIENT_ID } from '@classmoji/auth/mcp-token';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Role } from '@classmoji/database/client';
import type { Viewer } from '../../auth/resolveViewer.ts';

const mocks = vi.hoisted(() => ({
  findAll: vi.fn(),
  findByClassroomAndUser: vi.fn(),
  rolesInClassroom: vi.fn(),
  auditCreate: vi.fn(),
  nonMember: vi.fn(),
  rosterViewer: vi.fn(),
  courseLinksForStaff: vi.fn(),
  rosterForStaff: vi.fn(),
  gradeSyncStatus: vi.fn(),
  matchRosterMember: vi.fn(),
  requestCourseSync: vi.fn(),
  remakeColumns: vi.fn(),
}));

vi.mock('@classmoji/database', async () =>
  (await import('../../__tests__/prismaSchemaStub.ts')).databaseModuleMock()
);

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
    matchRosterMember: (...a: unknown[]) => mocks.matchRosterMember(...a),
    requestCourseSync: (...a: unknown[]) => mocks.requestCourseSync(...a),
    remakeColumns: (...a: unknown[]) => mocks.remakeColumns(...a),
  };
});

vi.mock('@classmoji/services', () => ({
  GitHubProvider: {},
  ClassmojiService: {
    classroom: {
      findAll: (...a: unknown[]) => mocks.findAll(...a),
      getClassroomForUI: (c: unknown) => c,
      getTimeZone: async () => null,
      findByUserId: async () => [],
    },
    classroomMembership: {
      findByClassroomAndUser: (...a: unknown[]) => mocks.findByClassroomAndUser(...a),
      rolesInClassroom: (...a: unknown[]) => mocks.rolesInClassroom(...a),
    },
    audit: {
      create: (...a: unknown[]) => mocks.auditCreate(...a),
      recordNonMemberRefusal: (...a: unknown[]) => mocks.nonMember(...a),
      record: (row: unknown) =>
        import('../../__tests__/support/auditRecord.ts').then(m =>
          m.recordThrough(r => mocks.auditCreate(r))(row)
        ),
    },
  },
}));

const { CourseSyncNotStarted, LtiGradebookRefusal } =
  await import('@classmoji/services/lti-gradebook');
const { ltiRosterListTool, ltiGradeSyncStatusTool, ltiRosterMatchTool, ltiCourseSyncTool } =
  await import('../ltiGradebook.ts');
const { buildMcpServer, registerToolDefinition, toolAnnotations, hiddenFromClient } =
  await import('../../mcp/registry.ts');
const { resetRateLimits } = await import('../../mcp/rateLimit.ts');
const { resetPrismaStub } = await import('../../__tests__/prismaSchemaStub.ts');

const TOOLS = [ltiRosterListTool, ltiGradeSyncStatusTool, ltiRosterMatchTool, ltiCourseSyncTool];
const MEMBER = '22222222-2222-4222-8222-222222222222';
const STUDENT = '33333333-3333-4333-8333-333333333333';
const ASG = '44444444-4444-4444-8444-444444444444';
const LINK = '55555555-5555-4555-8555-555555555555';
const COLUMN = '66666666-6666-4666-8666-666666666666';

const classroomRow = (id: string, slug: string, over: Record<string, unknown> = {}) => ({
  id,
  slug,
  status: 'ACTIVE',
  is_archived: false,
  is_example: false,
  ...over,
});
let classrooms = [classroomRow('class-x', 'x'), classroomRow('class-y', 'y')];
const MEMBERSHIPS: Array<{
  classroom_id: string;
  user_id: string;
  role: Role;
  has_accepted_invite?: boolean;
}> = [
  { classroom_id: 'class-x', user_id: 'owner-x', role: 'OWNER' },
  { classroom_id: 'class-x', user_id: 'teacher-x', role: 'TEACHER' },
  {
    classroom_id: 'class-x',
    user_id: 'pending-teacher',
    role: 'TEACHER',
    has_accepted_invite: false,
  },
  // Two rows: an accepted TEACHER and a pending OWNER.
  { classroom_id: 'class-x', user_id: 'teacher-two-rows', role: 'TEACHER' },
  {
    classroom_id: 'class-x',
    user_id: 'teacher-two-rows',
    role: 'OWNER',
    has_accepted_invite: false,
  },
  { classroom_id: 'class-x', user_id: 'assistant-x', role: 'ASSISTANT' },
  { classroom_id: 'class-x', user_id: 'student-x', role: 'STUDENT' },
  { classroom_id: 'class-y', user_id: 'owner-x', role: 'OWNER' },
];

const CALLS = (slug = 'x'): Array<[string, Record<string, unknown>]> => [
  ['lti_roster_list', { classroom: `org/${slug}` }],
  ['lti_grade_sync_status', { classroom: `org/${slug}` }],
  ['lti_roster_match', { classroom: `org/${slug}`, member_id: MEMBER, action: 'confirm' }],
  ['lti_course_sync', { classroom: `org/${slug}`, course_link_id: 'link-x' }],
  [
    'lti_course_sync',
    { classroom: `org/${slug}`, course_link_id: 'link-x', remake_column_ids: [COLUMN] },
  ],
];
const WRITES = ['lti_roster_match', 'lti_course_sync'];

beforeAll(() => {
  for (const tool of TOOLS) registerToolDefinition(tool as never);
});

beforeEach(() => {
  vi.clearAllMocks();
  resetRateLimits();
  resetPrismaStub();
  classrooms = [classroomRow('class-x', 'x'), classroomRow('class-y', 'y')];
  mocks.findAll.mockImplementation(async (where: { slug: string }) =>
    classrooms.filter(c => c.slug === where.slug)
  );
  mocks.findByClassroomAndUser.mockImplementation(
    async (classroomId: string, userId: string, roles: Role[]) => {
      const m = MEMBERSHIPS.find(
        r => r.classroom_id === classroomId && r.user_id === userId && roles.includes(r.role)
      );
      return m ? { id: `m-${classroomId}-${userId}`, has_accepted_invite: true, ...m } : null;
    }
  );
  mocks.rolesInClassroom.mockImplementation(async (classroomId: string, userId: string) =>
    MEMBERSHIPS.filter(m => m.classroom_id === classroomId && m.user_id === userId).map(m => m.role)
  );
  mocks.auditCreate.mockResolvedValue({ id: 'row' });
  mocks.nonMember.mockResolvedValue({ written: true });
  // The rule as the service applies it: accepted OWNER or TEACHER only.
  mocks.rosterViewer.mockImplementation(
    async ({ classroomId, userId }: { classroomId: string; userId: string }) => {
      const roles = MEMBERSHIPS.filter(
        m =>
          m.classroom_id === classroomId &&
          m.user_id === userId &&
          m.has_accepted_invite !== false &&
          (m.role === 'OWNER' || m.role === 'TEACHER')
      ).map(m => m.role);
      const role = roles.includes('OWNER') ? 'OWNER' : roles.includes('TEACHER') ? 'TEACHER' : null;
      return { role, canRead: role !== null, isOwner: role === 'OWNER' };
    }
  );
  mocks.courseLinksForStaff.mockResolvedValue([{ id: 'link-x', syncs: true }]);
  mocks.rosterForStaff.mockResolvedValue({ rows: [], next_cursor: null, count: 0 });
  mocks.gradeSyncStatus.mockResolvedValue({ rows: [], next_cursor: null });
  mocks.matchRosterMember.mockResolvedValue({ changed: true, audit: { written: 1, missed: 0 } });
  mocks.requestCourseSync.mockResolvedValue({
    requested: true,
    repeated: false,
    audit: { written: 1, missed: 0 },
  });
  mocks.remakeColumns.mockResolvedValue({
    remade: 1,
    syncStarted: true,
    audit: { written: 1, missed: 0 },
  });
});

const viewer = (userId: string, overrides: Partial<Viewer> = {}): Viewer => ({
  userId,
  clientId: 'personal-client',
  scopes: new Set(['read', 'write']),
  ...overrides,
});

async function call(v: Viewer, name: string, args: Record<string, unknown>) {
  const server = buildMcpServer(v);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'lti-gradebook-test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    const text = result.content[0].text;
    // Input the schema refuses is answered as plain text.
    const json = text.startsWith('{') ? JSON.parse(text) : { text };
    return { isError: result.isError, json };
  } finally {
    await client.close();
  }
}

type Row = {
  action?: string;
  role?: string;
  resource_type?: string;
  resource_id?: string;
  data?: { reason?: string; tool?: string } & Record<string, unknown>;
};
const rows = () => mocks.auditCreate.mock.calls.map(([r]) => r as Row);
const refusals = () => rows().filter(r => r.action === 'ACCESS_DENIED');
const serviceCalls = () =>
  mocks.rosterForStaff.mock.calls.length +
  mocks.gradeSyncStatus.mock.calls.length +
  mocks.matchRosterMember.mock.calls.length +
  mocks.requestCourseSync.mock.calls.length +
  mocks.remakeColumns.mock.calls.length;

describe('the gate', () => {
  it.each(CALLS())('refuses an ASSISTANT and a STUDENT (%s), recorded', async (name, args) => {
    for (const who of ['assistant-x', 'student-x']) {
      const { isError, json } = await call(viewer(who), name, args);
      expect(isError).toBe(true);
      expect(json.error).toBe('forbidden');
    }
    expect(serviceCalls()).toBe(0);
    expect(refusals().map(r => r.role)).toEqual(['ASSISTANT', 'STUDENT']);
  });

  it.each(CALLS())(
    'refuses a pending TEACHER invite (%s), recorded as role',
    async (name, args) => {
      const { isError, json } = await call(viewer('pending-teacher'), name, args);
      expect(isError).toBe(true);
      expect(json).toMatchObject({ error: 'forbidden', code: 'INVITE_NOT_ACCEPTED' });
      expect(serviceCalls()).toBe(0);
      expect(refusals()).toEqual([
        expect.objectContaining({
          role: 'TEACHER',
          data: expect.objectContaining({ reason: 'role', tool: name }),
        }),
      ]);
    }
  );

  it.each(CALLS())(
    'refuses under View as (%s), reads included, recorded as impersonating',
    async (name, args) => {
      const { isError, json } = await call(
        viewer('owner-x', { impersonatedBy: 'admin-1' }),
        name,
        args
      );
      expect(isError).toBe(true);
      expect(json).toMatchObject({ error: 'forbidden', code: 'IMPERSONATED' });
      expect(serviceCalls()).toBe(0);
      expect(rows().filter(r => r.action === 'VIEW')).toEqual([]);
      expect(refusals()).toEqual([
        expect.objectContaining({
          role: 'OWNER',
          data: expect.objectContaining({
            tool: name,
            reason: 'impersonating',
            impersonated_by: 'admin-1',
          }),
        }),
      ]);
    }
  );

  it('is never offered to Ask Moji, and refuses it, under View as too', async () => {
    for (const tool of TOOLS) {
      expect(hiddenFromClient(tool.name, { clientId: ASK_MOJI_CLIENT_ID })).toBe(true);
    }
    // Not even registered for its client: the call has no method to reach.
    for (const impersonatedBy of [undefined, 'admin-1']) {
      await expect(
        call(
          viewer('owner-x', { clientId: ASK_MOJI_CLIENT_ID, impersonatedBy }),
          'lti_roster_list',
          { classroom: 'org/x' }
        )
      ).rejects.toThrow();
    }
    // And each handler refuses it on its own (`NOT_ALLOWED`), reads included.
    for (const [index, tool] of TOOLS.entries()) {
      const [, args] = CALLS()[index]!;
      for (const impersonatedBy of [undefined, 'admin-1']) {
        await expect(
          (tool.handler as (a: unknown, c: unknown) => Promise<unknown>)(args, {
            viewer: viewer('owner-x', { clientId: ASK_MOJI_CLIENT_ID, impersonatedBy }),
            classroom: { classroomId: 'class-x', role: 'OWNER' },
          })
        ).rejects.toMatchObject({ code: 'NOT_ALLOWED' });
      }
    }
    expect(serviceCalls()).toBe(0);
  });

  it('in a LOCKED classroom a TEACHER may read but not write, the refusal recorded', async () => {
    classrooms = [classroomRow('class-x', 'x', { status: 'LOCKED' })];
    for (const [name, args] of CALLS()) {
      const { isError, json } = await call(viewer('teacher-x'), name, args);
      if (WRITES.includes(name)) {
        expect(isError, name).toBe(true);
        expect(json.error).toBe('forbidden');
      } else {
        expect(isError, name).toBeFalsy();
      }
    }
    expect(mocks.matchRosterMember).not.toHaveBeenCalled();
    expect(mocks.requestCourseSync).not.toHaveBeenCalled();
    expect(mocks.remakeColumns).not.toHaveBeenCalled();
    expect(refusals().map(r => [r.data?.tool, r.data?.reason])).toEqual(
      CALLS()
        .filter(([name]) => WRITES.includes(name))
        .map(([name]) => [name, 'classroom_locked'])
    );
  });

  it('the writes read the mutation rule on the accepted role rosterViewer answers', async () => {
    classrooms = [classroomRow('class-x', 'x', { status: 'LOCKED' })];
    for (const [name, args] of CALLS()) {
      const { isError, json } = await call(viewer('teacher-two-rows'), name, args);
      if (WRITES.includes(name)) {
        expect(isError, name).toBe(true);
        expect(json).toMatchObject({ error: 'forbidden', code: 'CLASSROOM_LOCKED' });
      } else {
        expect(isError, name).toBeFalsy();
      }
    }
    expect(mocks.matchRosterMember).not.toHaveBeenCalled();
    expect(mocks.requestCourseSync).not.toHaveBeenCalled();
    expect(mocks.remakeColumns).not.toHaveBeenCalled();
    // Recorded as the accepted role the rule read, not the pending OWNER.
    expect(refusals().map(r => [r.data?.tool, r.data?.reason, r.role])).toEqual(
      CALLS()
        .filter(([name]) => WRITES.includes(name))
        .map(([name]) => [name, 'classroom_locked', 'TEACHER'])
    );
  });

  it('answers a pick of anyone but the account the LMS user opened the class as as invalid input, recording nothing', async () => {
    const sentence =
      'This LMS learner already opened the class from the LMS as Ada L: only Ada L can be matched to them.';
    mocks.matchRosterMember.mockRejectedValueOnce(
      new LtiGradebookRefusal('launch_paired', { message: sentence })
    );
    const { isError, json } = await call(viewer('teacher-x'), 'lti_roster_match', {
      classroom: 'org/x',
      member_id: MEMBER,
      action: 'pick',
      user_id: STUDENT,
    });
    expect(isError).toBe(true);
    expect(json).toMatchObject({
      error: 'invalid_params',
      code: 'LAUNCH_PAIRED',
      message: sentence,
    });
    expect(refusals()).toEqual([]);
  });

  it('records each change as the accepted role, not a higher pending one', async () => {
    await call(viewer('teacher-two-rows'), 'lti_roster_match', {
      classroom: 'org/x',
      member_id: MEMBER,
      action: 'unmatch',
    });
    await call(viewer('teacher-two-rows'), 'lti_course_sync', {
      classroom: 'org/x',
      course_link_id: 'link-x',
    });
    await call(viewer('teacher-two-rows'), 'lti_course_sync', {
      classroom: 'org/x',
      course_link_id: LINK,
      remake_column_ids: [COLUMN],
    });
    for (const fn of [mocks.matchRosterMember, mocks.requestCourseSync, mocks.remakeColumns]) {
      expect(fn.mock.calls[0][0].actor).toMatchObject({
        userId: 'teacher-two-rows',
        role: 'TEACHER',
      });
    }
  });

  it('answers a course sync Trigger did not start with its sentence, recording nothing', async () => {
    mocks.requestCourseSync.mockRejectedValueOnce(
      new CourseSyncNotStarted({ cause: new Error('trigger down') })
    );
    const { isError, json } = await call(viewer('owner-x'), 'lti_course_sync', {
      classroom: 'org/x',
      course_link_id: 'link-x',
    });
    expect(isError).toBe(true);
    expect(json).toMatchObject({
      error: 'internal',
      code: 'COURSE_SYNC_NOT_STARTED',
      message: 'The course sync could not be started. Try again.',
    });
    expect(refusals()).toEqual([]);
  });

  it('annotates each tool, and keeps descriptions short', () => {
    expect(toolAnnotations(ltiRosterListTool as never)).toMatchObject({ readOnlyHint: true });
    expect(toolAnnotations(ltiGradeSyncStatusTool as never)).toMatchObject({ readOnlyHint: true });
    expect(toolAnnotations(ltiRosterMatchTool as never)).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });
    expect(toolAnnotations(ltiCourseSyncTool as never)).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });
    for (const tool of TOOLS) {
      expect(Buffer.byteLength(tool.description, 'utf8'), tool.name).toBeLessThan(1500);
    }
  });
});

describe('the reads', () => {
  it('pass the viewer the rule built: only the OWNER is the owner', async () => {
    await call(viewer('owner-x'), 'lti_roster_list', { classroom: 'org/x' });
    await call(viewer('teacher-x'), 'lti_roster_list', { classroom: 'org/x' });
    expect(mocks.rosterForStaff.mock.calls.map(([a]) => a.viewer)).toEqual([
      { role: 'OWNER', canRead: true, isOwner: true },
      { role: 'TEACHER', canRead: true, isOwner: false },
    ]);
    expect(mocks.rosterForStaff.mock.calls[0][0]).toMatchObject({ classroomId: 'class-x' });
  });

  it('write one VIEW row each on the classroom, with the filters given (a course link only as a uuid)', async () => {
    await call(viewer('teacher-x'), 'lti_roster_list', {
      classroom: 'org/x',
      course_link_id: LINK,
      match: 'proposed',
    });
    await call(viewer('teacher-x'), 'lti_grade_sync_status', {
      classroom: 'org/x',
      course_link_id: LINK,
      assignment_id: ASG,
      refused_only: true,
    });
    await call(viewer('teacher-x'), 'lti_roster_list', {
      classroom: 'org/x',
      course_link_id: 'not a uuid',
    });
    const views = rows().filter(r => r.action === 'VIEW');
    expect(views.map(r => [r.resource_type, r.resource_id, r.role])).toEqual([
      ['LTI_ROSTER', 'class-x', 'TEACHER'],
      ['LTI_GRADE', 'class-x', 'TEACHER'],
      ['LTI_ROSTER', 'class-x', 'TEACHER'],
    ]);
    expect(views[0]!.data).toMatchObject({ course_link_id: LINK, match: 'proposed' });
    expect(views[1]!.data).toMatchObject({
      course_link_id: LINK,
      assignment_id: ASG,
      refused_only: 1,
    });
    expect(views[2]!.data).not.toHaveProperty('course_link_id');
    expect(views[0]!.data).toHaveProperty('filter_key');
    expect(mocks.gradeSyncStatus.mock.calls[0][0]).toMatchObject({
      classroomId: 'class-x',
      courseLinkId: LINK,
      assignmentId: ASG,
      refusedOnly: true,
    });
  });
});

describe('the reads as a teacher with a pending owner invite', () => {
  it('write their VIEW rows as the accepted TEACHER role, not the pending OWNER', async () => {
    await call(viewer('teacher-two-rows'), 'lti_roster_list', { classroom: 'org/x' });
    await call(viewer('teacher-two-rows'), 'lti_grade_sync_status', { classroom: 'org/x' });
    expect(
      rows()
        .filter(r => r.action === 'VIEW')
        .map(r => [r.resource_type, r.role, r.data?.tool])
    ).toEqual([
      ['LTI_ROSTER', 'TEACHER', 'lti_roster_list'],
      ['LTI_GRADE', 'TEACHER', 'lti_grade_sync_status'],
    ]);
  });
});

describe('the writes', () => {
  const actor = (userId: string, role: string, tool: string) => ({
    userId,
    role,
    tool,
    impersonatedBy: null,
    clientId: 'personal-client',
    via: 'mcp',
  });

  it('match through the service, for the caller; pick needs a user id', async () => {
    const { isError, json } = await call(viewer('teacher-x'), 'lti_roster_match', {
      classroom: 'org/x',
      member_id: MEMBER,
      action: 'pick',
      user_id: STUDENT,
    });
    expect(isError).toBeFalsy();
    expect(mocks.matchRosterMember).toHaveBeenCalledWith({
      classroomId: 'class-x',
      memberId: MEMBER,
      change: { kind: 'pick', userId: STUDENT },
      callerId: 'teacher-x',
      actor: actor('teacher-x', 'TEACHER', 'lti_roster_match'),
    });
    expect(json).toEqual({ member_id: MEMBER, action: 'pick', changed: true });
    const missing = await call(viewer('teacher-x'), 'lti_roster_match', {
      classroom: 'org/x',
      member_id: MEMBER,
      action: 'pick',
    });
    expect(missing.json).toMatchObject({ error: 'invalid_params', code: 'USER_ID_REQUIRED' });
  });

  it('answer another classroom’s row like a missing one, recorded as other_classroom', async () => {
    mocks.matchRosterMember.mockRejectedValueOnce(
      new LtiGradebookRefusal('not_found', { foreign: true })
    );
    const foreign = await call(viewer('owner-x'), 'lti_roster_match', {
      classroom: 'org/y',
      member_id: MEMBER,
      action: 'confirm',
    });
    mocks.matchRosterMember.mockRejectedValueOnce(new LtiGradebookRefusal('not_found'));
    const missing = await call(viewer('owner-x'), 'lti_roster_match', {
      classroom: 'org/y',
      member_id: MEMBER,
      action: 'confirm',
    });
    expect(foreign).toEqual(missing);
    expect(refusals().map(r => r.data?.reason)).toEqual(['other_classroom']);
  });

  it('refuse a match of the caller’s own account, recorded as self', async () => {
    mocks.matchRosterMember.mockRejectedValueOnce(new LtiGradebookRefusal('self'));
    const own = await call(viewer('teacher-x'), 'lti_roster_match', {
      classroom: 'org/x',
      member_id: MEMBER,
      action: 'unmatch',
    });
    expect(own.json).toMatchObject({ error: 'forbidden', code: 'SELF' });
    expect(refusals().map(r => r.data?.reason)).toEqual(['self']);
  });

  it('sync now through the service; a link that does not sync is refused as feature_off', async () => {
    const { json } = await call(viewer('owner-x'), 'lti_course_sync', {
      classroom: 'org/x',
      course_link_id: 'link-x',
    });
    expect(json).toEqual({ course_link_id: 'link-x', requested: true, repeated: false });
    expect(mocks.requestCourseSync).toHaveBeenCalledWith({
      classroomId: 'class-x',
      courseLinkId: 'link-x',
      actor: actor('owner-x', 'OWNER', 'lti_course_sync'),
    });
    mocks.requestCourseSync.mockRejectedValueOnce(new LtiGradebookRefusal('not_eligible'));
    const off = await call(viewer('owner-x'), 'lti_course_sync', {
      classroom: 'org/x',
      course_link_id: 'link-x',
    });
    expect(off.json).toMatchObject({ error: 'forbidden', code: 'LTI_NOT_SYNCING' });
    expect(refusals().map(r => r.data?.reason)).toEqual(['feature_off']);
  });

  it('makes removed columns again through the service, which starts the sync', async () => {
    const { isError, json } = await call(viewer('teacher-x'), 'lti_course_sync', {
      classroom: 'org/x',
      course_link_id: LINK,
      remake_column_ids: [COLUMN],
    });
    expect(isError).toBeFalsy();
    expect(mocks.remakeColumns).toHaveBeenCalledWith({
      classroomId: 'class-x',
      courseLinkId: LINK,
      columnIds: [COLUMN],
      actor: actor('teacher-x', 'TEACHER', 'lti_course_sync'),
    });
    expect(mocks.requestCourseSync).not.toHaveBeenCalled();
    expect(json).toEqual({
      course_link_id: LINK,
      requested: true,
      columns_remade: 1,
    });
    mocks.remakeColumns.mockResolvedValueOnce({
      remade: 1,
      syncStarted: false,
      audit: { written: 1, missed: 0 },
    });
    const notStarted = await call(viewer('teacher-x'), 'lti_course_sync', {
      classroom: 'org/x',
      course_link_id: LINK,
      remake_column_ids: [COLUMN],
    });
    expect(notStarted.json).toMatchObject({ requested: false, columns_remade: 1 });
    mocks.remakeColumns.mockRejectedValueOnce(new LtiGradebookRefusal('column_not_gone'));
    const live = await call(viewer('teacher-x'), 'lti_course_sync', {
      classroom: 'org/x',
      course_link_id: LINK,
      remake_column_ids: [COLUMN],
    });
    expect(live.json).toMatchObject({ error: 'invalid_params', code: 'COLUMN_NOT_GONE' });
    // Gradebook sync off on a link that still syncs its roster: its own
    // sentence, recorded as the feature being off.
    mocks.remakeColumns.mockRejectedValueOnce(new LtiGradebookRefusal('gradebook_off'));
    const off = await call(viewer('teacher-x'), 'lti_course_sync', {
      classroom: 'org/x',
      course_link_id: LINK,
      remake_column_ids: [COLUMN],
    });
    expect(off.json).toMatchObject({ error: 'forbidden', code: 'GRADEBOOK_SYNC_OFF' });
    expect(off.json.message ?? off.json.error_description ?? JSON.stringify(off.json)).toMatch(
      /turn it on/i
    );
    expect(refusals().map(r => r.data?.reason)).toEqual(['feature_off']);
    const bad = await call(viewer('teacher-x'), 'lti_course_sync', {
      classroom: 'org/x',
      course_link_id: LINK,
      remake_column_ids: ['not-a-column'],
    });
    expect(bad.isError).toBe(true);
    expect(mocks.remakeColumns).toHaveBeenCalledTimes(4);
  });

  it('passes the sync state’s removed columns and refusal reasons through', async () => {
    const state = {
      rows: [{ id: 't1', column_id: COLUMN, refused_reason: 'unpublished' }],
      next_cursor: null,
      removed_columns: [
        { id: COLUMN, course_link_id: LINK, assignment: { id: ASG, title: 'Lab' } },
      ],
    };
    mocks.gradeSyncStatus.mockResolvedValueOnce(state);
    const { json } = await call(viewer('teacher-x'), 'lti_grade_sync_status', {
      classroom: 'org/x',
    });
    expect(json).toEqual({ classroom: 'org/x', ...state });
  });
});
