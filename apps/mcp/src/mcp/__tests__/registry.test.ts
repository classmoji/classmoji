/**
 * Unit tests for the registry enforcement pipeline (S5, S6, S7 + plan §4).
 *
 * Fake tools are registered and driven through a REAL McpServer over the
 * SDK's in-memory transport, so what's asserted is exactly what a client
 * sees: scope-filtered registration, the call-time enforcement order
 * (scope → rate limit → classroom/role → mutation gate), and structured
 * isError results for every failure mode.
 *
 * `@classmoji/services` is mocked (factory idiom per packages/services
 * __tests__) so classroom/membership lookups are hand-built rows — the
 * DECISIONS under test (pure gates, ordering) all run for real.
 */

import { readFileSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { z } from 'zod';
import type { Viewer } from '../../auth/resolveViewer.ts';

const findAll = vi.fn();
const findByClassroomAndUser = vi.fn();
const getClassroomTimeZone = vi.fn();
const findByUserId = vi.fn();

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    classroom: {
      findAll: (...args: unknown[]) => findAll(...args),
      // Sanitization itself is the webapp service's concern; identity is fine here.
      getClassroomForUI: (c: unknown) => c,
      getTimeZone: (...args: unknown[]) => getClassroomTimeZone(...args),
      findByUserId: (...args: unknown[]) => findByUserId(...args),
    },
    classroomMembership: {
      findByClassroomAndUser: (...args: unknown[]) => findByClassroomAndUser(...args),
    },
  },
}));

const { buildMcpServer, registerResourceDefinition, registerToolDefinition, toolAnnotations } =
  await import('../registry.ts');
const { countJsonElements, MAX_TOOL_INPUT_ELEMENTS } = await import('../inputLimits.ts');
const { resetRateLimits } = await import('../rateLimit.ts');

/** Minimal def stub — toolAnnotations only reads `.scope` and `.annotations`. */
function annotationsOf(
  scope: 'read' | 'write',
  annotations?: { destructive?: boolean; idempotent?: boolean; openWorld?: boolean }
) {
  return toolAnnotations({ scope, annotations } as Parameters<typeof toolAnnotations>[0]);
}

// ─── Fake tools ──────────────────────────────────────────────────────────────

const throwingHandlerError = new Error('secret internal detail: db password is hunter2');
let writeHandlerCalls = 0;
let readerStateCalls = 0;
let bulkHandlerCalls = 0;
let stringsHandlerCalls = 0;

