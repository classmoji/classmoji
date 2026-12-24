/**
 * The class lexicon over MCP: `lexicon_list`, `lexicon_term_create`,
 * `lexicon_term_update`, `lexicon_term_delete` and `lexicon_know_set`.
 *
 * WHAT IS REAL HERE
 * -----------------
 * The REAL `lexicon.service` (the viewer rule, classroom scoping, input
 * checks, "Know it" rows) and the REAL audit service it writes its rows
 * through run against the schema-validating Prisma stand-in, which answers
 * from small in-memory tables filtered by each query's own `where`. So "a term
 * of classroom B is not found in A" and "student A's tick is not student B's"
 * are properties of the queries the code issues. The audit rows are read off
 * the stand-in's `auditLog.create` calls.
 *
 * The handlers run directly with a hand-built context (the registry's role
 * gate through `requireRole`), and some calls go through the real registry
 * on an McpServer: the LOCKED classroom's mutation gate, and the refusal rows
 * the registry records (their role is the lexicon rule's, not the registry's).
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { Role } from '@classmoji/database/client';
import { ToolError } from '../../mcp/errors.ts';
import { toolAnnotations, type ToolContext, type ToolDefinition } from '../../mcp/registry.ts';
import { requireRole } from '../../authz/pure.ts';

vi.mock('@classmoji/database', async () =>
  (await import('../../__tests__/prismaSchemaStub.ts')).databaseModuleMock()
);

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  classroomStatus: 'ACTIVE' as string,
  memberships: [] as Array<Record<string, unknown>>,
}));

vi.mock('@classmoji/services', async () => {
  const lexicon = await vi.importActual<
    typeof import('../../../../../packages/services/src/classmoji/lexicon.service.ts')
  >('../../../../../packages/services/src/classmoji/lexicon.service.ts');
  const audit = await vi.importActual<
    typeof import('../../../../../packages/services/src/classmoji/audit.service.ts')
  >('../../../../../packages/services/src/classmoji/audit.service.ts');
  const PRIORITY = ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'];
  return {
    ClassmojiService: {
      lexicon,
      audit,
      // What the registry reads to resolve `org/<classroom id>` (registry tests only).
      classroom: {
        findAll: async ({ slug }: { slug: string }) => [
          { id: slug, slug, status: state.classroomStatus },
        ],
        getClassroomForUI: (c: unknown) => c,
        getTimeZone: async () => null,
      },
      classroomMembership: {
        findByClassroomAndUser: async (classroomId: string, userId: string, roles: string[]) =>
          state.memberships
            .filter(
              m =>
                m.classroom_id === classroomId &&
                m.user_id === userId &&
                roles.includes(m.role as string)
            )
            .sort((a, b) => PRIORITY.indexOf(a.role as string) - PRIORITY.indexOf(b.role as string))
            .map(m => ({ id: `m-${m.user_id}-${m.role}`, ...m }))[0] ?? null,
        rolesInClassroom: async (classroomId: string, userId: string) =>
          state.memberships
            .filter(m => m.classroom_id === classroomId && m.user_id === userId)
            .map(m => m.role),
      },
    },
  };
});

const tools = await import('../lexicon.ts');
const {
  lexiconListTool,
  lexiconTermCreateTool,
  lexiconTermUpdateTool,
  lexiconTermDeleteTool,
  lexiconKnowSetTool,
} = tools;
const { buildMcpServer, registerToolDefinition } = await import('../../mcp/registry.ts');
const { resetRateLimits } = await import('../../mcp/rateLimit.ts');
const { resetPrismaStub, setPrismaRows, prismaCallsFor } =
  await import('../../__tests__/prismaSchemaStub.ts');

// ─── Fixtures: two classrooms, their people, terms, modules and pages ───────

const CLASS_A = 'classroom-a';
const CLASS_B = 'classroom-b';

const MOD_A = '0a000000-0000-4000-8000-000000000001'; // published, A
const MOD_A_DRAFT = '0a000000-0000-4000-8000-000000000002'; // unpublished, A
const MOD_B = '0b000000-0000-4000-8000-000000000001'; // B
const PAGE_A = '1a000000-0000-4000-8000-000000000001'; // published page, A
const DRAFT_A = '1a000000-0000-4000-8000-000000000002'; // draft page, A
const TERM_CLOSURE = '2a000000-0000-4000-8000-000000000001'; // A
const TERM_HOISTING = '2a000000-0000-4000-8000-000000000002'; // A, "see also" closure
const TERM_DRAFTY = '2a000000-0000-4000-8000-000000000003'; // A, in the unpublished module
const TERM_B = '2b000000-0000-4000-8000-000000000001'; // B ("Closure" too)
const MISSING = '2f000000-0000-4000-8000-000000000009'; // no such term anywhere

const OWNER = 'user-owner';
const TEACHER = 'user-teacher';
const ASSISTANT = 'user-assistant';
const STUDENT_A = 'user-student-a';
const STUDENT_B = 'user-student-b';
const PENDING_STUDENT = 'user-pending-student';
const PENDING_TEACHER = 'user-pending-teacher';
const STUDENT_PENDING_TEACHER = 'user-student-pending-teacher'; // accepted STUDENT + pending TEACHER
const TEACHER_PENDING_OWNER = 'user-teacher-pending-owner'; // accepted TEACHER + pending OWNER
const STUDENT_OF_B = 'user-student-of-b';

const membership = (user_id: string, classroom_id: string, role: Role, accepted = true): Row => ({
  user_id,
  classroom_id,
  role,
  has_accepted_invite: accepted,
});

const MEMBERSHIPS: Row[] = [
  membership(OWNER, CLASS_A, 'OWNER'),
  membership(TEACHER, CLASS_A, 'TEACHER'),
  membership(ASSISTANT, CLASS_A, 'ASSISTANT'),
  membership(STUDENT_A, CLASS_A, 'STUDENT'),
  membership(STUDENT_B, CLASS_A, 'STUDENT'),
  membership(PENDING_STUDENT, CLASS_A, 'STUDENT', false),
  membership(PENDING_TEACHER, CLASS_A, 'TEACHER', false),
  membership(STUDENT_PENDING_TEACHER, CLASS_A, 'STUDENT'),
  membership(STUDENT_PENDING_TEACHER, CLASS_A, 'TEACHER', false),
  membership(TEACHER_PENDING_OWNER, CLASS_A, 'TEACHER'),
  membership(TEACHER_PENDING_OWNER, CLASS_A, 'OWNER', false),
  membership(STUDENT_OF_B, CLASS_B, 'STUDENT'),
  // Classroom B's owner is also a student of A: B's rows stay in B.
  membership(OWNER, CLASS_B, 'OWNER'),
];

const MODULES: Row[] = [
  { id: MOD_A, classroom_id: CLASS_A, title: 'Week 1', is_published: true },
  { id: MOD_A_DRAFT, classroom_id: CLASS_A, title: 'Week 9', is_published: false },
  { id: MOD_B, classroom_id: CLASS_B, title: 'Other week', is_published: true },
];

const PAGES: Row[] = [
  { id: PAGE_A, classroom_id: CLASS_A, title: 'Lab 1', is_draft: false, is_public: false },
  { id: DRAFT_A, classroom_id: CLASS_A, title: 'Draft lab', is_draft: true, is_public: false },
];

const termRow = (id: string, classroom_id: string, term: string, extra: Row = {}): Row => ({
  id,
  classroom_id,
  term,
  aliases: [],
  definition: `The meaning of ${term}.`,
  example: null,
  module_id: null,
  related_ids: [],
  created_by_id: null,
  updated_by_id: null,
  created_at: new Date('2026-12-01T10:00:00.000Z'),
  updated_at: new Date('2026-12-01T10:00:00.000Z'),
  ...extra,
});

let terms: Row[] = [];
let knows: Row[] = [];
let uses: Row[] = [];
let auditRows: Row[] = [];
let failAuditWrites = false;

/** Equality, `{ in: [...] }`, `{ not: x }` and the `page` relation filter: what the service uses. */
function matches(row: Row, where: Row | undefined): boolean {
  for (const [key, value] of Object.entries(where ?? {})) {
    if (key === 'page') {
      const page = PAGES.find(p => p.id === row.page_id);
      if (!page || !matches(page, value as Row)) return false;
      continue;
    }
    if (value && typeof value === 'object' && 'in' in (value as Row)) {
      if (!((value as { in: unknown[] }).in ?? []).includes(row[key])) return false;
      continue;
    }
    if (value && typeof value === 'object' && 'not' in (value as Row)) {
      if (row[key] === (value as { not: unknown }).not) return false;
      continue;
    }
    if (row[key] !== value) return false;
  }
  return true;
}

