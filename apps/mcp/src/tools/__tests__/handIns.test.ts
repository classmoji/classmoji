/**
 * The file upload assignment ("hand-in") tools.
 *
 * Driven through a REAL McpServer over the in-memory transport, so the
 * registry's role gate, the mutation rule (LOCKED is read-only for
 * non-owners), the read audit and the refusal recording run as in production.
 * The classroom and membership lookups are faked by classroom. The hand-in
 * services are fakes that answer by the classroom and the user they are
 * GIVEN (their own rules are pinned in @classmoji/services), so what is
 * pinned here is what the tools hand them: the classroom the registry
 * resolved and the caller from the token, never an id from the arguments.
 *
 * Pinned: each tool's roles and annotations; student A never reads or writes
 * as B; classroom X's ids answer as missing from Y; every write refused under
 * View as before any service runs; `self` refused and recorded; a student's
 * thread is their own whatever owner_id says; staff reads write a VIEW row, a
 * person's own read none; the answers of the staff writes carry no text.
 */

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Role } from '@classmoji/database/client';
import type { Viewer } from '../../auth/resolveViewer.ts';

const NO_AUDIT = { written: 0, missed: 0 };

const mocks = vi.hoisted(() => ({
  findAll: vi.fn(),
  findByClassroomAndUser: vi.fn(),
  auditCreate: vi.fn(),
  nonMember: vi.fn(),
  findOwn: vi.fn(),
  isAcceptedStudent: vi.fn(),
  startUpload: vi.fn(),
  submitOwn: vi.fn(),
  listForStaff: vi.fn(),
  findForStaff: vi.fn(),
  setGrade: vi.fn(),
  setFeedback: vi.fn(),
  setLateOverride: vi.fn(),
  findByIdInClassroom: vi.fn(),
  setGradesReleased: vi.fn(),
  listThread: vi.fn(),
  addComment: vi.fn(),
  deleteComment: vi.fn(),
}));

vi.mock('@classmoji/database', async () =>
  (await import('../../__tests__/prismaSchemaStub.ts')).databaseModuleMock()
);

