/**
 * Page sections over MCP: `page_sections_status`, `page_section_unlock`, and
 * the per-viewer page text `content_get` serves for a page with locked
 * sections.
 *
 * WHAT IS REAL HERE
 * -----------------
 * The REAL `pageSections.service` (accepted-only roles, reader state, unlock
 * recording, the current-student filter) and the REAL `contentSearch.service`
 * run against the schema-validating Prisma stand-in, which answers from a small
 * in-memory table set filtered by each query's own `where`. So "student A never
 * sees student B's unlock" is a property of the queries the code actually
 * issues, not of a hand-written stub that agrees with it. Only the content-repo
 * read (`fetchContentText`) and the audit writer are mocked.
 *
 * Role gating by the registry is exercised through the pure gate it calls
 * (`requireRole`) with each tool's declared roles; the in-handler gates (staff
 * who are also students, pending invitees) run through the handlers.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Role } from '@classmoji/database/client';
import { ToolError } from '../../mcp/errors.ts';
import { toolAnnotations, type ToolContext, type ToolDefinition } from '../../mcp/registry.ts';
import { requireRole } from '../../authz/pure.ts';

const mocks = vi.hoisted(() => ({
  fetchContentText: vi.fn(),
  auditCreate: vi.fn(),
}));

vi.mock('@classmoji/database', async () =>
  (await import('../../__tests__/prismaSchemaStub.ts')).databaseModuleMock()
);

vi.mock('@classmoji/services', async () => {
  const search = await vi.importActual<
    typeof import('../../../../../packages/services/src/classmoji/contentSearch.service.ts')
  >('../../../../../packages/services/src/classmoji/contentSearch.service.ts');
  const sections = await vi.importActual<
    typeof import('../../../../../packages/services/src/classmoji/pageSections.service.ts')
  >('../../../../../packages/services/src/classmoji/pageSections.service.ts');
  // The REAL comment rules: content_get adds the caller's open comment count.
  const comments = await vi.importActual<
    typeof import('../../../../../packages/services/src/classmoji/pageComments.service.ts')
  >('../../../../../packages/services/src/classmoji/pageComments.service.ts');
  return {
    ...search,
    ClassmojiService: {
      contentDelivery: {
        fetchContentText: (...args: unknown[]) => mocks.fetchContentText(...args),
      },
      contentIndex: { slideMetadataText: () => '' },
      pageSections: sections,
      pageComments: comments,
      audit: {
        create: (...args: unknown[]) => mocks.auditCreate(...args),
        record: (row: unknown) =>
          import('../../__tests__/support/auditRecord.ts').then(m =>
            m.recordThrough(r => mocks.auditCreate(r))(row)
          ),
      },
    },
  };
});

const { pageSectionCheckTool, pageSectionsStatusTool, pageSectionUnlockTool, viewerPageBlocks } =
  await import('../pageSections.ts');
const { contentGetTool } = await import('../contentSearch.ts');
const { resetPrismaStub, setPrismaRaw, setPrismaRows, prismaCallsFor } =
  await import('../../__tests__/prismaSchemaStub.ts');
const { extractText } =
  await import('../../../../../packages/services/src/content/extract/index.ts');

// ─── Fixtures: two classrooms, their people, three pages ────────────────────

const CLASS_A = 'classroom-a';
const CLASS_B = 'classroom-b';
const PAGE = '11111111-1111-4111-8111-111111111111'; // published, classroom A
const DRAFT = '22222222-2222-4222-8222-222222222222'; // draft, classroom A
const FOREIGN = '33333333-3333-4333-8333-333333333333'; // published, classroom B
const PLAIN = '44444444-4444-4444-8444-444444444444'; // no locked sections, classroom A
const CHECKLIST = '55555555-5555-4555-8555-555555555555'; // a checkable heading only, classroom A
const STUDENT_LIST = '66666666-6666-4666-8666-666666666666'; // student check lists, classroom A
const STEPS = '77777777-7777-4777-8777-777777777777'; // steps around a locked section, classroom A

const STUDENT_A = 'user-student-a';
const STUDENT_B = 'user-student-b';
const STUDENT_OTHER_CLASS = 'user-student-c'; // student of classroom B only
const TEACHER = 'user-teacher';
const ASSISTANT = 'user-assistant';
const PENDING = 'user-pending'; // invited STUDENT, not accepted
const STAFF_STUDENT = 'user-staff-student'; // TEACHER and STUDENT in A
const REMOVED = 'user-removed'; // no membership any more
const PENDING_TEACHER = 'user-pending-teacher'; // invited TEACHER, not accepted
const STUDENT_PENDING_TEACHER = 'user-student-pending-teacher'; // accepted STUDENT + pending TEACHER
const STUDENT_PENDING_TA = 'user-student-pending-ta'; // accepted STUDENT + pending ASSISTANT
const TEACHER_PENDING_OWNER = 'user-teacher-pending-owner'; // accepted TEACHER + pending OWNER

const text = (value: string) => [{ type: 'text', text: value, styles: {} }];

/** The page document: a checkable heading, two locked sections, one nested. */
const DOC_BLOCKS = [
  { id: 'intro', type: 'paragraph', props: {}, content: text('Read this first.'), children: [] },
  {
    id: 'h1',
    type: 'heading',
    props: { level: 2, checkable: true },
    content: text('Part one'),
    children: [],
  },
  {
    id: 'lock1',
    type: 'lockedSection',
    props: { title: 'Hint one' },
    children: [
      { id: 'b1', type: 'paragraph', props: {}, content: text('SECRET-ONE'), children: [] },
      {
        id: 'lock2',
        type: 'lockedSection',
        props: { title: 'Deeper hint' },
        children: [
          { id: 'b2', type: 'paragraph', props: {}, content: text('SECRET-TWO'), children: [] },
        ],
      },
    ],
  },
  {
    id: 'lock3',
    type: 'lockedSection',
    props: { title: 'Answer' },
    children: [
      { id: 'b3', type: 'paragraph', props: {}, content: text('SECRET-THREE'), children: [] },
      // A checkable heading inside a locked body: only there for whoever opened it.
      {
        id: 'h2',
        type: 'heading',
        props: { level: 3, checkable: true },
        content: text('Answer step'),
        children: [],
      },
    ],
  },
];
const DOC = JSON.stringify({ blocks: DOC_BLOCKS });
const PLAIN_DOC = JSON.stringify({
  blocks: [{ id: 'p', type: 'paragraph', props: {}, content: text('Just text.'), children: [] }],
});
const CHECKLIST_DOC = JSON.stringify({
  blocks: [
    {
      id: 'step1',
      type: 'heading',
      props: { level: 2, checkable: true },
      content: text('Step one'),
      children: [],
    },
  ],
});
const SECRETS = ['SECRET-ONE', 'SECRET-TWO', 'SECRET-THREE'];

const listItem = (id: string, value: string, props: Record<string, unknown> = {}) => ({
  id,
  type: 'checkListItem',
  props: { checked: false, ...props },
  content: text(value),
  children: [],
});

/**
 * Student check lists: two personal items (the author ticked the first), a
 * plain item the author ticked, a personal item inside a locked section, and
 * a checkable heading.
 */
const STUDENT_LIST_DOC = JSON.stringify({
  blocks: [
    listItem('item1', 'Install Node', { personal: true, checked: true }),
    listItem('item2', 'Clone the repo', { personal: true }),
    listItem('plain1', 'Plain item', { checked: true }),
    {
      id: 'lockP',
      type: 'lockedSection',
      props: { title: 'Extras' },
      children: [listItem('item3', 'Bonus step', { personal: true })],
    },
    {
      id: 'hP',
      type: 'heading',
      props: { level: 2, checkable: true },
      content: text('Wrap up'),
      children: [],
    },
  ],
});

/**
 * Steps around a locked section whose body holds a step of the same level:
 * the reader numbers that one within the body (1), and the step after the
 * section continues the outer run (2).
 */
const stepHeading = (id: string, value: string, level = 1) => ({
  id,
  type: 'heading',
  props: { level, step: true },
  content: text(value),
  children: [],
});
const STEPS_DOC = JSON.stringify({
  blocks: [
    stepHeading('st1', 'Install'),
    {
      id: 'lockS',
      type: 'lockedSection',
      props: { title: 'Hint' },
      children: [
        stepHeading('stH', 'Hidden step'),
        { id: 'bS', type: 'paragraph', props: {}, content: text('SECRET-STEP'), children: [] },
      ],
    },
    stepHeading('st2', 'Run it'),
    stepHeading('st2a', 'Watch the log', 2),
  ],
});

const classroomOf = (id: string) => ({
  id,
  status: 'ACTIVE',
  content_key_version: 1,
  content_repo: `content-${id}`,
  git_organization: { login: 'org', provider: 'GITHUB' },
});