beforeAll(() => {
  registerToolDefinition({
    name: 't_read_plain',
    title: 'Read plain',
    description: 'read-scope, no classroom binding',
    scope: 'read',
    roles: null,
    inputSchema: {},
    handler: async () => ({ content: [{ type: 'text', text: 'read-ok' }] }),
  });

  registerToolDefinition({
    name: 't_write_plain',
    title: 'Write plain',
    description: 'write-scope, no classroom binding',
    scope: 'write',
    roles: null,
    inputSchema: {},
    handler: async () => ({ content: [{ type: 'text', text: 'write-ok' }] }),
  });

  registerToolDefinition<{ classroom: string }>({
    name: 't_read_classroom',
    title: 'Read classroom',
    description: 'read-scope, teaching-team gated',
    scope: 'read',
    roles: ['OWNER', 'TEACHER', 'ASSISTANT'],
    inputSchema: { classroom: z.string() },
    handler: async (_args, ctx) => ({
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            classroomId: ctx.classroom?.classroomId,
            role: ctx.classroom?.role,
          }),
        },
      ],
    }),
  });

  registerToolDefinition<{ classroom: string }>({
    name: 't_write_classroom',
    title: 'Write classroom',
    description: 'write-scope, any-member classroom mutation',
    scope: 'write',
    roles: ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'],
    inputSchema: { classroom: z.string() },
    handler: async () => {
      writeHandlerCalls += 1;
      return { content: [{ type: 'text', text: 'mutated' }] };
    },
  });

  registerToolDefinition<{ classroom: string }>({
    name: 't_reader_state',
    title: 'Reader state',
    description: "write-scope, the caller's own reader state",
    scope: 'write',
    roles: ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'],
    readerState: true,
    inputSchema: { classroom: z.string() },
    handler: async () => {
      readerStateCalls += 1;
      return { content: [{ type: 'text', text: 'noted' }] };
    },
  });

  registerToolDefinition({
    name: 't_throws',
    title: 'Throws',
    description: 'handler throws a raw Error (S5)',
    scope: 'read',
    roles: null,
    inputSchema: {},
    handler: async () => {
      throw throwingHandlerError;
    },
  });

  registerToolDefinition<{ code?: string }>({
    name: 't_service_refusal',
    title: 'Service refusal',
    description: 'handler throws a coded service error (SlideKindError-shaped)',
    scope: 'read',
    roles: null,
    inputSchema: { code: z.string().optional() },
    handler: async args => {
      // The shape `SlideKindError` / `SlideSourceError` actually arrive in:
      // an Error with a machine-readable `code` and a sentence meant for the
      // caller. Matched structurally by the registry, so the real classes do
      // not have to be imported (and the deck engine with them).
      throw Object.assign(
        new Error('Editing deck content is only available for slide decks (this slide is a file).'),
        { code: args.code ?? 'SLIDE_KIND_MISMATCH', status: 409, name: 'SlideKindError' }
      );
    },
  });

  registerToolDefinition({
    name: 't_wrapped_refusal',
    title: 'Wrapped service refusal',
    description: 'handler throws an error whose CAUSE carries the coded refusal',
    scope: 'read',
    roles: null,
    inputSchema: {},
    handler: async () => {
      throw new Error('slide_update failed', {
        cause: Object.assign(new Error('Team editing and speaker notes are deck-only settings.'), {
          code: 'SLIDE_KIND_MISMATCH',
        }),
      });
    },
  });

  registerToolDefinition({
    name: 't_limited',
    title: 'Limited',
    description: 'capacity-1 bucket, no refill',
    scope: 'read',
    roles: null,
    inputSchema: {},
    rateLimit: { capacity: 1, refillPerSecond: 0 },
    handler: async () => ({ content: [{ type: 'text', text: 'limited-ok' }] }),
  });

  registerToolDefinition<{ classroom: string }>({
    name: 't_read_deadline',
    title: 'Read a deadline',
    description: 'classroom-bound read that returns timestamps',
    scope: 'read',
    roles: ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'],
    inputSchema: { classroom: z.string() },
    handler: async () => ({
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              title: 'Landing Page Part 1',
              student_deadline: '2026-09-21T03:59:00.000Z',
              occurrence_date: '2026-09-21T00:00:00.000Z',
              updated_at: '2026-09-10T12:00:00.000Z',
            },
            null,
            2
          ),
        },
      ],
    }),
  });

  registerToolDefinition<{ classroom: string }>({
    name: 't_read_member_role',
    title: 'Read member role',
    description: 'read-scope, any-member gated, echoes the resolved role',
    scope: 'read',
    roles: ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'],
    inputSchema: { classroom: z.string() },
    handler: async (_args, ctx) => ({
      content: [{ type: 'text', text: JSON.stringify({ role: ctx.classroom?.role }) }],
    }),
  });

  // Classroom-bound resources for the role-ceiling tests: one teaching-team,
  // one any-member, both echoing the role the registry resolved.
  registerResourceDefinition({
    name: 'r_staff',
    uriTemplate: 'classmoji-test://{org}/{slug}/staff',
    title: 'Staff resource',
    description: 'teaching-team gated',
    scope: 'read',
    roles: ['OWNER', 'TEACHER', 'ASSISTANT'],
    handler: async (_vars, ctx) => ({ role: ctx.classroom?.role }),
  });
  registerResourceDefinition({
    name: 'r_member',
    uriTemplate: 'classmoji-test://{org}/{slug}/member',
    title: 'Member resource',
    description: 'any-member gated',
    scope: 'read',
    roles: ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'],
    handler: async (_vars, ctx) => ({ role: ctx.classroom?.role }),
  });

  // A resource that names no classroom, for the confined-token checks.
  registerResourceDefinition({
    name: 'r_account',
    uriTemplate: 'classmoji-test://account',
    title: 'Account resource',
    description: 'no classroom binding',
    scope: 'read',
    roles: null,
    handler: async () => ({ ok: true }),
  });

  // Registry defense-in-depth guard for a missing classroom arg: the zod
  // schema must let the argument through so the registry's own check runs.
  registerToolDefinition<{ classroom?: string }>({
    name: 't_optional_classroom',
    title: 'Optional classroom',
    description: 'role-gated but schema-optional classroom (registry guard probe)',
    scope: 'read',
    roles: ['OWNER'],
    inputSchema: { classroom: z.string().optional() },
    handler: async () => ({ content: [{ type: 'text', text: 'never' }] }),
  });

  // page_content_apply-shaped arguments, with a schema that accepts any ops,
  // for the tool-input size limit. No roles, so `classroom` is just data.
  registerToolDefinition<{ ops: unknown[] }>({
    name: 't_bulk_ops',
    title: 'Bulk ops',
    description: 'accepts page_content_apply-shaped arguments of any size',
    scope: 'write',
    roles: null,
    inputSchema: {
      classroom: z.string(),
      page_id: z.string(),
      expected_sha: z.string().optional(),
      ops: z.array(z.unknown()),
    },
    handler: async args => {
      bulkHandlerCalls += 1;
      return { content: [{ type: 'text', text: `ops:${args.ops.length}` }] };
    },
  });

  // A schema that fails once per bad element, for the bounded messages.
  registerToolDefinition<{ items: string[] }>({
    name: 't_strings',
    title: 'Strings',
    description: 'accepts an array of strings',
    scope: 'read',
    roles: null,
    inputSchema: { items: z.array(z.string()) },
    handler: async () => {
      stringsHandlerCalls += 1;
      return { content: [{ type: 'text', text: 'ok' }] };
    },
  });
});

// ─── Harness ─────────────────────────────────────────────────────────────────

let viewerSeq = 0;

function makeViewer(scopes: string[], userId?: string): Viewer {
  viewerSeq += 1;
  return {
    userId: userId ?? `user-${viewerSeq}`,
    clientId: 'test-client',
    scopes: new Set(scopes),
  };
}

async function connectClient(viewer: Viewer) {
  const server = buildMcpServer(viewer);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'registry-test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

/**
 * One JSON-RPC request to a fresh server for `viewer`, after initialize, over
 * the in-memory transport without the SDK client: the answer as it is sent.
 */
async function rawRequest(viewer: Viewer, method: string, params: object = {}) {
  const server = buildMcpServer(viewer);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const answers = new Map<number, (message: unknown) => void>();
  clientTransport.onmessage = message => {
    const id = (message as { id?: unknown }).id;
    if (typeof id === 'number') answers.get(id)?.(message);
  };
  await server.connect(serverTransport);
  await clientTransport.start();
  const send = (id: number, method: string, params: object) =>
    new Promise(resolve => {
      answers.set(id, resolve);
      void clientTransport.send({ jsonrpc: '2.0', id, method, params } as never);
    });
  await send(1, 'initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'raw', version: '0' },
  });
  await clientTransport.send({ jsonrpc: '2.0', method: 'notifications/initialized' } as never);
  const answer = await send(2, method, params);
  await clientTransport.close();
  return answer;
}

interface ToolCallResult {
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
}

async function callTool(client: Client, name: string, args: Record<string, unknown> = {}) {
  return (await client.callTool({ name, arguments: args })) as unknown as ToolCallResult;
}

function parseErrorResult(result: ToolCallResult): {
  error: string;
  code?: string;
  message: string;
} {
  expect(result.isError).toBe(true);
  expect(result.content[0]?.type).toBe('text');
  return JSON.parse(result.content[0].text);
}

const CLASSROOM_ROW = { id: 'classroom-1', status: 'ACTIVE', slug: 'cs101-fall-2025' };