const uniqueConflict = () =>
  Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });

const takenTerm = (classroomId: unknown, term: unknown, exceptId?: unknown) =>
  terms.some(
    t =>
      t.classroom_id === classroomId &&
      String(t.term).toLowerCase() === String(term).toLowerCase() &&
      t.id !== exceptId
  );

const withModule = (row: Row) => {
  const module = MODULES.find(m => m.id === row.module_id);
  return {
    ...row,
    module: module
      ? { id: module.id, title: module.title, is_published: module.is_published }
      : null,
  };
};

function installDatabase(): void {
  setPrismaRows({
    classroomMembership: {
      findMany: (args: { where?: Row }) => MEMBERSHIPS.filter(row => matches(row, args.where)),
    },
    module: {
      findFirst: (args: { where?: Row }) => MODULES.find(row => matches(row, args.where)) ?? null,
    },
    lexiconTerm: {
      findMany: (args: { where?: Row }) =>
        terms.filter(row => matches(row, args.where)).map(withModule),
      findFirst: (args: { where?: Row }) => {
        const row = terms.find(t => matches(t, args.where));
        return row ? withModule(row) : null;
      },
      findUnique: (args: { where?: Row }) => terms.find(t => matches(t, args.where)) ?? null,
      count: (args: { where?: Row }) => terms.filter(t => matches(t, args.where)).length,
      create: (args: { data: Row }) => {
        if (takenTerm(args.data.classroom_id, args.data.term)) throw uniqueConflict();
        const row = termRow(randomUUID(), String(args.data.classroom_id), String(args.data.term), {
          ...args.data,
          updated_at: new Date(),
        });
        terms.push(row);
        return { id: row.id };
      },
      updateMany: (args: { where: Row; data: Row }) => {
        const hit = terms.filter(t => matches(t, args.where));
        for (const row of hit) {
          if (args.data.term !== undefined && takenTerm(row.classroom_id, args.data.term, row.id)) {
            throw uniqueConflict();
          }
          Object.assign(row, args.data, { updated_at: new Date() });
        }
        return { count: hit.length };
      },
      deleteMany: (args: { where: Row }) => {
        const gone = terms.filter(t => matches(t, args.where)).map(t => t.id);
        terms = terms.filter(t => !gone.includes(t.id));
        // ON DELETE CASCADE
        knows = knows.filter(k => !gone.includes(k.term_id));
        uses = uses.filter(u => !gone.includes(u.term_id));
        return { count: gone.length };
      },
    },
    lexiconTermKnow: {
      findMany: (args: { where?: Row }) => knows.filter(row => matches(row, args.where)),
      createMany: (args: { data: Row[]; skipDuplicates?: boolean }) => {
        let count = 0;
        for (const data of args.data) {
          // Unique (term_id, user_id).
          if (knows.some(k => k.term_id === data.term_id && k.user_id === data.user_id)) {
            if (!args.skipDuplicates) throw uniqueConflict();
            continue;
          }
          knows.push({ id: randomUUID(), ...data, known_at: new Date() });
          count += 1;
        }
        return { count };
      },
      deleteMany: (args: { where: Row }) => {
        const before = knows.length;
        knows = knows.filter(row => !matches(row, args.where));
        return { count: before - knows.length };
      },
    },
    lexiconTermUse: {
      findMany: (args: { where?: Row }) =>
        uses
          .filter(row => matches(row, args.where))
          .map(row => {
            const page = PAGES.find(p => p.id === row.page_id) as Row;
            return { term_id: row.term_id, page: { id: page.id, title: page.title } };
          }),
      count: (args: { where?: Row }) => uses.filter(row => matches(row, args.where)).length,
      deleteMany: (args: { where: Row }) => {
        const before = uses.length;
        uses = uses.filter(row => !matches(row, args.where));
        return { count: before - uses.length };
      },
    },
    auditLog: {
      create: (args: { data: Row }) => {
        if (failAuditWrites) throw new Error('database unavailable');
        auditRows.push(args.data);
        return { id: `audit-${auditRows.length}`, ...args.data };
      },
    },
  });
}

beforeEach(() => {
  resetPrismaStub();
  resetRateLimits();
  terms = [
    termRow(TERM_CLOSURE, CLASS_A, 'Closure', {
      aliases: ['closures'],
      module_id: MOD_A,
      definition: 'A function together with the variables it captured.',
    }),
    termRow(TERM_HOISTING, CLASS_A, 'Hoisting', { related_ids: [TERM_CLOSURE] }),
    termRow(TERM_DRAFTY, CLASS_A, 'Arity', { module_id: MOD_A_DRAFT }),
    termRow(TERM_B, CLASS_B, 'Closure', { module_id: MOD_B }),
  ];
  knows = [];
  uses = [
    { term_id: TERM_CLOSURE, page_id: PAGE_A, classroom_id: CLASS_A },
    { term_id: TERM_CLOSURE, page_id: DRAFT_A, classroom_id: CLASS_A },
  ];
  auditRows = [];
  failAuditWrites = false;
  state.classroomStatus = 'ACTIVE';
  state.memberships = MEMBERSHIPS;
  installDatabase();
});

const ADMIN = 'user-platform-admin';

const ctxFor = (
  userId: string,
  role: Role,
  {
    classroomId = CLASS_A,
    status = 'ACTIVE',
    roleCeiling,
    impersonatedBy,
  }: {
    classroomId?: string;
    status?: string;
    roleCeiling?: Role;
    impersonatedBy?: string;
  } = {}
): ToolContext =>
  ({
    viewer: {
      userId,
      clientId: 'client-1',
      scopes: new Set(['read', 'write']),
      roleCeiling,
      impersonatedBy,
    },
    classroom: {
      classroomId,
      role,
      roles: [role],
      status,
      membership: { id: `m-${userId}`, role },
      classroom: { settings: {} },
    },
  }) as unknown as ToolContext;

