/**
 * submission_feedback_update — the teaching team's feedback text on a
 * submission.
 *
 * Driven through a REAL McpServer over the in-memory transport, so the
 * registry's role gate, Ask Moji's role ceiling, the mutation rule (LOCKED is
 * read-only for non-owners) and the refusal recording run as in production.
 * The classroom, membership and submission lookups are faked by classroom (a
 * loose fake would let the cross-classroom cases pass for the wrong reason);
 * `submissionFeedback` is the REAL service over the schema-validating Prisma
 * stub, whose few queries are answered from an in-memory table here, so its
 * own rules (self, wrong place, no-op, clear) are the shipped ones. Its audit
 * rows go through the real audit service into the stub's `auditLog.create`.
 *
 * Pinned: TEACHING_TEAM only; the submission is resolved in the call's
 * classroom (user A vs B, classroom X vs Y, foreign = missing, nothing
 * changes); the service gets the classroom and the actor from the server,
 * never from the arguments; set, replace, clear; a no-op writes no row; a row
 * that cannot be written is `audit_incomplete`; self refused and recorded;
 * wrong place and too long refused; the text is never in the answer or a row.
 */

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ASK_MOJI_CLIENT_ID } from '@classmoji/auth/mcp-token';
import type { Role } from '@classmoji/database/client';
import type { Viewer } from '../../auth/resolveViewer.ts';

const mocks = vi.hoisted(() => ({
  findAll: vi.fn(),
  findByClassroomAndUser: vi.fn(),
  findById: vi.fn(),
  auditCreate: vi.fn(),
  nonMember: vi.fn(),
  /** When set, answers setForSubmission instead of the real service. */
  setOverride: null as null | ((...a: unknown[]) => unknown),
  setCalls: [] as unknown[],
}));

vi.mock('@classmoji/database', async () =>
  (await import('../../__tests__/prismaSchemaStub.ts')).databaseModuleMock()
);