/** Configure the mocked lookups: classroom row + the caller's membership role. */
function mockClassroom({
  status = 'ACTIVE',
  memberRole = null,
}: {
  status?: string;
  memberRole?: string | null;
}) {
  findAll.mockResolvedValue([{ ...CLASSROOM_ROW, status }]);
  findByClassroomAndUser.mockImplementation(
    async (_classroomId: string, _userId: string, roles: string[] | null) => {
      if (!memberRole) return null;
      if (roles && !roles.includes(memberRole)) return null;
      return { id: 'membership-1', role: memberRole };
    }
  );
}

beforeEach(() => {
  resetRateLimits();
  findAll.mockReset();
  findByClassroomAndUser.mockReset();
  getClassroomTimeZone.mockReset();
  getClassroomTimeZone.mockResolvedValue(null);
  findByUserId.mockReset();
  writeHandlerCalls = 0;
  readerStateCalls = 0;
  bulkHandlerCalls = 0;
  stringsHandlerCalls = 0;
});

// ─── Registration validation ────────────────────────────────────────────────

describe('registerToolDefinition validation', () => {
  it('rejects duplicate tool names at startup', () => {
    expect(() =>
      registerToolDefinition({
        name: 't_read_plain',
        title: 'dup',
        description: 'dup',
        scope: 'read',
        roles: null,
        inputSchema: {},
        handler: async () => ({ content: [] }),
      })
    ).toThrow(/duplicate tool definition/);
  });

  it('rejects a role-gated tool whose schema has no classroom argument', () => {
    expect(() =>
      registerToolDefinition({
        name: 't_bad_no_classroom',
        title: 'bad',
        description: 'roles without classroom arg',
        scope: 'read',
        roles: ['OWNER'],
        inputSchema: {},
        handler: async () => ({ content: [] }),
      })
    ).toThrow(/no 'classroom' argument/);
  });

  it('rejects readerState on anything but a classroom-bound write', () => {
    for (const [name, scope, roles] of [
      ['t_bad_reader_read', 'read', ['STUDENT']],
      ['t_bad_reader_unbound', 'write', null],
    ] as const) {
      expect(() =>
        registerToolDefinition({
          name,
          title: 'bad',
          description: 'readerState misuse',
          scope,
          roles,
          readerState: true,
          inputSchema: roles ? { classroom: z.string() } : {},
          handler: async () => ({ content: [] }),
        })
      ).toThrow(/readerState/);
    }
  });
});

// ─── S7: scope-filtered registration ─────────────────────────────────────────

describe('scope-filtered registration (S7)', () => {
  it('a token with only identity scopes sees ZERO tools', async () => {
    // With no read/write scope, NO tool is registered, so the McpServer never
    // advertises the `tools` capability at all: on the wire, tools/list is
    // -32601 Method not found. (The SDK client turns that into an empty list.)
    // Either way the surface is empty (S7).
    const viewer = makeViewer(['openid', 'profile', 'email']);
    const answer = await rawRequest(viewer, 'tools/list');
    expect(answer).toMatchObject({ jsonrpc: '2.0', error: { code: -32601 } });
    expect(answer).not.toHaveProperty('result');

    const client = await connectClient(viewer);
    expect((await client.listTools()).tools).toEqual([]);
  });

  it('a read-only token sees read tools but no write tools', async () => {
    const client = await connectClient(makeViewer(['read']));
    const names = (await client.listTools()).tools.map(t => t.name);
    expect(names).toContain('t_read_plain');
    expect(names).toContain('t_read_classroom');
    expect(names).not.toContain('t_write_plain');
    expect(names).not.toContain('t_write_classroom');
  });

  it('a read+write token sees both', async () => {
    const client = await connectClient(makeViewer(['read', 'write']));
    const names = (await client.listTools()).tools.map(t => t.name);
    expect(names).toContain('t_read_plain');
    expect(names).toContain('t_write_plain');
  });
});

// ─── Enforcement order: scope → rate limit → classroom/role → mutation ──────

describe('call-time enforcement order', () => {
  it('rejects a missing scope BEFORE consuming the rate-limit bucket', async () => {
    // t_limited has a capacity-1, zero-refill bucket. Register with the scope
    // present, then revoke it from the (mutable) Set to trigger the call-time
    // defense-in-depth check.
    const viewer = makeViewer(['read']);
    const client = await connectClient(viewer);

    (viewer.scopes as Set<string>).delete('read');
    const denied = parseErrorResult(await callTool(client, 't_limited'));
    expect(denied.error).toBe('forbidden');
    expect(denied.message).toMatch(/requires the 'read' scope/);

    // The forbidden call must NOT have consumed the single bucket token:
    // with the scope restored, the very next call succeeds.
    (viewer.scopes as Set<string>).add('read');
    const allowed = await callTool(client, 't_limited');
    expect(allowed.isError).toBeFalsy();
    expect(allowed.content[0].text).toBe('limited-ok');
  });

  it('returns a structured rate_limited error once the bucket is exhausted (S6)', async () => {
    const client = await connectClient(makeViewer(['read']));

    const first = await callTool(client, 't_limited');
    expect(first.isError).toBeFalsy();

    const second = parseErrorResult(await callTool(client, 't_limited'));
    expect(second.error).toBe('rate_limited');
    expect(second.message).toMatch(/rate limit/i);
  });

  it('rate limit is per-user: one user exhausting a tool does not affect another', async () => {
    const clientA = await connectClient(makeViewer(['read'], 'rl-user-a'));
    const clientB = await connectClient(makeViewer(['read'], 'rl-user-b'));

    await callTool(clientA, 't_limited');
    expect(parseErrorResult(await callTool(clientA, 't_limited')).error).toBe('rate_limited');

    const other = await callTool(clientB, 't_limited');
    expect(other.isError).toBeFalsy();
  });
});

// ─── Classroom + role resolution ─────────────────────────────────────────────