const payloadOf = (result: { content: Array<{ text: string }> }) =>
  JSON.parse(result.content[0].text) as Record<string, unknown>;

const call = async <A>(tool: ToolDefinition<A>, args: A, ctx: ToolContext) =>
  payloadOf((await tool.handler(args, ctx)) as { content: Array<{ text: string }> });

async function refusalOf(run: () => Promise<unknown>) {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught, 'expected the handler to refuse').toBeInstanceOf(ToolError);
  const error = caught as ToolError;
  return { error: error.kind, code: error.code, message: error.message, refusal: error.refusal };
}

const list = (
  ctx: ToolContext,
  args: { q?: string; module?: string; limit?: number; offset?: number } = {}
) => call(lexiconListTool, { classroom: 'org/a', ...args }, ctx);

type TermOut = {
  id: string;
  term: string;
  known?: boolean;
  pages: Array<{ id: string; title: string }>;
  module: { id: string; title: string } | null;
  related: Array<{ id: string; term: string }>;
  definition: string;
};
const termsOf = (payload: Record<string, unknown>) => payload.terms as TermOut[];

/** The registry's tools: registered once, for every call made through `callAs`. */
beforeAll(() => {
  for (const def of [
    lexiconListTool,
    lexiconTermCreateTool,
    lexiconTermUpdateTool,
    lexiconTermDeleteTool,
    lexiconKnowSetTool,
  ]) {
    registerToolDefinition(def as unknown as ToolDefinition<never>);
  }
});

/** One call through the real registry (role gate, mutation gate, refusal rows). */
async function callAs(
  userId: string,
  name: string,
  args: Record<string, unknown>,
  { impersonatedBy }: { impersonatedBy?: string } = {}
) {
  const server = buildMcpServer({
    userId,
    clientId: 'lexicon-test',
    scopes: new Set(['read', 'write']),
    impersonatedBy,
  } as never);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'lexicon-test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const result = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: Array<{ text: string }>;
  };
  return { isError: Boolean(result.isError), body: payloadOf(result) };
}

/** The ACCESS_DENIED row the registry wrote for one refused call. */
const deniedRow = (userId: string, role: Role, tool: string, reason: string) =>
  expect.objectContaining({
    user_id: userId,
    classroom_id: CLASS_A,
    role,
    resource_type: 'CLASSROOM',
    resource_id: CLASS_A,
    action: 'ACCESS_DENIED',
    data: expect.objectContaining({ tool, reason }),
  });

/** The row with `id` in `rows`; fails the test when there is none. */
function byId<T extends { id?: unknown }>(rows: T[], id: string): T {
  const row = rows.find(r => r.id === id);
  if (!row) throw new Error(`no row ${id}`);
  return row;
}

// ─── Definitions ────────────────────────────────────────────────────────────

describe('tool definitions', () => {
  const annotations = (tool: unknown) => toolAnnotations(tool as ToolDefinition<never>);

  it('lexicon_list is a read for every member, not audited as a staff read', () => {
    expect(lexiconListTool.scope).toBe('read');
    expect([...(lexiconListTool.roles ?? [])].sort()).toEqual([
      'ASSISTANT',
      'OWNER',
      'STUDENT',
      'TEACHER',
    ]);
    expect(lexiconListTool.auditRead).toBeUndefined();
    expect(annotations(lexiconListTool)).toEqual({ readOnlyHint: true, openWorldHint: false });
  });

  it('the term writes are the teaching team’s, under the mutation rule', () => {
    for (const tool of [lexiconTermCreateTool, lexiconTermUpdateTool, lexiconTermDeleteTool]) {
      expect(tool.scope, tool.name).toBe('write');
      expect([...(tool.roles ?? [])].sort(), tool.name).toEqual(['ASSISTANT', 'OWNER', 'TEACHER']);
      expect(tool.readerState, tool.name).toBeUndefined();
    }
    expect(annotations(lexiconTermCreateTool)).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
    expect(annotations(lexiconTermUpdateTool)).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(annotations(lexiconTermDeleteTool)).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    });
  });

  it('lexicon_know_set is a reversible reader-state write for every member', () => {
    expect(lexiconKnowSetTool.scope).toBe('write');
    expect(lexiconKnowSetTool.readerState).toBe(true);
    expect([...(lexiconKnowSetTool.roles ?? [])].sort()).toEqual([
      'ASSISTANT',
      'OWNER',
      'STUDENT',
      'TEACHER',
    ]);
    expect(annotations(lexiconKnowSetTool)).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  it('keeps every description under the 1,500 bytes a client will keep', () => {
    for (const tool of [
      lexiconListTool,
      lexiconTermCreateTool,
      lexiconTermUpdateTool,
      lexiconTermDeleteTool,
      lexiconKnowSetTool,
    ]) {
      expect(Buffer.byteLength(tool.description, 'utf8'), tool.name).toBeLessThan(1500);
    }
  });

  it('are registered in the tool manifest', () => {
    const manifest = readFileSync(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../index.ts'),
      'utf8'
    );
    for (const name of [
      'lexiconListTool',
      'lexiconTermCreateTool',
      'lexiconTermUpdateTool',
      'lexiconTermDeleteTool',
      'lexiconKnowSetTool',
    ]) {
      expect(manifest).toContain(`registerToolDefinition(${name})`);
    }
  });
});

describe('role gating (the registry gate each tool declares)', () => {
  const gate = (tool: { roles: readonly Role[] | null }, role: Role) => () =>
    requireRole([{ role }], tool.roles);

  it('refuses STUDENT on the term writes and lets ASSISTANT, TEACHER and OWNER through', () => {
    for (const tool of [lexiconTermCreateTool, lexiconTermUpdateTool, lexiconTermDeleteTool]) {
      expect(gate(tool, 'STUDENT'), tool.name).toThrow(ToolError);
      for (const role of ['OWNER', 'TEACHER', 'ASSISTANT'] as Role[]) {
        expect(gate(tool, role), `${tool.name} ${role}`).not.toThrow();
      }
    }
  });

  it('lets every member role reach lexicon_list and lexicon_know_set', () => {
    for (const role of ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'] as Role[]) {
      expect(gate(lexiconListTool, role), role).not.toThrow();
      expect(gate(lexiconKnowSetTool, role), role).not.toThrow();
    }
  });
});

// ─── lexicon_list ───────────────────────────────────────────────────────────