vi.mock('@classmoji/services', () => ({
  HelperService: {},
  ClassmojiService: {
    classroom: {
      findAll: (...a: unknown[]) => mocks.findAll(...a),
      getClassroomForUI: (c: unknown) => c,
      getTimeZone: async () => null,
      findByUserId: async () => [],
    },
    classroomMembership: {
      findByClassroomAndUser: (...a: unknown[]) => mocks.findByClassroomAndUser(...a),
      rolesInClassroom: async () => [],
    },
    assignmentSubmission: {
      findOwn: (...a: unknown[]) => mocks.findOwn(...a),
      isAcceptedStudent: (...a: unknown[]) => mocks.isAcceptedStudent(...a),
      handInFilesAvailable: () => true,
      startUpload: (...a: unknown[]) => mocks.startUpload(...a),
      submitOwn: (...a: unknown[]) => mocks.submitOwn(...a),
      listForStaff: (...a: unknown[]) => mocks.listForStaff(...a),
      findForStaff: (...a: unknown[]) => mocks.findForStaff(...a),
      setGrade: (...a: unknown[]) => mocks.setGrade(...a),
      setFeedback: (...a: unknown[]) => mocks.setFeedback(...a),
      setLateOverride: (...a: unknown[]) => mocks.setLateOverride(...a),
    },
    assignmentSubmissionComment: {
      listThread: (...a: unknown[]) => mocks.listThread(...a),
      addComment: (...a: unknown[]) => mocks.addComment(...a),
      deleteComment: (...a: unknown[]) => mocks.deleteComment(...a),
    },
    assignment: {
      findByIdInClassroom: (...a: unknown[]) => mocks.findByIdInClassroom(...a),
      setGradesReleased: (...a: unknown[]) => mocks.setGradesReleased(...a),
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

const handIns = await import('../handIns.ts');
const { buildMcpServer, registerToolDefinition, toolAnnotations } =
  await import('../../mcp/registry.ts');
const { resetRateLimits } = await import('../../mcp/rateLimit.ts');

// ─── Fixtures ────────────────────────────────────────────────────────────────

const STUDENT_A = '11111111-1111-4111-8111-111111111111';
const STUDENT_B = '22222222-2222-4222-8222-222222222222';
const STUDENT_Y = '33333333-3333-4333-8333-333333333333';
const ASSIGNMENT_X = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ASSIGNMENT_Y = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const HANDIN_A = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const HANDIN_OWN = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const HANDIN_Y = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const UPLOAD = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const COMMENT = '99999999-9999-4999-8999-999999999999';
const NOTES = 'My notes on the lab, with the tricky part explained.';
const FEEDBACK = 'Good structure; the second function repeats the first.';
const WHEN = new Date('2026-12-01T15:00:00Z');

const memberships: Array<{ classroom_id: string; user_id: string; role: Role }> = [
  { classroom_id: 'class-x', user_id: 'owner-x', role: 'OWNER' },
  { classroom_id: 'class-x', user_id: 'teacher-x', role: 'TEACHER' },
  { classroom_id: 'class-x', user_id: 'ta-x', role: 'ASSISTANT' },
  { classroom_id: 'class-x', user_id: STUDENT_A, role: 'STUDENT' },
  { classroom_id: 'class-x', user_id: STUDENT_B, role: 'STUDENT' },
  { classroom_id: 'class-y', user_id: 'teacher-y', role: 'TEACHER' },
  { classroom_id: 'class-y', user_id: STUDENT_Y, role: 'STUDENT' },
];
let classrooms: Array<{ id: string; slug: string; status: string }> = [];

/** Which classroom each fake row lives in. */
const ASSIGNMENT_CLASS: Record<string, string> = {
  [ASSIGNMENT_X]: 'class-x',
  [ASSIGNMENT_Y]: 'class-y',
};
const HANDIN_CLASS: Record<string, string> = {
  [HANDIN_A]: 'class-x',
  [HANDIN_OWN]: 'class-x',
  [HANDIN_Y]: 'class-y',
};

const file = { id: UPLOAD, filename: 'lab.zip', contentType: 'x', sizeBytes: 12, createdAt: WHEN };

const TOOLS = [
  handIns.myHandInTool,
  handIns.handInUploadStartTool,
  handIns.handInSubmitTool,
  handIns.handInsListTool,
  handIns.handInGetTool,
  handIns.handInGradeTool,
  handIns.handInFeedbackUpdateTool,
  handIns.handInLateOverrideTool,
  handIns.handInGradesReleaseTool,
  handIns.handInCommentsListTool,
  handIns.handInCommentAddTool,
  handIns.handInCommentDeleteTool,
];

beforeAll(() => {
  for (const tool of TOOLS) registerToolDefinition(tool as never);
});

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  resetRateLimits();
  classrooms = [
    { id: 'class-x', slug: 'x', status: 'ACTIVE' },
    { id: 'class-y', slug: 'y', status: 'ACTIVE' },
  ];
  mocks.findAll.mockImplementation(async (where: { slug: string }) =>
    classrooms.filter(c => c.slug === where.slug)
  );
  mocks.findByClassroomAndUser.mockImplementation(
    async (classroomId: string, userId: string, roles: Role | Role[] | null) => {
      const wanted = roles === null ? null : Array.isArray(roles) ? roles : [roles];
      const m = memberships.find(
        r =>
          r.classroom_id === classroomId &&
          r.user_id === userId &&
          (wanted === null || wanted.includes(r.role))
      );
      return m ? { id: `m-${classroomId}-${userId}-${m.role}`, ...m } : null;
    }
  );
  mocks.auditCreate.mockResolvedValue({ id: 'row' });
  mocks.nonMember.mockResolvedValue({ written: true });
  mocks.isAcceptedStudent.mockResolvedValue(true);

  // Scoped like the services: an assignment or hand-in of another classroom is null.
  mocks.findOwn.mockImplementation(
    async (a: { classroomId: string; assignmentId: string; studentId: string }) =>
      ASSIGNMENT_CLASS[a.assignmentId] !== a.classroomId
        ? null
        : {
            assignment: {
              id: a.assignmentId,
              title: 'Lab 1',
              description: 'Upload your lab.',
              studentDeadline: WHEN,
              gradesReleased: false,
            },
            extensionHours: 0,
            team: null,
            noTeam: false,
            submission: {
              id: HANDIN_A,
              submittedBy: null,
              body: `notes of ${a.studentId}`,
              submittedAt: WHEN,
              firstSubmittedAt: WHEN,
              submitCount: 1,
              lateHours: 0,
              isLateOverride: false,
              frozen: false,
              gradeEmoji: null,
              feedback: null,
              files: [file],
            },
          }
  );
  mocks.startUpload.mockImplementation(async (a: { classroomId: string; assignmentId: string }) =>
    ASSIGNMENT_CLASS[a.assignmentId] !== a.classroomId
      ? { ok: false, reason: 'not_found' }
      : { ok: true, uploadId: UPLOAD, uploadUrl: 'https://bucket.test/put?sig=1', expiresAt: WHEN }
  );
  mocks.submitOwn.mockImplementation(async (a: { classroomId: string; assignmentId: string }) =>
    ASSIGNMENT_CLASS[a.assignmentId] !== a.classroomId
      ? { ok: false, reason: 'not_found', audit: NO_AUDIT }
      : { ok: true, submissionId: HANDIN_A, created: true, lateHours: 3, audit: NO_AUDIT }
  );
  mocks.listForStaff.mockImplementation(
    async (a: { classroomId: string; assignmentId: string; viewerId: string }) =>
      ASSIGNMENT_CLASS[a.assignmentId] !== a.classroomId
        ? null
        : {
            assignment: {
              id: a.assignmentId,
              title: 'Lab 1',
              student_deadline: WHEN,
              grades_released: false,
              is_published: true,
              team_tag_id: null,
            },
            rows: [
              {
                student: { id: STUDENT_A, name: 'Ada', image: null },
                team: null,
                noTeam: false,
                isTestStudent: false,
                isOwn: false,
                dueAt: WHEN,
                comments: 2,
                submission: {
                  id: HANDIN_A,
                  submittedAt: WHEN,
                  submitCount: 1,
                  lateHours: 0,
                  isLateOverride: false,
                  fileCount: 1,
                  bodyLength: NOTES.length,
                  gradeEmoji: 'star',
                  hasFeedback: true,
                  withheld: false,
                },
              },
              {
                student: { id: STUDENT_B, name: 'Bo', image: null },
                team: null,
                noTeam: false,
                isTestStudent: false,
                isOwn: false,
                dueAt: WHEN,
                comments: 0,
                submission: null,
              },
              // The owner's own test student, who submitted: listed, not counted.
              {
                student: { id: 'owner-x', name: 'Olu', image: null },
                team: null,
                noTeam: false,
                isTestStudent: true,
                isOwn: false,
                dueAt: WHEN,
                comments: 0,
                submission: {
                  id: 'handin-test',
                  submittedAt: WHEN,
                  submitCount: 1,
                  lateHours: 0,
                  isLateOverride: false,
                  fileCount: 0,
                  bodyLength: 3,
                  gradeEmoji: null,
                  hasFeedback: false,
                  withheld: false,
                },
              },
            ],
          }
  );
  mocks.findForStaff.mockImplementation(async (a: { classroomId: string; submissionId: string }) =>
    HANDIN_CLASS[a.submissionId] !== a.classroomId
      ? null
      : {
          id: a.submissionId,
          assignmentId: ASSIGNMENT_X,
          student: { id: STUDENT_A, name: 'Ada', image: null },
          team: null,
          isOwn: false,
          withheld: false,
          body: NOTES,
          submittedAt: WHEN,
          firstSubmittedAt: WHEN,
          submitCount: 1,
          lateHours: 0,
          isLateOverride: false,
          gradeEmoji: 'star',
          gradedBy: { id: 'ta-x', name: 'Alan' },
          gradedAt: WHEN,
          feedback: FEEDBACK,
          feedbackBy: { id: 'ta-x', name: 'Alan' },
          feedbackAt: WHEN,
          files: [file],
        }
  );
  const staffWrite = async (a: { classroomId: string; submissionId: string }) =>
    HANDIN_CLASS[a.submissionId] !== a.classroomId
      ? { ok: false, reason: 'not_found', audit: NO_AUDIT }
      : a.submissionId === HANDIN_OWN
        ? { ok: false, reason: 'self', audit: NO_AUDIT }
        : { ok: true, changed: true, audit: NO_AUDIT };
  mocks.setGrade.mockImplementation(staffWrite);
  mocks.setFeedback.mockImplementation(staffWrite);
  mocks.setLateOverride.mockImplementation(staffWrite);
  mocks.findByIdInClassroom.mockImplementation(async (id: string, classroomId: string) =>
    ASSIGNMENT_CLASS[id] === classroomId ? { id, type: 'SUBMISSION' } : null
  );
  mocks.setGradesReleased.mockResolvedValue({ changed: true, audit: NO_AUDIT });
  // A thread is the owner's own, or a staff member's to read; never another student's.
  mocks.listThread.mockImplementation(
    async (a: { classroomId: string; assignmentId: string; ownerId: string; viewerId: string }) => {
      if (ASSIGNMENT_CLASS[a.assignmentId] !== a.classroomId) return null;
      const staff = memberships.some(
        m => m.classroom_id === a.classroomId && m.user_id === a.viewerId && m.role !== 'STUDENT'
      );
      if (!staff && a.ownerId !== a.viewerId) return null;
      return {
        assignmentId: a.assignmentId,
        studentId: a.ownerId,
        teamId: null,
        isOwn: a.ownerId === a.viewerId,
        canWrite: true,
        comments: [
          {
            id: COMMENT,
            body: 'Is a zip fine?',
            createdAt: WHEN,
            author: { id: a.ownerId, name: 'Ada', image: null },
            fromStaff: false,
            canDelete: a.ownerId === a.viewerId,
          },
        ],
      };
    }
  );
  mocks.addComment.mockImplementation(async (a: { classroomId: string; assignmentId: string }) =>
    ASSIGNMENT_CLASS[a.assignmentId] !== a.classroomId
      ? { ok: false, reason: 'not_found', audit: NO_AUDIT }
      : {
          ok: true,
          comment: { id: COMMENT, fromStaff: false, createdAt: WHEN },
          audit: NO_AUDIT,
        }
  );
  mocks.deleteComment.mockResolvedValue({ ok: false, reason: 'not_allowed', audit: NO_AUDIT });
});

function viewer(userId: string, overrides: Partial<Viewer> = {}): Viewer {
  return { userId, clientId: 'personal-client', scopes: new Set(['read', 'write']), ...overrides };
}

async function call(v: Viewer, name: string, args: Record<string, unknown>) {
  const server = buildMcpServer(v);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'hand-ins-test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const result = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: Array<{ type: string; text: string }>;
  };
  return { ...result, text: result.content[0]?.text ?? '' };
}

const parse = (result: { text: string }) => JSON.parse(result.text);

type Row = { action?: string; resource_type?: string; data?: Record<string, unknown> };
const rows = (action: string) =>
  mocks.auditCreate.mock.calls.map(([r]) => r as Row).filter(r => r.action === action);

const actor = (userId: string, role: Role, tool: string) => ({
  userId,
  role,
  tool,
  impersonatedBy: null,
  clientId: 'personal-client',
  via: 'mcp',
});

const A = viewer(STUDENT_A);
const TA = viewer('ta-x');
const TEACHER = viewer('teacher-x');

// ─── Definitions ─────────────────────────────────────────────────────────────

describe('hand-in tool definitions', () => {
  it('gives each tool its roles', () => {
    const roles = Object.fromEntries(TOOLS.map(t => [t.name, t.roles]));
    const team = ['OWNER', 'TEACHER', 'ASSISTANT'];
    expect(roles).toEqual({
      my_handin: ['STUDENT'],
      handin_upload_start: ['STUDENT'],
      handin_submit: ['STUDENT'],
      handins_list: team,
      handin_get: team,
      handin_grade: team,
      handin_feedback_update: team,
      handin_late_override: team,
      handin_grades_release: ['OWNER', 'TEACHER'],
      handin_comments_list: [...team, 'STUDENT'],
      handin_comment_add: [...team, 'STUDENT'],
      handin_comment_delete: [...team, 'STUDENT'],
    });
  });

  it('marks what replaces, deletes or releases as destructive', () => {
    const destructive = Object.fromEntries(
      TOOLS.filter(t => t.scope === 'write').map(t => [
        t.name,
        toolAnnotations(t as never).destructiveHint,
      ])
    );
    expect(destructive).toEqual({
      handin_upload_start: false,
      handin_submit: true,
      handin_grade: true,
      handin_feedback_update: true,
      handin_late_override: false,
      handin_grades_release: true,
      handin_comment_add: false,
      handin_comment_delete: true,
    });
  });

  it('keeps every description under 1,500 bytes', () => {
    for (const tool of TOOLS) {
      expect(Buffer.byteLength(tool.description, 'utf8'), tool.name).toBeLessThan(1500);
    }
  });
});

// ─── Student ─────────────────────────────────────────────────────────────────

describe('a student’s own submission', () => {
  it('reads as the caller in the call classroom, with a link and no audit row', async () => {
    const result = await call(A, 'my_handin', { classroom: 'org/x', assignment_id: ASSIGNMENT_X });
    expect(result.isError).toBeFalsy();
    expect(mocks.findOwn).toHaveBeenCalledWith({
      classroomId: 'class-x',
      assignmentId: ASSIGNMENT_X,
      studentId: STUDENT_A,
    });
    const body = parse(result);
    expect(body.submission.notes).toBe(`notes of ${STUDENT_A}`);
    expect(body.submission.files).toEqual([
      {
        id: UPLOAD,
        filename: 'lab.zip',
        content_type: 'x',
        size: 12,
        uploaded_at: WHEN.toISOString(),
      },
    ]);
    expect(body.assignment.url).toMatch(/\/student\/x\/handins\//);
    expect(body.can_submit).toBe(true);
    expect(rows('VIEW')).toEqual([]);
  });

  it('writes one VIEW row when an admin reads as the student, and offers no submit', async () => {
    const result = await call(viewer(STUDENT_A, { impersonatedBy: 'admin-1' }), 'my_handin', {
      classroom: 'org/x',
      assignment_id: ASSIGNMENT_X,
    });
    expect(parse(result).can_submit).toBe(false);
    expect(rows('VIEW')).toHaveLength(1);
    expect(rows('VIEW')[0]).toMatchObject({
      resource_type: 'ASSIGNMENT_SUBMISSION',
      data: { tool: 'my_handin', assignment_id: ASSIGNMENT_X, files: 1 },
    });
  });

  it('answers another classroom’s assignment as missing (X vs Y)', async () => {
    const result = await call(A, 'my_handin', { classroom: 'org/x', assignment_id: ASSIGNMENT_Y });
    expect(result.isError).toBe(true);
    expect(parse(result).error).toBe('not_found');
  });

  it('is not offered to staff, nor to a student of another classroom', async () => {
    const staff = await call(TA, 'my_handin', { classroom: 'org/x', assignment_id: ASSIGNMENT_X });
    expect(parse(staff).error).toBe('forbidden');
    const outsider = await call(viewer(STUDENT_Y), 'my_handin', {
      classroom: 'org/x',
      assignment_id: ASSIGNMENT_X,
    });
    expect(outsider.isError).toBe(true);
    expect(mocks.findOwn).not.toHaveBeenCalled();
  });

  it('submits as the caller: no argument names the student', async () => {
    const result = await call(A, 'handin_submit', {
      classroom: 'org/x',
      assignment_id: ASSIGNMENT_X,
      notes: NOTES,
      upload_ids: [UPLOAD],
    });
    expect(parse(result)).toMatchObject({
      success: true,
      handin_id: HANDIN_A,
      first_submission: true,
      late_hours: 3,
    });
    expect(mocks.submitOwn).toHaveBeenCalledWith({
      classroomId: 'class-x',
      assignmentId: ASSIGNMENT_X,
      studentId: STUDENT_A,
      body: NOTES,
      keepFileIds: [],
      uploadIds: [UPLOAD],
      actor: actor(STUDENT_A, 'STUDENT', 'handin_submit'),
    });
    // The schema is strict: a student id is not an argument.
    const named = await call(A, 'handin_submit', {
      classroom: 'org/x',
      assignment_id: ASSIGNMENT_X,
      notes: NOTES,
      student_id: STUDENT_B,
    });
    expect(named.isError).toBe(true);
    expect(mocks.submitOwn).toHaveBeenCalledTimes(1);
  });

  it('words the service’s refusals without naming a grade', async () => {
    mocks.submitOwn.mockResolvedValue({ ok: false, reason: 'graded', audit: NO_AUDIT });
    const graded = await call(A, 'handin_submit', {
      classroom: 'org/x',
      assignment_id: ASSIGNMENT_X,
      notes: NOTES,
    });
    expect(parse(graded)).toMatchObject({ error: 'invalid_params', code: 'SUBMISSION_CLOSED' });
    expect(graded.text).not.toMatch(/grade/i);
    mocks.submitOwn.mockResolvedValue({ ok: false, reason: 'not_student', audit: NO_AUDIT });
    const pending = await call(A, 'handin_submit', {
      classroom: 'org/x',
      assignment_id: ASSIGNMENT_X,
      notes: NOTES,
    });
    expect(parse(pending).code).toBe('INVITE_PENDING');
  });

  it('starts an upload for the caller and answers the signed PUT', async () => {
    const result = await call(A, 'handin_upload_start', {
      classroom: 'org/x',
      assignment_id: ASSIGNMENT_X,
      filename: 'lab.zip',
      size: 12,
    });
    expect(parse(result)).toMatchObject({
      upload_id: UPLOAD,
      upload_url: 'https://bucket.test/put?sig=1',
      size: 12,
    });
    expect(mocks.startUpload).toHaveBeenCalledWith({
      classroomId: 'class-x',
      assignmentId: ASSIGNMENT_X,
      studentId: STUDENT_A,
      filename: 'lab.zip',
      contentType: '',
      sizeBytes: 12,
    });
  });

  it('refuses every student write under View as, recorded, before any service runs', async () => {
    const viewedAs = viewer(STUDENT_A, { impersonatedBy: 'admin-1' });
    const base = { classroom: 'org/x', assignment_id: ASSIGNMENT_X };
    for (const [name, args] of [
      ['handin_submit', { ...base, notes: NOTES }],
      ['handin_upload_start', { ...base, filename: 'a.zip', size: 1 }],
      ['handin_comment_add', { ...base, text: 'hello' }],
      ['handin_comment_delete', { ...base, comment_id: COMMENT }],
    ] as const) {
      const result = await call(viewedAs, name, args);
      expect(parse(result), name).toMatchObject({ error: 'forbidden', code: 'IMPERSONATED' });
    }
    expect(mocks.submitOwn).not.toHaveBeenCalled();
    expect(mocks.startUpload).not.toHaveBeenCalled();
    expect(mocks.addComment).not.toHaveBeenCalled();
    expect(mocks.deleteComment).not.toHaveBeenCalled();
    expect(rows('ACCESS_DENIED').map(r => r.data?.reason)).toEqual(Array(4).fill('impersonating'));
  });

  it('refuses a student’s write in a locked classroom', async () => {
    classrooms[0]!.status = 'LOCKED';
    const result = await call(A, 'handin_submit', {
      classroom: 'org/x',
      assignment_id: ASSIGNMENT_X,
      notes: NOTES,
    });
    expect(parse(result).error).toBe('forbidden');
    expect(mocks.submitOwn).not.toHaveBeenCalled();
  });
});

// ─── Staff ───────────────────────────────────────────────────────────────────

describe('the teaching team’s reads', () => {
  it('lists the rows as the viewer, with one VIEW row and no notes text', async () => {
    const result = await call(TA, 'handins_list', {
      classroom: 'org/x',
      assignment_id: ASSIGNMENT_X,
    });
    const body = parse(result);
    expect([body.submitted, body.expected]).toEqual([1, 2]);
    expect(body.rows.map((r: { is_test_student: boolean }) => r.is_test_student)).toEqual([
      false,
      false,
      true,
    ]);
    expect(body.rows[0]).toMatchObject({
      student: { id: STUDENT_A, name: 'Ada' },
      comments: 2,
      submission: { handin_id: HANDIN_A, grade: 'star', feedback_set: true, file_count: 1 },
    });
    expect(body.rows[1].submission).toBeNull();
    expect(body.assignment.url).toMatch(/\/assistant\/x\/handins\//);
    expect(mocks.listForStaff).toHaveBeenCalledWith({
      classroomId: 'class-x',
      assignmentId: ASSIGNMENT_X,
      viewerId: 'ta-x',
    });
    expect(rows('VIEW')).toHaveLength(1);
    expect(rows('VIEW')[0]).toMatchObject({
      resource_type: 'ASSIGNMENT_SUBMISSION',
      data: { assignment_id: ASSIGNMENT_X },
    });
  });

  it('reads one submission, and another classroom’s as missing (X vs Y)', async () => {
    const result = await call(TA, 'handin_get', { classroom: 'org/x', handin_id: HANDIN_A });
    expect(parse(result)).toMatchObject({
      handin_id: HANDIN_A,
      notes: NOTES,
      feedback: FEEDBACK,
      files: [{ id: UPLOAD, filename: 'lab.zip' }],
    });
    // Metadata only: no address of a file.
    expect(result.text).not.toMatch(/https?:\/\/(?!localhost)[^"]*(bucket|r2)/i);
    const foreign = await call(TA, 'handin_get', { classroom: 'org/x', handin_id: HANDIN_Y });
    expect(parse(foreign).error).toBe('not_found');
    const fromY = await call(viewer('teacher-y'), 'handin_get', {
      classroom: 'org/y',
      handin_id: HANDIN_A,
    });
    expect(parse(fromY).error).toBe('not_found');
  });

  it('refuses a student every staff tool, before any service runs', async () => {
    for (const [name, args] of [
      ['handins_list', { assignment_id: ASSIGNMENT_X }],
      ['handin_get', { handin_id: HANDIN_A }],
      ['handin_grade', { handin_id: HANDIN_A, grade: 'star' }],
      ['handin_feedback_update', { handin_id: HANDIN_A, feedback: FEEDBACK }],
      ['handin_late_override', { handin_id: HANDIN_A, is_late_override: true }],
      ['handin_grades_release', { assignment_id: ASSIGNMENT_X, grades_released: true }],
    ] as const) {
      const result = await call(viewer(STUDENT_B), name, { classroom: 'org/x', ...args });
      expect(parse(result).error, name).toBe('forbidden');
    }
    for (const name of ['listForStaff', 'findForStaff', 'setGrade', 'setFeedback'] as const) {
      expect(mocks[name]).not.toHaveBeenCalled();
    }
    expect(mocks.setLateOverride).not.toHaveBeenCalled();
    expect(mocks.setGradesReleased).not.toHaveBeenCalled();
  });
});

describe('the teaching team’s writes', () => {
  it('grades as the caller in the call classroom, and removes with null', async () => {
    const result = await call(TA, 'handin_grade', {
      classroom: 'org/x',
      handin_id: HANDIN_A,
      grade: 'star',
    });
    expect(parse(result)).toEqual({
      success: true,
      handin_id: HANDIN_A,
      grade: 'star',
      changed: true,
    });
    expect(mocks.setGrade).toHaveBeenCalledWith({
      classroomId: 'class-x',
      submissionId: HANDIN_A,
      graderId: 'ta-x',
      emoji: 'star',
      actor: actor('ta-x', 'ASSISTANT', 'handin_grade'),
    });
    await call(TA, 'handin_grade', { classroom: 'org/x', handin_id: HANDIN_A, grade: null });
    expect(mocks.setGrade.mock.calls[1]![0]).toMatchObject({ emoji: null });
  });

  it('refuses the caller’s own submission and records it', async () => {
    for (const [name, args] of [
      ['handin_grade', { grade: 'star' }],
      ['handin_feedback_update', { feedback: FEEDBACK }],
      ['handin_late_override', { is_late_override: true }],
    ] as const) {
      const result = await call(TA, name, { classroom: 'org/x', handin_id: HANDIN_OWN, ...args });
      expect(parse(result).error, name).toBe('forbidden');
    }
    expect(rows('ACCESS_DENIED').map(r => r.data?.reason)).toEqual(['self', 'self', 'self']);
  });

  it('answers another classroom’s submission as missing and words the scale refusal', async () => {
    const foreign = await call(TA, 'handin_grade', {
      classroom: 'org/x',
      handin_id: HANDIN_Y,
      grade: 'star',
    });
    expect(parse(foreign).error).toBe('not_found');
    mocks.setGrade.mockResolvedValue({ ok: false, reason: 'not_on_scale', audit: NO_AUDIT });
    const off = await call(TA, 'handin_grade', {
      classroom: 'org/x',
      handin_id: HANDIN_A,
      grade: 'nope',
    });
    expect(parse(off).error).toBe('invalid_params');
  });

  it('writes feedback without the text in the answer', async () => {
    const result = await call(TA, 'handin_feedback_update', {
      classroom: 'org/x',
      handin_id: HANDIN_A,
      feedback: FEEDBACK,
    });
    expect(parse(result)).toEqual({ success: true, handin_id: HANDIN_A, changed: true });
    expect(result.text).not.toContain(FEEDBACK);
    expect(mocks.setFeedback.mock.calls[0]![0]).toMatchObject({
      classroomId: 'class-x',
      authorId: 'ta-x',
      text: FEEDBACK,
    });
  });

  it('refuses the staff writes under View as, before any service runs', async () => {
    const viewedAs = viewer('teacher-x', { impersonatedBy: 'admin-1' });
    for (const [name, args] of [
      ['handin_grade', { handin_id: HANDIN_A, grade: 'star' }],
      ['handin_feedback_update', { handin_id: HANDIN_A, feedback: FEEDBACK }],
      ['handin_late_override', { handin_id: HANDIN_A, is_late_override: true }],
      ['handin_grades_release', { assignment_id: ASSIGNMENT_X, grades_released: true }],
    ] as const) {
      const result = await call(viewedAs, name, { classroom: 'org/x', ...args });
      expect(parse(result).code, name).toBe('IMPERSONATED');
    }
    expect(mocks.setGrade).not.toHaveBeenCalled();
    expect(mocks.setGradesReleased).not.toHaveBeenCalled();
  });

  it('releases grades for an owner or teacher only, on this classroom’s assignment', async () => {
    const ta = await call(TA, 'handin_grades_release', {
      classroom: 'org/x',
      assignment_id: ASSIGNMENT_X,
      grades_released: true,
    });
    expect(parse(ta).error).toBe('forbidden');
    const foreign = await call(TEACHER, 'handin_grades_release', {
      classroom: 'org/x',
      assignment_id: ASSIGNMENT_Y,
      grades_released: true,
    });
    expect(parse(foreign).error).toBe('not_found');
    expect(mocks.setGradesReleased).not.toHaveBeenCalled();

    const result = await call(TEACHER, 'handin_grades_release', {
      classroom: 'org/x',
      assignment_id: ASSIGNMENT_X,
      grades_released: true,
      email_students: false,
    });
    expect(parse(result)).toMatchObject({ success: true, grades_released: true, changed: true });
    expect(mocks.setGradesReleased).toHaveBeenCalledWith({
      assignmentId: ASSIGNMENT_X,
      classroomId: 'class-x',
      released: true,
      emailStudents: false,
      actor: actor('teacher-x', 'TEACHER', 'handin_grades_release'),
    });
  });
});

// ─── Comments ────────────────────────────────────────────────────────────────

describe('the comment thread', () => {
  it('gives a student their own thread whatever owner_id names (A vs B), with no row', async () => {
    const result = await call(A, 'handin_comments_list', {
      classroom: 'org/x',
      assignment_id: ASSIGNMENT_X,
      owner_id: STUDENT_B,
    });
    expect(parse(result)).toMatchObject({ student_id: STUDENT_A, is_own: true });
    expect(mocks.listThread).toHaveBeenCalledWith({
      classroomId: 'class-x',
      assignmentId: ASSIGNMENT_X,
      ownerId: STUDENT_A,
      viewerId: STUDENT_A,
      viewerRole: 'STUDENT',
    });
    expect(rows('VIEW')).toEqual([]);
  });

  it('gives staff the thread they name, with one VIEW row and no text in it', async () => {
    const result = await call(TA, 'handin_comments_list', {
      classroom: 'org/x',
      assignment_id: ASSIGNMENT_X,
      owner_id: STUDENT_B,
    });
    expect(parse(result)).toMatchObject({ student_id: STUDENT_B, is_own: false });
    expect(rows('VIEW')).toHaveLength(1);
    expect(rows('VIEW')[0]).toMatchObject({
      resource_type: 'ASSIGNMENT_SUBMISSION',
      data: {
        tool: 'handin_comments_list',
        assignment_id: ASSIGNMENT_X,
        student_id: STUDENT_B,
        count: 1,
      },
    });
    expect(JSON.stringify(rows('VIEW'))).not.toContain('zip');
  });

  it('answers another classroom’s assignment as missing (X vs Y)', async () => {
    const result = await call(TA, 'handin_comments_list', {
      classroom: 'org/x',
      assignment_id: ASSIGNMENT_Y,
      owner_id: STUDENT_Y,
    });
    expect(parse(result).error).toBe('not_found');
    expect(rows('VIEW')).toEqual([]);
  });

  it('adds a student’s comment to their own thread, as them', async () => {
    const result = await call(A, 'handin_comment_add', {
      classroom: 'org/x',
      assignment_id: ASSIGNMENT_X,
      owner_id: STUDENT_B,
      text: 'Is a zip fine?',
    });
    expect(parse(result)).toMatchObject({ success: true, comment: { id: COMMENT } });
    expect(result.text).not.toContain('zip');
    expect(mocks.addComment).toHaveBeenCalledWith({
      classroomId: 'class-x',
      assignmentId: ASSIGNMENT_X,
      ownerId: STUDENT_A,
      authorId: STUDENT_A,
      viewerRole: 'STUDENT',
      body: 'Is a zip fine?',
      actor: actor(STUDENT_A, 'STUDENT', 'handin_comment_add'),
    });
  });

  it('records a refused delete of someone else’s comment, and words a pending member’s', async () => {
    const result = await call(A, 'handin_comment_delete', {
      classroom: 'org/x',
      assignment_id: ASSIGNMENT_X,
      comment_id: COMMENT,
    });
    expect(parse(result).error).toBe('forbidden');
    expect(rows('ACCESS_DENIED').map(r => r.data?.reason)).toEqual(['not_owner']);
    expect(mocks.deleteComment.mock.calls[0]![0]).toMatchObject({
      classroomId: 'class-x',
      callerId: STUDENT_A,
      viewerRole: 'STUDENT',
    });

    mocks.addComment.mockResolvedValue({ ok: false, reason: 'pending', audit: NO_AUDIT });
    const pending = await call(A, 'handin_comment_add', {
      classroom: 'org/x',
      assignment_id: ASSIGNMENT_X,
      text: 'hello',
    });
    expect(parse(pending).code).toBe('INVITE_PENDING');
  });
});