describe('classroom-bound tools', () => {
  const REF = 'dev-org/cs101-fall-2025';

  it('hands the handler a resolved ClassroomContext (id + satisfying role)', async () => {
    mockClassroom({ status: 'ACTIVE', memberRole: 'ASSISTANT' });
    const client = await connectClient(makeViewer(['read']));

    const result = await callTool(client, 't_read_classroom', { classroom: REF });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content[0].text)).toEqual({
      classroomId: 'classroom-1',
      role: 'ASSISTANT',
    });
  });

  it('denies insufficient role with a structured forbidden error (S4)', async () => {
    // STUDENT calling a teaching-team tool.
    mockClassroom({ status: 'ACTIVE', memberRole: 'STUDENT' });
    const client = await connectClient(makeViewer(['read']));

    const denied = parseErrorResult(await callTool(client, 't_read_classroom', { classroom: REF }));
    expect(denied.error).toBe('forbidden');
    expect(denied.code).toBe('INSUFFICIENT_ROLE');
  });

  it('distinguishes non-members from insufficient roles', async () => {
    mockClassroom({ status: 'ACTIVE', memberRole: null });
    const client = await connectClient(makeViewer(['read']));

    const denied = parseErrorResult(await callTool(client, 't_read_classroom', { classroom: REF }));
    expect(denied.error).toBe('forbidden');
    expect(denied.code).toBe('NOT_A_MEMBER');
  });

  it('returns not_found for an unknown classroom', async () => {
    findAll.mockResolvedValue([]);
    const client = await connectClient(makeViewer(['read']));

    const denied = parseErrorResult(await callTool(client, 't_read_classroom', { classroom: REF }));
    expect(denied.error).toBe('not_found');
  });

  it('returns invalid_params for a malformed classroom reference', async () => {
    const client = await connectClient(makeViewer(['read']));
    const denied = parseErrorResult(
      await callTool(client, 't_read_classroom', { classroom: 'no-slash-here' })
    );
    expect(denied.error).toBe('invalid_params');
  });

  it('returns invalid_params when the classroom argument is missing entirely', async () => {
    const client = await connectClient(makeViewer(['read']));
    const denied = parseErrorResult(await callTool(client, 't_optional_classroom'));
    expect(denied.error).toBe('invalid_params');
    expect(denied.message).toMatch(/'classroom' argument/);
  });

  it('blocks non-owner ENTRY to an UNPUBLISHED classroom even for reads', async () => {
    mockClassroom({ status: 'UNPUBLISHED', memberRole: 'TEACHER' });
    const client = await connectClient(makeViewer(['read']));

    const denied = parseErrorResult(await callTool(client, 't_read_classroom', { classroom: REF }));
    expect(denied.error).toBe('forbidden');
    expect(denied.code).toBe('CLASSROOM_UNPUBLISHED');
  });

  it('lets the OWNER into an UNPUBLISHED classroom', async () => {
    mockClassroom({ status: 'UNPUBLISHED', memberRole: 'OWNER' });
    const client = await connectClient(makeViewer(['read']));

    const result = await callTool(client, 't_read_classroom', { classroom: REF });
    expect(result.isError).toBeFalsy();
  });

  it('does NOT block reads on a LOCKED classroom (locked ≠ unpublished)', async () => {
    mockClassroom({ status: 'LOCKED', memberRole: 'TEACHER' });
    const client = await connectClient(makeViewer(['read']));

    const result = await callTool(client, 't_read_classroom', { classroom: REF });
    expect(result.isError).toBeFalsy();
  });
});

// ─── Role ceiling (Ask Moji's view) ──────────────────────────────────────────

describe('role ceiling on tools and resources', () => {
  const REF = 'dev-org/cs101-fall-2025';
  const STAFF_URI = 'classmoji-test://dev-org/cs101-fall-2025/staff';
  const MEMBER_URI = 'classmoji-test://dev-org/cs101-fall-2025/member';

  /** A TA who is also enrolled as a student (unordered findFirst: ASSISTANT first). */
  function mockTaAndStudent(status = 'ACTIVE') {
    const held = ['ASSISTANT', 'STUDENT'];
    findAll.mockResolvedValue([{ ...CLASSROOM_ROW, status }]);
    findByClassroomAndUser.mockImplementation(
      async (_classroomId: string, _userId: string, roles: string[] | null) => {
        const match = roles ? held.find(r => roles.includes(r)) : held[0];
        return match ? { id: `membership-${match}`, role: match } : null;
      }
    );
    findByUserId.mockResolvedValue(
      held.map(role => ({
        ...CLASSROOM_ROW,
        status,
        git_organization: { login: 'dev-org' },
        membership: { role },
      }))
    );
  }

  const cappedViewer = (ceiling: 'STUDENT' | 'ASSISTANT' | 'TEACHER' | 'OWNER' | null) => ({
    ...makeViewer(['read']),
    roleCeiling: ceiling,
  });

  async function readRole(client: Client, uri: string) {
    const result = await client.readResource({ uri });
    return JSON.parse(String((result.contents[0] as { text: string }).text)).role;
  }

  it('without a ceiling the TA+STUDENT resolves as ASSISTANT everywhere', async () => {
    mockTaAndStudent();
    const client = await connectClient(cappedViewer(null));

    const tool = await callTool(client, 't_read_member_role', { classroom: REF });
    expect(JSON.parse(tool.content[0].text).role).toBe('ASSISTANT');
    expect(await readRole(client, MEMBER_URI)).toBe('ASSISTANT');
    expect(await readRole(client, STAFF_URI)).toBe('ASSISTANT');
  });

  it('a STUDENT ceiling resolves the any-member tool as STUDENT', async () => {
    mockTaAndStudent();
    const client = await connectClient(cappedViewer('STUDENT'));

    const result = await callTool(client, 't_read_member_role', { classroom: REF });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content[0].text).role).toBe('STUDENT');
  });

  it('a STUDENT ceiling refuses the teaching-team tool', async () => {
    mockTaAndStudent();
    const client = await connectClient(cappedViewer('STUDENT'));

    const denied = parseErrorResult(await callTool(client, 't_read_classroom', { classroom: REF }));
    expect(denied.error).toBe('forbidden');
    expect(denied.code).toBe('INSUFFICIENT_ROLE');
  });

  it('a ceiling at the held role changes nothing', async () => {
    mockTaAndStudent();
    const client = await connectClient(cappedViewer('ASSISTANT'));

    const result = await callTool(client, 't_read_classroom', { classroom: REF });
    expect(JSON.parse(result.content[0].text).role).toBe('ASSISTANT');
  });

  it('resources/read honours the ceiling: any-member as STUDENT, teaching-team refused', async () => {
    mockTaAndStudent();
    const client = await connectClient(cappedViewer('STUDENT'));

    expect(await readRole(client, MEMBER_URI)).toBe('STUDENT');
    const err = await client.readResource({ uri: STAFF_URI }).catch(e => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as { code?: number }).code).toBe(-32003);
    expect((err as { data?: { code?: string } }).data?.code).toBe('INSUFFICIENT_ROLE');
  });

  it('resources/list does not offer a teaching-team URI under a STUDENT ceiling', async () => {
    mockTaAndStudent();
    const uncapped = await connectClient(cappedViewer(null));
    const all = (await uncapped.listResources()).resources.map(r => r.uri);
    expect(all).toEqual(expect.arrayContaining([STAFF_URI, MEMBER_URI]));

    const capped = await connectClient(cappedViewer('STUDENT'));
    const listed = (await capped.listResources()).resources.map(r => r.uri);
    expect(listed).toContain(MEMBER_URI);
    expect(listed).not.toContain(STAFF_URI);
  });
});