describe('lexicon_list', () => {
  it("lists this classroom's terms A to Z, with a student's own ticks and the pages they may open", async () => {
    knows = [{ id: 'k1', term_id: TERM_CLOSURE, user_id: STUDENT_A, classroom_id: CLASS_A }];
    const payload = await list(ctxFor(STUDENT_A, 'STUDENT'));
    const out = termsOf(payload);
    expect(out.map(t => t.term)).toEqual(['Arity', 'Closure', 'Hoisting']);
    expect(payload.count).toBe(3);
    const closure = byId(out, TERM_CLOSURE);
    expect(closure.known).toBe(true);
    expect(byId(out, TERM_HOISTING).known).toBe(false);
    // The draft page is not theirs to open.
    expect(closure.pages).toEqual([{ id: PAGE_A, title: 'Lab 1' }]);
    expect(closure.module).toEqual({ id: MOD_A, title: 'Week 1' });
    // An unpublished module stays hidden from a student.
    expect(byId(out, TERM_DRAFTY).module).toBeNull();
    expect(byId(out, TERM_HOISTING).related).toEqual([{ id: TERM_CLOSURE, term: 'Closure' }]);
  });

  it("never shows classroom B's terms in A, nor A's in B", async () => {
    const inA = termsOf(await list(ctxFor(STUDENT_A, 'STUDENT')));
    expect(inA.map(t => t.id)).not.toContain(TERM_B);
    const inB = termsOf(
      await call(
        lexiconListTool,
        { classroom: 'org/b' },
        ctxFor(STUDENT_OF_B, 'STUDENT', { classroomId: CLASS_B })
      )
    );
    expect(inB.map(t => t.id)).toEqual([TERM_B]);
  });

  it("gives each student only their own ticks (A's tick is not B's)", async () => {
    knows = [{ id: 'k1', term_id: TERM_CLOSURE, user_id: STUDENT_A, classroom_id: CLASS_A }];
    const forB = termsOf(await list(ctxFor(STUDENT_B, 'STUDENT')));
    expect(byId(forB, TERM_CLOSURE).known).toBe(false);
  });

  it('lets a pending invite read every term, without any "known"', async () => {
    const out = termsOf(await list(ctxFor(PENDING_STUDENT, 'STUDENT')));
    expect(out).toHaveLength(3);
    for (const term of out) expect(term).not.toHaveProperty('known');
  });

  it('shows the teaching team the draft pages and unpublished modules', async () => {
    const out = termsOf(await list(ctxFor(TEACHER, 'TEACHER')));
    expect(
      byId(out, TERM_CLOSURE)
        .pages.map(p => p.id)
        .sort()
    ).toEqual([PAGE_A, DRAFT_A].sort());
    expect(byId(out, TERM_DRAFTY).module).toEqual({ id: MOD_A_DRAFT, title: 'Week 9' });
  });

  it("follows the token's role ceiling (Ask Moji opened as a student)", async () => {
    const out = termsOf(await list(ctxFor(TEACHER, 'STUDENT', { roleCeiling: 'STUDENT' })));
    expect(byId(out, TERM_CLOSURE).pages).toEqual([{ id: PAGE_A, title: 'Lab 1' }]);
    expect(byId(out, TERM_DRAFTY).module).toBeNull();
  });

  it('searches terms, other names and definitions, and filters by module', async () => {
    expect(
      termsOf(await list(ctxFor(STUDENT_A, 'STUDENT'), { q: 'CLOSURES' })).map(t => t.id)
    ).toEqual([TERM_CLOSURE]);
    expect(
      termsOf(await list(ctxFor(STUDENT_A, 'STUDENT'), { q: 'captured' })).map(t => t.id)
    ).toEqual([TERM_CLOSURE]);
    expect(
      termsOf(await list(ctxFor(STUDENT_A, 'STUDENT'), { module: MOD_A })).map(t => t.id)
    ).toEqual([TERM_CLOSURE]);
    // Another classroom's module keeps nothing.
    expect(termsOf(await list(ctxFor(STUDENT_A, 'STUDENT'), { module: MOD_B }))).toEqual([]);
  });

  it('pages A to Z with limit and offset, the total counting every match', async () => {
    const ctx = ctxFor(STUDENT_A, 'STUDENT');
    const all = await list(ctx);
    expect(all).toMatchObject({ total: 3, count: 3 });

    const first = await list(ctx, { limit: 2 });
    expect(first).toMatchObject({ total: 3, count: 2 });
    expect(termsOf(first).map(t => t.term)).toEqual(['Arity', 'Closure']);

    const rest = await list(ctx, { limit: 2, offset: 2 });
    expect(rest).toMatchObject({ total: 3, count: 1 });
    expect(termsOf(rest).map(t => t.term)).toEqual(['Hoisting']);

    expect(await list(ctx, { offset: 3 })).toMatchObject({ total: 3, count: 0, terms: [] });
    // The search narrows the total too.
    expect(await list(ctx, { q: 'closures', limit: 1 })).toMatchObject({ total: 1, count: 1 });
  });

  it('takes a limit from 1 to 500 and an offset from 0', () => {
    const schema = z.object(lexiconListTool.inputSchema);
    for (const bad of [{ limit: 0 }, { limit: 501 }, { limit: 1.5 }, { offset: -1 }]) {
      expect(schema.safeParse({ classroom: 'org/a', ...bad }).success, JSON.stringify(bad)).toBe(
        false
      );
    }
    expect(schema.safeParse({ classroom: 'org/a', limit: 500, offset: 0 }).success).toBe(true);
  });

  it('writes no audit row', async () => {
    await list(ctxFor(TEACHER, 'TEACHER'));
    expect(auditRows).toEqual([]);
  });
});

// ─── lexicon_term_create ────────────────────────────────────────────────────

