/**
 * The refusal rows of real throw sites, called through the registry: each
 * tool below is the real definition, registered on a real McpServer over the
 * in-memory transport, so the error its own code throws is the one the
 * registry's refusal hook (mcp/refusalAudit.ts) sees.
 *
 * - A row of another classroom loaded inline by a tool answers exactly like a
 *   missing row (the same bytes) and writes one `other_classroom` row; the
 *   missing one writes nothing.
 * - Each other refusal writes its reason: not_owner (an event, a deck, a
 *   comment), impersonating, not_allowed (a quiz grade refusal), self, plan
 *   and feature_off.
 *
 * `@classmoji/services` is a fake whose functions each answer what a test sets
 * (undefined otherwise); `audit.record` is the real rule over a spy.
 */

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { Role } from '@classmoji/database/client';
import type { Viewer } from '../../auth/resolveViewer.ts';

const fakes = vi.hoisted(() => {
  type Fn = ReturnType<typeof vi.fn<(...args: unknown[]) => unknown>>;
  const fns = new Map<string, Fn>();
  const fn = (path: string): Fn => {
    let found = fns.get(path);
    if (!found) {
      found = vi.fn<(...args: unknown[]) => unknown>();
      fns.set(path, found);
    }
    return found;
  };
  class PageCommentsNotFoundError extends Error {}
  class PageCommentsForbiddenError extends Error {
    constructor(
      message: string,
      readonly code: string
    ) {
      super(message);
    }
  }
  class PageCommentsValidationError extends Error {
    constructor(
      message: string,
      readonly code: string
    ) {
      super(message);
    }
  }
  const errorClasses: Record<string, unknown> = {
    PageCommentsNotFoundError,
    PageCommentsForbiddenError,
    PageCommentsValidationError,
  };
  /** A service whose every function is `fn('<service>.<name>')`. */
  const service = (name: string) =>
    new Proxy(
      {},
      {
        get: (_target, key) => {
          if (typeof key !== 'string' || key === 'then') return undefined;
          if (key in errorClasses) return errorClasses[key];
          if (name === 'slides' && key === 'SLIDE_CONTENT_PATH_CONFLICT') return key;
          // A constant, read when the tool module loads (the comment body limit).
          if (name === 'pageComments' && key === 'COMMENT_BODY_MAX_LENGTH') return 4000;
          return (...args: unknown[]) => fn(`${name}.${key}`)(...args);
        },
      }
    );
  const namespace = () =>
    new Proxy(
      {},
      {
        get: (_target, key) =>
          typeof key === 'string' && key !== 'then' ? service(key) : undefined,
      }
    );
  return { fns, fn, service, namespace, PageCommentsForbiddenError };
});

vi.mock('@classmoji/database', async () =>
  (await import('../../__tests__/prismaSchemaStub.ts')).databaseModuleMock()
);
vi.mock('@classmoji/services', () => ({
  ClassmojiService: fakes.namespace(),
  HelperService: fakes.service('HelperService'),
}));
vi.mock('@classmoji/services/slides', () => ({ slideService: fakes.service('slides') }));
vi.mock('@classmoji/auth/server', () => ({
  assertProTier: (...args: unknown[]) => fakes.fn('auth.assertProTier')(...args),
}));
vi.mock('@trigger.dev/sdk', () => ({
  tasks: { trigger: vi.fn() },
  runs: { retrieve: vi.fn(), poll: vi.fn() },
}));
vi.mock('@classmoji/tasks/assignment-release', () => ({
  openAssignmentInExistingRepos: vi.fn(),
}));

const { buildMcpServer, registerResourceDefinition, registerToolDefinition } =
  await import('../registry.ts');