// ─── A confined launch session's token (an LMS learner's turn) ───────────────

describe('a confined token', () => {
  const REF = 'dev-org/cs101-fall-2025';
  const MEMBER_URI = 'classmoji-test://dev-org/cs101-fall-2025/member';
  const OTHER_MEMBER_URI = 'classmoji-test://dev-org/other-class/member';

  /** A learner who is a STUDENT in two classrooms (and, for the rule, a TA in the first). */
  function mockTwoClassrooms() {
    findAll.mockImplementation(async (where: { slug: string }) => [
      where.slug === 'other-class'
        ? { id: 'classroom-2', status: 'ACTIVE', slug: 'other-class' }
        : CLASSROOM_ROW,
    ]);
    findByClassroomAndUser.mockImplementation(
      async (_classroomId: string, _userId: string, roles: string[] | null) => {
        const held = ['ASSISTANT', 'STUDENT'];
        const match = roles ? held.find(r => roles.includes(r)) : held[0];
        return match ? { id: `membership-${match}`, role: match } : null;
      }
    );
    findByUserId.mockResolvedValue([
      {
        ...CLASSROOM_ROW,
        git_organization: { login: 'dev-org' },
        membership: { role: 'ASSISTANT' },
      },
      { ...CLASSROOM_ROW, git_organization: { login: 'dev-org' }, membership: { role: 'STUDENT' } },
      {
        id: 'classroom-2',
        status: 'ACTIVE',
        slug: 'other-class',
        git_organization: { login: 'dev-org' },
        membership: { role: 'STUDENT' },
      },
    ]);
  }

  const confinedViewer = (): Viewer => ({
    ...makeViewer(['read', 'write']),
    confined: { sessionId: 'conf-1', classroomId: 'classroom-1' },
  });

  // MUTATION: drop the confinedTo filter in classroomContext → resolves ASSISTANT; fails.
  it('resolves its own classroom as STUDENT only', async () => {
    mockTwoClassrooms();
    const client = await connectClient(confinedViewer());
    const result = await callTool(client, 't_read_member_role', { classroom: REF });
    expect(JSON.parse(result.content[0].text).role).toBe('STUDENT');
    const denied = parseErrorResult(await callTool(client, 't_read_classroom', { classroom: REF }));
    expect(denied.code).toBe('INSUFFICIENT_ROLE');
  });

  // MUTATION: let the confined rule pass other classrooms → resolves STUDENT there; fails.
  it('is refused in any other classroom, as one it is not a member of', async () => {
    mockTwoClassrooms();
    const client = await connectClient(confinedViewer());
    const denied = parseErrorResult(
      await callTool(client, 't_read_member_role', { classroom: 'dev-org/other-class' })
    );
    expect(denied.error).toBe('forbidden');
    expect(denied.code).toBe('NOT_A_MEMBER');
    const err = await client.readResource({ uri: OTHER_MEMBER_URI }).catch(e => e);
    expect((err as { data?: { code?: string } }).data?.code).toBe('NOT_A_MEMBER');
  });

  // MUTATION: drop visibleMemberships from fetchMemberships → the other URI is listed; fails.
  it('lists the resources of its own classroom only', async () => {
    mockTwoClassrooms();
    const full = await connectClient(makeViewer(['read']));
    const all = (await full.listResources()).resources.map(r => r.uri);
    expect(all).toEqual(expect.arrayContaining([MEMBER_URI, OTHER_MEMBER_URI]));

    const client = await connectClient(confinedViewer());
    const listed = (await client.listResources()).resources.map(r => r.uri);
    expect(listed).toContain(MEMBER_URI);
    expect(listed).not.toContain(OTHER_MEMBER_URI);
    expect(listed).not.toContain('classmoji-test://account');
  });

  it('is not offered a tool that names no classroom', async () => {
    const client = await connectClient(confinedViewer());
    const tools = (await client.listTools()).tools.map(t => t.name);
    expect(tools).not.toContain('t_read_plain');
    expect(tools).toContain('t_read_member_role');
  });

  // MUTATION: drop the read-time check in wrapResourceRead → the read succeeds; fails.
  it('is refused a resource that names no classroom at read time', async () => {
    const viewer: Viewer = makeViewer(['read']);
    const client = await connectClient(viewer);
    viewer.confined = { sessionId: 'conf-1', classroomId: 'classroom-1' };
    const err = await client.readResource({ uri: 'classmoji-test://account' }).catch(e => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as { code?: number }).code).toBe(-32003);
    expect(String((err as Error).message)).toContain('not available in a class opened from an LMS');
  });
});

// ─── Class-zone renderings (localTimes.ts) ───────────────────────────────────