describe('lexicon_term_create', () => {
  const create = (ctx: ToolContext, args: Record<string, unknown> = {}) =>
    call(
      lexiconTermCreateTool,
      {
        classroom: 'org/a',
        term: 'Callback',
        definition: 'A SECRET-DEFINITION function passed to another function.',
        ...args,
      } as never,
      ctx
    );

  it('lets an assistant add a term, recorded without its definition', async () => {
    const payload = await create(ctxFor(ASSISTANT, 'ASSISTANT'), {
      aliases: ['callbacks'],
      example: 'arr.map(x => x * 2)',
      module_id: MOD_A,
      related_ids: [TERM_CLOSURE],
    });
    const term = payload.term as TermOut;
    expect(term.term).toBe('Callback');
    expect(term.module).toEqual({ id: MOD_A, title: 'Week 1' });
    expect(term.related).toEqual([{ id: TERM_CLOSURE, term: 'Closure' }]);
    expect(terms.find(t => t.id === term.id)?.classroom_id).toBe(CLASS_A);

    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({
      user_id: ASSISTANT,
      classroom_id: CLASS_A,
      role: 'ASSISTANT',
      resource_type: 'LEXICON',
      resource_id: term.id,
      action: 'CREATE',
      data: expect.objectContaining({
        tool: 'lexicon_term_create',
        via: 'mcp',
        client_id: 'client-1',
      }),
    });
    expect(JSON.stringify(auditRows[0])).not.toContain('SECRET-DEFINITION');
    expect(JSON.stringify(auditRows[0])).not.toContain('arr.map');
  });

  it('records the change as the accepted role, not a pending higher invite', async () => {
    await create(ctxFor(TEACHER_PENDING_OWNER, 'OWNER'));
    expect(auditRows[0]).toMatchObject({ role: 'TEACHER', action: 'CREATE' });
  });

  it("records a pending invite's refusal as the role the lexicon rule read", async () => {
    // Accepted STUDENT with a pending TEACHER invite: the registry runs the
    // call as TEACHER; the row names the accepted STUDENT.
    const args = {
      classroom: `org/${CLASS_A}`,
      term: 'Callback',
      definition: 'A function passed to another.',
    };
    const mixed = await callAs(STUDENT_PENDING_TEACHER, 'lexicon_term_create', args);
    expect(mixed.body).toMatchObject({ error: 'forbidden', code: 'INVITE_NOT_ACCEPTED' });
    // Only a pending TEACHER invite: no accepted role, so the pending one.
    const pending = await callAs(PENDING_TEACHER, 'lexicon_term_create', args);
    expect(pending.body).toMatchObject({ error: 'forbidden', code: 'INVITE_NOT_ACCEPTED' });
    expect(auditRows).toEqual([
      deniedRow(STUDENT_PENDING_TEACHER, 'STUDENT', 'lexicon_term_create', 'role'),
      deniedRow(PENDING_TEACHER, 'TEACHER', 'lexicon_term_create', 'role'),
    ]);
    expect(prismaCallsFor('lexiconTerm', 'create')).toHaveLength(0);
  });

  it('refuses a pending teaching-team invite (recorded as role), writing nothing', async () => {
    for (const [user, role] of [
      [PENDING_TEACHER, 'TEACHER'],
      [STUDENT_PENDING_TEACHER, 'TEACHER'],
    ] as const) {
      const refusal = await refusalOf(() => create(ctxFor(user, role)));
      expect(refusal).toMatchObject({ error: 'forbidden', refusal: 'role' });
    }
    expect(prismaCallsFor('lexiconTerm', 'create')).toHaveLength(0);
    expect(auditRows).toEqual([]);
  });

  it('refuses a term the class already has, whatever its case', async () => {
    const refusal = await refusalOf(() => create(ctxFor(TEACHER, 'TEACHER'), { term: 'closure' }));
    expect(refusal).toMatchObject({ error: 'invalid_params', code: 'DUPLICATE_TERM' });
    expect(auditRows).toEqual([]);
  });

  it("takes the same term as another classroom's", async () => {
    terms = terms.filter(t => t.id !== TERM_CLOSURE);
    // "Closure" is still B's: A may have its own.
    const payload = await create(ctxFor(TEACHER, 'TEACHER'), { term: 'Closure' });
    expect((payload.term as TermOut).term).toBe('Closure');
  });

  it("answers another classroom's module and related term exactly like missing ones, and records only those", async () => {
    const teacher = () => ctxFor(TEACHER, 'TEACHER');
    const foreignModule = await refusalOf(() => create(teacher(), { module_id: MOD_B }));
    const missingModule = await refusalOf(() => create(teacher(), { module_id: randomUUID() }));
    expect(foreignModule).toMatchObject({ error: 'invalid_params', code: 'INVALID_TERM' });
    expect(foreignModule.refusal).toBe('other_classroom');
    expect(missingModule.refusal).toBeUndefined();
    expect({ ...foreignModule, refusal: undefined }).toEqual(missingModule);

    const foreignRelated = await refusalOf(() => create(teacher(), { related_ids: [TERM_B] }));
    const missingRelated = await refusalOf(() => create(teacher(), { related_ids: [MISSING] }));
    expect(foreignRelated).toMatchObject({ error: 'invalid_params', code: 'INVALID_TERM' });
    expect(foreignRelated.refusal).toBe('other_classroom');
    expect(missingRelated.refusal).toBeUndefined();
    expect({ ...foreignRelated, refusal: undefined }).toEqual(missingRelated);

    expect(prismaCallsFor('lexiconTerm', 'create')).toHaveLength(0);
  });

  it("records another classroom's module through the registry as other_classroom", async () => {
    const { isError, body } = await callAs(TEACHER, 'lexicon_term_create', {
      classroom: `org/${CLASS_A}`,
      term: 'Callback',
      definition: 'A function passed to another.',
      module_id: MOD_B,
    });
    expect(isError).toBe(true);
    expect(body).toMatchObject({ error: 'invalid_params', code: 'INVALID_TERM' });
    expect(auditRows).toEqual([
      deniedRow(TEACHER, 'TEACHER', 'lexicon_term_create', 'other_classroom'),
    ]);
  });

  it('records other_classroom as the accepted role, not a pending higher invite', async () => {
    // The registry runs these calls as OWNER and TEACHER (pending invites).
    await callAs(TEACHER_PENDING_OWNER, 'lexicon_term_create', {
      classroom: `org/${CLASS_A}`,
      term: 'Callback',
      definition: 'A function passed to another.',
      module_id: MOD_B,
    });
    await callAs(TEACHER_PENDING_OWNER, 'lexicon_term_update', {
      classroom: `org/${CLASS_A}`,
      term_id: TERM_B,
      definition: 'Hijacked.',
    });
    await callAs(STUDENT_PENDING_TEACHER, 'lexicon_know_set', {
      classroom: `org/${CLASS_A}`,
      term_id: TERM_B,
      known: true,
    });
    expect(auditRows).toEqual([
      deniedRow(TEACHER_PENDING_OWNER, 'TEACHER', 'lexicon_term_create', 'other_classroom'),
      deniedRow(TEACHER_PENDING_OWNER, 'TEACHER', 'lexicon_term_update', 'other_classroom'),
      deniedRow(STUDENT_PENDING_TEACHER, 'STUDENT', 'lexicon_know_set', 'other_classroom'),
    ]);
    expect(knows).toEqual([]);
  });

  it('refuses at the classroom cap', async () => {
    setPrismaRows({ lexiconTerm: { count: () => 500 } });
    expect(await refusalOf(() => create(ctxFor(TEACHER, 'TEACHER')))).toMatchObject({
      error: 'invalid_params',
      code: 'LEXICON_FULL',
    });
  });

  it('marks the call when its audit row could not be written (the term stands)', async () => {
    failAuditWrites = true;
    const ctx = ctxFor(TEACHER, 'TEACHER');
    const payload = await create(ctx);
    expect((payload.term as TermOut).term).toBe('Callback');
    expect(ctx.auditIncomplete).toBe(true);
  });
});

// ─── LOCKED classroom ───────────────────────────────────────────────────────