const PAGES = [
  {
    id: PAGE,
    classroom_id: CLASS_A,
    title: 'Lab 3',
    slug: 'lab-3',
    content_path: 'pages/lab-3',
    is_draft: false,
    is_public: false,
  },
  {
    id: DRAFT,
    classroom_id: CLASS_A,
    title: 'Draft lab',
    slug: 'draft',
    content_path: 'pages/draft',
    is_draft: true,
    is_public: false,
  },
  {
    id: FOREIGN,
    classroom_id: CLASS_B,
    title: 'Other lab',
    slug: 'other',
    content_path: 'pages/other',
    is_draft: false,
    is_public: false,
  },
  {
    id: PLAIN,
    classroom_id: CLASS_A,
    title: 'Plain',
    slug: 'plain',
    content_path: 'pages/plain',
    is_draft: false,
    is_public: false,
  },
  {
    id: STUDENT_LIST,
    classroom_id: CLASS_A,
    title: 'Setup',
    slug: 'setup',
    content_path: 'pages/setup',
    is_draft: false,
    is_public: false,
  },
  {
    id: STEPS,
    classroom_id: CLASS_A,
    title: 'Steps',
    slug: 'steps',
    content_path: 'pages/steps',
    is_draft: false,
    is_public: false,
  },
  {
    id: CHECKLIST,
    classroom_id: CLASS_A,
    title: 'Checklist',
    slug: 'checklist',
    content_path: 'pages/checklist',
    is_draft: false,
    is_public: false,
  },
].map(page => ({ ...page, classroom: classroomOf(page.classroom_id) }));

const CONTENT_BY_PATH: Record<string, string> = {
  'pages/lab-3/content.json': DOC,
  'pages/draft/content.json': DOC,
  'pages/other/content.json': DOC,
  'pages/plain/content.json': PLAIN_DOC,
  'pages/checklist/content.json': CHECKLIST_DOC,
  'pages/setup/content.json': STUDENT_LIST_DOC,
  'pages/steps/content.json': STEPS_DOC,
};

type Row = Record<string, unknown>;

const membership = (user_id: string, classroom_id: string, role: Role, accepted = true): Row => ({
  user_id,
  classroom_id,
  role,
  has_accepted_invite: accepted,
});

const MEMBERSHIPS: Row[] = [
  membership(STUDENT_A, CLASS_A, 'STUDENT'),
  membership(STUDENT_B, CLASS_A, 'STUDENT'),
  membership(TEACHER, CLASS_A, 'TEACHER'),
  membership(ASSISTANT, CLASS_A, 'ASSISTANT'),
  membership(PENDING, CLASS_A, 'STUDENT', false),
  membership(STAFF_STUDENT, CLASS_A, 'TEACHER'),
  membership(STAFF_STUDENT, CLASS_A, 'STUDENT'),
  membership(STUDENT_OTHER_CLASS, CLASS_B, 'STUDENT'),
  // A student of classroom A is also a student of B: B's rows must stay in B.
  membership(STUDENT_A, CLASS_B, 'STUDENT'),
];

const userRow = (id: string) => ({
  id,
  name: `Name ${id}`,
  image: null,
  accounts: [
    {
      provider_id: 'github',
      account_id: `gh-${id}`,
      username: `login-${id}`,
      image: null,
      email: null,
    },
  ],
});

let unlocks: Row[] = [];
let checks: Row[] = [];

/** Equality, `{ in: [...] }` and the compound unique key — what the services use. */
function matches(row: Row, where: Row | undefined): boolean {
  for (const [key, value] of Object.entries(where ?? {})) {
    if (key === 'page_id_user_id_block_id') {
      if (!matches(row, value as Row)) return false;
      continue;
    }
    if (value && typeof value === 'object' && 'in' in (value as Row)) {
      if (!((value as { in: unknown[] }).in ?? []).includes(row[key])) return false;
      continue;
    }
    if (row[key] !== value) return false;
  }
  return true;
}

const withUser = (row: Row) => ({ ...row, user: userRow(String(row.user_id)) });
const newestFirst = (field: string) => (a: Row, b: Row) =>
  (b[field] as Date).getTime() - (a[field] as Date).getTime();

function installDatabase(): void {
  setPrismaRows({
    page: {
      findFirst: (args: { where?: Row }) => PAGES.find(page => matches(page, args.where)) ?? null,
    },
    classroom: {
      findUnique: () => ({ git_organization: { provider: 'GITHUB' } }),
    },
    classroomMembership: {
      findMany: (args: { where?: Row }) => MEMBERSHIPS.filter(row => matches(row, args.where)),
    },
    pageSectionUnlock: {
      findMany: (args: { where?: Row }) =>
        unlocks
          .filter(row => matches(row, args.where))
          .sort(newestFirst('unlocked_at'))
          .map(withUser),
      findUnique: (args: { where?: Row }) => unlocks.find(row => matches(row, args.where)) ?? null,
      create: (args: { data: Row }) => {
        const row = { id: `u-${unlocks.length}`, ...args.data, unlocked_at: new Date() };
        unlocks.push(row);
        return row;
      },
    },
    pageSectionCheck: {
      findMany: (args: { where?: Row }) =>
        checks
          .filter(row => matches(row, args.where))
          .sort(newestFirst('checked_at'))
          .map(withUser),
      createMany: (args: { data: Row[]; skipDuplicates?: boolean }) => {
        let count = 0;
        for (const data of args.data) {
          const key = (row: Row) => `${row.page_id}|${row.user_id}|${row.block_id}`;
          // The unique key is (page, user, block): without skipDuplicates a
          // repeat would throw, with it the repeat is skipped and not counted.
          if (checks.some(row => key(row) === key(data))) {
            if (!args.skipDuplicates) throw new Error('Unique constraint failed');
            continue;
          }
          checks.push({ id: `c-${checks.length}`, ...data, checked_at: new Date() });
          count += 1;
        }
        return { count };
      },
      deleteMany: (args: { where: Row }) => {
        const before = checks.length;
        checks = checks.filter(row => !matches(row, args.where));
        return { count: before - checks.length };
      },
    },
  });
}

const unlockRow = (user_id: string, block_id: string, classroom_id = CLASS_A, page_id = PAGE) => ({
  id: `seed-${user_id}-${block_id}-${page_id}`,
  page_id,
  user_id,
  classroom_id,
  block_id,
  unlocked_at: new Date('2026-10-10T15:00:00.000Z'),
});