describe('class-zone renderings on classroom-bound results', () => {
  const REF = 'dev-org/cs101-fall-2025';

  afterEach(() => {
    vi.useRealTimers();
  });

  it('adds <field>_local, timezone and now_local in the classroom zone', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-09-24T15:20:00Z'));
    mockClassroom({ status: 'ACTIVE', memberRole: 'STUDENT' });
    getClassroomTimeZone.mockResolvedValue('America/New_York');
    const client = await connectClient(makeViewer(['read']));

    const result = await callTool(client, 't_read_deadline', { classroom: REF });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content[0].text)).toEqual({
      title: 'Landing Page Part 1',
      student_deadline: '2026-09-21T03:59:00.000Z',
      // Sun Sep 20, not "Sep 21 at 3:59 AM".
      student_deadline_local: 'Sun Sep 20, 2026, 11:59 PM EDT',
      // A date-only column is never shifted into the zone.
      occurrence_date: '2026-09-21T00:00:00.000Z',
      // Record-keeping stamps get no twin (allowlist, decision 3).
      updated_at: '2026-09-10T12:00:00.000Z',
      timezone: 'America/New_York',
      now_local: 'Thursday, September 24, 2026, 11:20 AM EDT (America/New_York)',
    });
  });

  it('falls back to labelled UTC when the classroom has no zone', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-09-24T15:20:00Z'));
    mockClassroom({ status: 'ACTIVE', memberRole: 'STUDENT' });
    const client = await connectClient(makeViewer(['read']));

    const body = JSON.parse(
      (await callTool(client, 't_read_deadline', { classroom: REF })).content[0].text
    );
    expect(body.student_deadline_local).toBe('Mon Sep 21, 2026, 3:59 AM UTC');
    expect(body.timezone).toBe('UTC');
    expect(body.now_local).toMatch(/\(UTC; this course has not set a time zone\)$/);
  });

  it("uses the caller's validated zone hint when the classroom has none", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-09-24T15:20:00Z'));
    mockClassroom({ status: 'ACTIVE', memberRole: 'STUDENT' });
    const client = await connectClient({
      ...makeViewer(['read']),
      timezoneHint: 'America/New_York',
    });

    const body = JSON.parse(
      (await callTool(client, 't_read_deadline', { classroom: REF })).content[0].text
    );
    expect(body.student_deadline_local).toBe('Sun Sep 20, 2026, 11:59 PM EDT');
    expect(body.timezone).toBe('America/New_York');
  });

  it('prefers the classroom zone over a caller hint', async () => {
    mockClassroom({ status: 'ACTIVE', memberRole: 'STUDENT' });
    getClassroomTimeZone.mockResolvedValue('America/Los_Angeles');
    const client = await connectClient({ ...makeViewer(['read']), timezoneHint: 'Europe/Paris' });

    const body = JSON.parse(
      (await callTool(client, 't_read_deadline', { classroom: REF })).content[0].text
    );
    expect(body.student_deadline_local).toBe('Sun Sep 20, 2026, 8:59 PM PDT');
  });

  it('leaves a result with no timestamps byte-for-byte alone', async () => {
    mockClassroom({ status: 'ACTIVE', memberRole: 'ASSISTANT' });
    getClassroomTimeZone.mockResolvedValue('America/New_York');
    const client = await connectClient(makeViewer(['read']));

    const result = await callTool(client, 't_read_classroom', { classroom: REF });
    expect(result.content[0].text).toBe(
      JSON.stringify({ classroomId: 'classroom-1', role: 'ASSISTANT' })
    );
  });
});

// ─── Mutation gate (write tools) ─────────────────────────────────────────────

describe('mutation gate on write tools', () => {
  const REF = 'dev-org/cs101-fall-2025';

  it('blocks a non-owner write on a LOCKED classroom without running the handler', async () => {
    mockClassroom({ status: 'LOCKED', memberRole: 'TEACHER' });
    const client = await connectClient(makeViewer(['read', 'write']));

    const denied = parseErrorResult(
      await callTool(client, 't_write_classroom', { classroom: REF })
    );
    expect(denied.error).toBe('forbidden');
    expect(denied.code).toBe('CLASSROOM_LOCKED');
    expect(writeHandlerCalls).toBe(0);
  });

  it('allows the OWNER to write on a LOCKED classroom', async () => {
    mockClassroom({ status: 'LOCKED', memberRole: 'OWNER' });
    const client = await connectClient(makeViewer(['read', 'write']));

    const result = await callTool(client, 't_write_classroom', { classroom: REF });
    expect(result.isError).toBeFalsy();
    expect(writeHandlerCalls).toBe(1);
  });

  it("lets a non-owner's reader-state write run on a LOCKED classroom", async () => {
    mockClassroom({ status: 'LOCKED', memberRole: 'STUDENT' });
    const client = await connectClient(makeViewer(['read', 'write']));

    const result = await callTool(client, 't_reader_state', { classroom: REF });
    expect(result.isError).toBeFalsy();
    expect(readerStateCalls).toBe(1);
  });

  it('still refuses a non-owner reader-state write on an UNPUBLISHED classroom (entry gate)', async () => {
    for (const memberRole of ['STUDENT', 'TEACHER'] as const) {
      mockClassroom({ status: 'UNPUBLISHED', memberRole });
      const client = await connectClient(makeViewer(['read', 'write']));
      const denied = parseErrorResult(await callTool(client, 't_reader_state', { classroom: REF }));
      expect(denied.error).toBe('forbidden');
      expect(denied.code).toBe('CLASSROOM_UNPUBLISHED');
    }
    expect(readerStateCalls).toBe(0);

    mockClassroom({ status: 'UNPUBLISHED', memberRole: 'OWNER' });
    const owner = await connectClient(makeViewer(['read', 'write']));
    expect((await callTool(owner, 't_reader_state', { classroom: REF })).isError).toBeFalsy();
    expect(readerStateCalls).toBe(1);
  });

  it('allows a non-owner write on an ACTIVE classroom', async () => {
    mockClassroom({ status: 'ACTIVE', memberRole: 'STUDENT' });
    const client = await connectClient(makeViewer(['read', 'write']));

    const result = await callTool(client, 't_write_classroom', { classroom: REF });
    expect(result.isError).toBeFalsy();
    expect(writeHandlerCalls).toBe(1);
  });
});