const { resetRateLimits } = await import('../rateLimit.ts');
const { resetPrismaStub, setPrismaRows } = await import('../../__tests__/prismaSchemaStub.ts');
const { moduleDeleteTool, moduleReorderTool } = await import('../../tools/modules.ts');
const { assignmentCreateTool, assignmentUpdateTool } = await import('../../tools/assignments.ts');
const { quizCreateTool } = await import('../../tools/quizzes.ts');
const { regradeCreateTool } = await import('../../tools/regrades.ts');
const { fileDownloadUrlTool } = await import('../../tools/media.ts');
const { calendarEventDeleteTool } = await import('../../tools/calendar.ts');
const { slideCreateTool, slideDeleteTool } = await import('../../tools/slides.ts');
const { pageCommentUpdateTool } = await import('../../tools/pageComments.ts');
const { quizAttemptAdjustTool } = await import('../../tools/quizAttemptAdjust.ts');
const { submissionLateOverrideTool } = await import('../../tools/lateOverride.ts');
const { quizzesResource } = await import('../../resources/content.ts');

const ID = {
  module: '11111111-1111-4111-8111-111111111111',
  assignment: '22222222-2222-4222-8222-222222222222',
  repository: '33333333-3333-4333-8333-333333333333',
  attempt: '44444444-4444-4444-8444-444444444444',
  media: '55555555-5555-4555-8555-555555555555',
  event: '66666666-6666-4666-8666-666666666666',
  slide: '77777777-7777-4777-8777-777777777777',
  page: '88888888-8888-4888-8888-888888888888',
  comment: '99999999-9999-4999-8999-999999999999',
  quiz: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  student: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
};

beforeAll(() => {
  for (const def of [
    moduleDeleteTool,
    moduleReorderTool,
    assignmentCreateTool,
    assignmentUpdateTool,
    quizCreateTool,
    regradeCreateTool,
    fileDownloadUrlTool,
    calendarEventDeleteTool,
    slideCreateTool,
    slideDeleteTool,
    pageCommentUpdateTool,
    quizAttemptAdjustTool,
    submissionLateOverrideTool,
  ]) {
    registerToolDefinition(def as never);
  }
  registerResourceDefinition(quizzesResource);
});

// ─── Harness ─────────────────────────────────────────────────────────────────

/** Roles held in class-x, per user. */
const HELD: Record<string, Role[]> = {
  owner: ['OWNER'],
  teacher: ['TEACHER'],
  ta: ['ASSISTANT'],
  stu: ['STUDENT'],
};
let settings: Record<string, unknown> = {};

const viewer = (userId: string, overrides: Partial<Viewer> = {}): Viewer => ({
  userId,
  clientId: 'personal-client',
  scopes: new Set(['read', 'write']),
  ...overrides,
});

