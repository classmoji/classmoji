/**
 * A call refused in a classroom writes its ACCESS_DENIED row on the way out of
 * the registry (mcp/refusalAudit.ts), and the answer is the one the caller got
 * before: a member's row with the role the refusing check read, resource
 * CLASSROOM on the classroom, and `{ via, tool, reason, client_id }`; a caller
 * with no role there gets the day's one non-member row. Validation, not found
 * in the caller's own classroom, an unknown classroom, a rate limit, an
 * upstream refusal and a refusal before any classroom is resolved write
 * nothing.
 *
 * Driven through a REAL McpServer over the in-memory transport.
 * `@classmoji/services` is mocked: classroom and membership rows are
 * hand-built, `audit.create` is a spy behind the real `record` rule, and
 * `recordNonMemberRefusal` is a spy.
 */

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { ASK_MOJI_CLIENT_ID } from '@classmoji/auth/mcp-token';
import type { Role } from '@classmoji/database/client';
import { z } from 'zod';
import type { Viewer } from '../../auth/resolveViewer.ts';

const mocks = vi.hoisted(() => ({
  findAll: vi.fn(),
  findByClassroomAndUser: vi.fn(),
  rolesInClassroom: vi.fn(),
  findPage: vi.fn(),
  auditCreate: vi.fn(),
  nonMember: vi.fn(),
  proTier: vi.fn(),
}));

vi.mock('@classmoji/auth/server', () => ({
  assertProTier: (...args: unknown[]) => mocks.proTier(...args),
}));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    classroom: {
      findAll: (...args: unknown[]) => mocks.findAll(...args),
      getClassroomForUI: (c: unknown) => c,
      getTimeZone: async () => null,
      findByUserId: async () => [],
    },
    classroomMembership: {
      findByClassroomAndUser: (...args: unknown[]) => mocks.findByClassroomAndUser(...args),
      rolesInClassroom: (...args: unknown[]) => mocks.rolesInClassroom(...args),
    },
    page: { findById: (...args: unknown[]) => mocks.findPage(...args) },
    audit: {
      create: (...args: unknown[]) => mocks.auditCreate(...args),
      recordNonMemberRefusal: (...args: unknown[]) => mocks.nonMember(...args),
      record: (row: unknown) =>
        import('../../__tests__/support/auditRecord.ts').then(m =>
          m.recordThrough(r => mocks.auditCreate(r))(row)
        ),
    },
  },
}));

const { buildMcpServer, registerResourceDefinition, registerToolDefinition } =
  await import('../registry.ts');
const { resetRateLimits } = await import('../rateLimit.ts');
const { ToolError } = await import('../errors.ts');
const { markRefusedClassroom } = await import('../refusalAudit.ts');
const { assertProTier } = await import('../../authz/proTier.ts');
const { loadPageInClassroom } = await import('../../tools/shared.ts');

const TEACHING_TEAM: Role[] = ['OWNER', 'TEACHER', 'ASSISTANT'];
const STUDENT_ONLY: Role[] = ['STUDENT'];
const OWNER_TEACHER: Role[] = ['OWNER', 'TEACHER'];
const text = (value: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value) }],
});