// ─── Tool annotations (behavioral hints surfaced to clients) ────────────────

describe('toolAnnotations mapping', () => {
  it('marks reads read-only and omits the write-only hints', () => {
    const a = annotationsOf('read');
    expect(a.readOnlyHint).toBe(true);
    expect(a.openWorldHint).toBe(false);
    // destructive/idempotent are "meaningful only when readOnlyHint is false".
    expect('destructiveHint' in a).toBe(false);
    expect('idempotentHint' in a).toBe(false);
  });

  it('defaults an unannotated write to destructive (safety-biased)', () => {
    const a = annotationsOf('write');
    expect(a).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    });
  });

  it('passes through a destructive, external-reaching write', () => {
    expect(annotationsOf('write', { destructive: true, openWorld: true })).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
  });

  it('passes through an additive idempotent write (upsert)', () => {
    expect(annotationsOf('write', { destructive: false, idempotent: true })).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
  });
});

describe('server instructions', () => {
  it('tell every client to quote _local fields and never raw UTC clock times', async () => {
    const client = await connectClient(makeViewer(['read']));
    const instructions = client.getInstructions() ?? '';
    expect(instructions).toMatch(/_local/);
    expect(instructions).toMatch(/now_local/);
    expect(instructions).toMatch(/Never state a raw UTC clock time/);
    expect(instructions.length).toBeLessThan(400);
  });
});

// ─── Tool input size limit (maxToolInputElements) ──────────────────────────

/** A page fixture from the repo, as its content.json `blocks`. */
function fixtureBlocks(relativePath: string): unknown[] {
  const url = new URL(`../../../../../${relativePath}`, import.meta.url);
  return (JSON.parse(readFileSync(url, 'utf8')) as { blocks: unknown[] }).blocks;
}

/**
 * page_content_apply arguments of `ops` insert ops of 400 top-level blocks,
 * tiled from a fixture's top-level blocks (children come along).
 */
function pageBatch(blocks: unknown[], ops: number) {
  let next = 0;
  return {
    classroom: 'org/slug',
    page_id: '00000000-0000-0000-0000-000000000000',
    expected_sha: 'x',
    ops: Array.from({ length: ops }, () => ({
      op: 'insert',
      position: { at: 'end' },
      blocks: Array.from({ length: 400 }, () => structuredClone(blocks[next++ % blocks.length])),
    })),
  };
}

/** Array elements plus object members, recursively: the SDK's own count. */
function countElements(value: unknown): number {
  let count = 0;
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === null || typeof node !== 'object') continue;
    const children = Array.isArray(node) ? node : Object.values(node);
    for (const child of children) {
      count += 1;
      if (child !== null && typeof child === 'object') stack.push(child);
    }
  }
  return count;
}

// The route answers over-limit calls before the SDK sees them
// (routes/__tests__/mcpToolCallGate.test.ts); these drive the SDK's own check,
// which stays as the second line.
describe('tool input size limit (the SDK check)', () => {
  const KITCHEN_SINK = 'packages/page-schema/src/__tests__/fixtures/kitchen-sink.content.json';

  it('is 25,000 elements, and counts the way the route does', () => {
    expect(MAX_TOOL_INPUT_ELEMENTS).toBe(25_000);
    const args = pageBatch(fixtureBlocks(KITCHEN_SINK), 2);
    expect(countJsonElements(args)).toBe(countElements(args));
  });

  it('lets a large page through: 800 top-level blocks of the kitchen-sink fixture', async () => {
    const args = pageBatch(fixtureBlocks(KITCHEN_SINK), 2);
    expect(countElements(args)).toBe(18_959);

    const client = await connectClient(makeViewer(['write']));
    const result = await callTool(client, 't_bulk_ops', args);

    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toBe('ops:2');
    expect(bulkHandlerCalls).toBe(1);
  });

  it('refuses arguments over the limit before validation, naming the limit', async () => {
    const args = pageBatch(fixtureBlocks(KITCHEN_SINK), 3);
    expect(countElements(args)).toBe(28_383);

    const client = await connectClient(makeViewer(['write']));
    const result = await callTool(client, 't_bulk_ops', args);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(
      /Invalid arguments for tool t_bulk_ops: arguments contain more than the maximum of 25000 elements/
    );
    expect(bulkHandlerCalls).toBe(0);
  });

  it('counts elements, not bytes: an array of 25,000 numbers is refused', async () => {
    const client = await connectClient(makeViewer(['write']));
    const result = await callTool(client, 't_bulk_ops', {
      classroom: 'org/slug',
      page_id: 'p',
      ops: [Array.from({ length: MAX_TOOL_INPUT_ELEMENTS }, () => 0)],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/more than the maximum of 25000 elements/);
    expect(bulkHandlerCalls).toBe(0);
  });
});

describe('validation messages are bounded', () => {
  it('reports at most 20 issues in at most 4 KB, and how many more there were', async () => {
    const client = await connectClient(makeViewer(['read']));
    const result = await callTool(client, 't_strings', {
      items: Array.from({ length: 5_000 }, (_, i) => i),
    });

    expect(result.isError).toBe(true);
    const text = result.content[0].text;
    expect(text.length).toBeLessThanOrEqual(4_096);
    expect(text).toMatch(/^Input validation error: Invalid arguments for tool t_strings: /);
    expect(text.match(/items\.\d+: Invalid input: expected string, received number/g)).toHaveLength(
      20
    );
    expect(text).toMatch(/, …and 4980 more validation issues not shown$/);
    expect(stringsHandlerCalls).toBe(0);
  });

  it('leaves a short message unchanged', async () => {
    const client = await connectClient(makeViewer(['read']));
    const result = await callTool(client, 't_strings', { items: [1] });

    expect(result.content[0].text).toBe(
      'Input validation error: Invalid arguments for tool t_strings: ' +
        'items.0: Invalid input: expected string, received number'
    );
  });

  it('still accepts valid input', async () => {
    const client = await connectClient(makeViewer(['read']));
    const result = await callTool(client, 't_strings', { items: ['a', 'b'] });
    expect(result.isError).toBeFalsy();
    expect(stringsHandlerCalls).toBe(1);
  });
});

describe('annotations reach the wire (tools/list)', () => {
  it('advertises readOnlyHint on reads and destructiveHint on writes', async () => {
    const client = await connectClient(makeViewer(['read', 'write']));
    const tools = (await client.listTools()).tools;
    const byName = new Map(tools.map(t => [t.name, t.annotations]));

    // t_read_plain is a read tool → read-only, no destructive hint.
    expect(byName.get('t_read_plain')).toMatchObject({ readOnlyHint: true });
    // t_write_plain is a write tool with no declared annotations → default
    // destructive:true (a client should confirm before running it).
    expect(byName.get('t_write_plain')).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });
  });
});