vi.mock('@classmoji/services', async () => {
  const real =
    await import('../../../../../packages/services/src/classmoji/submissionFeedback.service.ts');
  return {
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
      gitRepoAssignment: { findById: (...a: unknown[]) => mocks.findById(...a) },
      submissionFeedback: {
        ...real,
        setForSubmission: (...a: unknown[]) => {
          mocks.setCalls.push(a[0]);
          return mocks.setOverride
            ? mocks.setOverride(...a)
            : real.setForSubmission(...(a as Parameters<typeof real.setForSubmission>));
        },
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
  };
});

const {
  submissionFeedbackUpdateTool,
  SUBMISSION_FEEDBACK_MAX_CHARS,
  FEEDBACK_TRANSPORT_MAX_CHARS,
} = await import('../submissionFeedback.ts');
const { buildMcpServer, registerToolDefinition, toolAnnotations } =
  await import('../../mcp/registry.ts');
const { resetRateLimits } = await import('../../mcp/rateLimit.ts');
const { prismaCallsFor, resetPrismaStub, setPrismaRaw, setPrismaRows } =
  await import('../../__tests__/prismaSchemaStub.ts');

// ─── Fixtures ────────────────────────────────────────────────────────────────

const STUDENT_A = '11111111-1111-4111-8111-111111111111';
const STUDENT_B = '22222222-2222-4222-8222-222222222222';
const STUDENT_Y = '33333333-3333-4333-8333-333333333333';
/** An ASSISTANT of X who is also enrolled in X as a STUDENT. */
const TA_STUDENT = '44444444-4444-4444-8444-444444444444';
/** An ASSISTANT of X who is on team T1. */
const TEAM_TA = '55555555-5555-4555-8555-555555555555';

const SUB_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SUB_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SUB_ISSUE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const SUB_TA_OWN = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const SUB_TEAM = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const SUB_Y = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const MISSING = '99999999-9999-4999-8999-999999999999';

const TEXT = 'Nice recursion; the base case misses an empty list.';

interface Submission {
  id: string;
  classroom_id: string;
  student_id: string | null;
  team_id: string | null;
  feedback_place: 'IN_APP' | 'ISSUE' | 'PULL_REQUEST';
}

interface StoredFeedback {
  body: string;
  author_id: string | null;
  created_at: Date;
  updated_at: Date;
}

const CLASS_X = { id: 'class-x', slug: 'x', status: 'ACTIVE' };
const CLASS_Y = { id: 'class-y', slug: 'y', status: 'ACTIVE' };
let classrooms: Array<{ id: string; slug: string; status: string }> = [];
let memberships: Array<{ classroom_id: string; user_id: string; role: Role }> = [];
let submissions: Submission[] = [];
const teamMembers = [
  { team_id: 'team-1', user_id: STUDENT_B },
  { team_id: 'team-1', user_id: TEAM_TA },
];
let feedback = new Map<string, StoredFeedback>();
/** Rows the real audit service wrote (the service's GIT_REPO_ASSIGNMENT rows). */
let serviceRows: Array<Record<string, unknown>> = [];
let serviceAuditFails = false;

const USER_NAMES: Record<string, string> = { 'teacher-x': 'Grace', 'ta-x': 'Alan' };

const shaped = (id: string) => {
  const f = feedback.get(id);
  return f
    ? {
        git_repo_assignment_id: id,
        body: f.body,
        created_at: f.created_at,
        updated_at: f.updated_at,
        author: f.author_id ? { id: f.author_id, name: USER_NAMES[f.author_id] ?? null } : null,
      }
    : null;
};

type Where = Record<string, unknown>;

beforeAll(() => {
  registerToolDefinition(submissionFeedbackUpdateTool as never);
});

beforeEach(() => {
  mocks.findAll.mockReset();
  mocks.findByClassroomAndUser.mockReset();
  mocks.findById.mockReset();
  mocks.auditCreate.mockReset();
  mocks.nonMember.mockReset();
  mocks.setOverride = null;
  mocks.setCalls = [];
  resetRateLimits();
  resetPrismaStub();
  classrooms = [CLASS_X, CLASS_Y];
  memberships = [
    { classroom_id: 'class-x', user_id: 'owner-x', role: 'OWNER' },
    { classroom_id: 'class-x', user_id: 'teacher-x', role: 'TEACHER' },
    { classroom_id: 'class-x', user_id: 'ta-x', role: 'ASSISTANT' },
    { classroom_id: 'class-x', user_id: TA_STUDENT, role: 'ASSISTANT' },
    { classroom_id: 'class-x', user_id: TA_STUDENT, role: 'STUDENT' },
    { classroom_id: 'class-x', user_id: TEAM_TA, role: 'ASSISTANT' },
    { classroom_id: 'class-x', user_id: 'owner-teacher', role: 'OWNER' },
    { classroom_id: 'class-x', user_id: 'owner-teacher', role: 'TEACHER' },
    { classroom_id: 'class-x', user_id: STUDENT_A, role: 'STUDENT' },
    { classroom_id: 'class-x', user_id: STUDENT_B, role: 'STUDENT' },
    { classroom_id: 'class-y', user_id: 'teacher-y', role: 'TEACHER' },
    { classroom_id: 'class-y', user_id: STUDENT_Y, role: 'STUDENT' },
  ];
  submissions = [
    sub(SUB_A, 'class-x', STUDENT_A),
    sub(SUB_B, 'class-x', STUDENT_B),
    sub(SUB_ISSUE, 'class-x', STUDENT_A, null, 'ISSUE'),
    sub(SUB_TA_OWN, 'class-x', TA_STUDENT),
    sub(SUB_TEAM, 'class-x', null, 'team-1'),
    sub(SUB_Y, 'class-y', STUDENT_Y),
  ];
  const old = new Date('2026-11-01T12:00:00Z');
  feedback = new Map([
    [SUB_B, { body: 'older text', author_id: 'ta-x', created_at: old, updated_at: old }],
    [SUB_Y, { body: 'Y text', author_id: 'teacher-y', created_at: old, updated_at: old }],
    // Left from before the place moved to the issue.
    [SUB_ISSUE, { body: 'stale', author_id: 'ta-x', created_at: old, updated_at: old }],
  ]);
  serviceRows = [];
  serviceAuditFails = false;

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
  mocks.findById.mockImplementation(async (id: string) => {
    const s = submissions.find(r => r.id === id);
    return s
      ? {
          id: s.id,
          git_repo: { classroom_id: s.classroom_id, student_id: s.student_id, team_id: s.team_id },
          assignment: { feedback_place: s.feedback_place },
        }
      : null;
  });
  mocks.auditCreate.mockResolvedValue({ id: 'refusal-row' });
  mocks.nonMember.mockResolvedValue({ written: true });

  // The service's row lock, bound to the classroom like the real SQL.
  setPrismaRaw((parts: unknown[]) => {
    const [, id, classroomId] = parts as [unknown, string, string];
    return submissions.some(s => s.id === id && s.classroom_id === classroomId) ? [{ id }] : [];
  });
  setPrismaRows({
    gitRepoAssignment: {
      findFirst: (args: { where: { id: string; git_repo: { classroom_id: string } } }) => {
        const s = submissions.find(
          r => r.id === args.where.id && r.classroom_id === args.where.git_repo.classroom_id
        );
        if (!s) return null;
        const f = feedback.get(s.id);
        return {
          assignment: { feedback_place: s.feedback_place },
          git_repo: { student_id: s.student_id, team_id: s.team_id },
          feedback: f ? { body: f.body } : null,
        };
      },
    },
    teamMembership: {
      findMany: (args: { where: { team_id: string; user_id: string } }) =>
        teamMembers.filter(
          m => m.team_id === args.where.team_id && m.user_id === args.where.user_id
        ),
    },
    submissionFeedback: {
      findUnique: (args: { where: Where }) => shaped(String(args.where.git_repo_assignment_id)),
      deleteMany: (args: { where: Where }) => {
        const had = feedback.delete(String(args.where.git_repo_assignment_id));
        return { count: had ? 1 : 0 };
      },
      upsert: (args: {
        where: Where;
        create: { body: string; author_id: string | null };
        update: { body: string; author_id: string | null };
      }) => {
        const id = String(args.where.git_repo_assignment_id);
        const prior = feedback.get(id);
        const now = new Date('2026-12-02T15:00:00Z');
        const data = prior ? args.update : args.create;
        feedback.set(id, {
          body: data.body,
          author_id: data.author_id,
          created_at: prior?.created_at ?? now,
          updated_at: now,
        });
        return shaped(id);
      },
    },
    auditLog: {
      create: (args: { data: Record<string, unknown> }) => {
        if (serviceAuditFails) throw new Error('database away');
        serviceRows.push(args.data);
        return { id: `row-${serviceRows.length}` };
      },
    },
  });
});

function sub(
  id: string,
  classroomId: string,
  studentId: string | null,
  teamId: string | null = null,
  place: Submission['feedback_place'] = 'IN_APP'
): Submission {
  return {
    id,
    classroom_id: classroomId,
    student_id: studentId,
    team_id: teamId,
    feedback_place: place,
  };
}

function viewer(userId: string, overrides: Partial<Viewer> = {}): Viewer {
  return { userId, clientId: 'personal-client', scopes: new Set(['read', 'write']), ...overrides };
}

async function call(v: Viewer, args: Record<string, unknown>) {
  const server = buildMcpServer(v);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'submission-feedback-test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const result = (await client.callTool({
    name: 'submission_feedback_update',
    arguments: args,
  })) as { isError?: boolean; content: Array<{ type: string; text: string }> };
  return { ...result, text: result.content[0]?.text ?? '' };
}