beforeAll(() => {
  registerToolDefinition<{ classroom: string }>({
    name: 't_staff_read',
    title: 'Staff read',
    description: 'teaching team only',
    scope: 'read',
    roles: TEACHING_TEAM,
    inputSchema: { classroom: z.string() },
    handler: async () => text({ ok: true }),
  });
  registerToolDefinition<{ classroom: string }>({
    name: 't_author_read',
    title: 'Author read',
    description: 'owner and teacher only',
    scope: 'read',
    roles: OWNER_TEACHER,
    inputSchema: { classroom: z.string() },
    handler: async () => text({ ok: true }),
  });
  registerToolDefinition<{ classroom: string }>({
    name: 't_student_read',
    title: 'Student read',
    description: 'students only',
    scope: 'read',
    roles: STUDENT_ONLY,
    inputSchema: { classroom: z.string() },
    handler: async () => text({ ok: true }),
  });
  registerToolDefinition<{ classroom: string }>({
    name: 't_third_party',
    title: 'Third party',
    description: 'a NOT_A_MEMBER about someone else, after the classroom resolved',
    scope: 'read',
    roles: TEACHING_TEAM,
    inputSchema: { classroom: z.string() },
    handler: async () => {
      throw new ToolError('forbidden', 'That person is not in this classroom', 'NOT_A_MEMBER');
    },
  });
  registerToolDefinition<{ classroom: string }>({
    name: 't_staff_write',
    title: 'Staff write',
    description: 'a write',
    scope: 'write',
    roles: TEACHING_TEAM,
    annotations: { destructive: false },
    inputSchema: { classroom: z.string() },
    handler: async () => text({ ok: true }),
  });
  registerToolDefinition<{ classroom: string }>({
    name: 't_pro_read',
    title: 'Pro read',
    description: 'a Pro-only read, through the real assertProTier',
    scope: 'read',
    roles: TEACHING_TEAM,
    inputSchema: { classroom: z.string() },
    handler: async (_args, ctx) => {
      await assertProTier(ctx);
      return text({ ok: true });
    },
  });
  registerToolDefinition<{ classroom: string; page_id: string }>({
    name: 't_page_read',
    title: 'Page read',
    description: 'a read of one page, through the real S1 loader',
    scope: 'read',
    roles: TEACHING_TEAM,
    inputSchema: { classroom: z.string(), page_id: z.string().max(40) },
    handler: async (args, ctx) => {
      const page = await loadPageInClassroom(args.page_id, ctx);
      return text({ id: page.id });
    },
  });
  registerToolDefinition<{ classroom: string }>({
    name: 't_upstream',
    title: 'Upstream',
    description: 'a forbidden answer from Github, not a refusal of ours',
    scope: 'read',
    roles: TEACHING_TEAM,
    inputSchema: { classroom: z.string() },
    handler: async () => {
      throw new ToolError('forbidden', 'Sign in to Github again', 'GITHUB_TOKEN_REVOKED');
    },
  });
  registerToolDefinition<{ classroom: string }>({
    name: 't_feature_off',
    title: 'Feature off',
    description: 'a feature switched off in the classroom',
    scope: 'read',
    roles: TEACHING_TEAM,
    inputSchema: { classroom: z.string() },
    handler: async () => {
      throw new ToolError('forbidden', 'Quizzes are not available', undefined, undefined, {
        refusal: 'feature_off',
      });
    },
  });
  registerToolDefinition<Record<string, never>>({
    name: 't_unbound',
    title: 'Unbound',
    description: 'no classroom: nothing to record a refusal in',
    scope: 'read',
    roles: null,
    inputSchema: {},
    handler: async () => {
      throw new ToolError('forbidden', 'You can delete only your own posts', undefined, undefined, {
        refusal: 'not_owner',
      });
    },
  });
  registerToolDefinition<{ classroom_id: string }>({
    name: 't_unmarked_role',
    title: 'Unmarked role',
    description: 'a role refusal raised before any context, marked with no role',
    scope: 'read',
    roles: null,
    inputSchema: { classroom_id: z.string() },
    handler: async args => {
      const error = new ToolError('forbidden', 'Required role: OWNER', 'INSUFFICIENT_ROLE');
      markRefusedClassroom(error, args.classroom_id, null);
      throw error;
    },
  });
  registerToolDefinition<{ classroom: string }>({
    name: 't_tight',
    title: 'Tight limit',
    description: 'a tool with a rate limit of one',
    scope: 'read',
    roles: TEACHING_TEAM,
    rateLimit: { capacity: 1, refillPerSecond: 0.0001 },
    inputSchema: { classroom: z.string() },
    handler: async () => text({ ok: true }),
  });
  registerResourceDefinition({
    name: 'r-staff',
    uriTemplate: 'classmoji-test://{org}/{slug}/staff',
    title: 'Staff resource',
    description: 'teaching team only',
    scope: 'read',
    roles: TEACHING_TEAM,
    handler: async () => ({ ok: true }),
  });
});