// ─── S5: thrown handler errors become structured isError results ────────────

describe('async error wrapping (S5)', () => {
  it('converts a thrown handler error into a structured isError result', async () => {
    const client = await connectClient(makeViewer(['read']));

    const result = await callTool(client, 't_throws');
    const parsed = parseErrorResult(result);
    expect(parsed.error).toBe('internal');
    expect(parsed.message).toBe('Internal server error');
  });

  it('never leaks internal error details to the client', async () => {
    const client = await connectClient(makeViewer(['read']));

    const result = await callTool(client, 't_throws');
    const raw = JSON.stringify(result);
    expect(raw).not.toContain('secret internal detail');
    expect(raw).not.toContain('hunter2');
  });
});

/**
 * A service REFUSAL is not an internal fault.
 *
 * `SlideKindError` ('SLIDE_KIND_MISMATCH', 409) is thrown when a deck tool — or
 * `slide_update`'s deck-only toggles — is aimed at a FILE or LINK slide, and
 * `SlideSourceError` ('SLIDE_SOURCE_REJECTED') when an upload or a link is
 * refused by policy. Both carry a sentence written for the caller, and both
 * came back as `internal` / "Internal server error": an opaque 500 for
 * something the caller could have fixed by reading it. The generic wrapper
 * stays exactly as it is for everything else — that is what keeps a database
 * password out of a tool result.
 */
describe('coded service refusals are reported, not swallowed (S5)', () => {
  it('maps a slide-kind mismatch to invalid_params, message and code intact', async () => {
    const client = await connectClient(makeViewer(['read']));

    const parsed = parseErrorResult(await callTool(client, 't_service_refusal'));
    expect(parsed.error).toBe('invalid_params');
    expect(parsed.code).toBe('SLIDE_KIND_MISMATCH');
    expect(parsed.message).toContain('only available for slide decks');
  });

  it('maps a rejected slide source the same way', async () => {
    const client = await connectClient(makeViewer(['read']));

    const parsed = parseErrorResult(
      await callTool(client, 't_service_refusal', { code: 'SLIDE_SOURCE_REJECTED' })
    );
    expect(parsed.error).toBe('invalid_params');
    expect(parsed.code).toBe('SLIDE_SOURCE_REJECTED');
  });

  // `FileRefusedError` (a content-repo upload's type, extension or name) and
  // `RepoFileTooLargeError` — the refusals the HTTP routes answer 415/400/413.
  // …and `MediaRoutingError` (`USE_MEDIA`), a file the storage router sends to media,
  // `PageContentFormatError` (`PAGE_CONTENT_UNREADABLE`), a page whose
  // saved content.json does not parse, and `PageTermNotInClassroomError`
  // (`UNKNOWN_TERM`), a page save adding a lexicon term mark that is no term
  // of the page's classroom.
  it.each([
    'FILE_REFUSED',
    'REPO_FILE_TOO_LARGE',
    'USE_MEDIA',
    'PAGE_CONTENT_UNREADABLE',
    'UNKNOWN_TERM',
    // `StudentsWithoutGitError`: student repositories asked for in a classroom
    // whose students need no git account.
    'students_without_git',
  ])('maps a refused content upload (%s) to invalid_params', async code => {
    const client = await connectClient(makeViewer(['read']));

    const parsed = parseErrorResult(await callTool(client, 't_service_refusal', { code }));
    expect(parsed.error).toBe('invalid_params');
    expect(parsed.code).toBe(code);
  });

  it('finds the refusal when a service wrapped it as a cause', async () => {
    const client = await connectClient(makeViewer(['read']));

    const parsed = parseErrorResult(await callTool(client, 't_wrapped_refusal'));
    expect(parsed.error).toBe('invalid_params');
    expect(parsed.code).toBe('SLIDE_KIND_MISMATCH');
  });

  it('still hides an error whose code means nothing to this server', async () => {
    const client = await connectClient(makeViewer(['read']));

    const parsed = parseErrorResult(await callTool(client, 't_service_refusal', { code: 'P2002' }));
    expect(parsed.error).toBe('internal');
    expect(parsed.message).toBe('Internal server error');
  });
});

// ─── Gitlab nested groups (#1141) ────────────────────────────────────────────

describe('a classroom in a Gitlab nested group', () => {
  const nestedLookup = {
    slug: 'cs101-fall-2025',
    git_organization: { login: { equals: 'school/dept', mode: 'insensitive' } },
  };

  it('a tool resolves the reference school/dept/slug', async () => {
    mockClassroom({ memberRole: 'TEACHER' });
    const client = await connectClient(makeViewer(['read']));

    const result = await callTool(client, 't_read_classroom', {
      classroom: 'school/dept/cs101-fall-2025',
    });
    expect(result.isError).toBeFalsy();
    expect(findAll).toHaveBeenCalledWith(nestedLookup);
  });

  it('a resource URI carrying the group path encoded (as template.expand writes it) resolves the same classroom', async () => {
    mockClassroom({ memberRole: 'TEACHER' });
    const client = await connectClient(makeViewer(['read']));

    const result = await client.readResource({
      uri: 'classmoji-test://school%2Fdept/cs101-fall-2025/staff',
    });
    expect(JSON.parse(String((result.contents[0] as { text: string }).text)).role).toBe('TEACHER');
    expect(findAll).toHaveBeenCalledWith(nestedLookup);
  });
});