describe('a LOCKED classroom', () => {
  it('refuses a teacher whose only owner role is a pending invite, as the registry would a teacher', async () => {
    const refusal = await refusalOf(() =>
      lexiconTermCreateTool.handler(
        { classroom: 'org/a', term: 'Callback', definition: 'A function.' },
        ctxFor(TEACHER_PENDING_OWNER, 'OWNER', { status: 'LOCKED' })
      )
    );
    expect(refusal).toMatchObject({ error: 'forbidden', code: 'CLASSROOM_LOCKED' });
    expect(prismaCallsFor('lexiconTerm', 'create')).toHaveLength(0);
  });

  it('lets the accepted owner change terms', async () => {
    const payload = await call(
      lexiconTermUpdateTool,
      { classroom: 'org/a', term_id: TERM_CLOSURE, definition: 'Captured scope.' },
      ctxFor(OWNER, 'OWNER', { status: 'LOCKED' })
    );
    expect(payload.changed).toBe(true);
  });

  describe('through the registry', () => {
    beforeEach(() => {
      state.classroomStatus = 'LOCKED';
    });

    it('refuses term writes to a teacher and records the refusal', async () => {
      const { isError, body } = await callAs(TEACHER, 'lexicon_term_delete', {
        classroom: `org/${CLASS_A}`,
        term_id: TERM_CLOSURE,
      });
      expect(isError).toBe(true);
      expect(body).toMatchObject({ error: 'forbidden', code: 'CLASSROOM_LOCKED' });
      expect(terms.some(t => t.id === TERM_CLOSURE)).toBe(true);
      expect(auditRows).toEqual([
        deniedRow(TEACHER, 'TEACHER', 'lexicon_term_delete', 'classroom_locked'),
      ]);
    });

    it('records a refused pending owner as the accepted teacher they are, not as OWNER', async () => {
      // The registry runs the call as OWNER (the pending invite) and lets it
      // through the LOCKED gate; the lexicon rule refuses it as TEACHER.
      const { isError, body } = await callAs(TEACHER_PENDING_OWNER, 'lexicon_term_create', {
        classroom: `org/${CLASS_A}`,
        term: 'Callback',
        definition: 'A function passed to another.',
      });
      expect(isError).toBe(true);
      expect(body).toMatchObject({ error: 'forbidden', code: 'CLASSROOM_LOCKED' });
      expect(auditRows).toEqual([
        deniedRow(TEACHER_PENDING_OWNER, 'TEACHER', 'lexicon_term_create', 'classroom_locked'),
      ]);
      expect(prismaCallsFor('lexiconTerm', 'create')).toHaveLength(0);
    });

    it('lets a student tick "Know it" (reader state)', async () => {
      const { isError, body } = await callAs(STUDENT_A, 'lexicon_know_set', {
        classroom: `org/${CLASS_A}`,
        term_id: TERM_CLOSURE,
        known: true,
      });
      expect(isError).toBe(false);
      expect(body).toMatchObject({ term_id: TERM_CLOSURE, known: true, changed: true });
    });

    it('lets the owner create a term', async () => {
      const { isError } = await callAs(OWNER, 'lexicon_term_create', {
        classroom: `org/${CLASS_A}`,
        term: 'Callback',
        definition: 'A function passed to another.',
      });
      expect(isError).toBe(false);
    });

    it('refuses a student the term writes by role', async () => {
      state.classroomStatus = 'ACTIVE';
      const { isError, body } = await callAs(STUDENT_A, 'lexicon_term_create', {
        classroom: `org/${CLASS_A}`,
        term: 'Callback',
        definition: 'A function passed to another.',
      });
      expect(isError).toBe(true);
      expect(body).toMatchObject({ error: 'forbidden', code: 'INSUFFICIENT_ROLE' });
      expect(prismaCallsFor('lexiconTerm', 'create')).toHaveLength(0);
    });
  });
});

// ─── lexicon_term_update ────────────────────────────────────────────────────

describe('lexicon_term_update', () => {
  const update = (ctx: ToolContext, args: Record<string, unknown>) =>
    call(lexiconTermUpdateTool, { classroom: 'org/a', ...args } as never, ctx);

  it('changes only the fields given, recorded by name and length', async () => {
    const payload = await update(ctxFor(TEACHER, 'TEACHER'), {
      term_id: TERM_CLOSURE,
      definition: 'SECRET-NEW-TEXT about scope.',
    });
    expect(payload.changed).toBe(true);
    const term = payload.term as TermOut;
    expect(term.definition).toBe('SECRET-NEW-TEXT about scope.');
    expect(term.term).toBe('Closure');
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({
      role: 'TEACHER',
      resource_id: TERM_CLOSURE,
      action: 'UPDATE',
      data: expect.objectContaining({ tool: 'lexicon_term_update', fields: ['definition'] }),
    });
    expect(JSON.stringify(auditRows[0])).not.toContain('SECRET-NEW-TEXT');
  });

  it('answers changed: false and records nothing when nothing differs', async () => {
    const definition = String(byId(terms, TERM_CLOSURE).definition);
    const payload = await update(ctxFor(TEACHER, 'TEACHER'), { term_id: TERM_CLOSURE, definition });
    expect(payload.changed).toBe(false);
    expect(auditRows).toEqual([]);
  });

  it('clears the example and the module with null', async () => {
    byId(terms, TERM_CLOSURE).example = 'f()';
    const payload = await update(ctxFor(ASSISTANT, 'ASSISTANT'), {
      term_id: TERM_CLOSURE,
      example: null,
      module_id: null,
    });
    const term = payload.term as TermOut & { example: string | null };
    expect(term.example).toBeNull();
    expect(term.module).toBeNull();
  });

  it("answers another classroom's term exactly like a missing one, and records only the first", async () => {
    const foreign = await refusalOf(() =>
      update(ctxFor(TEACHER, 'TEACHER'), { term_id: TERM_B, definition: 'Hijacked.' })
    );
    const missing = await refusalOf(() =>
      update(ctxFor(TEACHER, 'TEACHER'), { term_id: MISSING, definition: 'Hijacked.' })
    );
    expect(foreign.error).toBe('not_found');
    expect({ ...foreign, refusal: undefined }).toEqual({ ...missing, refusal: undefined });
    expect(foreign.refusal).toBe('other_classroom');
    expect(missing.refusal).toBeUndefined();
    expect(byId(terms, TERM_B).definition).toBe('The meaning of Closure.');
    expect(auditRows).toEqual([]);
    // The service's own refusal says which it was: the tool reads nothing more.
    expect(prismaCallsFor('lexiconTerm', 'findUnique')).toHaveLength(0);
  });

  it("answers another classroom's module like a missing one, and changes nothing", async () => {
    const foreign = await refusalOf(() =>
      update(ctxFor(TEACHER, 'TEACHER'), { term_id: TERM_CLOSURE, module_id: MOD_B })
    );
    const missing = await refusalOf(() =>
      update(ctxFor(TEACHER, 'TEACHER'), { term_id: TERM_CLOSURE, module_id: randomUUID() })
    );
    expect(foreign).toMatchObject({ error: 'invalid_params', refusal: 'other_classroom' });
    expect({ ...foreign, refusal: undefined }).toEqual(missing);
    expect(byId(terms, TERM_CLOSURE).module_id).toBe(MOD_A);
    expect(prismaCallsFor('lexiconTerm', 'updateMany')).toHaveLength(0);
  });

  it('refuses renaming onto another term of the class', async () => {
    const refusal = await refusalOf(() =>
      update(ctxFor(TEACHER, 'TEACHER'), { term_id: TERM_HOISTING, term: 'CLOSURE' })
    );
    expect(refusal).toMatchObject({ error: 'invalid_params', code: 'DUPLICATE_TERM' });
  });

  it('refuses a pending teaching-team invite', async () => {
    const refusal = await refusalOf(() =>
      update(ctxFor(PENDING_TEACHER, 'TEACHER'), { term_id: TERM_CLOSURE, definition: 'x' })
    );
    expect(refusal).toMatchObject({ error: 'forbidden', refusal: 'role' });
    expect(prismaCallsFor('lexiconTerm', 'updateMany')).toHaveLength(0);
  });
});