async function connect(v: Viewer) {
  resetRateLimits();
  const server = buildMcpServer(v);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'refusal-sites-test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

async function call(v: Viewer, name: string, args: Record<string, unknown>) {
  const client = await connect(v);
  return (await client.callTool({ name, arguments: { classroom: 'org/x', ...args } })) as {
    isError?: boolean;
    content: Array<{ text: string }>;
  };
}

const answer = (result: { content: Array<{ text: string }> }) => JSON.parse(result.content[0].text);
const rows = () => fakes.fn('audit.create').mock.calls.map(c => c[0] as Record<string, unknown>);

/** The ACCESS_DENIED row a member's refusal writes in class-x. */
const refusalRow = (userId: string, role: Role, tool: string, reason: string, extra = {}) => ({
  user_id: userId,
  classroom_id: 'class-x',
  role,
  resource_type: 'CLASSROOM',
  resource_id: 'class-x',
  action: 'ACCESS_DENIED',
  data: { via: 'mcp', tool, reason, client_id: 'personal-client', ...extra },
});

/** Set what `<service>.<name>` answers. */
const answers = (path: string, impl: (...args: never[]) => unknown) =>
  fakes.fn(path).mockImplementation(impl as never);

beforeEach(() => {
  for (const fn of fakes.fns.values()) fn.mockReset();
  resetPrismaStub();
  settings = {};
  answers('classroom.findAll', async (where: { slug: string }) =>
    where.slug === 'x' ? [{ id: 'class-x', slug: 'x', status: 'ACTIVE', settings }] : []
  );
  answers('classroom.getClassroomForUI', (c: unknown) => c);
  answers('classroom.getTimeZone', async () => null);
  answers(
    'classroomMembership.findByClassroomAndUser',
    async (cid: string, uid: string, roles: Role[] | null) => {
      const mine = cid === 'class-x' ? (HELD[uid] ?? []) : [];
      const match = roles ? mine.find(r => roles.includes(r)) : mine[0];
      return match ? { id: `m-${uid}-${match}`, role: match } : null;
    }
  );
  answers('audit.create', async () => ({ id: 'audit-1' }));
  answers('audit.record', (row: unknown) =>
    import('../../__tests__/support/auditRecord.ts').then(m =>
      m.recordThrough(r => fakes.fn('audit.create')(r))(row)
    )
  );
  answers('auth.assertProTier', async () => undefined);
  answers('entitlement.quizzesVisibleOrThrow', async () => true);
  answers('entitlement.quizzesVisible', async () => true);
  answers('entitlement.isQuizRuntimeConfigured', () => true);
});

/**
 * Call `tool` once with the row in another classroom and once with no row:
 * the same answer, byte for byte, and one other_classroom row for the first.
 */
async function foreignVersusMissing(opts: {
  userId: string;
  role: Role;
  tool: string;
  args: Record<string, unknown>;
  load: string;
  foreign: unknown;
  missing?: unknown;
}) {
  answers(opts.load, async () => opts.foreign);
  const foreign = await call(viewer(opts.userId), opts.tool, opts.args);
  answers(opts.load, async () => opts.missing ?? null);
  const missing = await call(viewer(opts.userId), opts.tool, opts.args);

  expect(foreign.isError).toBe(true);
  expect(answer(foreign)).toMatchObject({ error: 'not_found' });
  expect(foreign.content[0].text).toBe(missing.content[0].text);
  expect(rows()).toEqual([refusalRow(opts.userId, opts.role, opts.tool, 'other_classroom')]);
  expect(JSON.stringify(rows())).not.toContain('class-y');
}

// ─── A row of another classroom, loaded inline ───────────────────────────────

describe('a row of another classroom loaded inline: the missing-row answer, recorded', () => {
  const foreignModule = { id: ID.module, classroom_id: 'class-y', assignments: [], items: [] };

  it('module_delete', async () => {
    await foreignVersusMissing({
      userId: 'owner',
      role: 'OWNER',
      tool: 'module_delete',
      args: { module_id: ID.module },
      load: 'module.findById',
      foreign: foreignModule,
    });
  });

  it('module_reorder', async () => {
    await foreignVersusMissing({
      userId: 'owner',
      role: 'OWNER',
      tool: 'module_reorder',
      args: { kind: 'ITEMS', module_id: ID.module, ordered_ids: [ID.assignment] },
      load: 'module.findById',
      foreign: foreignModule,
    });
  });

  it('assignment_create', async () => {
    await foreignVersusMissing({
      userId: 'owner',
      role: 'OWNER',
      tool: 'assignment_create',
      args: { module_id: ID.module, repository_id: ID.repository, title: 'Lab' },
      load: 'module.findById',
      foreign: foreignModule,
    });
  });

  it('assignment_update (the module it moves to)', async () => {
    answers('assignment.findById', async () => ({
      id: ID.assignment,
      type: 'REPO',
      module_id: 'module-here',
      module: { id: 'module-here', title: 'Here', classroom_id: 'class-x' },
      repository: { id: ID.repository, classroom_id: 'class-x' },
    }));
    await foreignVersusMissing({
      userId: 'owner',
      role: 'OWNER',
      tool: 'assignment_update',
      args: { assignment_id: ID.assignment, module_id: ID.module },
      load: 'module.findById',
      foreign: foreignModule,
    });
  });

  it('quiz_create (the module it goes in)', async () => {
    await foreignVersusMissing({
      userId: 'teacher',
      role: 'TEACHER',
      tool: 'quiz_create',
      args: { name: 'Quiz', rubric_prompt: 'Ask about loops', module_id: ID.module },
      load: 'module.findById',
      foreign: foreignModule,
    });
  });

  it('regrade_create (a quiz attempt)', async () => {
    const attempt = (classroomId: string) => ({
      id: ID.attempt,
      attempt_number: 1,
      quiz: { id: ID.quiz, name: 'Quiz', classroom_id: classroomId },
    });
    setPrismaRows({ quizAttempt: { findUnique: attempt('class-y') } });
    const foreign = await call(viewer('stu'), 'regrade_create', {
      quiz_attempt_id: ID.attempt,
      comment: 'Please look again',
    });
    setPrismaRows({ quizAttempt: { findUnique: null } });
    const missing = await call(viewer('stu'), 'regrade_create', {
      quiz_attempt_id: ID.attempt,
      comment: 'Please look again',
    });
    expect(answer(foreign)).toMatchObject({ error: 'not_found' });
    expect(foreign.content[0].text).toBe(missing.content[0].text);
    expect(rows()).toEqual([refusalRow('stu', 'STUDENT', 'regrade_create', 'other_classroom')]);
  });

  it('file_download_url (a media file)', async () => {
    await foreignVersusMissing({
      userId: 'teacher',
      role: 'TEACHER',
      tool: 'file_download_url',
      args: { media_id: ID.media },
      load: 'media.lookupReadyMedia',
      foreign: new Map([[ID.media, { id: ID.media, classroomId: 'class-y' }]]),
      missing: new Map(),
    });
  });
});

// ─── Other refusals, from their own throw sites ──────────────────────────────

describe('refusals from their throw sites', () => {
  it("an assistant deleting someone else's calendar event: not_owner", async () => {
    answers('calendar.getEventById', async () => ({
      id: ID.event,
      classroom_id: 'class-x',
      created_by: 'teacher',
      is_recurring: false,
    }));
    const result = await call(viewer('ta'), 'calendar_event_delete', { event_id: ID.event });
    expect(answer(result)).toEqual({
      error: 'forbidden',
      code: 'INSUFFICIENT_ROLE',
      message: 'Assistants can only modify calendar events they created',
    });
    expect(rows()).toEqual([refusalRow('ta', 'ASSISTANT', 'calendar_event_delete', 'not_owner')]);
    expect(fakes.fn('calendar.deleteEvent')).not.toHaveBeenCalled();
  });

  it("an assistant deleting someone else's deck: not_owner", async () => {
    answers('slides.findById', async () => ({
      id: ID.slide,
      classroom_id: 'class-x',
      created_by: 'teacher',
      allow_team_edit: false,
      classroom: { git_organization: { login: 'org' } },
    }));
    const result = await call(viewer('ta'), 'slide_delete', { slide_id: ID.slide });
    expect(answer(result)).toMatchObject({ error: 'forbidden', code: 'INSUFFICIENT_ROLE' });
    expect(rows()).toEqual([refusalRow('ta', 'ASSISTANT', 'slide_delete', 'not_owner')]);
    expect(fakes.fn('slides.deleteSlide')).not.toHaveBeenCalled();
  });

  it("the free plan's deck limit: plan", async () => {
    answers('slides.createSlide', async () => {
      throw Object.assign(new Error('The free plan holds 10 slide decks'), {
        code: 'PLAN_CONTENT_LIMIT',
      });
    });
    const result = await call(viewer('teacher'), 'slide_create', { title: 'Week 1' });
    expect(answer(result)).toEqual({
      error: 'forbidden',
      message: 'The free plan holds 10 slide decks',
    });
    expect(rows()).toEqual([refusalRow('teacher', 'TEACHER', 'slide_create', 'plan')]);
  });

  describe('page comments', () => {
    const args = { page_id: ID.page, comment_id: ID.comment, body: 'Edited' };

    it("editing someone else's comment (the service's NOT_AUTHOR): not_owner", async () => {
      setPrismaRows({
        page: {
          findFirst: {
            id: ID.page,
            classroom_id: 'class-x',
            is_draft: false,
            content_path: 'pages/intro',
            classroom: { status: 'ACTIVE' },
          },
        },
      });
      answers('pageSections.sectionViewer', async () => ({
        revealAll: false,
        acceptedRole: 'STUDENT',
        role: 'STUDENT',
        canEditAnyState: false,
      }));
      answers('pageSections.readerState', async () => ({ checked: [], unlocked: {} }));
      answers('pageComments.commentAccess', () => ({ canRead: true, canWrite: true }));
      answers('pageComments.commentContext', () => ({
        page: { id: ID.page },
        access: { canRead: true, canWrite: true, canResolve: false, canModerate: false },
      }));
      answers('pageComments.editComment', async () => {
        throw new fakes.PageCommentsForbiddenError(
          'You can edit only your own comments',
          'NOT_AUTHOR'
        );
      });
      const result = await call(viewer('stu'), 'page_comment_update', args);
      expect(answer(result)).toEqual({
        error: 'forbidden',
        code: 'NOT_AUTHOR',
        message: 'You can edit only your own comments',
      });
      expect(rows()).toEqual([refusalRow('stu', 'STUDENT', 'page_comment_update', 'not_owner')]);
    });

    it('a write while viewed as: impersonating, with the admin on the row', async () => {
      const result = await call(
        viewer('stu', { impersonatedBy: 'admin-1' }),
        'page_comment_update',
        args
      );
      expect(answer(result)).toEqual({
        error: 'forbidden',
        code: 'IMPERSONATED',
        message: 'Comments are read-only while viewing as someone else',
      });
      expect(rows()).toEqual([
        refusalRow('stu', 'STUDENT', 'page_comment_update', 'impersonating', {
          impersonated_by: 'admin-1',
        }),
      ]);
      expect(fakes.fn('pageComments.editComment')).not.toHaveBeenCalled();
    });
  });

  it('a quiz grade the service refuses (QUIZ_GRADE_FORBIDDEN): not_allowed', async () => {
    answers('quiz.findById', async () => ({ id: ID.quiz, classroom_id: 'class-x' }));
    setPrismaRows({ quizAttempt: { findFirst: { id: ID.attempt } } });
    answers('quizAttempt.adjust', async () => {
      throw Object.assign(new Error('This attempt cannot be adjusted'), {
        name: 'QuizGradeError',
        code: 'forbidden',
      });
    });
    const result = await call(viewer('teacher'), 'quiz_attempt_adjust', {
      quiz_id: ID.quiz,
      attempt_id: ID.attempt,
      comment: 'Close enough',
    });
    expect(answer(result)).toEqual({
      error: 'forbidden',
      code: 'QUIZ_GRADE_FORBIDDEN',
      message: 'This attempt cannot be adjusted',
    });
    expect(rows()).toEqual([
      refusalRow('teacher', 'TEACHER', 'quiz_attempt_adjust', 'not_allowed'),
    ]);
  });

  it('waiving your own late penalty: self', async () => {
    answers('quiz.findById', async () => ({
      id: ID.quiz,
      classroom_id: 'class-x',
      assignment: { id: ID.assignment },
    }));
    answers('quizLateWaiver.setQuizLateWaiver', async () => {
      throw Object.assign(new Error('self'), { name: 'QuizLateWaiverError', code: 'self' });
    });
    const result = await call(viewer('teacher'), 'submission_late_override', {
      quiz_id: ID.quiz,
      student_id: ID.student,
      is_late_override: true,
    });
    expect(answer(result)).toEqual({
      error: 'forbidden',
      message: 'You cannot waive your own late penalty',
    });
    expect(rows()).toEqual([refusalRow('teacher', 'TEACHER', 'submission_late_override', 'self')]);
  });

  it('the quizzes resource with quizzes switched off: feature_off', async () => {
    settings = { quizzes_enabled: false };
    const client = await connect(viewer('stu'));
    await expect(client.readResource({ uri: 'classmoji://org/x/quizzes' })).rejects.toThrow(
      /Quizzes are currently disabled for this classroom/
    );
    expect(rows()).toEqual([refusalRow('stu', 'STUDENT', 'quizzes', 'feature_off')]);
  });
});