// ─── Harness ─────────────────────────────────────────────────────────────────

const CLASS_X = { id: 'class-x', slug: 'x', status: 'ACTIVE' };
const CLASS_Y = { id: 'class-y', slug: 'y', status: 'ACTIVE' };
let classrooms: Array<{ id: string; slug: string; status: string }> = [];

/** Roles held per `${classroomId}:${userId}` (findFirst semantics). */
let held: Record<string, Role[]> = {};

function viewer(userId: string, overrides: Partial<Viewer> = {}): Viewer {
  return {
    userId,
    clientId: 'personal-client',
    scopes: new Set(['read', 'write']),
    ...overrides,
  };
}

async function connect(v: Viewer) {
  const server = buildMcpServer(v);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'refusal-audit-test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

async function call(v: Viewer, name: string, args: Record<string, unknown>) {
  const client = await connect(v);
  return (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: Array<{ text: string }>;
  };
}

const answer = (result: { content: Array<{ text: string }> }) => JSON.parse(result.content[0].text);
const rows = () => mocks.auditCreate.mock.calls.map(c => c[0] as Record<string, unknown>);

/** The ACCESS_DENIED row a member's refusal writes. */
const refusalRow = (
  userId: string,
  role: Role,
  tool: string,
  reason: string,
  classroomId = 'class-x',
  extra: Record<string, unknown> = {}
) => ({
  user_id: userId,
  classroom_id: classroomId,
  role,
  resource_type: 'CLASSROOM',
  resource_id: classroomId,
  action: 'ACCESS_DENIED',
  data: { via: 'mcp', tool, reason, client_id: 'personal-client', ...extra },
});

beforeEach(() => {
  resetRateLimits();
  classrooms = [CLASS_X, CLASS_Y];
  mocks.auditCreate.mockReset();
  mocks.auditCreate.mockResolvedValue({ id: 'audit-1' });
  mocks.nonMember.mockReset();
  mocks.nonMember.mockResolvedValue(undefined);
  mocks.proTier.mockReset();
  mocks.proTier.mockResolvedValue(undefined);
  mocks.findPage.mockReset();
  mocks.findAll.mockReset();
  mocks.findAll.mockImplementation(async (where: { slug: string }) =>
    classrooms.filter(c => c.slug === where.slug)
  );
  held = {
    'class-x:owner': ['OWNER'],
    'class-x:teacher': ['TEACHER'],
    'class-x:ta': ['ASSISTANT'],
    'class-x:stu': ['STUDENT'],
    'class-x:ta-stu': ['ASSISTANT', 'STUDENT'],
    'class-x:owner-stu': ['OWNER', 'STUDENT'],
    'class-x:owner-teacher': ['OWNER', 'TEACHER'],
    'class-y:teacher-y': ['TEACHER'],
  };
  mocks.rolesInClassroom.mockReset();
  mocks.rolesInClassroom.mockImplementation(async (cid: string, uid: string) =>
    classrooms.some(c => c.id === cid) ? (held[`${cid}:${uid}`] ?? []) : null
  );
  mocks.findByClassroomAndUser.mockReset();
  mocks.findByClassroomAndUser.mockImplementation(
    async (cid: string, uid: string, roles: Role[] | null) => {
      const mine = held[`${cid}:${uid}`] ?? [];
      const match = roles ? mine.find(r => roles.includes(r)) : mine[0];
      return match ? { id: `m-${cid}-${uid}-${match}`, role: match } : null;
    }
  );
});

// ─── A member's refusal ─────────────────────────────────────────────────────

describe('a member refused', () => {
  it('for their role: one row with that role, and the answer it always had', async () => {
    const result = await call(viewer('stu'), 't_staff_read', { classroom: 'org/x' });
    expect(result.isError).toBe(true);
    expect(answer(result)).toEqual({
      error: 'forbidden',
      code: 'INSUFFICIENT_ROLE',
      message: 'Required role: OWNER or TEACHER or ASSISTANT',
    });
    expect(rows()).toEqual([refusalRow('stu', 'STUDENT', 't_staff_read', 'role')]);
    expect(mocks.nonMember).not.toHaveBeenCalled();
  });

  it('a write in a LOCKED classroom: classroom_locked', async () => {
    classrooms = [{ ...CLASS_X, status: 'LOCKED' }, CLASS_Y];
    const result = await call(viewer('teacher'), 't_staff_write', { classroom: 'org/x' });
    expect(answer(result)).toMatchObject({ error: 'forbidden', code: 'CLASSROOM_LOCKED' });
    expect(rows()).toEqual([refusalRow('teacher', 'TEACHER', 't_staff_write', 'classroom_locked')]);
  });

  it('entering an UNPUBLISHED classroom: classroom_unpublished', async () => {
    classrooms = [{ ...CLASS_X, status: 'UNPUBLISHED' }, CLASS_Y];
    const result = await call(viewer('ta'), 't_staff_read', { classroom: 'org/x' });
    expect(answer(result)).toMatchObject({ error: 'forbidden', code: 'CLASSROOM_UNPUBLISHED' });
    expect(rows()).toEqual([
      refusalRow('ta', 'ASSISTANT', 't_staff_read', 'classroom_unpublished'),
    ]);
  });

  it('several roles, UNPUBLISHED: the role the tool was entered as, not the highest held', async () => {
    // An owner who is also enrolled, calling a student-only tool: refused as
    // the STUDENT the role gate picked (an owner would have entered).
    classrooms = [{ ...CLASS_X, status: 'UNPUBLISHED' }, CLASS_Y];
    const result = await call(viewer('owner-stu'), 't_student_read', { classroom: 'org/x' });
    expect(answer(result)).toEqual({
      error: 'forbidden',
      code: 'CLASSROOM_UNPUBLISHED',
      message: 'This class has been unpublished by the owner.',
    });
    expect(rows()).toEqual([
      refusalRow('owner-stu', 'STUDENT', 't_student_read', 'classroom_unpublished'),
    ]);
  });

  it('several roles, none admitted: the highest one held', async () => {
    const result = await call(viewer('ta-stu'), 't_author_read', { classroom: 'org/x' });
    expect(answer(result)).toEqual({
      error: 'forbidden',
      code: 'INSUFFICIENT_ROLE',
      message: 'Required role: OWNER or TEACHER',
    });
    expect(rows()).toEqual([refusalRow('ta-stu', 'ASSISTANT', 't_author_read', 'role')]);
  });

  it('a NOT_A_MEMBER about someone else, after the classroom resolved: nothing', async () => {
    const result = await call(viewer('teacher'), 't_third_party', { classroom: 'org/x' });
    expect(answer(result)).toEqual({
      error: 'forbidden',
      code: 'NOT_A_MEMBER',
      message: 'That person is not in this classroom',
    });
    expect(rows()).toEqual([]);
    expect(mocks.nonMember).not.toHaveBeenCalled();
  });

  it("the classroom's plan (the real assertProTier): plan", async () => {
    mocks.proTier.mockRejectedValue(new Response('no', { status: 403 }));
    const result = await call(viewer('teacher'), 't_pro_read', { classroom: 'org/x' });
    expect(answer(result)).toEqual({
      error: 'forbidden',
      message: 'This feature requires a Pro subscription',
    });
    expect(rows()).toEqual([refusalRow('teacher', 'TEACHER', 't_pro_read', 'plan')]);
  });

  it('a feature switched off: feature_off', async () => {
    const result = await call(viewer('teacher'), 't_feature_off', { classroom: 'org/x' });
    expect(answer(result)).toEqual({ error: 'forbidden', message: 'Quizzes are not available' });
    expect(rows()).toEqual([refusalRow('teacher', 'TEACHER', 't_feature_off', 'feature_off')]);
  });

  it("a page of another classroom: other_classroom, answered as not found, never the page's id", async () => {
    mocks.findPage.mockResolvedValue({ id: 'page-of-y', classroom_id: 'class-y' });
    const foreign = await call(viewer('teacher'), 't_page_read', {
      classroom: 'org/x',
      page_id: 'page-of-y',
    });
    mocks.findPage.mockResolvedValue(null);
    const missing = await call(viewer('teacher'), 't_page_read', {
      classroom: 'org/x',
      page_id: 'page-gone',
    });
    // The two answers are the same.
    expect(answer(foreign)).toEqual({
      error: 'not_found',
      message: 'Page not found in this classroom',
    });
    expect(answer(missing)).toEqual(answer(foreign));
    // Only the foreign one is recorded, in the caller's classroom.
    expect(rows()).toEqual([refusalRow('teacher', 'TEACHER', 't_page_read', 'other_classroom')]);
    expect(JSON.stringify(rows())).not.toContain('page-of-y');
  });

  it('a resource read: the resource name is the tool', async () => {
    const client = await connect(viewer('stu'));
    await expect(client.readResource({ uri: 'classmoji-test://org/x/staff' })).rejects.toThrow(
      /Required role/
    );
    expect(rows()).toEqual([refusalRow('stu', 'STUDENT', 'r-staff', 'role')]);
  });

  it('under View as, the row carries the admin', async () => {
    await call(viewer('stu', { impersonatedBy: 'admin-1' }), 't_staff_read', {
      classroom: 'org/x',
    });
    expect(rows()).toEqual([
      refusalRow('stu', 'STUDENT', 't_staff_read', 'role', 'class-x', {
        impersonated_by: 'admin-1',
      }),
    ]);
  });
});

// ─── Role ceiling (Ask Moji) ─────────────────────────────────────────────────

describe('the Ask Moji role ceiling', () => {
  const askMoji = (userId: string, roleCeiling: Role) =>
    viewer(userId, { clientId: ASK_MOJI_CLIENT_ID, roleCeiling });

  it('none of the roles held admitted: the highest one held', async () => {
    // An assistant who is also enrolled, chatting from the student view.
    const result = await call(askMoji('ta-stu', 'STUDENT'), 't_author_read', {
      classroom: 'org/x',
    });
    expect(answer(result)).toMatchObject({ error: 'forbidden', code: 'INSUFFICIENT_ROLE' });
    expect(rows()).toEqual([
      {
        ...refusalRow('ta-stu', 'ASSISTANT', 't_author_read', 'role'),
        data: { via: 'mcp', tool: 't_author_read', reason: 'role', client_id: ASK_MOJI_CLIENT_ID },
      },
    ]);
  });

  it('several roles above the ceiling: role_ceiling, with the highest one the tool admits', async () => {
    const result = await call(askMoji('owner-teacher', 'ASSISTANT'), 't_author_read', {
      classroom: 'org/x',
    });
    expect(answer(result)).toEqual({
      error: 'forbidden',
      code: 'INSUFFICIENT_ROLE',
      message: 'Not available in the assistant view of this classroom',
    });
    expect(rows()).toEqual([
      {
        ...refusalRow('owner-teacher', 'OWNER', 't_author_read', 'role_ceiling'),
        data: {
          via: 'mcp',
          tool: 't_author_read',
          reason: 'role_ceiling',
          client_id: ASK_MOJI_CLIENT_ID,
        },
      },
    ]);
  });

  it('a role held but above the ceiling: role_ceiling, with the role held', async () => {
    const result = await call(askMoji('teacher', 'STUDENT'), 't_staff_read', {
      classroom: 'org/x',
    });
    expect(answer(result)).toEqual({
      error: 'forbidden',
      code: 'INSUFFICIENT_ROLE',
      message: 'Not available in the student view of this classroom',
    });
    expect(rows()).toEqual([
      {
        ...refusalRow('teacher', 'TEACHER', 't_staff_read', 'role_ceiling'),
        data: {
          via: 'mcp',
          tool: 't_staff_read',
          reason: 'role_ceiling',
          client_id: ASK_MOJI_CLIENT_ID,
        },
      },
    ]);
  });
});

// ─── Someone with no role in the classroom ──────────────────────────────────

describe('a caller with no role in the classroom', () => {
  it('gets the one non-member row, in the classroom they asked for, nothing else', async () => {
    // A teacher of Y asking for X.
    const result = await call(viewer('teacher-y'), 't_staff_read', { classroom: 'org/x' });
    expect(answer(result)).toEqual({
      error: 'forbidden',
      code: 'NOT_A_MEMBER',
      message: 'Not a member of this classroom',
    });
    expect(mocks.nonMember).toHaveBeenCalledTimes(1);
    expect(mocks.nonMember).toHaveBeenCalledWith({ userId: 'teacher-y', classroomId: 'class-x' });
    expect(rows()).toEqual([]);
  });

  it('under View as, the admin is passed on', async () => {
    await call(viewer('nobody', { impersonatedBy: 'admin-1' }), 't_staff_read', {
      classroom: 'org/y',
    });
    expect(mocks.nonMember).toHaveBeenCalledWith({
      userId: 'nobody',
      classroomId: 'class-y',
      impersonatedBy: 'admin-1',
    });
  });

  it('classroom X vs Y: a member of X refused in Y is a non-member there, nothing in X', async () => {
    await call(viewer('teacher'), 't_staff_read', { classroom: 'org/y' });
    expect(mocks.nonMember).toHaveBeenCalledWith({ userId: 'teacher', classroomId: 'class-y' });
    expect(rows()).toEqual([]);
  });
});

// ─── A refusal raised before the context, with no role marked ───────────────

describe('a refusal marked with no role that is not NOT_A_MEMBER', () => {
  it('a member: their roles are read, and the member row has their highest role', async () => {
    const result = await call(viewer('owner-stu'), 't_unmarked_role', { classroom_id: 'class-x' });

    expect(answer(result)).toEqual({
      error: 'forbidden',
      code: 'INSUFFICIENT_ROLE',
      message: 'Required role: OWNER',
    });
    expect(mocks.rolesInClassroom).toHaveBeenCalledExactlyOnceWith('class-x', 'owner-stu');
    expect(rows()).toEqual([refusalRow('owner-stu', 'OWNER', 't_unmarked_role', 'role')]);
    expect(mocks.nonMember).not.toHaveBeenCalled();
  });

  it('classroom X vs Y: a member of X refused in Y is the non-member row in Y', async () => {
    await call(viewer('teacher'), 't_unmarked_role', { classroom_id: 'class-y' });

    expect(mocks.rolesInClassroom).toHaveBeenCalledWith('class-y', 'teacher');
    expect(rows()).toEqual([]);
    expect(mocks.nonMember).toHaveBeenCalledExactlyOnceWith({
      userId: 'teacher',
      classroomId: 'class-y',
    });
  });

  it('an unknown classroom: nothing', async () => {
    const result = await call(viewer('teacher'), 't_unmarked_role', { classroom_id: 'class-z' });

    expect(answer(result)).toMatchObject({ error: 'forbidden', code: 'INSUFFICIENT_ROLE' });
    expect(rows()).toEqual([]);
    expect(mocks.nonMember).not.toHaveBeenCalled();
  });

  it('a NOT_A_MEMBER refusal never reads the roles', async () => {
    await call(viewer('teacher-y'), 't_staff_read', { classroom: 'org/x' });
    expect(mocks.rolesInClassroom).not.toHaveBeenCalled();
  });
});

// ─── What writes nothing ─────────────────────────────────────────────────────

describe('writes nothing', () => {
  const nothing = () => {
    expect(rows()).toEqual([]);
    expect(mocks.nonMember).not.toHaveBeenCalled();
  };

  it('for an unknown classroom', async () => {
    const result = await call(viewer('teacher'), 't_staff_read', { classroom: 'org/nope' });
    expect(answer(result)).toMatchObject({ error: 'not_found' });
    nothing();
  });

  it('for invalid input (a bad reference, an undeclared argument)', async () => {
    const bad = await call(viewer('teacher'), 't_staff_read', { classroom: 'no-slash' });
    expect(bad.isError).toBe(true);
    const extra = await call(viewer('stu'), 't_staff_read', { classroom: 'org/x', extra: 1 });
    expect(extra.isError).toBe(true);
    nothing();
  });

  it('for not found inside the caller’s own classroom', async () => {
    mocks.findPage.mockResolvedValue(null);
    const result = await call(viewer('teacher'), 't_page_read', {
      classroom: 'org/x',
      page_id: 'page-gone',
    });
    expect(answer(result)).toMatchObject({ error: 'not_found' });
    nothing();
  });

  it('for a rate limit', async () => {
    await call(viewer('teacher'), 't_tight', { classroom: 'org/x' });
    // The bucket is reset per call by the harness; drain it in one server.
    const client = await connect(viewer('teacher'));
    await client.callTool({ name: 't_tight', arguments: { classroom: 'org/x' } });
    const limited = (await client.callTool({
      name: 't_tight',
      arguments: { classroom: 'org/x' },
    })) as { content: Array<{ text: string }> };
    expect(answer(limited)).toMatchObject({ error: 'rate_limited' });
    nothing();
  });

  it('for an upstream refusal that names no reason of ours', async () => {
    const result = await call(viewer('teacher'), 't_upstream', { classroom: 'org/x' });
    expect(answer(result)).toMatchObject({ error: 'forbidden', code: 'GITHUB_TOKEN_REVOKED' });
    nothing();
  });

  it('for a refusal before any classroom: the token scope, a tool with no classroom', async () => {
    const readOnly = viewer('teacher', { scopes: new Set(['read']) });
    const client = await connect(readOnly);
    // Not even listed for a read-only token: the SDK refuses it.
    await expect(
      client.callTool({ name: 't_staff_write', arguments: { classroom: 'org/x' } })
    ).rejects.toThrow(/not found/);
    const unbound = await call(viewer('teacher'), 't_unbound', {});
    expect(answer(unbound)).toMatchObject({ error: 'forbidden' });
    nothing();
  });

  it('for a successful call', async () => {
    const result = await call(viewer('teacher'), 't_staff_read', { classroom: 'org/x' });
    expect(result.isError).toBeFalsy();
    nothing();
  });
});

// ─── The answer does not depend on the row ──────────────────────────────────

describe('a failed write', () => {
  it('leaves the refusal exactly as it was (database error on both tries)', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.auditCreate.mockRejectedValue(new Error('database away'));
    const result = await call(viewer('stu'), 't_staff_read', { classroom: 'org/x' });
    expect(answer(result)).toEqual({
      error: 'forbidden',
      code: 'INSUFFICIENT_ROLE',
      message: 'Required role: OWNER or TEACHER or ASSISTANT',
    });
    expect(mocks.auditCreate).toHaveBeenCalledTimes(2);
    quiet.mockRestore();
  });

  it('leaves it as it was when the non-member write throws', async () => {
    const quiet = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.findByClassroomAndUser.mockResolvedValue(null);
    mocks.nonMember.mockRejectedValue(new Error('database away'));
    const again = await call(viewer('stranger'), 't_staff_read', { classroom: 'org/x' });
    expect(answer(again)).toEqual({
      error: 'forbidden',
      code: 'NOT_A_MEMBER',
      message: 'Not a member of this classroom',
    });
    quiet.mockRestore();
  });
});

// ─── Repeats ─────────────────────────────────────────────────────────────────

describe('repeats', () => {
  it('a repeated refusal is the identical row (the audit service counts it on the first)', async () => {
    for (let i = 0; i < 3; i++) {
      await call(viewer('stu'), 't_staff_read', { classroom: 'org/x' });
    }
    const written = rows();
    expect(written).toHaveLength(3);
    expect(written[1]).toEqual(written[0]);
    expect(written[2]).toEqual(written[0]);
  });

  it('one refusal is one row', async () => {
    await call(viewer('ta'), 't_author_read', { classroom: 'org/x' });
    expect(rows()).toHaveLength(1);
    expect(mocks.nonMember).not.toHaveBeenCalled();
  });
});