// ─── lexicon_term_delete ────────────────────────────────────────────────────

describe('lexicon_term_delete', () => {
  const remove = (ctx: ToolContext, term_id: string) =>
    call(lexiconTermDeleteTool, { classroom: 'org/a', term_id }, ctx);

  it('deletes the term and its ticks, says how many pages marked it, and records it', async () => {
    knows = [{ id: 'k1', term_id: TERM_CLOSURE, user_id: STUDENT_A, classroom_id: CLASS_A }];
    const payload = await remove(ctxFor(ASSISTANT, 'ASSISTANT'), TERM_CLOSURE);
    expect(payload).toEqual({ term_id: TERM_CLOSURE, deleted: true, used_on_pages: 2 });
    expect(terms.some(t => t.id === TERM_CLOSURE)).toBe(false);
    expect(knows).toEqual([]);
    expect(auditRows).toEqual([
      expect.objectContaining({
        role: 'ASSISTANT',
        resource_type: 'LEXICON',
        resource_id: TERM_CLOSURE,
        action: 'DELETE',
        data: expect.objectContaining({ tool: 'lexicon_term_delete', used_on_pages: 2 }),
      }),
    ]);
  });

  it("answers another classroom's term like a missing one, and deletes nothing", async () => {
    const foreign = await refusalOf(() => remove(ctxFor(TEACHER, 'TEACHER'), TERM_B));
    const missing = await refusalOf(() => remove(ctxFor(TEACHER, 'TEACHER'), MISSING));
    expect(foreign).toMatchObject({ error: 'not_found', refusal: 'other_classroom' });
    expect({ ...foreign, refusal: undefined }).toEqual({ ...missing, refusal: undefined });
    expect(missing.refusal).toBeUndefined();
    expect(terms.some(t => t.id === TERM_B)).toBe(true);
    expect(auditRows).toEqual([]);
    // The service's answer says which it was: the tool reads nothing more.
    expect(prismaCallsFor('lexiconTerm', 'findUnique')).toHaveLength(0);
  });

  it("records another classroom's term as the caller's accepted role", async () => {
    let caught: unknown;
    try {
      await remove(ctxFor(TEACHER, 'TEACHER'), TERM_B);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ToolError);
    expect((caught as ToolError).refusalRole).toBe('TEACHER');
  });

  it('refuses a pending teaching-team invite', async () => {
    const refusal = await refusalOf(() => remove(ctxFor(PENDING_TEACHER, 'TEACHER'), TERM_CLOSURE));
    expect(refusal).toMatchObject({ error: 'forbidden', refusal: 'role' });
    expect(terms.some(t => t.id === TERM_CLOSURE)).toBe(true);
  });
});

// ─── lexicon_know_set ───────────────────────────────────────────────────────

describe("a confined launch session's token (Ask Moji for an LMS learner)", () => {
  const confinedTo = (ctx: ToolContext, classroomId: string): ToolContext => {
    ctx.viewer = { ...ctx.viewer, confined: { sessionId: 'sess-1', classroomId } };
    return ctx;
  };

  it('lists its own class’s terms and ticks "Know it", as a student', async () => {
    const out = termsOf(await list(confinedTo(ctxFor(STUDENT_A, 'STUDENT'), CLASS_A)));
    expect(out.map(t => t.term)).toEqual(['Arity', 'Closure', 'Hoisting']);
    expect(byId(out, TERM_DRAFTY).module).toBeNull();
    const ticked = await call(
      lexiconKnowSetTool,
      { classroom: 'org/a', term_id: TERM_CLOSURE, known: true },
      confinedTo(ctxFor(STUDENT_A, 'STUDENT'), CLASS_A)
    );
    expect(ticked).toMatchObject({ known: true, changed: true });
    expect(knows).toEqual([
      expect.objectContaining({ term_id: TERM_CLOSURE, user_id: STUDENT_A, classroom_id: CLASS_A }),
    ]);
  });

  it('reads no member of another class, though the learner is a student there', async () => {
    // The registry refuses the token in another classroom first; the lexicon
    // rule, reached all the same, reads it as no member.
    const ctx = confinedTo(ctxFor(STUDENT_A, 'STUDENT'), CLASS_B);
    expect(termsOf(await list(ctx))).toEqual([]);
    await refusalOf(() =>
      call(lexiconKnowSetTool, { classroom: 'org/a', term_id: TERM_CLOSURE, known: true }, ctx)
    );
    expect(knows).toEqual([]);
  });
});

describe('lexicon_know_set', () => {
  const know = (ctx: ToolContext, term_id: string, known: boolean) =>
    call(lexiconKnowSetTool, { classroom: 'org/a', term_id, known }, ctx);

  it("ticks and unticks the caller's own term, one row per real change", async () => {
    expect(await know(ctxFor(STUDENT_A, 'STUDENT'), TERM_CLOSURE, true)).toEqual({
      term_id: TERM_CLOSURE,
      known: true,
      changed: true,
    });
    // Again: no change, no row.
    expect((await know(ctxFor(STUDENT_A, 'STUDENT'), TERM_CLOSURE, true)).changed).toBe(false);
    expect(knows).toEqual([
      expect.objectContaining({ term_id: TERM_CLOSURE, user_id: STUDENT_A, classroom_id: CLASS_A }),
    ]);
    // Student B's view is untouched.
    const forB = termsOf(await list(ctxFor(STUDENT_B, 'STUDENT')));
    expect(byId(forB, TERM_CLOSURE).known).toBe(false);

    expect((await know(ctxFor(STUDENT_A, 'STUDENT'), TERM_CLOSURE, false)).changed).toBe(true);
    expect(knows).toEqual([]);
    expect(auditRows.map(row => row.action)).toEqual(['CREATE', 'DELETE']);
    expect(auditRows[0]).toMatchObject({
      user_id: STUDENT_A,
      role: 'STUDENT',
      resource_type: 'LEXICON',
      resource_id: TERM_CLOSURE,
      data: expect.objectContaining({ tool: 'lexicon_know_set', known: true }),
    });
  });

  it("unticking only removes the caller's own tick", async () => {
    knows = [{ id: 'k1', term_id: TERM_CLOSURE, user_id: STUDENT_B, classroom_id: CLASS_A }];
    expect((await know(ctxFor(STUDENT_A, 'STUDENT'), TERM_CLOSURE, false)).changed).toBe(false);
    expect(knows).toHaveLength(1);
  });

  it('records as the accepted role', async () => {
    await know(ctxFor(STUDENT_PENDING_TEACHER, 'TEACHER'), TERM_CLOSURE, true);
    expect(auditRows[0]).toMatchObject({ user_id: STUDENT_PENDING_TEACHER, role: 'STUDENT' });
  });

  it('refuses a pending invite (role), and keeps no tick', async () => {
    const refusal = await refusalOf(() =>
      know(ctxFor(PENDING_STUDENT, 'STUDENT'), TERM_CLOSURE, true)
    );
    expect(refusal).toMatchObject({
      error: 'forbidden',
      code: 'INVITE_NOT_ACCEPTED',
      refusal: 'role',
    });
    expect(knows).toEqual([]);
    expect(prismaCallsFor('lexiconTermKnow', 'createMany')).toHaveLength(0);
  });

  it("records a pending invite's refusal through the registry, as its role", async () => {
    const { isError, body } = await callAs(PENDING_STUDENT, 'lexicon_know_set', {
      classroom: `org/${CLASS_A}`,
      term_id: TERM_CLOSURE,
      known: true,
    });
    expect(isError).toBe(true);
    expect(body).toMatchObject({ error: 'forbidden', code: 'INVITE_NOT_ACCEPTED' });
    expect(auditRows).toEqual([deniedRow(PENDING_STUDENT, 'STUDENT', 'lexicon_know_set', 'role')]);
    expect(knows).toEqual([]);
  });

  it("answers another classroom's term like a missing one", async () => {
    const foreign = await refusalOf(() => know(ctxFor(STUDENT_A, 'STUDENT'), TERM_B, true));
    const missing = await refusalOf(() => know(ctxFor(STUDENT_A, 'STUDENT'), MISSING, true));
    expect(foreign).toMatchObject({ error: 'not_found', refusal: 'other_classroom' });
    expect({ ...foreign, refusal: undefined }).toEqual({ ...missing, refusal: undefined });
    expect(knows).toEqual([]);
    // The service's own refusal says which it was: the tool reads nothing more.
    expect(prismaCallsFor('lexiconTerm', 'findUnique')).toHaveLength(0);
  });

  it('marks the call when its audit row could not be written (the tick stands)', async () => {
    failAuditWrites = true;
    const ctx = ctxFor(STUDENT_A, 'STUDENT');
    expect((await know(ctx, TERM_CLOSURE, true)).changed).toBe(true);
    expect(ctx.auditIncomplete).toBe(true);
    expect(knows).toHaveLength(1);
  });
});