const parse = (result: { text: string }) => JSON.parse(result.text);

/** The ACCESS_DENIED rows the registry recorded for refusals. */
const refusals = () =>
  mocks.auditCreate.mock.calls
    .map(([r]) => r as { action?: string; data?: { reason?: string; tool?: string } })
    .filter(r => r.action === 'ACCESS_DENIED');

const TEACHER = viewer('teacher-x');
const TA = viewer('ta-x');
const OWNER = viewer('owner-x');

// ─── Definition ──────────────────────────────────────────────────────────────

describe('submission_feedback_update definition', () => {
  it('is a teaching-team write with the destructive, idempotent, closed-world hints', () => {
    expect(submissionFeedbackUpdateTool.scope).toBe('write');
    expect(submissionFeedbackUpdateTool.roles).toEqual(['OWNER', 'TEACHER', 'ASSISTANT']);
    expect(toolAnnotations(submissionFeedbackUpdateTool as never)).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
    // Not a reader-state tool: the mutation rule applies.
    expect((submissionFeedbackUpdateTool as { readerState?: boolean }).readerState).toBeFalsy();
  });

  it('keeps its description under 1,500 bytes and says when the student sees it', () => {
    const { description } = submissionFeedbackUpdateTool;
    expect(Buffer.byteLength(description, 'utf8')).toBeLessThan(1500);
    expect(description).toMatch(/once the assignment's grades are released/);
    expect(description).toMatch(/feedback_place IN_APP/);
    expect(description).toMatch(/never the text/);
  });

  it('bounds the text by the shared constant', () => {
    expect(SUBMISSION_FEEDBACK_MAX_CHARS).toBe(10_000);
  });
});

// ─── Writes ──────────────────────────────────────────────────────────────────

describe('submission_feedback_update writes', () => {
  it('sets a text in the call classroom for the caller, one row, never the text', async () => {
    const result = await call(TA, {
      classroom: 'org/x',
      git_repo_assignment_id: SUB_A,
      feedback: `  ${TEXT}  `,
    });
    expect(result.isError).toBeFalsy();
    expect(parse(result)).toEqual({
      success: true,
      submission_id: SUB_A,
      feedback_set: true,
      length: TEXT.length,
      updated_at: '2026-12-02T15:00:00.000Z',
      changed: true,
      // The registry adds no audit_incomplete: the row was written.
    });

    // The service got the classroom and the actor from the server.
    expect(mocks.setCalls).toEqual([
      {
        classroomId: 'class-x',
        gitRepoAssignmentId: SUB_A,
        body: `  ${TEXT}  `,
        actor: {
          userId: 'ta-x',
          role: 'ASSISTANT',
          tool: 'submission_feedback_update',
          impersonatedBy: null,
          clientId: 'personal-client',
          via: 'mcp',
        },
      },
    ]);
    // Stored trimmed, by the caller.
    expect(feedback.get(SUB_A)).toMatchObject({ body: TEXT, author_id: 'ta-x' });
    // The lock read is bound to the classroom.
    expect(prismaCallsFor('gitRepoAssignment', 'findFirst')[0].args).toMatchObject({
      where: { id: SUB_A, git_repo: { classroom_id: 'class-x' } },
    });

    expect(serviceRows).toHaveLength(1);
    expect(serviceRows[0]).toMatchObject({
      user_id: 'ta-x',
      classroom_id: 'class-x',
      role: 'ASSISTANT',
      resource_type: 'GIT_REPO_ASSIGNMENT',
      resource_id: SUB_A,
      action: 'UPDATE',
      data: {
        tool: 'submission_feedback_update',
        via: 'mcp',
        field: 'feedback',
        cleared: false,
        length: TEXT.length,
        previous_length: 0,
      },
    });
    expect(JSON.stringify(serviceRows)).not.toContain('recursion');
    expect(result.text).not.toContain('recursion');
  });

  it('replaces a text, and the row records the previous length only', async () => {
    const result = await call(TEACHER, {
      classroom: 'org/x',
      git_repo_assignment_id: SUB_B,
      feedback: TEXT,
    });
    expect(parse(result)).toMatchObject({ feedback_set: true, changed: true });
    expect(feedback.get(SUB_B)).toMatchObject({ body: TEXT, author_id: 'teacher-x' });
    expect(serviceRows).toHaveLength(1);
    expect(serviceRows[0].data).toMatchObject({
      cleared: false,
      length: TEXT.length,
      previous_length: 'older text'.length,
    });
    expect(JSON.stringify(serviceRows)).not.toContain('older text');
    expect(result.text).not.toContain('older text');
  });

  it('clears a text with an empty string', async () => {
    const result = await call(TEACHER, {
      classroom: 'org/x',
      git_repo_assignment_id: SUB_B,
      feedback: '',
    });
    expect(parse(result)).toEqual({
      success: true,
      submission_id: SUB_B,
      feedback_set: false,
      length: 0,
      updated_at: null,
      changed: true,
    });
    expect(feedback.has(SUB_B)).toBe(false);
    expect(serviceRows).toHaveLength(1);
    expect(serviceRows[0].data).toMatchObject({ cleared: true, length: 0, previous_length: 10 });
  });

  it('the same text again, or clearing nothing, writes nothing and records no row', async () => {
    const same = await call(TEACHER, {
      classroom: 'org/x',
      git_repo_assignment_id: SUB_B,
      feedback: 'older text',
    });
    expect(parse(same)).toMatchObject({ feedback_set: true, changed: false });
    const none = await call(TEACHER, {
      classroom: 'org/x',
      git_repo_assignment_id: SUB_A,
      feedback: '',
    });
    expect(parse(none)).toMatchObject({ feedback_set: false, changed: false });
    expect(prismaCallsFor('submissionFeedback', 'upsert')).toHaveLength(0);
    expect(prismaCallsFor('submissionFeedback', 'deleteMany')).toHaveLength(0);
    expect(serviceRows).toHaveLength(0);
    // The author and time of the stored text did not move.
    expect(feedback.get(SUB_B)?.author_id).toBe('ta-x');
  });

  it('answers audit_incomplete when the row cannot be written, the change kept', async () => {
    serviceAuditFails = true;
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await call(TEACHER, {
      classroom: 'org/x',
      git_repo_assignment_id: SUB_A,
      feedback: TEXT,
    });
    spy.mockRestore();
    expect(result.isError).toBeFalsy();
    expect(parse(result)).toMatchObject({ feedback_set: true, audit_incomplete: true });
    expect(feedback.get(SUB_A)?.body).toBe(TEXT);
  });

  it('user A vs B: only the named submission changes', async () => {
    await call(TEACHER, { classroom: 'org/x', git_repo_assignment_id: SUB_A, feedback: TEXT });
    expect(feedback.get(SUB_A)?.body).toBe(TEXT);
    expect(feedback.get(SUB_B)?.body).toBe('older text');
    expect(serviceRows.map(r => r.resource_id)).toEqual([SUB_A]);
  });

  it('an OWNER may write, and a team submission is written for every team', async () => {
    const result = await call(OWNER, {
      classroom: 'org/x',
      git_repo_assignment_id: SUB_TEAM,
      feedback: TEXT,
    });
    expect(result.isError).toBeFalsy();
    expect(serviceRows[0]).toMatchObject({ user_id: 'owner-x', role: 'OWNER' });
  });
});

// ─── Refusals ────────────────────────────────────────────────────────────────

describe('submission_feedback_update refusals', () => {
  it('classroom X vs Y: a submission of another classroom answers like a missing one', async () => {
    const foreign = await call(TEACHER, {
      classroom: 'org/x',
      git_repo_assignment_id: SUB_Y,
      feedback: TEXT,
    });
    const missing = await call(TEACHER, {
      classroom: 'org/x',
      git_repo_assignment_id: MISSING,
      feedback: TEXT,
    });
    expect(foreign.isError).toBe(true);
    expect(foreign.text).toBe(missing.text);
    expect(foreign.text).toMatch(/Submission not found in this classroom/);
    // Nothing reached the service, and Y's text is untouched.
    expect(mocks.setCalls).toHaveLength(0);
    expect(feedback.get(SUB_Y)?.body).toBe('Y text');
    expect(serviceRows).toHaveLength(0);
    // The foreign one is recorded in the caller's classroom; the missing one is not.
    expect(refusals().map(r => r.data?.reason)).toEqual(['other_classroom']);
  });

  it('a teacher of Y cannot write in X, nor reach X through Y', async () => {
    const inX = await call(viewer('teacher-y'), {
      classroom: 'org/x',
      git_repo_assignment_id: SUB_A,
      feedback: TEXT,
    });
    expect(inX.isError).toBe(true);
    expect(inX.text).toMatch(/Not a member/);
    const viaY = await call(viewer('teacher-y'), {
      classroom: 'org/y',
      git_repo_assignment_id: SUB_A,
      feedback: TEXT,
    });
    expect(viaY.isError).toBe(true);
    expect(viaY.text).toMatch(/Submission not found in this classroom/);
    expect(feedback.has(SUB_A)).toBe(false);
    expect(mocks.setCalls).toHaveLength(0);
  });

  it('a STUDENT is refused, even on their own submission', async () => {
    const result = await call(viewer(STUDENT_A), {
      classroom: 'org/x',
      git_repo_assignment_id: SUB_A,
      feedback: TEXT,
    });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/Required role: OWNER or TEACHER or ASSISTANT/);
    expect(mocks.setCalls).toHaveLength(0);
  });

  it.each([
    ['their own submission', TA_STUDENT, SUB_TA_OWN],
    ["their team's submission", TEAM_TA, SUB_TEAM],
  ])('refuses staff writing feedback on %s, recorded as self', async (_label, userId, subId) => {
    const result = await call(viewer(userId), {
      classroom: 'org/x',
      git_repo_assignment_id: subId,
      feedback: TEXT,
    });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/your own submission/);
    expect(feedback.has(subId)).toBe(false);
    expect(serviceRows).toHaveLength(0);
    expect(refusals()).toEqual([
      expect.objectContaining({
        user_id: userId,
        classroom_id: 'class-x',
        role: 'ASSISTANT',
        data: expect.objectContaining({ tool: 'submission_feedback_update', reason: 'self' }),
      }),
    ]);
  });

  it('a LOCKED classroom is read-only for the teaching team; its owner may still write', async () => {
    classrooms = [{ ...CLASS_X, status: 'LOCKED' }, CLASS_Y];
    for (const v of [TEACHER, TA]) {
      const refused = await call(v, {
        classroom: 'org/x',
        git_repo_assignment_id: SUB_A,
        feedback: TEXT,
      });
      expect(refused.isError).toBe(true);
      expect(refused.text).toMatch(/read-only/);
    }
    expect(mocks.setCalls).toHaveLength(0);

    const owner = await call(OWNER, {
      classroom: 'org/x',
      git_repo_assignment_id: SUB_A,
      feedback: TEXT,
    });
    expect(owner.isError).toBeFalsy();
    expect(feedback.get(SUB_A)?.body).toBe(TEXT);
  });

  it('Ask Moji role ceiling: a view without a teaching role is refused', async () => {
    // An assistant who is also enrolled, chatting from the student view.
    const studentView = await call(
      viewer(TA_STUDENT, { clientId: ASK_MOJI_CLIENT_ID, roleCeiling: 'STUDENT' }),
      { classroom: 'org/x', git_repo_assignment_id: SUB_A, feedback: TEXT }
    );
    expect(studentView.isError).toBe(true);
    // A teacher in the assistant view holds no role at or below it.
    const assistantView = await call(
      viewer('teacher-x', { clientId: ASK_MOJI_CLIENT_ID, roleCeiling: 'ASSISTANT' }),
      { classroom: 'org/x', git_repo_assignment_id: SUB_A, feedback: TEXT }
    );
    expect(assistantView.isError).toBe(true);
    expect(mocks.setCalls).toHaveLength(0);

    // An owner in the teacher view still may, and is recorded as TEACHER.
    const teacherView = await call(
      viewer('owner-teacher', { clientId: ASK_MOJI_CLIENT_ID, roleCeiling: 'TEACHER' }),
      { classroom: 'org/x', git_repo_assignment_id: SUB_A, feedback: TEXT }
    );
    expect(teacherView.isError).toBeFalsy();
    expect(serviceRows[0]).toMatchObject({ user_id: 'owner-teacher', role: 'TEACHER' });
  });

  it('refuses an assignment whose feedback goes on the issue, leaving a stale text alone', async () => {
    const result = await call(TEACHER, {
      classroom: 'org/x',
      git_repo_assignment_id: SUB_ISSUE,
      feedback: TEXT,
    });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/does not keep its feedback in Classmoji/);
    expect(result.text).toMatch(/issue/);
    expect(result.text).not.toContain('stale');
    expect(feedback.get(SUB_ISSUE)?.body).toBe('stale');
    expect(serviceRows).toHaveLength(0);
    // A wrong place is invalid input, not a refusal of the person.
    expect(refusals()).toHaveLength(0);
  });

  it('takes the limit after trimming: 10,000 characters and trailing whitespace are accepted', async () => {
    const text = 'x'.repeat(SUBMISSION_FEEDBACK_MAX_CHARS);
    const result = await call(TEACHER, {
      classroom: 'org/x',
      git_repo_assignment_id: SUB_A,
      feedback: `${text}  \n\n   `,
    });
    expect(result.isError).toBeFalsy();
    expect(parse(result)).toMatchObject({
      feedback_set: true,
      length: SUBMISSION_FEEDBACK_MAX_CHARS,
    });
    expect(feedback.get(SUB_A)?.body).toBe(text);
  });

  it('refuses 10,001 characters after trimming, through the service, nothing written', async () => {
    const result = await call(TEACHER, {
      classroom: 'org/x',
      git_repo_assignment_id: SUB_A,
      feedback: `  ${'x'.repeat(SUBMISSION_FEEDBACK_MAX_CHARS + 1)}  `,
    });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/at most 10000 characters/);
    expect(mocks.setCalls).toHaveLength(1);
    expect(feedback.has(SUB_A)).toBe(false);
    expect(serviceRows).toHaveLength(0);
  });

  it('bounds the transport before anything is read', async () => {
    const result = await call(TEACHER, {
      classroom: 'org/x',
      git_repo_assignment_id: SUB_A,
      feedback: 'x'.repeat(FEEDBACK_TRANSPORT_MAX_CHARS + 1),
    });
    expect(result.isError).toBe(true);
    expect(mocks.findById).not.toHaveBeenCalled();
    expect(mocks.setCalls).toHaveLength(0);
  });

  it('refuses a write while a platform admin views as the caller, recorded, before any read', async () => {
    const result = await call(viewer('teacher-x', { impersonatedBy: 'admin-1' }), {
      classroom: 'org/x',
      git_repo_assignment_id: SUB_A,
      feedback: TEXT,
    });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/read-only while viewing as someone else/);
    expect(mocks.findById).not.toHaveBeenCalled();
    expect(mocks.setCalls).toHaveLength(0);
    expect(feedback.has(SUB_A)).toBe(false);
    expect(refusals()).toEqual([
      expect.objectContaining({
        user_id: 'teacher-x',
        data: expect.objectContaining({
          tool: 'submission_feedback_update',
          reason: 'impersonating',
          impersonated_by: 'admin-1',
        }),
      }),
    ]);
  });

  it("maps the service's too_long and not_found answers", async () => {
    mocks.setOverride = async () => ({
      ok: false,
      reason: 'too_long',
      audit: { written: 0, missed: 0 },
    });
    const long = await call(TEACHER, {
      classroom: 'org/x',
      git_repo_assignment_id: SUB_A,
      feedback: TEXT,
    });
    expect(long.isError).toBe(true);
    expect(long.text).toMatch(/at most 10000 characters/);

    // Gone between the load and the write: the uniform not_found.
    mocks.setOverride = async () => ({
      ok: false,
      reason: 'not_found',
      audit: { written: 0, missed: 0 },
    });
    const gone = await call(TEACHER, {
      classroom: 'org/x',
      git_repo_assignment_id: SUB_A,
      feedback: TEXT,
    });
    expect(gone.isError).toBe(true);
    expect(gone.text).toMatch(/Submission not found in this classroom/);
  });
});