const ctxFor = (
  userId: string,
  role: Role,
  {
    scopes = ['read', 'write'],
    classroomId = CLASS_A,
  }: { scopes?: string[]; classroomId?: string } = {}
): ToolContext =>
  ({
    viewer: { userId, clientId: 'c', scopes: new Set(scopes) },
    classroom: {
      classroomId,
      role,
      roles: [role],
      status: 'ACTIVE',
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
  return { error: error.kind, code: error.code, message: error.message };
}

/** The index row content_get reads first: titles only, as the extractor stores it. */
const indexRow = (docId: string, title: string, sourcePath: string) => ({
  docKind: 'page' as const,
  docId,
  title,
  sourcePath,
  text: `${title}\nRead this first.\nPart one\nHint one\nAnswer`,
  chunkCount: 1,
  isDraft: null,
});

let rawRows: unknown[] = [];

beforeEach(() => {
  resetPrismaStub();
  unlocks = [];
  checks = [];
  rawRows = [];
  setPrismaRaw(() => rawRows);
  installDatabase();
  mocks.fetchContentText.mockReset().mockImplementation(async (_ctx: unknown, repoPath: string) => {
    const body = CONTENT_BY_PATH[repoPath];
    return body ? { text: body, sha: 'sha', source: 'worker' } : null;
  });
  mocks.auditCreate.mockReset().mockResolvedValue(undefined);
});

const getPage = (ctx: ToolContext, id = PAGE) =>
  call(contentGetTool, { classroom: 'org/a', kind: 'page' as const, id }, ctx);

const unlock = (ctx: ToolContext, block_id: string, page_id = PAGE) =>
  call(pageSectionUnlockTool, { classroom: 'org/a', page_id, block_id }, ctx);

// ─── Definitions ────────────────────────────────────────────────────────────

describe('tool definitions', () => {
  it('page_sections_status is a read tool for OWNER and TEACHER only', () => {
    expect(pageSectionsStatusTool.scope).toBe('read');
    expect([...(pageSectionsStatusTool.roles ?? [])].sort()).toEqual(['OWNER', 'TEACHER']);
    expect(pageSectionsStatusTool.annotations).toBeUndefined();
    expect(toolAnnotations(pageSectionsStatusTool as unknown as ToolDefinition<never>)).toEqual({
      readOnlyHint: true,
      openWorldHint: false,
    });
  });

  it('page_section_unlock is a student write annotated for confirmation', () => {
    expect(pageSectionUnlockTool.scope).toBe('write');
    expect(pageSectionUnlockTool.roles).toEqual(['STUDENT']);
    expect(toolAnnotations(pageSectionUnlockTool as unknown as ToolDefinition<never>)).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(pageSectionUnlockTool.description).toMatch(/confirm with the student/i);
    expect(pageSectionUnlockTool.description).toMatch(/staff can see/i);
  });

  it('page_section_check is a reversible member write, not destructive', () => {
    expect(pageSectionCheckTool.scope).toBe('write');
    expect([...(pageSectionCheckTool.roles ?? [])].sort()).toEqual([
      'ASSISTANT',
      'OWNER',
      'STUDENT',
      'TEACHER',
    ]);
    expect(toolAnnotations(pageSectionCheckTool as unknown as ToolDefinition<never>)).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  it('keeps every description under the 1,500 bytes a client will keep', () => {
    for (const tool of [
      pageSectionsStatusTool,
      pageSectionUnlockTool,
      pageSectionCheckTool,
      contentGetTool,
    ]) {
      expect(Buffer.byteLength(tool.description, 'utf8'), tool.name).toBeLessThan(1500);
    }
  });

  it('are registered in the tool manifest', () => {
    const manifest = readFileSync(
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../index.ts'),
      'utf8'
    );
    expect(manifest).toContain('registerToolDefinition(pageSectionsStatusTool)');
    expect(manifest).toContain('registerToolDefinition(pageSectionUnlockTool)');
    expect(manifest).toContain('registerToolDefinition(pageSectionCheckTool)');
  });
});

describe('role gating (the registry gate each tool declares)', () => {
  const gate = (tool: { roles: readonly Role[] | null }, role: Role) => () =>
    requireRole([{ role }], tool.roles);

  it('lets OWNER and TEACHER read status, and refuses ASSISTANT and STUDENT', () => {
    expect(gate(pageSectionsStatusTool, 'OWNER')).not.toThrow();
    expect(gate(pageSectionsStatusTool, 'TEACHER')).not.toThrow();
    expect(gate(pageSectionsStatusTool, 'ASSISTANT')).toThrow(ToolError);
    expect(gate(pageSectionsStatusTool, 'STUDENT')).toThrow(ToolError);
  });

  it('lets every member role reach page_section_check (the handler then requires acceptance)', () => {
    for (const role of ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'] as Role[]) {
      expect(gate(pageSectionCheckTool, role), role).not.toThrow();
    }
    expect(() => requireRole([], pageSectionCheckTool.roles)).toThrow(ToolError);
  });

  it('lets only STUDENT unlock', () => {
    expect(gate(pageSectionUnlockTool, 'STUDENT')).not.toThrow();
    for (const role of ['OWNER', 'TEACHER', 'ASSISTANT'] as Role[]) {
      expect(gate(pageSectionUnlockTool, role), role).toThrow(ToolError);
    }
  });
});

// ─── content_get: per-viewer text ───────────────────────────────────────────

describe('content_get on a page with locked sections', () => {
  it('the extractor never puts a locked body into the shared (index) text', () => {
    const extracted = extractText({ kind: 'blocknote', json: DOC }, { title: 'Lab 3' });
    expect(extracted.ok).toBe(true);
    for (const secret of SECRETS) expect(extracted.text).not.toContain(secret);
    expect(extracted.text).toContain('Hint one');
  });

  it('shows a student with no unlocks only markers, with ids and the unlock tool', async () => {
    rawRows = [indexRow(PAGE, 'Lab 3', 'pages/lab-3/content.json')];
    const payload = await getPage(ctxFor(STUDENT_A, 'STUDENT'));

    for (const secret of SECRETS) expect(payload.text).not.toContain(secret);
    expect(payload.text).toContain(
      '[Locked section "Hint one" (id lock1) — use page_section_unlock to open it]'
    );
    expect(payload.text).toContain(
      '[Locked section "Answer" (id lock3) — use page_section_unlock to open it]'
    );
    // A section nested in a closed one is not there at all, not even its id.
    expect(JSON.stringify(payload)).not.toContain('lock2');
    expect(payload.locked_sections).toEqual([
      { id: 'lock1', title: 'Hint one', open: false },
      { id: 'lock3', title: 'Answer', open: false },
    ]);
    expect(payload.indexed).toBe(true);
  });

  it("never shows student A the body student B unlocked, before or after B's read", async () => {
    unlocks = [unlockRow(STUDENT_B, 'lock1')];
    rawRows = [indexRow(PAGE, 'Lab 3', 'pages/lab-3/content.json')];

    const before = await getPage(ctxFor(STUDENT_A, 'STUDENT'));
    const forB = await getPage(ctxFor(STUDENT_B, 'STUDENT'));
    const after = await getPage(ctxFor(STUDENT_A, 'STUDENT'));

    expect(forB.text).toContain('SECRET-ONE');
    expect(forB.text).not.toContain('SECRET-TWO');
    expect(forB.text).not.toContain('SECRET-THREE');
    expect(forB.text).toContain('(id lock2) — use page_section_unlock');
    for (const payload of [before, after]) {
      for (const secret of SECRETS) expect(payload.text).not.toContain(secret);
    }
    // Reader state is read per page AND user: A's query never names B.
    const reads = prismaCallsFor('pageSectionUnlock', 'findMany').map(
      c => (c.args as { where: Row }).where
    );
    expect(reads).toContainEqual({ page_id: PAGE, user_id: STUDENT_A });
    expect(reads.every(where => typeof where.user_id === 'string')).toBe(true);
  });

  it('ignores an unlock row the same student holds in another classroom', async () => {
    unlocks = [unlockRow(STUDENT_A, 'lock1', CLASS_B, FOREIGN)];
    rawRows = [indexRow(PAGE, 'Lab 3', 'pages/lab-3/content.json')];
    const payload = await getPage(ctxFor(STUDENT_A, 'STUDENT'));
    for (const secret of SECRETS) expect(payload.text).not.toContain(secret);
  });

  it.each([
    ['teacher', TEACHER, 'TEACHER'],
    ['assistant', ASSISTANT, 'ASSISTANT'],
    ['teacher who is also a student', STAFF_STUDENT, 'STUDENT'],
  ] as const)('shows a %s every locked body', async (_label, userId, role) => {
    rawRows = [indexRow(PAGE, 'Lab 3', 'pages/lab-3/content.json')];
    const payload = await getPage(ctxFor(userId, role));
    for (const secret of SECRETS) expect(payload.text).toContain(secret);
    expect(payload.text).toContain('[End of locked section "Hint one"]');
    expect((payload.locked_sections as Array<{ open: boolean }>).every(s => s.open)).toBe(true);
  });

  it('reveals by real roles under an Ask Moji STUDENT ceiling (D11)', async () => {
    // The role ceiling narrows the registry's role resolution only; the
    // locked-section reveal still reads every membership the caller holds, so
    // a teacher who is also a student keeps the bodies in the student view.
    rawRows = [indexRow(PAGE, 'Lab 3', 'pages/lab-3/content.json')];
    const ctx = ctxFor(STAFF_STUDENT, 'STUDENT', { scopes: ['read'] });
    ctx.viewer = { ...ctx.viewer, roleCeiling: 'STUDENT' };
    const payload = await getPage(ctx);
    for (const secret of SECRETS) expect(payload.text).toContain(secret);
  });

  it("reads a confined launch session's token as STUDENT only, as the page does", async () => {
    // The reader rule takes the session's confinement (sectionViewer's
    // `confined`): only STUDENT rows count, so no staff row reveals a body.
    rawRows = [indexRow(PAGE, 'Lab 3', 'pages/lab-3/content.json')];
    const ctx = ctxFor(STAFF_STUDENT, 'STUDENT', { scopes: ['read'] });
    ctx.viewer = { ...ctx.viewer, confined: { sessionId: 'sess-1', classroomId: CLASS_A } };
    const payload = await getPage(ctx);
    for (const secret of SECRETS) expect(payload.text).not.toContain(secret);
    expect(payload.text).toContain('[Locked section "Hint one" — the student can unlock it');
  });

  it('shows a pending (not accepted) student titles only, with no id and no unlock hint', async () => {
    rawRows = [indexRow(PAGE, 'Lab 3', 'pages/lab-3/content.json')];
    const payload = await getPage(ctxFor(PENDING, 'STUDENT'));
    for (const secret of SECRETS) expect(payload.text).not.toContain(secret);
    expect(payload.text).toContain('[Locked section "Hint one"]');
    expect(payload.text).not.toContain('lock1');
    expect(payload.text).not.toContain('page_section_unlock');
  });

  it('points a read-only token (Ask Moji) at the page rather than at a tool it lacks', async () => {
    rawRows = [indexRow(PAGE, 'Lab 3', 'pages/lab-3/content.json')];
    const payload = await getPage(ctxFor(STUDENT_A, 'STUDENT', { scopes: ['read'] }));
    expect(payload.text).toContain(
      '[Locked section "Hint one" — the student can unlock it on the page]'
    );
    expect(payload.text).not.toContain('page_section_unlock');
  });

  it('builds the same per-viewer text on the live fallback (page not indexed yet)', async () => {
    rawRows = [];
    const student = await getPage(ctxFor(STUDENT_A, 'STUDENT'));
    expect(student.indexed).toBe(false);
    for (const secret of SECRETS) expect(student.text).not.toContain(secret);
    expect(student.text).toContain('(id lock1) — use page_section_unlock');

    const teacher = await getPage(ctxFor(TEACHER, 'TEACHER'));
    for (const secret of SECRETS) expect(teacher.text).toContain(secret);
  });

  it('keeps the index text when the content cannot be read (it never holds a body)', async () => {
    rawRows = [indexRow(PAGE, 'Lab 3', 'pages/lab-3/content.json')];
    mocks.fetchContentText.mockResolvedValue(null);
    const payload = await getPage(ctxFor(TEACHER, 'TEACHER'));
    expect(payload.text).toBe('Lab 3\nRead this first.\nPart one\nHint one\nAnswer');
    expect(payload).not.toHaveProperty('locked_sections');
  });

  it('serves a page without locked sections its index text unchanged', async () => {
    rawRows = [
      { ...indexRow(PLAIN, 'Plain', 'pages/plain/content.json'), text: 'Plain\nJust text.' },
    ];
    const payload = await getPage(ctxFor(STUDENT_A, 'STUDENT'), PLAIN);
    expect(payload.text).toBe('Plain\nJust text.');
    expect(payload).not.toHaveProperty('locked_sections');
    // No reader state is read for a page with nothing locked.
    expect(prismaCallsFor('pageSectionUnlock')).toHaveLength(0);
  });

  it('reads the page content by a query scoped to the bound classroom', async () => {
    rawRows = [indexRow(PAGE, 'Lab 3', 'pages/lab-3/content.json')];
    await getPage(ctxFor(STUDENT_A, 'STUDENT'));
    const [lookup] = prismaCallsFor('page', 'findFirst');
    expect((lookup.args as { where: Row }).where).toEqual({ id: PAGE, classroom_id: CLASS_A });
  });
});

const checkRow = (user_id: string, block_id: string, page_id = PAGE): Row => ({
  id: `seed-check-${user_id}-${block_id}-${page_id}`,
  page_id,
  user_id,
  block_id,
  checked_at: new Date('2026-10-11T09:00:00.000Z'),
});

describe("content_get shows the caller's own checked state", () => {
  it('marks a heading done for the student who checked it, and only for them', async () => {
    checks = [checkRow(STUDENT_A, 'h1')];
    rawRows = [indexRow(PAGE, 'Lab 3', 'pages/lab-3/content.json')];

    const forA = await getPage(ctxFor(STUDENT_A, 'STUDENT'));
    const forB = await getPage(ctxFor(STUDENT_B, 'STUDENT'));

    expect(forA.text).toContain('Part one [done] (id h1)');
    expect(forA.checkable_headings).toEqual([{ id: 'h1', title: 'Part one', checked: true }]);
    expect(forB.text).toContain('Part one [not done] (id h1)');
    expect(forB.text).not.toContain('[done] (id h1)');
    expect(forB.checkable_headings).toEqual([{ id: 'h1', title: 'Part one', checked: false }]);
    // A heading inside a closed locked section is not there for a student.
    expect(JSON.stringify(forA)).not.toContain('h2');
    // Check rows are read per page AND user (the comment count on a page with
    // locked sections reads the caller's own state once more, scoped the same).
    const reads = prismaCallsFor('pageSectionCheck', 'findMany').map(
      c => (c.args as { where: Row }).where
    );
    expect([...new Map(reads.map(where => [JSON.stringify(where), where])).values()]).toEqual([
      { page_id: PAGE, user_id: STUDENT_A },
      { page_id: PAGE, user_id: STUDENT_B },
    ]);
  });

  it("ignores the student's check on another classroom's page with the same block id", async () => {
    checks = [checkRow(STUDENT_A, 'h1', FOREIGN)];
    rawRows = [indexRow(PAGE, 'Lab 3', 'pages/lab-3/content.json')];
    const payload = await getPage(ctxFor(STUDENT_A, 'STUDENT'));
    expect(payload.text).toContain('Part one [not done] (id h1)');
  });

  it("shows staff their own state on every heading, the locked body's included", async () => {
    checks = [checkRow(STUDENT_A, 'h1'), checkRow(TEACHER, 'h2')];
    rawRows = [indexRow(PAGE, 'Lab 3', 'pages/lab-3/content.json')];
    const payload = await getPage(ctxFor(TEACHER, 'TEACHER'));
    expect(payload.text).toContain('Part one [not done] (id h1)');
    expect(payload.text).toContain('Answer step [done] (id h2)');
  });

  it('shows a pending invitee no state at all', async () => {
    checks = [checkRow(PENDING, 'h1')];
    rawRows = [indexRow(PAGE, 'Lab 3', 'pages/lab-3/content.json')];
    const payload = await getPage(ctxFor(PENDING, 'STUDENT'));
    expect(payload.text).not.toContain('done]');
    expect(payload).not.toHaveProperty('checkable_headings');
  });

  it('answers a page with checkable headings but no locked section per viewer too', async () => {
    checks = [checkRow(STUDENT_B, 'step1', CHECKLIST)];
    rawRows = [
      {
        ...indexRow(CHECKLIST, 'Checklist', 'pages/checklist/content.json'),
        text: 'Checklist\nStep one',
      },
    ];
    const forA = await getPage(ctxFor(STUDENT_A, 'STUDENT'), CHECKLIST);
    expect(forA.text).toBe('Checklist\nStep one [not done] (id step1)');
    expect(forA).not.toHaveProperty('locked_sections');

    const pending = await getPage(ctxFor(PENDING, 'STUDENT'), CHECKLIST);
    expect(pending.text).toBe('Checklist\nStep one');
  });
});

describe('content_get on a page with steps', () => {
  const read = async (ctx: ToolContext) => {
    rawRows = [indexRow(STEPS, 'Steps', 'pages/steps/content.json')];
    return (await getPage(ctx, STEPS)).text as string;
  };

  it('numbers each step as the reader draws it, for every viewer', async () => {
    // Staff: the body is a list of its own, so its step is 1 and "Run it" is 2.
    expect(await read(ctxFor(TEACHER, 'TEACHER'))).toBe(
      [
        'Steps',
        '1. Install',
        '[Locked section "Hint" (id lockS): students see this only after unlocking it]',
        '1. Hidden step',
        'SECRET-STEP',
        '[End of locked section "Hint"]',
        '2. Run it',
        '1. Watch the log',
      ].join('\n')
    );
    // A student who unlocked it: the same numbers.
    unlocks = [unlockRow(STUDENT_B, 'lockS', CLASS_A, STEPS)];
    const unlocked = await read(ctxFor(STUDENT_B, 'STUDENT'));
    expect(unlocked).toContain('\n1. Hidden step\nSECRET-STEP\n');
    expect(unlocked).toContain('\n2. Run it\n1. Watch the log');
    // A student who did not: no body, and the outer numbers unchanged.
    const locked = await read(ctxFor(STUDENT_A, 'STUDENT'));
    expect(locked).not.toContain('Hidden step');
    expect(locked).not.toContain('SECRET-STEP');
    expect(locked).toContain('Steps\n1. Install\n[Locked section "Hint" (id lockS)');
    expect(locked).toContain('\n2. Run it\n1. Watch the log');
  });
});

describe('viewerPageBlocks', () => {
  it('never mutates the stored blocks', () => {
    const before = JSON.stringify(DOC_BLOCKS);
    viewerPageBlocks(DOC_BLOCKS, {
      revealAll: false,
      unlocked: new Set(['lock1']),
      canUnlock: true,
      canCheck: false,
      checked: new Set(),
      hasWriteTools: true,
    });
    viewerPageBlocks(DOC_BLOCKS, {
      revealAll: true,
      unlocked: new Set(),
      canUnlock: false,
      canCheck: false,
      checked: new Set(),
      hasWriteTools: false,
    });
    expect(JSON.stringify(DOC_BLOCKS)).toBe(before);
  });

  it('shows staff a locked section that has no id', () => {
    const blocks = [
      {
        type: 'lockedSection',
        props: { title: 'No id' },
        children: [{ type: 'paragraph', content: text('BODY') }],
      },
    ];
    const staff = viewerPageBlocks(blocks, {
      revealAll: true,
      unlocked: new Set(),
      canUnlock: false,
      canCheck: false,
      checked: new Set(),
      hasWriteTools: false,
    });
    expect(JSON.stringify(staff.blocks)).toContain('BODY');
    const student = viewerPageBlocks(blocks, {
      revealAll: false,
      unlocked: new Set(),
      canUnlock: true,
      canCheck: false,
      checked: new Set(),
      hasWriteTools: true,
    });
    expect(JSON.stringify(student.blocks)).not.toContain('BODY');
  });
});

// ─── page_section_unlock ────────────────────────────────────────────────────

describe('page_section_unlock', () => {
  it("records the unlock with the page's classroom and returns only that section's body", async () => {
    const payload = await unlock(ctxFor(STUDENT_A, 'STUDENT'), 'lock1');

    expect(payload).toMatchObject({
      page_id: PAGE,
      block_id: 'lock1',
      title: 'Hint one',
      already_unlocked: false,
    });
    expect(payload.text).toContain('SECRET-ONE');
    expect(payload.text).not.toContain('SECRET-TWO');
    expect(payload.text).not.toContain('SECRET-THREE');
    expect(payload.text).toContain('(id lock2) — use page_section_unlock');
    expect(payload.text).not.toContain('Read this first.');

    expect(unlocks).toEqual([
      expect.objectContaining({
        page_id: PAGE,
        user_id: STUDENT_A,
        classroom_id: CLASS_A,
        block_id: 'lock1',
      }),
    ]);
    expect(mocks.auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: STUDENT_A,
        classroom_id: CLASS_A,
        resource_type: 'PAGES',
        resource_id: PAGE,
        action: 'CREATE',
        data: expect.objectContaining({ tool: 'page_section_unlock', block_id: 'lock1' }),
      })
    );
  });

  it('is idempotent: a second call keeps the first time and writes nothing', async () => {
    const first = await unlock(ctxFor(STUDENT_A, 'STUDENT'), 'lock1');
    mocks.auditCreate.mockClear();
    const second = await unlock(ctxFor(STUDENT_A, 'STUDENT'), 'lock1');
    expect(second.already_unlocked).toBe(true);
    expect(second.unlocked_at).toBe(first.unlocked_at);
    expect(unlocks).toHaveLength(1);
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('refuses a section nested in a closed one exactly like an id that does not exist', async () => {
    const ctx = ctxFor(STUDENT_A, 'STUDENT');
    const nested = await refusalOf(() =>
      pageSectionUnlockTool.handler({ classroom: 'org/a', page_id: PAGE, block_id: 'lock2' }, ctx)
    );
    const bogus = await refusalOf(() =>
      pageSectionUnlockTool.handler({ classroom: 'org/a', page_id: PAGE, block_id: 'nope' }, ctx)
    );
    const heading = await refusalOf(() =>
      pageSectionUnlockTool.handler({ classroom: 'org/a', page_id: PAGE, block_id: 'h1' }, ctx)
    );
    expect(nested).toEqual(bogus);
    expect(heading).toEqual(bogus);
    expect(bogus.error).toBe('invalid_params');
    expect(unlocks).toHaveLength(0);

    // Once the outer section is open, the nested one can be unlocked.
    await unlock(ctx, 'lock1');
    const inner = await unlock(ctx, 'lock2');
    expect(inner.text).toContain('SECRET-TWO');
  });

  it("does not open a nested section on another student's unlock of its parent", async () => {
    unlocks = [unlockRow(STUDENT_B, 'lock1')];
    const refusal = await refusalOf(() =>
      pageSectionUnlockTool.handler(
        { classroom: 'org/a', page_id: PAGE, block_id: 'lock2' },
        ctxFor(STUDENT_A, 'STUDENT')
      )
    );
    expect(refusal.error).toBe('invalid_params');
  });

  it('refuses staff who are also students: they already see everything', async () => {
    const refusal = await refusalOf(() =>
      pageSectionUnlockTool.handler(
        { classroom: 'org/a', page_id: PAGE, block_id: 'lock1' },
        ctxFor(STAFF_STUDENT, 'STUDENT')
      )
    );
    expect(refusal).toMatchObject({ error: 'forbidden', code: 'TEACHING_TEAM' });
    expect(unlocks).toHaveLength(0);
  });

  it('refuses a pending invitee as not found', async () => {
    const refusal = await refusalOf(() =>
      pageSectionUnlockTool.handler(
        { classroom: 'org/a', page_id: PAGE, block_id: 'lock1' },
        ctxFor(PENDING, 'STUDENT')
      )
    );
    expect(refusal.error).toBe('not_found');
    expect(unlocks).toHaveLength(0);
  });

  it('answers a draft page and another classroom’s page with the same not-found', async () => {
    const ctx = ctxFor(STUDENT_A, 'STUDENT');
    const draft = await refusalOf(() =>
      pageSectionUnlockTool.handler({ classroom: 'org/a', page_id: DRAFT, block_id: 'lock1' }, ctx)
    );
    const foreign = await refusalOf(() =>
      pageSectionUnlockTool.handler(
        { classroom: 'org/a', page_id: FOREIGN, block_id: 'lock1' },
        ctx
      )
    );
    expect(draft).toEqual(foreign);
    expect(draft.error).toBe('not_found');
    expect(unlocks).toHaveLength(0);
    // The foreign page was never even read from its repo.
    expect(mocks.fetchContentText.mock.calls.map(c => c[1])).not.toContain(
      'pages/other/content.json'
    );
  });
});

// ─── page_section_check ─────────────────────────────────────────────────────

describe('page_section_check', () => {
  const check = (ctx: ToolContext, block_id: string, checked: boolean, page_id = PAGE) =>
    call(pageSectionCheckTool, { classroom: 'org/a', page_id, block_id, checked }, ctx);
  const refuse = (ctx: ToolContext, block_id: string, page_id = PAGE) =>
    refusalOf(() =>
      pageSectionCheckTool.handler({ classroom: 'org/a', page_id, block_id, checked: true }, ctx)
    );

  it("checks and unchecks the caller's own heading, auditing each change", async () => {
    checks = [checkRow(STUDENT_B, 'h1')];
    const ctx = ctxFor(STUDENT_A, 'STUDENT');

    const on = await check(ctx, 'h1', true);
    expect(on).toMatchObject({ block_id: 'h1', title: 'Part one', checked: true, changed: true });
    expect(checks.filter(row => row.user_id === STUDENT_A)).toEqual([
      expect.objectContaining({ page_id: PAGE, user_id: STUDENT_A, block_id: 'h1' }),
    ]);
    expect(mocks.auditCreate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        user_id: STUDENT_A,
        classroom_id: CLASS_A,
        resource_type: 'PAGES',
        resource_id: PAGE,
        action: 'CREATE',
        data: expect.objectContaining({
          tool: 'page_section_check',
          block_id: 'h1',
          checked: true,
        }),
      })
    );

    const off = await check(ctx, 'h1', false);
    expect(off).toMatchObject({ checked: false, changed: true });
    expect(mocks.auditCreate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'DELETE',
        data: expect.objectContaining({
          tool: 'page_section_check',
          block_id: 'h1',
          checked: false,
        }),
      })
    );
    // Only A's row went; B's check on the same heading is untouched.
    expect(checks).toEqual([expect.objectContaining({ user_id: STUDENT_B, block_id: 'h1' })]);
    const deletes = prismaCallsFor('pageSectionCheck', 'deleteMany').map(
      c => (c.args as { where: Row }).where
    );
    expect(deletes).toEqual([{ page_id: PAGE, user_id: STUDENT_A, block_id: 'h1' }]);
  });

  it('writes and audits nothing when the state already matches', async () => {
    checks = [checkRow(STUDENT_A, 'h1')];
    const payload = await check(ctxFor(STUDENT_A, 'STUDENT'), 'h1', true);
    expect(payload.changed).toBe(false);
    // A repeat check may reach the database (skipDuplicates makes it a no-op),
    // but never adds a row and never reaches the audit log.
    expect(checks).toHaveLength(1);
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('writes and audits nothing when unchecking a heading that is not checked', async () => {
    checks = [checkRow(STUDENT_B, 'h1')];
    const payload = await check(ctxFor(STUDENT_A, 'STUDENT'), 'h1', false);
    expect(payload).toMatchObject({ checked: false, changed: false });
    expect(checks).toEqual([expect.objectContaining({ user_id: STUDENT_B })]);
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('checks with skipDuplicates on the caller own key', async () => {
    await check(ctxFor(STUDENT_A, 'STUDENT'), 'h1', true);
    const creates = prismaCallsFor('pageSectionCheck', 'createMany').map(c => c.args);
    expect(creates).toEqual([
      {
        data: [{ page_id: PAGE, user_id: STUDENT_A, block_id: 'h1' }],
        skipDuplicates: true,
      },
    ]);
  });

  it('refuses a heading inside a closed locked section like an id that does not exist', async () => {
    const ctx = ctxFor(STUDENT_A, 'STUDENT');
    const hidden = await refuse(ctx, 'h2');
    const bogus = await refuse(ctx, 'nope');
    const notAHeading = await refuse(ctx, 'lock1');
    expect(hidden).toEqual(bogus);
    expect(notAHeading).toEqual(bogus);
    expect(bogus.error).toBe('invalid_params');
    expect(checks).toHaveLength(0);

    // Opened, it can be checked.
    await call(
      pageSectionUnlockTool,
      { classroom: 'org/a', page_id: PAGE, block_id: 'lock3' },
      ctx
    );
    expect((await check(ctx, 'h2', true)).changed).toBe(true);
  });

  it("does not reach a heading through another student's unlock", async () => {
    unlocks = [unlockRow(STUDENT_B, 'lock3')];
    expect((await refuse(ctxFor(STUDENT_A, 'STUDENT'), 'h2')).error).toBe('invalid_params');
  });

  it('lets an accepted staff member check, like the page checkbox', async () => {
    const payload = await check(ctxFor(TEACHER, 'TEACHER'), 'h2', true);
    expect(payload.changed).toBe(true);
    expect(checks).toEqual([expect.objectContaining({ user_id: TEACHER, block_id: 'h2' })]);
  });

  it('refuses a pending invitee as not found', async () => {
    expect((await refuse(ctxFor(PENDING, 'STUDENT'), 'h1')).error).toBe('not_found');
    expect(checks).toHaveLength(0);
  });

  it("answers a draft page and another classroom's page with the same not-found", async () => {
    const ctx = ctxFor(STUDENT_A, 'STUDENT');
    const draft = await refuse(ctx, 'h1', DRAFT);
    const foreign = await refuse(ctx, 'h1', FOREIGN);
    expect(draft).toEqual(foreign);
    expect(draft.error).toBe('not_found');
    expect(checks).toHaveLength(0);
    expect(mocks.auditCreate).not.toHaveBeenCalled();
    expect(mocks.fetchContentText.mock.calls.map(c => c[1])).not.toContain(
      'pages/other/content.json'
    );
  });
});

// ─── page_sections_status ───────────────────────────────────────────────────

describe('page_sections_status', () => {
  const status = (ctx: ToolContext, page_id = PAGE) =>
    call(pageSectionsStatusTool, { classroom: 'org/a', page_id }, ctx);

  it("reports this classroom's current students only, per section, newest first", async () => {
    unlocks = [
      unlockRow(STUDENT_B, 'lock1'),
      // Another classroom's row on this page id, a removed student, and a
      // teacher who is also a student: none of them count.
      unlockRow(STUDENT_OTHER_CLASS, 'lock1', CLASS_B),
      unlockRow(REMOVED, 'lock1'),
      unlockRow(STAFF_STUDENT, 'lock3'),
      // Student A's unlock on classroom B's page stays out of A's page.
      unlockRow(STUDENT_A, 'lock1', CLASS_B, FOREIGN),
    ];
    checks = [
      {
        id: 'c1',
        page_id: PAGE,
        user_id: STUDENT_A,
        block_id: 'h1',
        checked_at: new Date('2026-10-11T10:00:00Z'),
      },
      {
        id: 'c2',
        page_id: PAGE,
        user_id: REMOVED,
        block_id: 'h1',
        checked_at: new Date('2026-10-11T11:00:00Z'),
      },
      {
        id: 'c3',
        page_id: FOREIGN,
        user_id: STUDENT_OTHER_CLASS,
        block_id: 'h1',
        checked_at: new Date('2026-10-11T12:00:00Z'),
      },
    ];

    const payload = await status(ctxFor(TEACHER, 'TEACHER'));

    expect(payload.students).toBe(2);
    expect(payload.checkable_headings).toEqual([
      {
        id: 'h1',
        title: 'Part one',
        checked: 1,
        students: [
          {
            name: `Name ${STUDENT_A}`,
            login: `login-${STUDENT_A}`,
            at: '2026-10-11T10:00:00.000Z',
          },
        ],
      },
      { id: 'h2', title: 'Answer step', checked: 0, students: [] },
    ]);
    expect(payload.locked_sections).toEqual([
      {
        id: 'lock1',
        title: 'Hint one',
        unlocked: 1,
        students: [
          {
            name: `Name ${STUDENT_B}`,
            login: `login-${STUDENT_B}`,
            at: '2026-10-10T15:00:00.000Z',
          },
        ],
      },
      { id: 'lock2', title: 'Deeper hint', unlocked: 0, students: [] },
      { id: 'lock3', title: 'Answer', unlocked: 0, students: [] },
    ]);
    const serialized = JSON.stringify(payload);
    for (const outsider of [STUDENT_OTHER_CLASS, REMOVED, STAFF_STUDENT]) {
      expect(serialized).not.toContain(outsider);
    }

    // The unlock query names this classroom and the current-student set.
    const [unlockQuery] = prismaCallsFor('pageSectionUnlock', 'findMany');
    expect((unlockQuery.args as { where: Row }).where).toMatchObject({
      page_id: PAGE,
      classroom_id: CLASS_A,
      user_id: { in: expect.arrayContaining([STUDENT_A, STUDENT_B]) },
    });
  });

  it('writes an audit VIEW row on every call', async () => {
    await status(ctxFor(TEACHER, 'TEACHER'));
    await status(ctxFor(TEACHER, 'TEACHER'));
    expect(mocks.auditCreate).toHaveBeenCalledTimes(2);
    expect(mocks.auditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: TEACHER,
        classroom_id: CLASS_A,
        resource_type: 'PAGES',
        resource_id: PAGE,
        action: 'VIEW',
        data: expect.objectContaining({ tool: 'page_sections_status' }),
      })
    );
  });

  it("answers another classroom's page as not found, and reads none of its rows", async () => {
    unlocks = [unlockRow(STUDENT_OTHER_CLASS, 'lock1', CLASS_B, FOREIGN)];
    const refusal = await refusalOf(() =>
      pageSectionsStatusTool.handler(
        { classroom: 'org/a', page_id: FOREIGN },
        ctxFor(TEACHER, 'TEACHER')
      )
    );
    expect(refusal.error).toBe('not_found');
    expect(prismaCallsFor('pageSectionUnlock')).toHaveLength(0);
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('still reports activity when the content cannot be read', async () => {
    unlocks = [unlockRow(STUDENT_B, 'lock1')];
    mocks.fetchContentText.mockResolvedValue(null);
    const payload = await status(ctxFor(TEACHER, 'TEACHER'));
    expect(payload.content_unavailable).toBe(true);
    expect(payload.not_in_current_content).toEqual([{ id: 'lock1', kind: 'unlock', count: 1 }]);
  });
});

// ─── Parity with the page (one shared reader rule) ──────────────────────────
//
// The registry resolves the caller's role in ANY invite state; these tools
// answer from `pageSections.sectionViewer` instead, the rule the page loader
// and POST /api/page-sections read, so both surfaces give the same answer.

describe('parity with the page: the shared reader rule', () => {
  // Mixed invite states, present only in this block (they would change the
  // current-student counts the tests above assert).
  const PARITY_MEMBERSHIPS: Row[] = [
    membership(PENDING_TEACHER, CLASS_A, 'TEACHER', false),
    membership(STUDENT_PENDING_TEACHER, CLASS_A, 'STUDENT'),
    membership(STUDENT_PENDING_TEACHER, CLASS_A, 'TEACHER', false),
    membership(STUDENT_PENDING_TA, CLASS_A, 'STUDENT'),
    membership(STUDENT_PENDING_TA, CLASS_A, 'ASSISTANT', false),
    membership(TEACHER_PENDING_OWNER, CLASS_A, 'TEACHER'),
    membership(TEACHER_PENDING_OWNER, CLASS_A, 'OWNER', false),
  ];
  beforeEach(() => {
    MEMBERSHIPS.push(...PARITY_MEMBERSHIPS);
  });
  afterEach(() => {
    MEMBERSHIPS.splice(MEMBERSHIPS.length - PARITY_MEMBERSHIPS.length);
  });

  it('check and unlock are reader-state writes (archived classrooms keep them); status is a read', () => {
    expect(pageSectionCheckTool.readerState).toBe(true);
    expect(pageSectionUnlockTool.readerState).toBe(true);
    expect(pageSectionsStatusTool.readerState).toBeUndefined();
  });

  it('page_sections_status: a pending TEACHER invite passes the registry and finds nothing', async () => {
    unlocks = [unlockRow(STUDENT_A, 'lock1')];
    const refusal = await refusalOf(() =>
      pageSectionsStatusTool.handler(
        { classroom: 'org/a', page_id: PAGE },
        ctxFor(PENDING_TEACHER, 'TEACHER')
      )
    );
    expect(refusal.error).toBe('not_found');
    expect(prismaCallsFor('pageSectionUnlock')).toHaveLength(0);
    expect(prismaCallsFor('pageSectionCheck')).toHaveLength(0);
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it("page_sections_status audits as the caller's ACCEPTED role", async () => {
    // Registry role OWNER (a pending owner invite), accepted role TEACHER.
    await call(
      pageSectionsStatusTool,
      { classroom: 'org/a', page_id: PAGE },
      ctxFor(TEACHER_PENDING_OWNER, 'OWNER')
    );
    expect(mocks.auditCreate).toHaveBeenCalledTimes(1);
    expect(mocks.auditCreate.mock.calls[0]?.[0]).toMatchObject({
      user_id: TEACHER_PENDING_OWNER,
      role: 'TEACHER',
      action: 'VIEW',
      data: { tool: 'page_sections_status', via: 'mcp', page_id: PAGE },
    });
  });

  it('a student with a pending TEACHER invite reads every body and cannot unlock (as on the page)', async () => {
    rawRows = [indexRow(PAGE, 'Lab 3', 'pages/lab-3/content.json')];
    // content_get: the registry resolves TEACHER (any state) for a MEMBER tool.
    const payload = await getPage(ctxFor(STUDENT_PENDING_TEACHER, 'TEACHER'));
    for (const secret of SECRETS) expect(payload.text).toContain(secret);
    expect(payload.text).not.toContain('page_section_unlock');

    // page_section_unlock: the registry resolves STUDENT (its only role).
    const refusal = await refusalOf(() =>
      pageSectionUnlockTool.handler(
        { classroom: 'org/a', page_id: PAGE, block_id: 'lock1' },
        ctxFor(STUDENT_PENDING_TEACHER, 'STUDENT')
      )
    );
    expect(refusal).toMatchObject({ error: 'forbidden', code: 'TEACHING_TEAM' });
    expect(unlocks).toHaveLength(0);
  });

  it('a pending TEACHER (no accepted row) reads every body but keeps no state', async () => {
    rawRows = [indexRow(PAGE, 'Lab 3', 'pages/lab-3/content.json')];
    const ctx = ctxFor(PENDING_TEACHER, 'TEACHER');
    const payload = await getPage(ctx);
    for (const secret of SECRETS) expect(payload.text).toContain(secret);
    expect(payload.checkable_headings).toBeUndefined();
    const refusal = await refusalOf(() =>
      pageSectionCheckTool.handler(
        { classroom: 'org/a', page_id: PAGE, block_id: 'h1', checked: true },
        ctx
      )
    );
    expect(refusal.error).toBe('not_found');
    expect(checks).toHaveLength(0);
  });

  describe('draft pages: OWNER/TEACHER/ASSISTANT in any invite state', () => {
    it('content_get serves a draft to a student whose ASSISTANT invite is pending, locked bodies still redacted (indexed and live)', async () => {
      // The registry resolves ASSISTANT (any state): the pages app's existing
      // draft rule lets them open the draft, but they do not reveal all.
      const ctx = ctxFor(STUDENT_PENDING_TA, 'ASSISTANT');
      rawRows = [{ ...indexRow(DRAFT, 'Draft lab', 'pages/draft/content.json'), isDraft: true }];
      const indexed = await getPage(ctx, DRAFT);
      rawRows = [];
      const live = await getPage(ctx, DRAFT);
      for (const payload of [indexed, live]) {
        expect(payload.id).toBe(DRAFT);
        for (const secret of SECRETS) expect(payload.text).not.toContain(secret);
      }
    });

    it('content_get refuses a draft to a plain student (indexed and live)', async () => {
      const ctx = ctxFor(STUDENT_A, 'STUDENT');
      rawRows = [{ ...indexRow(DRAFT, 'Draft lab', 'pages/draft/content.json'), isDraft: true }];
      const indexed = await refusalOf(() =>
        contentGetTool.handler({ classroom: 'org/a', kind: 'page', id: DRAFT }, ctx)
      );
      rawRows = [];
      const live = await refusalOf(() =>
        contentGetTool.handler({ classroom: 'org/a', kind: 'page', id: DRAFT }, ctx)
      );
      for (const refusal of [indexed, live]) expect(refusal.error).toBe('not_found');
      // The live path refused before reading the draft's content.
      expect(mocks.fetchContentText.mock.calls.map(c => c[1])).not.toContain(
        'pages/draft/content.json'
      );
    });

    it('content_get still serves a draft to the accepted teaching team and to a pending teacher', async () => {
      for (const [userId, role] of [
        [ASSISTANT, 'ASSISTANT'],
        [TEACHER, 'TEACHER'],
        [PENDING_TEACHER, 'TEACHER'],
      ] as const) {
        rawRows = [{ ...indexRow(DRAFT, 'Draft lab', 'pages/draft/content.json'), isDraft: true }];
        const payload = await getPage(ctxFor(userId, role), DRAFT);
        expect(payload.id, userId).toBe(DRAFT);
      }
    });

    it('page_section_check: a draft is not found unless the caller can view drafts', async () => {
      const refusal = await refusalOf(() =>
        pageSectionCheckTool.handler(
          { classroom: 'org/a', page_id: DRAFT, block_id: 'h1', checked: true },
          ctxFor(STUDENT_A, 'STUDENT')
        )
      );
      expect(refusal.error).toBe('not_found');
      expect(checks).toHaveLength(0);

      // An accepted student with a pending ASSISTANT invite can view drafts (existing rule).
      const okTa = await call(
        pageSectionCheckTool,
        { classroom: 'org/a', page_id: DRAFT, block_id: 'h1', checked: true },
        ctxFor(STUDENT_PENDING_TA, 'ASSISTANT')
      );
      expect(okTa).toMatchObject({ checked: true });

      // An accepted student with a pending TEACHER invite edits, so the draft opens.
      const ok = await call(
        pageSectionCheckTool,
        { classroom: 'org/a', page_id: DRAFT, block_id: 'h1', checked: true },
        ctxFor(STUDENT_PENDING_TEACHER, 'TEACHER')
      );
      expect(ok).toMatchObject({ checked: true, changed: true });
    });
  });

  it("audits check and unlock as the caller's ACCEPTED role", async () => {
    await call(
      pageSectionCheckTool,
      { classroom: 'org/a', page_id: PAGE, block_id: 'h1', checked: true },
      ctxFor(STUDENT_PENDING_TA, 'ASSISTANT')
    );
    await unlock(ctxFor(STUDENT_PENDING_TA, 'STUDENT'), 'lock1');
    expect(mocks.auditCreate.mock.calls.map(c => (c[0] as { role: string }).role)).toEqual([
      'STUDENT',
      'STUDENT',
    ]);
  });

  it('check → uncheck → check writes three audit rows, none coalesced', async () => {
    const ctx = ctxFor(STUDENT_A, 'STUDENT');
    for (const checked of [true, false, true]) {
      await call(
        pageSectionCheckTool,
        { classroom: 'org/a', page_id: PAGE, block_id: 'h1', checked },
        ctx
      );
    }
    expect(mocks.auditCreate).toHaveBeenCalledTimes(3);
    expect(mocks.auditCreate.mock.calls.map(c => (c[0] as { action: string }).action)).toEqual([
      'CREATE',
      'DELETE',
      'CREATE',
    ]);
  });

  it('a failed audit write after the act is not a tool error (check, unlock, status)', async () => {
    mocks.auditCreate.mockRejectedValue(new Error('audit down'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const checked = await call(
        pageSectionCheckTool,
        { classroom: 'org/a', page_id: PAGE, block_id: 'h1', checked: true },
        ctxFor(STUDENT_A, 'STUDENT')
      );
      expect(checked).toMatchObject({ checked: true, changed: true });

      const opened = await unlock(ctxFor(STUDENT_A, 'STUDENT'), 'lock1');
      expect(opened.text).toContain('SECRET-ONE');
      expect(unlocks).toHaveLength(1);

      const report = await call(
        pageSectionsStatusTool,
        { classroom: 'org/a', page_id: PAGE },
        ctxFor(TEACHER, 'TEACHER')
      );
      expect(report.page_id).toBe(PAGE);
      // Each of the three rows tried twice, then one audit_miss line each.
      expect(mocks.auditCreate).toHaveBeenCalledTimes(6);
      expect(error.mock.calls.filter(c => c[0] === 'audit_miss')).toHaveLength(3);
    } finally {
      error.mockRestore();
    }
  });
});

// ─── Student check lists (personal check list items) ────────────────────────

describe('student check lists', () => {
  const setupIndex = () => [
    {
      ...indexRow(STUDENT_LIST, 'Setup', 'pages/setup/content.json'),
      text: 'Setup\nInstall Node\nClone the repo\nPlain item\nExtras\nWrap up',
    },
  ];
  const check = (ctx: ToolContext, block_id: string, checked: boolean) =>
    call(
      pageSectionCheckTool,
      { classroom: 'org/a', page_id: STUDENT_LIST, block_id, checked },
      ctx
    );
  const refuse = (ctx: ToolContext, block_id: string) =>
    refusalOf(() =>
      pageSectionCheckTool.handler(
        { classroom: 'org/a', page_id: STUDENT_LIST, block_id, checked: true },
        ctx
      )
    );

  it("content_get shows each student their own ticks, never the author's or another student's", async () => {
    checks = [checkRow(STUDENT_A, 'item2', STUDENT_LIST)];
    rawRows = setupIndex();

    const forA = await getPage(ctxFor(STUDENT_A, 'STUDENT'), STUDENT_LIST);
    const forB = await getPage(ctxFor(STUDENT_B, 'STUDENT'), STUDENT_LIST);

    // The author ticked item1; that is not A's or B's tick.
    expect(forA.text).toContain('[ ] Install Node (id item1)');
    expect(forA.text).toContain('[x] Clone the repo (id item2)');
    expect(forB.text).toContain('[ ] Install Node (id item1)');
    expect(forB.text).toContain('[ ] Clone the repo (id item2)');
    expect(forB.text).not.toContain('[x]');
    expect(forA.check_list_items).toEqual([
      { id: 'item1', title: 'Install Node', checked: false },
      { id: 'item2', title: 'Clone the repo', checked: true },
    ]);
    expect(forB.check_list_items).toEqual([
      { id: 'item1', title: 'Install Node', checked: false },
      { id: 'item2', title: 'Clone the repo', checked: false },
    ]);
    // A plain item is plain text: no marker, no id.
    expect(forA.text).toMatch(/(^|\n)Plain item(\n|$)/);
    expect(forA.text).not.toContain('plain1');
    // An item inside a closed locked section is not there for a student.
    expect(JSON.stringify(forA)).not.toContain('item3');
    expect(JSON.stringify(forA)).not.toContain('Bonus step');
    // The heading keeps its own marker.
    expect(forA.text).toContain('Wrap up [not done] (id hP)');
    expect(forA.checkable_headings).toEqual([{ id: 'hP', title: 'Wrap up', checked: false }]);
  });

  it('content_get gives a pending invitee the items as plain text, no state, no ids', async () => {
    checks = [checkRow(PENDING, 'item1', STUDENT_LIST)];
    rawRows = setupIndex();
    const payload = await getPage(ctxFor(PENDING, 'STUDENT'), STUDENT_LIST);
    expect(payload.text).toContain('Install Node');
    expect(payload.text).not.toMatch(/\[x\]|\[ \]/);
    expect(payload.text).not.toContain('item1');
    expect(payload).not.toHaveProperty('check_list_items');
  });

  it('content_get shows staff their own state on every item, the locked one included', async () => {
    checks = [checkRow(STUDENT_A, 'item1', STUDENT_LIST), checkRow(TEACHER, 'item3', STUDENT_LIST)];
    rawRows = setupIndex();
    const payload = await getPage(ctxFor(TEACHER, 'TEACHER'), STUDENT_LIST);
    expect(payload.text).toContain('[ ] Install Node (id item1)');
    expect(payload.text).toContain('[x] Bonus step (id item3)');
  });

  it("page_section_check ticks the caller's own item only, audited like a heading", async () => {
    checks = [checkRow(STUDENT_B, 'item1', STUDENT_LIST)];
    const ctx = ctxFor(STUDENT_A, 'STUDENT');

    const on = await check(ctx, 'item1', true);
    expect(on).toMatchObject({
      block_id: 'item1',
      title: 'Install Node',
      checked: true,
      changed: true,
    });
    expect(mocks.auditCreate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        user_id: STUDENT_A,
        classroom_id: CLASS_A,
        resource_type: 'PAGES',
        resource_id: STUDENT_LIST,
        action: 'CREATE',
        data: expect.objectContaining({
          tool: 'page_section_check',
          via: 'mcp',
          block_id: 'item1',
          checked: true,
        }),
      })
    );

    // A's read shows A's tick; B's own tick is still B's alone.
    rawRows = setupIndex();
    const forA = await getPage(ctx, STUDENT_LIST);
    expect(forA.text).toContain('[x] Install Node (id item1)');
    const off = await check(ctx, 'item1', false);
    expect(off).toMatchObject({ checked: false, changed: true });
    expect(checks).toEqual([
      expect.objectContaining({ user_id: STUDENT_B, block_id: 'item1', page_id: STUDENT_LIST }),
    ]);
  });

  it('refuses a plain item and an item inside a closed locked section like an id that does not exist', async () => {
    const ctx = ctxFor(STUDENT_A, 'STUDENT');
    const bogus = await refuse(ctx, 'nope');
    expect(await refuse(ctx, 'plain1')).toEqual(bogus);
    expect(await refuse(ctx, 'item3')).toEqual(bogus);
    expect(bogus.error).toBe('invalid_params');
    expect(checks).toHaveLength(0);
    expect(mocks.auditCreate).not.toHaveBeenCalled();

    // Another student's unlock does not open it for A.
    unlocks = [unlockRow(STUDENT_B, 'lockP', CLASS_A, STUDENT_LIST)];
    expect(await refuse(ctx, 'item3')).toEqual(bogus);

    // A's own unlock does.
    await call(
      pageSectionUnlockTool,
      { classroom: 'org/a', page_id: STUDENT_LIST, block_id: 'lockP' },
      ctx
    );
    expect((await check(ctx, 'item3', true)).changed).toBe(true);
  });

  it('page_section_unlock lists the opened body’s items with the caller’s state', async () => {
    checks = [checkRow(STUDENT_A, 'item3', STUDENT_LIST)];
    const payload = await call(
      pageSectionUnlockTool,
      { classroom: 'org/a', page_id: STUDENT_LIST, block_id: 'lockP' },
      ctxFor(STUDENT_A, 'STUDENT')
    );
    expect(payload.text).toContain('[x] Bonus step (id item3)');
    expect(payload.check_list_items).toEqual([{ id: 'item3', title: 'Bonus step', checked: true }]);
  });

  it('page_sections_status lists each item with who ticked it and when, current students only', async () => {
    checks = [
      {
        ...checkRow(STUDENT_A, 'item1', STUDENT_LIST),
        checked_at: new Date('2026-10-11T10:00:00Z'),
      },
      {
        ...checkRow(STUDENT_B, 'item1', STUDENT_LIST),
        checked_at: new Date('2026-10-11T12:00:00Z'),
      },
      checkRow(REMOVED, 'item2', STUDENT_LIST),
      checkRow(STAFF_STUDENT, 'item2', STUDENT_LIST),
      // Classroom B's page with the same block id stays out.
      checkRow(STUDENT_OTHER_CLASS, 'item1', FOREIGN),
    ];
    const payload = await call(
      pageSectionsStatusTool,
      { classroom: 'org/a', page_id: STUDENT_LIST },
      ctxFor(TEACHER, 'TEACHER')
    );
    expect(payload.check_list_items).toEqual([
      {
        id: 'item1',
        title: 'Install Node',
        checked: 2,
        students: [
          {
            name: `Name ${STUDENT_B}`,
            login: `login-${STUDENT_B}`,
            at: '2026-10-11T12:00:00.000Z',
          },
          {
            name: `Name ${STUDENT_A}`,
            login: `login-${STUDENT_A}`,
            at: '2026-10-11T10:00:00.000Z',
          },
        ],
      },
      { id: 'item2', title: 'Clone the repo', checked: 0, students: [] },
      { id: 'item3', title: 'Bonus step', checked: 0, students: [] },
    ]);
    // Headings stay headings; items are not "not in the current content".
    expect(payload.checkable_headings).toEqual([
      { id: 'hP', title: 'Wrap up', checked: 0, students: [] },
    ]);
    expect(payload).not.toHaveProperty('not_in_current_content');
    const serialized = JSON.stringify(payload);
    for (const outsider of [STUDENT_OTHER_CLASS, REMOVED, STAFF_STUDENT]) {
      expect(serialized).not.toContain(outsider);
    }
  });

  it('page_sections_status leaves the field out for a page without student check lists', async () => {
    const payload = await call(
      pageSectionsStatusTool,
      { classroom: 'org/a', page_id: PAGE },
      ctxFor(TEACHER, 'TEACHER')
    );
    expect(payload).not.toHaveProperty('check_list_items');
  });

  it('viewerPageBlocks leaves items untouched for a viewer who cannot check', () => {
    const blocks = JSON.parse(STUDENT_LIST_DOC).blocks;
    const view = viewerPageBlocks(blocks, {
      revealAll: false,
      unlocked: new Set(),
      canUnlock: false,
      canCheck: false,
      checked: new Set(['item1']),
      hasWriteTools: true,
    });
    expect(view.items).toEqual([]);
    expect(view.blocks[0]).toBe(blocks[0]);
    expect(extractText({ kind: 'blocknote', json: view.blocks }, {}).text).toContain(
      'Install Node'
    );
  });
});
