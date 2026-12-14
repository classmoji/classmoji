/**
 * The removal block on the MCP, through the real registry:
 *   - `roster_block_lift` is the OWNER's: a TEACHER is refused by the role
 *     gate, recorded; refused under View as (`impersonating`) and for Ask
 *     Moji, which is never offered it; the registry's mutation gate applies;
 *   - the OWNER's lift goes through the service with the resolved classroom
 *     and their actor; a user with no block here answers as not found;
 *   - `get_roster` lists the blocked students to the OWNER only, never to a
 *     TEACHER (who never has the service read).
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
  findUsersByRole: vi.fn(),
  auditCreate: vi.fn(),
  nonMember: vi.fn(),
  liftBlock: vi.fn(),
  listBlockedForOwner: vi.fn(),
}));

vi.mock('@classmoji/database', async () =>
  (await import('../../__tests__/prismaSchemaStub.ts')).databaseModuleMock()
);

vi.mock('@classmoji/services', () => ({
  GitHubProvider: {},
  buildRemoveUserPayload: vi.fn(),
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
      findUsersByRole: (...a: unknown[]) => mocks.findUsersByRole(...a),
    },
    ltiBlock: {
      liftBlock: (...a: unknown[]) => mocks.liftBlock(...a),
      listBlockedForOwner: (...a: unknown[]) => mocks.listBlockedForOwner(...a),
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

const { rosterBlockLiftTool } = await import('../roster.ts');
const { getRosterTool } = await import('../reads.ts');
const { buildMcpServer, registerToolDefinition, toolAnnotations, hiddenFromClient } =
  await import('../../mcp/registry.ts');
const { resetRateLimits } = await import('../../mcp/rateLimit.ts');
const { resetPrismaStub } = await import('../../__tests__/prismaSchemaStub.ts');

const OWNER = 'owner-x';
const STUDENT = '55555555-5555-4555-8555-555555555555';
const classroomRow = (id: string, slug: string, over: Record<string, unknown> = {}) => ({
  id,
  slug,
  status: 'ACTIVE',
  is_archived: false,
  is_example: false,
  ...over,
});
let classrooms = [classroomRow('class-x', 'x')];
const MEMBERSHIPS: Array<{ classroom_id: string; user_id: string; role: Role }> = [
  { classroom_id: 'class-x', user_id: OWNER, role: 'OWNER' },
  { classroom_id: 'class-x', user_id: 'teacher-x', role: 'TEACHER' },
];
const LIFT_ARGS = { classroom: 'org/x', user_id: STUDENT };

beforeAll(() => {
  registerToolDefinition(rosterBlockLiftTool as never);
  registerToolDefinition(getRosterTool as never);
});

beforeEach(() => {
  vi.clearAllMocks();
  resetRateLimits();
  resetPrismaStub();
  classrooms = [classroomRow('class-x', 'x')];
  mocks.findAll.mockImplementation(async (where: { slug: string }) =>
    classrooms.filter(c => c.slug === where.slug)
  );
  mocks.findByClassroomAndUser.mockImplementation(
    async (classroomId: string, userId: string, roles: Role[]) => {
      const m = MEMBERSHIPS.find(
        r => r.classroom_id === classroomId && r.user_id === userId && roles.includes(r.role)
      );
      return m ? { id: `m-${classroomId}-${userId}`, ...m } : null;
    }
  );
  mocks.rolesInClassroom.mockImplementation(async (classroomId: string, userId: string) =>
    MEMBERSHIPS.filter(m => m.classroom_id === classroomId && m.user_id === userId).map(m => m.role)
  );
  mocks.findUsersByRole.mockResolvedValue([]);
  mocks.auditCreate.mockResolvedValue({ id: 'row' });
  mocks.nonMember.mockResolvedValue({ written: true });
  mocks.liftBlock.mockResolvedValue({ lifted: 2, audit: { written: 1, missed: 0 } });
  mocks.listBlockedForOwner.mockResolvedValue([
    {
      userId: STUDENT,
      name: 'Gone Student',
      image: null,
      removedAt: new Date('2026-12-01T00:00:00Z'),
      hasMembership: false,
    },
  ]);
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
  const client = new Client({ name: 'roster-block-test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    return { isError: result.isError, json: JSON.parse(result.content[0].text) };
  } finally {
    await client.close();
  }
}

const refusals = () =>
  mocks.auditCreate.mock.calls
    .map(
      ([r]) => r as { action?: string; role?: string; data?: { reason?: string; tool?: string } }
    )
    .filter(r => r.action === 'ACCESS_DENIED');

describe('roster_block_lift', () => {
  it('lifts for the OWNER, in the resolved classroom, with their actor', async () => {
    const { isError, json } = await call(viewer(OWNER), 'roster_block_lift', LIFT_ARGS);
    expect(isError).toBeFalsy();
    expect(json).toMatchObject({ success: true, user_id: STUDENT });
    expect(mocks.liftBlock).toHaveBeenCalledWith({
      classroomId: 'class-x',
      userId: STUDENT,
      actor: {
        userId: OWNER,
        role: 'OWNER',
        tool: 'roster_block_lift',
        impersonatedBy: null,
        clientId: 'personal-client',
        via: 'mcp',
      },
    });
  });

  it('answers a user with no block here as not found', async () => {
    mocks.liftBlock.mockResolvedValue({ lifted: 0, audit: { written: 0, missed: 0 } });
    const { isError, json } = await call(viewer(OWNER), 'roster_block_lift', LIFT_ARGS);
    expect(isError).toBe(true);
    expect(json.error).toBe('not_found');
  });

  it('refuses a TEACHER, recorded', async () => {
    const { isError, json } = await call(viewer('teacher-x'), 'roster_block_lift', LIFT_ARGS);
    expect(isError).toBe(true);
    expect(json.error).toBe('forbidden');
    expect(mocks.liftBlock).not.toHaveBeenCalled();
    expect(refusals()).toEqual([
      expect.objectContaining({
        role: 'TEACHER',
        data: expect.objectContaining({ tool: 'roster_block_lift' }),
      }),
    ]);
  });

  it('refuses under View as, recorded', async () => {
    const { isError, json } = await call(
      viewer(OWNER, { impersonatedBy: 'admin-1' }),
      'roster_block_lift',
      LIFT_ARGS
    );
    expect(isError).toBe(true);
    expect(json.code).toBe('IMPERSONATED');
    expect(mocks.liftBlock).not.toHaveBeenCalled();
    expect(refusals()).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ reason: 'impersonating' }) }),
    ]);
  });

  it('keeps the mutation gate (not a reader-state write)', () => {
    // The registry's gate refuses non-owners outside an ACTIVE classroom; an
    // OWNER-only tool is never relaxed from it.
    expect(rosterBlockLiftTool.scope).toBe('write');
    expect(rosterBlockLiftTool.readerState).toBeUndefined();
  });

  it('is never offered to or run for Ask Moji', async () => {
    expect(hiddenFromClient('roster_block_lift', { clientId: ASK_MOJI_CLIENT_ID })).toBe(true);
    await expect(
      call(viewer(OWNER, { clientId: ASK_MOJI_CLIENT_ID }), 'roster_block_lift', LIFT_ARGS)
    ).rejects.toThrow();
    const ctx = {
      viewer: viewer(OWNER, { clientId: ASK_MOJI_CLIENT_ID }),
      classroom: {
        classroomId: 'class-x',
        classroom: classroomRow('class-x', 'x'),
        status: 'ACTIVE',
        role: 'OWNER',
      },
    };
    await expect(rosterBlockLiftTool.handler(LIFT_ARGS, ctx as never)).rejects.toMatchObject({
      kind: 'forbidden',
      code: 'NOT_ALLOWED',
    });
    expect(mocks.liftBlock).not.toHaveBeenCalled();
  });

  it('is annotated as a reversible, repeatable write', () => {
    expect(toolAnnotations(rosterBlockLiftTool as never)).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(Buffer.byteLength(rosterBlockLiftTool.description, 'utf8')).toBeLessThan(1500);
  });
});

describe('get_roster: removed students', () => {
  it('lists them to the OWNER', async () => {
    const { json } = await call(viewer(OWNER), 'get_roster', { classroom: 'org/x' });
    expect(mocks.listBlockedForOwner).toHaveBeenCalledWith('class-x');
    expect(json.removed_students).toEqual([
      {
        user_id: STUDENT,
        name: 'Gone Student',
        removed_at: '2026-12-01T00:00:00.000Z',
        still_enrolled: false,
      },
    ]);
  });

  it('never lists them to a TEACHER', async () => {
    const { isError, json } = await call(viewer('teacher-x'), 'get_roster', { classroom: 'org/x' });
    expect(isError).toBeFalsy();
    expect(json).not.toHaveProperty('removed_students');
    expect(mocks.listBlockedForOwner).not.toHaveBeenCalled();
  });
});