// ─── View as ────────────────────────────────────────────────────────────────

describe('View as (a token minted while a platform admin views as the user)', () => {
  const viewingAs = (userId: string, role: Role) => ctxFor(userId, role, { impersonatedBy: ADMIN });

  it('refuses every write, writing nothing', async () => {
    const calls: Array<[ToolDefinition<never>, Record<string, unknown>, ToolContext]> = [
      [
        lexiconTermCreateTool as never,
        { term: 'Callback', definition: 'A function.' },
        viewingAs(TEACHER, 'TEACHER'),
      ],
      [
        lexiconTermUpdateTool as never,
        { term_id: TERM_CLOSURE, definition: 'Hijacked.' },
        viewingAs(TEACHER, 'TEACHER'),
      ],
      [lexiconTermDeleteTool as never, { term_id: TERM_CLOSURE }, viewingAs(OWNER, 'OWNER')],
      [
        lexiconKnowSetTool as never,
        { term_id: TERM_CLOSURE, known: true },
        viewingAs(STUDENT_A, 'STUDENT'),
      ],
    ];
    for (const [tool, args, ctx] of calls) {
      const refusal = await refusalOf(() =>
        tool.handler({ classroom: 'org/a', ...args } as never, ctx)
      );
      expect(refusal, tool.name).toMatchObject({
        error: 'forbidden',
        code: 'IMPERSONATED',
        refusal: 'impersonating',
      });
    }
    expect(byId(terms, TERM_CLOSURE).definition).toBe(
      'A function together with the variables it captured.'
    );
    expect(terms).toHaveLength(4);
    expect(knows).toEqual([]);
    expect(auditRows).toEqual([]);
  });

  it('records the refusal through the registry, naming the admin', async () => {
    const { isError, body } = await callAs(
      STUDENT_A,
      'lexicon_know_set',
      { classroom: `org/${CLASS_A}`, term_id: TERM_CLOSURE, known: true },
      { impersonatedBy: ADMIN }
    );
    expect(isError).toBe(true);
    expect(body).toMatchObject({ error: 'forbidden', code: 'IMPERSONATED' });
    expect(auditRows).toEqual([
      expect.objectContaining({
        user_id: STUDENT_A,
        role: 'STUDENT',
        action: 'ACCESS_DENIED',
        data: expect.objectContaining({
          tool: 'lexicon_know_set',
          reason: 'impersonating',
          impersonated_by: ADMIN,
        }),
      }),
    ]);
    expect(knows).toEqual([]);
  });

  it("records lexicon_list's read of the viewed user's ticks (one VIEW row, never the search)", async () => {
    knows = [{ id: 'k1', term_id: TERM_CLOSURE, user_id: STUDENT_A, classroom_id: CLASS_A }];
    const out = termsOf(
      await list(viewingAs(STUDENT_A, 'STUDENT'), { q: 'SECRET-SEARCH', module: MOD_A })
    );
    expect(out).toHaveLength(0);
    const payload = await list(viewingAs(STUDENT_A, 'STUDENT'));
    expect(byId(termsOf(payload), TERM_CLOSURE).known).toBe(true);
    expect(auditRows).toEqual([
      expect.objectContaining({
        user_id: STUDENT_A,
        classroom_id: CLASS_A,
        role: 'STUDENT',
        resource_type: 'LEXICON',
        resource_id: CLASS_A,
        action: 'VIEW',
        data: expect.objectContaining({
          tool: 'lexicon_list',
          via: 'mcp',
          module_id: MOD_A,
          term_count: 0,
          impersonated_by: ADMIN,
        }),
      }),
      expect.objectContaining({
        action: 'VIEW',
        data: expect.objectContaining({ tool: 'lexicon_list', term_count: 3 }),
      }),
    ]);
    expect(JSON.stringify(auditRows)).not.toContain('SECRET-SEARCH');
  });

  it('counts only the terms a page returns in the VIEW row', async () => {
    const payload = await list(viewingAs(STUDENT_A, 'STUDENT'), { limit: 1, offset: 1 });
    expect(payload).toMatchObject({ total: 3, count: 1 });
    expect(auditRows).toEqual([
      expect.objectContaining({
        action: 'VIEW',
        data: expect.objectContaining({ tool: 'lexicon_list', term_count: 1 }),
      }),
    ]);
  });

  it('records the read as the accepted role, not a pending higher invite', async () => {
    await list(ctxFor(STUDENT_PENDING_TEACHER, 'TEACHER', { impersonatedBy: ADMIN }));
    expect(auditRows).toEqual([
      expect.objectContaining({ user_id: STUDENT_PENDING_TEACHER, role: 'STUDENT' }),
    ]);
  });

  it('writes no row for a list that carries no ticks (a pending invite)', async () => {
    const out = termsOf(await list(viewingAs(PENDING_STUDENT, 'STUDENT')));
    for (const term of out) expect(term).not.toHaveProperty('known');
    expect(auditRows).toEqual([]);
  });

  it("writes no row for a member's own read", async () => {
    knows = [{ id: 'k1', term_id: TERM_CLOSURE, user_id: STUDENT_A, classroom_id: CLASS_A }];
    await list(ctxFor(STUDENT_A, 'STUDENT'));
    expect(auditRows).toEqual([]);
  });
});
