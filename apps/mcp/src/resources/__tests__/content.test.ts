/**
 * Unit tests for the quizzes resource Pro gate (finding A3) and the calendar
 * resource's allowlist shaping (finding U5).
 *
 * A3 (SUPERSEDED TWICE — kept as the history of why this looks the way it does):
 * assertProTier used to resolve the subscription by BARE slug, guarded by a
 * re-resolution that refused when the slug landed on a different classroom than
 * the caller was authorized for. The premise was that slugs were unique only
 * per git org; they have been GLOBALLY unique since the
 * 20260818103726_classroom_slug_global_unique migration, so the guard could
 * never fire, and the gate was rewritten to take the authorized `classroomId`.
 * That version was this app's OWN copy of a platform-wide rule; it is now
 * retired. `@classmoji/auth/server`'s lifted `assertProTier` is the single
 * implementation (webapp, apps/pages' forms subtree, this server), and
 * ../../authz/proTier.ts only translates its thrown 403 Response into a
 * ToolError. What "Pro" means — tier plus the `ends_at` activity test — is
 * pinned once, in packages/auth/src/__tests__/proTier.test.ts.
 *
 * So the tests below pin what is still THIS app's to get right: the gate is
 * asked about the AUTHORIZED classroom (its slug, off the resolved context) and
 * never about the URI's slug; a 403 becomes a `forbidden` ToolError before any
 * quiz data is read; and a NON-Response failure is not laundered into
 * "you need Pro".
 *
 * U5: the calendar resource emits an explicit allowlist rather than the service
 * row it was handed. Two things are pinned below: the allowlist names the keys
 * that may leave this server, and it re-applies the staff-only rule to the
 * linked content it emits — so a row arriving with a draft page, a draft deck
 * or an unpublished assignment still yields a student payload without them.
 * The service is told which viewer it is answering (`canSeeDrafts`), and that
 * wiring is asserted here too; what the service does with it is pinned in
 * packages/services/…/calendar.displayShape.test.ts.
 *
 * `@classmoji/services` is mocked (factory idiom) so the guard/shaping
 * decisions run for real against hand-built rows.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolError } from '../../mcp/errors.ts';
import type { ToolContext } from '../../mcp/registry.ts';

const findBySlug = vi.fn();
const assertProTier = vi.fn();
const findByClassroom = vi.fn();
const findOneForStaff = vi.fn();
const getQuizzesForStudent = vi.fn();
const getClassroomCalendar = vi.fn();
const quizzesVisibleOrThrow = vi.fn();
/** The classroom's scale (emojiMapping.findScaleByClassroomId). */
const SCALE = { rocket: 100, eyes: 70, sob: 0 };
const findScaleByClassroomId = vi.fn(async () => SCALE);

// Queries are checked against the real schema and answered from canned rows.
vi.mock('@classmoji/database', async () =>
  (await import('../../__tests__/prismaSchemaStub.ts')).databaseModuleMock()
);

/** The lifted platform gate the wrapper delegates to (see the module note). */
vi.mock('@classmoji/auth/server', () => ({
  assertProTier: (...a: unknown[]) => assertProTier(...a),
}));

vi.mock('@classmoji/services', async () => ({
  ClassmojiService: {
    classroom: { findBySlug: (...a: unknown[]) => findBySlug(...a) },
    quiz: {
      findByClassroom: (...a: unknown[]) => findByClassroom(...a),
      findOneForStaff: (...a: unknown[]) => findOneForStaff(...a),
      getQuizzesForStudent: (...a: unknown[]) => getQuizzesForStudent(...a),
    },
    calendar: { getClassroomCalendar: (...a: unknown[]) => getClassroomCalendar(...a) },
    entitlement: {
      quizzesVisibleOrThrow: (...a: unknown[]) => quizzesVisibleOrThrow(...a),
      // The shared Trigger rule itself, so the env decides as in production.
      isQuizRuntimeConfigured: (await import('@classmoji/services/trigger-config'))
        .isTriggerConfigured,
    },
    emojiMapping: { findScaleByClassroomId: () => findScaleByClassroomId() },
  },
}));

const { calendarResource, calendarRangeResource, quizzesResource, quizResource } =
  await import('../content.ts');

const VARS = { org: 'twin-org', slug: 'winter-2025' };

/**
 * ToolContext for an OWNER authorized in classroom `class-1`, whose OWN slug is
 * `authorized-slug` — deliberately different from the URI's `winter-2025`, so
 * "gates on the authorized classroom, never on the URI" is a sharp assertion.
 */
function ownerCtx(settings: Record<string, unknown> = {}): ToolContext {
  return {
    viewer: { userId: 'owner-1', clientId: 'c', scopes: new Set(['read']) },
    classroom: {
      classroomId: 'class-1',
      role: 'OWNER',
      status: 'ACTIVE',
      membership: { id: 'm-1', role: 'OWNER' },
      classroom: { slug: 'authorized-slug', settings },
    },
  } as unknown as ToolContext;
}

/** ToolContext for a STUDENT authorized in classroom `class-1`. */
function studentCtx(): ToolContext {
  return {
    viewer: { userId: 'student-1', clientId: 'c', scopes: new Set(['read']) },
    classroom: {
      classroomId: 'class-1',
      role: 'STUDENT',
      status: 'ACTIVE',
      membership: { id: 'm-2', role: 'STUDENT' },
      classroom: { settings: {} },
    },
  } as unknown as ToolContext;
}

/** Whether this process has a Trigger key: both set or cleared, so no local .env decides. */
function setTriggerKey(key: 'TRIGGER_SECRET_KEY' | 'TRIGGER_ACCESS_TOKEN' | null) {
  vi.stubEnv('TRIGGER_SECRET_KEY', key === 'TRIGGER_SECRET_KEY' ? 'tr_dev_test' : '');
  vi.stubEnv('TRIGGER_ACCESS_TOKEN', key === 'TRIGGER_ACCESS_TOKEN' ? 'tr_pat_test' : '');
}

afterEach(() => {
  vi.unstubAllEnvs();
});

beforeEach(() => {
  setTriggerKey('TRIGGER_SECRET_KEY');
  findBySlug.mockReset();
  assertProTier.mockReset();
  assertProTier.mockResolvedValue(undefined);
  findByClassroom.mockReset();
  findOneForStaff.mockReset();
  getQuizzesForStudent.mockReset();
  getClassroomCalendar.mockReset();
  quizzesVisibleOrThrow.mockReset();
  quizzesVisibleOrThrow.mockResolvedValue(true);
});

describe('quizzes resource Pro gate (A3)', () => {
  it('gates on the AUTHORIZED classroom, never on the URI slug', async () => {
    // The URI names `winter-2025`; the authorized context's own slug is
    // `authorized-slug`. The gate must be asked about the latter, and the
    // resource must not re-resolve the URI's slug at all.
    findByClassroom.mockResolvedValue([
      { id: 'q1', name: 'Quiz 1', status: 'PUBLISHED', weight: 1, question_count: 3 },
    ]);

    const result = (await quizzesResource.handler(
      VARS,
      ownerCtx({ quizzes_enabled: true }),
      new URL('classmoji://x')
    )) as { quizzes: Array<{ id: string }> };

    expect(assertProTier).toHaveBeenCalledWith('authorized-slug');
    expect(assertProTier).not.toHaveBeenCalledWith('winter-2025');
    expect(findBySlug).not.toHaveBeenCalled();
    expect(findByClassroom).toHaveBeenCalledWith('class-1', expect.anything());
    expect(result.quizzes.map(q => q.id)).toEqual(['q1']);
  });

  it('turns the gate’s 403 into a forbidden ToolError before touching quiz data', async () => {
    // The lifted helper's refusal shape. Whether the row was FREE or a lapsed
    // {tier:'PRO', ends_at: past} is decided there, not here.
    assertProTier.mockRejectedValue(
      new Response('This feature requires a Pro subscription', { status: 403 })
    );

    const err = await quizzesResource
      .handler(VARS, ownerCtx({ quizzes_enabled: true }), new URL('classmoji://x'))
      .catch(e => e);

    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).kind).toBe('forbidden');
    expect((err as ToolError).message).toBe('This feature requires a Pro subscription');
    expect(findByClassroom).not.toHaveBeenCalled();
  });

  it('does NOT launder a non-Response failure into "you need Pro"', async () => {
    // A database outage inside the gate must surface as itself. Translating
    // every throw into `forbidden` would tell an owner their subscription had
    // lapsed when it had not.
    assertProTier.mockRejectedValue(new Error('connection reset'));

    const err = await quizzesResource
      .handler(VARS, ownerCtx({ quizzes_enabled: true }), new URL('classmoji://x'))
      .catch(e => e);

    expect(err).not.toBeInstanceOf(ToolError);
    expect((err as Error).message).toBe('connection reset');
    expect(findByClassroom).not.toHaveBeenCalled();
  });
});

describe('quizzes resource quiz runtime gate (no Trigger key, no quizzes)', () => {
  const QUIZ = { id: 'q1', name: 'Quiz 1', status: 'PUBLISHED', weight: 1, question_count: 3 };

  it('refuses staff on Pro with quizzes on when this process has no Trigger key, before reading quizzes', async () => {
    setTriggerKey(null);
    findByClassroom.mockResolvedValue([QUIZ]);

    const err = await quizzesResource
      .handler(VARS, ownerCtx({ quizzes_enabled: true }), new URL('classmoji://x'))
      .catch(e => e);

    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).kind).toBe('forbidden');
    // The student branch's wording where quizzes are hidden.
    expect((err as ToolError).message).toBe('Quizzes are not available in this classroom');
    expect(findByClassroom).not.toHaveBeenCalled();
  });

  it.each(['TRIGGER_SECRET_KEY', 'TRIGGER_ACCESS_TOKEN'] as const)(
    'serves staff with only %s set',
    async key => {
      setTriggerKey(key);
      findByClassroom.mockResolvedValue([QUIZ]);

      const result = (await quizzesResource.handler(
        VARS,
        ownerCtx({ quizzes_enabled: true }),
        new URL('classmoji://x')
      )) as { quizzes: Array<{ id: string }> };

      expect(result.quizzes.map(q => q.id)).toEqual(['q1']);
    }
  );

  it('keeps the Pro and switch refusals ahead of it', async () => {
    setTriggerKey(null);

    const disabled = await quizzesResource
      .handler(VARS, ownerCtx({ quizzes_enabled: false }), new URL('classmoji://x'))
      .catch(e => e);
    expect((disabled as ToolError).message).toBe(
      'Quizzes are currently disabled for this classroom'
    );

    assertProTier.mockRejectedValue(
      new Response('This feature requires a Pro subscription', { status: 403 })
    );
    const notPro = await quizzesResource
      .handler(VARS, ownerCtx({ quizzes_enabled: true }), new URL('classmoji://x'))
      .catch(e => e);
    expect((notPro as ToolError).message).toBe('This feature requires a Pro subscription');
    expect(findByClassroom).not.toHaveBeenCalled();
  });
});

describe('staff quiz list without prompts; quiz_get with them', () => {
  const ROWS = [
    {
      id: 'q1',
      name: 'Quiz 1',
      status: 'DRAFT',
      weight: 2,
      question_count: 3,
      subject: 'React',
      system_prompt: 'GUIDANCE '.repeat(500),
      rubric_prompt: 'RUBRIC '.repeat(500),
      excluded_paths: ['dist/'],
      attemptsCount: 4,
    },
    {
      id: 'q2',
      name: 'Quiz 2',
      status: 'PUBLISHED',
      weight: 1,
      question_count: 5,
      rubric_prompt: 'R',
    },
  ];
  const QUIZ_VARS = (quizId: string) => ({ ...VARS, quizId });

  it('lists staff rows without either prompt, saying whether there is guidance', async () => {
    findByClassroom.mockResolvedValue(ROWS);
    const result = (await quizzesResource.handler(
      VARS,
      ownerCtx({ quizzes_enabled: true }),
      new URL('classmoji://x')
    )) as { quizzes: Array<Record<string, unknown>> };
    const json = JSON.stringify(result);
    expect(json).not.toContain('GUIDANCE');
    expect(json).not.toContain('RUBRIC');
    for (const row of result.quizzes) {
      expect(row).not.toHaveProperty('system_prompt');
      expect(row).not.toHaveProperty('rubric_prompt');
    }
    expect(result.quizzes.map(q => q.has_system_prompt)).toEqual([true, false]);
    expect(result.quizzes[0]).toMatchObject({ subject: 'React', excluded_paths: ['dist/'] });
  });

  it("returns one quiz: the list's staff row plus both prompts, from a read of that quiz only", async () => {
    findByClassroom.mockResolvedValue(ROWS);
    const list = (await quizzesResource.handler(
      VARS,
      ownerCtx({ quizzes_enabled: true }),
      new URL('classmoji://x')
    )) as { quizzes: Array<Record<string, unknown>> };
    findByClassroom.mockClear();
    findOneForStaff.mockResolvedValue(ROWS[0]);
    const one = (await quizResource.handler(
      QUIZ_VARS('q1'),
      ownerCtx({ quizzes_enabled: true }),
      new URL('classmoji://x')
    )) as { quiz: Record<string, unknown> };
    const { has_system_prompt: _flag, ...row } = list.quizzes[0];
    expect(one.quiz).toEqual({
      ...row,
      system_prompt: ROWS[0].system_prompt,
      rubric_prompt: ROWS[0].rubric_prompt,
    });
    // One quiz, scoped to the authorized classroom; never the class-wide list read.
    expect(findOneForStaff).toHaveBeenCalledWith('class-1', 'q1', expect.anything());
    expect(findByClassroom).not.toHaveBeenCalled();
  });

  it("answers not_found for a quiz that is not this classroom's", async () => {
    findOneForStaff.mockResolvedValue(null);
    const err = await quizResource
      .handler(
        QUIZ_VARS('quiz-of-another-class'),
        ownerCtx({ quizzes_enabled: true }),
        new URL('classmoji://x')
      )
      .catch(e => e);
    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).kind).toBe('not_found');
  });

  it('is for the teaching team only, behind the staff branch gates, before any quiz is read', async () => {
    expect(quizResource.roles).toEqual(['OWNER', 'TEACHER', 'ASSISTANT']);

    setTriggerKey(null);
    const noRuntime = await quizResource
      .handler(QUIZ_VARS('q1'), ownerCtx({ quizzes_enabled: true }), new URL('classmoji://x'))
      .catch(e => e);
    expect((noRuntime as ToolError).message).toBe('Quizzes are not available in this classroom');

    const disabled = await quizResource
      .handler(QUIZ_VARS('q1'), ownerCtx({ quizzes_enabled: false }), new URL('classmoji://x'))
      .catch(e => e);
    expect((disabled as ToolError).message).toBe(
      'Quizzes are currently disabled for this classroom'
    );

    assertProTier.mockRejectedValue(
      new Response('This feature requires a Pro subscription', { status: 403 })
    );
    const notPro = await quizResource
      .handler(QUIZ_VARS('q1'), ownerCtx({ quizzes_enabled: true }), new URL('classmoji://x'))
      .catch(e => e);
    expect((notPro as ToolError).message).toBe('This feature requires a Pro subscription');
    expect(findOneForStaff).not.toHaveBeenCalled();
    expect(findByClassroom).not.toHaveBeenCalled();
  });
});

describe('quizzes resource source_material (quiz source material)', () => {
  const MATERIAL = [
    { kind: 'slide', id: 's1', title: 'Forms', is_draft: false, order: 0, extra: 'x' },
    { kind: 'page', id: 'p1', title: 'Next week', is_draft: true, order: 1 },
  ];

  it('staff get every linked document, drafts flagged, and course_search_enabled', async () => {
    findByClassroom.mockResolvedValue([
      {
        id: 'q1',
        name: 'Quiz 1',
        status: 'DRAFT',
        weight: 0,
        question_count: 3,
        course_search_enabled: true,
        source_material: MATERIAL,
      },
    ]);

    const result = (await quizzesResource.handler(
      VARS,
      ownerCtx({ quizzes_enabled: true }),
      new URL('classmoji://x')
    )) as { quizzes: Array<Record<string, unknown>> };

    expect(result.quizzes[0].course_search_enabled).toBe(true);
    // Allow-listed field by field: `extra` does not survive.
    expect(result.quizzes[0].source_material).toEqual([
      {
        kind: 'slide',
        id: 's1',
        title: 'Forms',
        url: 'http://localhost:6500/s1',
        is_draft: false,
        order: 0,
      },
      {
        kind: 'page',
        id: 'p1',
        title: 'Next week',
        url: 'http://localhost:3000/admin/authorized-slug/pages/p1',
        is_draft: true,
        order: 1,
      },
    ]);
  });

  it('students get what the student list returns (published only) and no prompts', async () => {
    getQuizzesForStudent.mockResolvedValue([
      {
        id: 'q1',
        name: 'Quiz 1',
        status: 'PUBLISHED',
        weight: 0,
        question_count: 3,
        system_prompt: 'secret',
        source_material: [MATERIAL[0]],
      },
    ]);

    // The Pro gate reads the authorized classroom's slug, which studentCtx omits.
    const ctx = studentCtx();
    (ctx.classroom as unknown as { classroom: { slug: string } }).classroom.slug =
      'authorized-slug';

    const result = (await quizzesResource.handler(VARS, ctx, new URL('classmoji://x'))) as {
      quizzes: Array<Record<string, unknown>>;
    };

    expect(getQuizzesForStudent).toHaveBeenCalledWith('class-1', 'student-1', expect.anything(), {
      includeClosed: true,
    });
    expect(result.quizzes[0].source_material).toEqual([
      {
        kind: 'slide',
        id: 's1',
        title: 'Forms',
        url: 'http://localhost:6500/s1',
        is_draft: false,
        order: 0,
      },
    ]);
    expect(result.quizzes[0].course_search_enabled).toBe(false);
    expect(result.quizzes[0]).not.toHaveProperty('system_prompt');
  });

  it('staff get excluded_paths; students never do', async () => {
    findByClassroom.mockResolvedValue([
      {
        id: 'q1',
        name: 'Quiz 1',
        status: 'DRAFT',
        weight: 0,
        question_count: 3,
        include_code_context: true,
        excluded_paths: ['tests/**', '**/*.spec.js'],
      },
      { id: 'q2', name: 'Quiz 2', status: 'DRAFT', weight: 0, question_count: 3 },
    ]);
    const staff = (await quizzesResource.handler(
      VARS,
      ownerCtx({ quizzes_enabled: true }),
      new URL('classmoji://x')
    )) as { quizzes: Array<Record<string, unknown>> };
    expect(staff.quizzes[0].excluded_paths).toEqual(['tests/**', '**/*.spec.js']);
    expect(staff.quizzes[1].excluded_paths).toEqual([]);

    getQuizzesForStudent.mockResolvedValue([
      {
        id: 'q1',
        name: 'Quiz 1',
        status: 'PUBLISHED',
        weight: 0,
        question_count: 3,
        excluded_paths: ['tests/**'],
      },
    ]);
    const ctx = studentCtx();
    (ctx.classroom as unknown as { classroom: { slug: string } }).classroom.slug =
      'authorized-slug';
    const student = (await quizzesResource.handler(VARS, ctx, new URL('classmoji://x'))) as {
      quizzes: Array<Record<string, unknown>>;
    };
    expect(student.quizzes[0]).not.toHaveProperty('excluded_paths');
  });

  it('staff and students get hint_cost and max_answers, null when the row has none', async () => {
    findByClassroom.mockResolvedValue([
      {
        id: 'q1',
        name: 'Quiz 1',
        status: 'DRAFT',
        weight: 0,
        question_count: 3,
        hint_cost: 0,
        max_answers: 3,
      },
      { id: 'q2', name: 'Quiz 2', status: 'DRAFT', weight: 0, question_count: 3 },
    ]);
    const staff = (await quizzesResource.handler(
      VARS,
      ownerCtx({ quizzes_enabled: true }),
      new URL('classmoji://x')
    )) as { quizzes: Array<Record<string, unknown>> };
    expect(staff.quizzes[0]).toMatchObject({ hint_cost: 0, max_answers: 3 });
    expect(staff.quizzes[1]).toMatchObject({ hint_cost: null, max_answers: null });

    // Students too: the quiz chat states both when an attempt starts.
    getQuizzesForStudent.mockResolvedValue([
      {
        id: 'q1',
        name: 'Quiz 1',
        status: 'PUBLISHED',
        weight: 0,
        question_count: 3,
        hint_cost: 0,
        max_answers: 3,
      },
    ]);
    const ctx = studentCtx();
    (ctx.classroom as unknown as { classroom: { slug: string } }).classroom.slug =
      'authorized-slug';
    const student = (await quizzesResource.handler(VARS, ctx, new URL('classmoji://x'))) as {
      quizzes: Array<Record<string, unknown>>;
    };
    expect(student.quizzes[0]).toMatchObject({ hint_cost: 0, max_answers: 3 });
  });

  it('staff and students both get code_sandbox_enabled, false when the row has none', async () => {
    findByClassroom.mockResolvedValue([
      {
        id: 'q1',
        name: 'Quiz 1',
        status: 'DRAFT',
        weight: 0,
        question_count: 3,
        code_sandbox_enabled: true,
      },
      { id: 'q2', name: 'Quiz 2', status: 'DRAFT', weight: 0, question_count: 3 },
    ]);
    const staff = (await quizzesResource.handler(
      VARS,
      ownerCtx({ quizzes_enabled: true }),
      new URL('classmoji://x')
    )) as { quizzes: Array<Record<string, unknown>> };
    expect(staff.quizzes[0].code_sandbox_enabled).toBe(true);
    expect(staff.quizzes[1].code_sandbox_enabled).toBe(false);

    // As on the student web quiz list.
    getQuizzesForStudent.mockResolvedValue([
      {
        id: 'q1',
        name: 'Quiz 1',
        status: 'PUBLISHED',
        weight: 0,
        question_count: 3,
        code_sandbox_enabled: true,
      },
    ]);
    const ctx = studentCtx();
    (ctx.classroom as unknown as { classroom: { slug: string } }).classroom.slug =
      'authorized-slug';
    const student = (await quizzesResource.handler(VARS, ctx, new URL('classmoji://x'))) as {
      quizzes: Array<Record<string, unknown>>;
    };
    expect(student.quizzes[0].code_sandbox_enabled).toBe(true);
  });

  it('an unlinked quiz reports an empty list', async () => {
    findByClassroom.mockResolvedValue([
      { id: 'q1', name: 'Quiz 1', status: 'DRAFT', weight: 0, question_count: 3 },
    ]);

    const result = (await quizzesResource.handler(
      VARS,
      ownerCtx({ quizzes_enabled: true }),
      new URL('classmoji://x')
    )) as { quizzes: Array<Record<string, unknown>> };

    expect(result.quizzes[0].source_material).toEqual([]);
  });

  it("students get the student list's counting attempt as an emoji, a 0 included", async () => {
    getQuizzesForStudent.mockResolvedValue([
      {
        id: 'q1',
        name: 'Quiz 1',
        status: 'PUBLISHED',
        weight: 0,
        question_count: 3,
        attempts: [
          {
            id: 'a1',
            started_at: new Date('2026-10-01T10:00:00Z'),
            completed_at: new Date('2026-10-01T10:30:00Z'),
            partial_credit_percentage: 0,
          },
        ],
        attemptsSummary: {
          count: 1,
          canCreateNew: false,
          currentScore: 0,
          bestScore: 0,
          countingAttemptId: 'a1',
        },
      },
    ]);
    const ctx = studentCtx();
    (ctx.classroom as unknown as { classroom: { slug: string } }).classroom.slug =
      'authorized-slug';

    const result = (await quizzesResource.handler(VARS, ctx, new URL('classmoji://x'))) as {
      quizzes: Array<{ my_attempts: Record<string, unknown> }>;
    };

    expect(result.quizzes[0].my_attempts).toEqual({
      count: 1,
      canCreateNew: false,
      countingAttemptId: 'a1',
      current_emoji: 'sob',
      adjusted: false,
      original_emoji: null,
      instructor_comment: null,
      instructor_name: null,
      // Every attempt, for regrade_create; none has an open request here.
      attempts: [
        {
          id: 'a1',
          attempt_number: null,
          completed_at: new Date('2026-10-01T10:30:00Z'),
          grade_emoji: 'sob',
          adjusted: false,
          original_emoji: null,
          instructor_comment: null,
          instructor_name: null,
          open_regrade_request_id: null,
          counts_toward_grade: true,
        },
      ],
    });
  });

  it('staff get the class average as an emoji, never a number', async () => {
    findByClassroom.mockResolvedValue([
      { id: 'q1', name: 'Quiz 1', status: 'DRAFT', weight: 0, question_count: 3, avgScore: 72 },
    ]);

    const result = (await quizzesResource.handler(
      VARS,
      ownerCtx({ quizzes_enabled: true }),
      new URL('classmoji://x')
    )) as { quizzes: Array<Record<string, unknown>> };

    expect(result.quizzes[0].avg_emoji).toBe('eyes');
    expect(result.quizzes[0]).not.toHaveProperty('avg_score');
  });

  it('gives students closed quizzes too, as the web list does, reading as CLOSED', async () => {
    // Past its close date: the service lists it when asked for closed ones.
    getQuizzesForStudent.mockResolvedValue([
      {
        id: 'q1',
        name: 'Quiz 1',
        status: 'PUBLISHED',
        weight: 0,
        question_count: 3,
        assignment: {
          is_published: true,
          release_at: null,
          student_deadline: null,
          closes_at: new Date(Date.now() - 60_000),
          weight: 0,
          module: { id: 'mod-1', title: 'Week 1' },
        },
        attemptsSummary: { count: 1, canCreateNew: false, currentScore: 70 },
      },
    ]);
    const ctx = studentCtx();
    (ctx.classroom as unknown as { classroom: { slug: string } }).classroom.slug =
      'authorized-slug';

    const result = (await quizzesResource.handler(VARS, ctx, new URL('classmoji://x'))) as {
      quizzes: Array<Record<string, unknown>>;
    };

    expect(getQuizzesForStudent.mock.calls[0][3]).toEqual({ includeClosed: true });
    expect(result.quizzes[0]).toMatchObject({ status: 'CLOSED', published: true });
    expect(result.quizzes[0].my_attempts).toMatchObject({ count: 1 });
    expect(result.quizzes[0].my_attempts).not.toHaveProperty('currentScore');
  });

  it("gives students the assignment's due date, falling back to the quiz's own", async () => {
    const assignmentDue = new Date('2026-10-02T18:00:00Z');
    const quizDue = new Date('2026-09-30T18:00:00Z');
    const quiz = { status: 'PUBLISHED', weight: 0, question_count: 3, due_date: quizDue };
    getQuizzesForStudent.mockResolvedValue([
      {
        ...quiz,
        id: 'q1',
        name: 'With assignment',
        assignment: { student_deadline: assignmentDue },
      },
      { ...quiz, id: 'q2', name: 'Without', assignment: null },
    ]);
    const ctx = studentCtx();
    (ctx.classroom as unknown as { classroom: { slug: string } }).classroom.slug =
      'authorized-slug';

    const result = (await quizzesResource.handler(VARS, ctx, new URL('classmoji://x'))) as {
      quizzes: Array<{ id: string; due_date: Date | null; assignment?: unknown }>;
    };

    expect(result.quizzes.map(q => [q.id, q.due_date])).toEqual([
      ['q1', assignmentDue],
      ['q2', quizDue],
    ]);
    // The assignment itself is not part of the shape.
    expect('assignment' in result.quizzes[0]).toBe(false);
  });

  it('gives staff the same due date students see', async () => {
    const assignmentDue = new Date('2026-10-02T18:00:00Z');
    const quizDue = new Date('2026-09-30T18:00:00Z');
    const quiz = { status: 'PUBLISHED', weight: 0, question_count: 3, due_date: quizDue };
    findByClassroom.mockResolvedValue([
      {
        ...quiz,
        id: 'q1',
        name: 'With assignment',
        assignment: { student_deadline: assignmentDue },
      },
      { ...quiz, id: 'q2', name: 'Without', assignment: null },
    ]);

    const result = (await quizzesResource.handler(
      VARS,
      ownerCtx({ quizzes_enabled: true }),
      new URL('classmoji://x')
    )) as { quizzes: Array<{ id: string; due_date: Date | null }> };

    expect(result.quizzes.map(q => [q.id, q.due_date])).toEqual([
      ['q1', assignmentDue],
      ['q2', quizDue],
    ]);
    expect('assignment' in result.quizzes[0]).toBe(false);
  });

  it("reads status, publish state, dates, weight and module off the quiz's assignment", async () => {
    // The quiz's own columns say PUBLISHED, weight 10: written when it was
    // saved. The close date has passed since, and the assignment owns all of it.
    const closesAt = new Date(Date.now() - 60_000);
    const releaseAt = new Date('2026-09-28T13:00:00Z');
    findByClassroom.mockResolvedValue([
      {
        id: 'q1',
        name: 'Recursion',
        status: 'PUBLISHED',
        weight: 10,
        due_date: null,
        question_count: 3,
        assignment: {
          is_published: true,
          release_at: releaseAt,
          student_deadline: null,
          closes_at: closesAt,
          weight: 2.5,
          tokens_per_hour: 3,
          module: { id: 'mod-1', title: 'Week 1' },
        },
      },
      {
        id: 'q2',
        name: 'Unpublished',
        status: 'PUBLISHED',
        weight: 10,
        question_count: 3,
        assignment: { is_published: false, weight: 0, module: { id: 'mod-1', title: 'Week 1' } },
      },
      { id: 'q3', name: 'In no module', status: 'CLOSED', weight: 4, question_count: 3 },
    ]);

    const result = (await quizzesResource.handler(
      VARS,
      ownerCtx({ quizzes_enabled: true }),
      new URL('classmoji://x')
    )) as { quizzes: Array<Record<string, unknown>> };

    expect(result.quizzes[0]).toMatchObject({
      status: 'CLOSED',
      published: true,
      module: { id: 'mod-1', title: 'Week 1' },
      release_at: releaseAt,
      closes_at: closesAt,
      weight: 2.5,
      tokens_per_hour: 3,
    });
    expect(result.quizzes[1]).toMatchObject({ status: 'DRAFT', published: false, weight: 0 });
    expect(result.quizzes[2]).toMatchObject({
      status: 'CLOSED',
      published: true,
      module: null,
      weight: 4,
    });
  });
});

describe('calendar resource allowlist shaping (U5)', () => {
  /**
   * An expanded-event row, deliberately built with MORE on it than the service
   * sends today — the stored link relations and the override rows alongside the
   * display arrays. The allowlist has to name what it emits, so nothing here
   * reaches the payload merely by being present on the row.
   */
  const RAW_EVENT = {
    id: 'event-1',
    classroom_id: 'class-1',
    created_by: 'owner-1',
    event_type: 'LECTURE',
    title: 'Lecture 1',
    description: 'intro',
    start_time: '2026-07-20T10:00:00.000Z',
    end_time: '2026-07-20T11:00:00.000Z',
    location: null,
    meeting_link: null,
    is_recurring: false,
    recurrence_rule: null,
    creator: { id: 'owner-1', name: 'Prof', login: 'prof' },
    overrides: [],
    pageLinks: [
      { page: { id: 'p-draft', title: 'SECRET Draft Page', is_draft: true } },
      { page: { id: 'p-pub', title: 'Published Page', is_draft: false } },
    ],
    slideLinks: [{ slide: { id: 's-draft', title: 'SECRET Draft Deck', is_draft: true } }],
    assignmentLinks: [],
    // Display-mapped arrays (already draft-filtered by the service).
    pages: [{ page: { id: 'p-pub', title: 'Published Page', is_draft: false } }],
    slides: [],
    assignments: [],
  };

  it('emits only the allowlisted keys, and no draft titles, for a student', async () => {
    getClassroomCalendar.mockResolvedValue([RAW_EVENT]);

    const result = (await calendarResource.handler(
      { org: 'o', slug: 's' },
      studentCtx(),
      new URL('classmoji://x')
    )) as { events: Array<Record<string, unknown>> };

    // No unpublished linked-content title anywhere in the payload.
    expect(JSON.stringify(result)).not.toContain('SECRET');
    const [event] = result.events;
    // Service-side internals are not part of the allowlist.
    for (const internal of ['pageLinks', 'slideLinks', 'assignmentLinks', 'overrides']) {
      expect(event).not.toHaveProperty(internal);
    }
    // …while the published display content survives, with no publication
    // flags on it: nothing a student receives here is unpublished, so the flag
    // would be a constant.
    expect(event.pages).toEqual([{ id: 'p-pub', title: 'Published Page' }]);
    expect(event.title).toBe('Lecture 1');
    expect(event.creator).toEqual({ id: 'owner-1', name: 'Prof', login: 'prof' });
  });

  it('tells the service which viewer it is answering', async () => {
    // The service builds its display arrays for that viewer; this resource then
    // narrows again. Both passes have to agree about who is asking.
    getClassroomCalendar.mockResolvedValue([]);

    await calendarResource.handler({ org: 'o', slug: 's' }, studentCtx(), new URL('classmoji://x'));
    expect(getClassroomCalendar).toHaveBeenLastCalledWith(
      'class-1',
      expect.any(Date),
      expect.any(Date),
      'student-1',
      false,
      false,
      { canSeeDrafts: false }
    );

    await calendarResource.handler({ org: 'o', slug: 's' }, ownerCtx(), new URL('classmoji://x'));
    expect(getClassroomCalendar).toHaveBeenLastCalledWith(
      'class-1',
      expect.any(Date),
      expect.any(Date),
      null,
      false,
      true,
      { canSeeDrafts: true }
    );
  });

  it('drops an unpublished assignment link for a student and keeps it for staff', async () => {
    const rows = [
      {
        ...RAW_EVENT,
        assignments: [
          {
            assignment: { id: 'a-pub', title: 'Published HW', slug: 'hw', is_published: true },
            repository: { id: 'r1', title: 'Homework', slug: 'hw', is_published: true },
          },
          {
            assignment: {
              id: 'a-draft',
              title: 'SECRET Unpublished HW',
              slug: 'hw2',
              is_published: false,
            },
            repository: { id: 'r1', title: 'Homework', slug: 'hw', is_published: true },
          },
        ],
      },
    ];

    getClassroomCalendar.mockResolvedValue(rows);
    const studentResult = (await calendarResource.handler(
      { org: 'o', slug: 's' },
      studentCtx(),
      new URL('classmoji://x')
    )) as { events: Array<{ assignments: Array<{ assignment: { id: string } }> }> };

    expect(studentResult.events[0].assignments.map(a => a.assignment.id)).toEqual(['a-pub']);
    expect(JSON.stringify(studentResult)).not.toContain('SECRET');

    getClassroomCalendar.mockResolvedValue(rows);
    const staffResult = (await calendarResource.handler(
      { org: 'o', slug: 's' },
      ownerCtx(),
      new URL('classmoji://x')
    )) as { events: Array<{ assignments: Array<{ assignment: { id: string } }> }> };

    expect(staffResult.events[0].assignments.map(a => a.assignment.id)).toEqual([
      'a-pub',
      'a-draft',
    ]);
  });

  it('defensively drops draft-flagged display entries for students', async () => {
    // Should the service ever hand a draft through the display arrays, the
    // resource-side allowlist still filters it for non-staff.
    getClassroomCalendar.mockResolvedValue([
      {
        ...RAW_EVENT,
        pages: [
          { page: { id: 'p-draft', title: 'SECRET Draft Page', is_draft: true } },
          { page: { id: 'p-pub', title: 'Published Page', is_draft: false } },
        ],
      },
    ]);

    const result = (await calendarResource.handler(
      { org: 'o', slug: 's' },
      studentCtx(),
      new URL('classmoji://x')
    )) as { events: Array<{ pages: Array<{ id: string }> }> };

    expect(result.events[0].pages.map(p => p.id)).toEqual(['p-pub']);
    expect(JSON.stringify(result)).not.toContain('SECRET');
  });

  it('gives staff the flags that say what the class cannot see yet', async () => {
    // A title on its own does not tell a teacher the page is still a draft.
    // The web calendar marks those with a Draft pill; a read through here has
    // to carry the same fact, or the tool shows staff content they cannot tell
    // apart from published material.
    getClassroomCalendar.mockResolvedValue([
      {
        ...RAW_EVENT,
        pages: [
          { page: { id: 'p-draft', title: 'Draft Page', is_draft: true } },
          { page: { id: 'p-pub', title: 'Published Page', is_draft: false } },
        ],
        slides: [{ slide: { id: 's-draft', title: 'Draft Deck', is_draft: true } }],
        assignments: [
          {
            assignment: { id: 'a-1', title: 'HW 1', slug: 'hw-1', is_published: false },
            repository: { id: 'r-1', title: 'Homework', slug: 'hw', is_published: true },
          },
        ],
      },
    ]);

    const result = (await calendarResource.handler(
      { org: 'o', slug: 's' },
      ownerCtx(),
      new URL('classmoji://x')
    )) as {
      events: Array<{
        pages: Array<Record<string, unknown>>;
        slides: Array<Record<string, unknown>>;
        assignments: Array<{
          assignment: Record<string, unknown>;
          repository: Record<string, unknown> | null;
        }>;
      }>;
    };

    const [event] = result.events;
    expect(event.pages).toEqual([
      { id: 'p-draft', title: 'Draft Page', is_draft: true },
      { id: 'p-pub', title: 'Published Page', is_draft: false },
    ]);
    expect(event.slides).toEqual([{ id: 's-draft', title: 'Draft Deck', is_draft: true }]);
    expect(event.assignments[0].assignment).toMatchObject({ id: 'a-1', is_published: false });
    expect(event.assignments[0].repository).toMatchObject({ id: 'r-1', is_published: true });
  });

  it('leaves those flags off a student payload', async () => {
    getClassroomCalendar.mockResolvedValue([RAW_EVENT]);

    const result = (await calendarResource.handler(
      { org: 'o', slug: 's' },
      studentCtx(),
      new URL('classmoji://x')
    )) as { events: Array<{ pages: Array<Record<string, unknown>> }> };

    expect('is_draft' in result.events[0].pages[0]).toBe(false);
  });

  it('says a linked assignment needs a git account only when the service does', async () => {
    const link = (id: string, over = {}) => ({
      assignment: { id, title: id, slug: id, is_published: true, ...over },
      repository: null,
    });
    getClassroomCalendar.mockResolvedValue([
      {
        id: 'e-1',
        event_type: 'LECTURE',
        title: 'Lecture',
        start_time: '2026-07-22T04:59:00.000Z',
        end_time: '2026-07-22T05:59:00.000Z',
        pages: [],
        slides: [],
        assignments: [link('a-1', { needs_git_account: true }), link('a-2')],
      },
    ]);
    const { events } = (await calendarResource.handler(
      { org: 'o', slug: 's' },
      studentCtx(),
      new URL('classmoji://x')
    )) as { events: Array<{ assignments: Array<{ assignment: Record<string, unknown> }> }> };
    const [first, second] = events[0].assignments;
    expect(first.assignment.needs_git_account).toBe(true);
    expect(second.assignment).not.toHaveProperty('needs_git_account');
  });

  it('says a deadline needs a git account only when the service does', async () => {
    const row = {
      id: 'deadline-a1',
      event_type: 'DEADLINE',
      title: 'Due: HW 1',
      start_time: '2026-07-22T04:59:00.000Z',
      end_time: '2026-07-22T04:59:00.000Z',
      is_deadline: true,
      assignment_id: 'a1',
      pages: [],
      slides: [],
    };
    getClassroomCalendar.mockResolvedValue([
      { ...row, needs_git_account: true },
      { ...row, id: 'deadline-a2' },
    ]);
    const { events } = (await calendarResource.handler(
      { org: 'o', slug: 's' },
      studentCtx(),
      new URL('classmoji://x')
    )) as { events: Array<Record<string, unknown>> };
    expect(events[0].needs_git_account).toBe(true);
    expect(events[1]).not.toHaveProperty('needs_git_account');
  });

  it('keeps deadline fields on the allowlist and shapes deadline rows too', async () => {
    getClassroomCalendar.mockResolvedValue([
      {
        id: 'deadline-a1',
        event_type: 'DEADLINE',
        title: 'Due: HW 1',
        description: 'hello-world',
        start_time: '2026-07-22T04:59:00.000Z',
        end_time: '2026-07-22T04:59:00.000Z',
        is_deadline: true,
        is_unpublished: false,
        assignment_id: 'a1',
        repository_id: 'r1',
        github_issue_url: 'https://github.com/org/repo/issues/1',
        pages: [{ page: { id: 'p1', title: 'HW 1 Guide' } }],
        slides: [],
      },
    ]);

    const result = (await calendarResource.handler(
      { org: 'o', slug: 's' },
      studentCtx(),
      new URL('classmoji://x')
    )) as { events: Array<Record<string, unknown>> };

    const [deadline] = result.events;
    expect(deadline.is_deadline).toBe(true);
    expect(deadline.assignment_id).toBe('a1');
    expect(deadline.github_issue_url).toBe('https://github.com/org/repo/issues/1');
    expect(deadline.pages).toEqual([{ id: 'p1', title: 'HW 1 Guide' }]);
    // Admin-styling flag is staff-only.
    expect(deadline).not.toHaveProperty('is_unpublished');
    // A deadline links nothing, so there is nothing to star.
    expect(deadline.featured_resource).toBeNull();
  });

  describe('the starred resource', () => {
    const starring = (featured: Record<string, unknown> | null) => [
      { ...RAW_EVENT, featured_resource: featured },
    ];

    const shape = async (ctx: ReturnType<typeof studentCtx>) =>
      (
        (await calendarResource.handler(
          { org: 'o', slug: 's' },
          ctx,
          new URL('classmoji://x')
        )) as {
          events: Array<Record<string, unknown>>;
        }
      ).events[0];

    it('is null when the event has none', async () => {
      getClassroomCalendar.mockResolvedValue(starring(null));

      expect((await shape(studentCtx())).featured_resource).toBeNull();
    });

    it('names it for a student, without a publication flag', async () => {
      getClassroomCalendar.mockResolvedValue(
        starring({ kind: 'page', id: 'p-pub', title: 'Published Page', is_draft: false })
      );

      expect((await shape(studentCtx())).featured_resource).toEqual({
        kind: 'page',
        id: 'p-pub',
        title: 'Published Page',
      });
    });

    it('names it for staff, with the flag that says the class cannot see it', async () => {
      getClassroomCalendar.mockResolvedValue(
        starring({ kind: 'slide', id: 's-draft', title: 'Draft Deck', is_draft: true })
      );

      expect((await shape(ownerCtx())).featured_resource).toEqual({
        kind: 'slide',
        id: 's-draft',
        title: 'Draft Deck',
        is_draft: true,
      });
    });

    it('withholds a draft one from a student even if the service sends it', async () => {
      // The service already answers null there. This is the second,
      // independent pass — the same belt this file applies to the display
      // arrays above.
      getClassroomCalendar.mockResolvedValue(
        starring({ kind: 'page', id: 'p-draft', title: 'SECRET Draft Page', is_draft: true })
      );

      const event = await shape(studentCtx());
      expect(event.featured_resource).toBeNull();
      expect(JSON.stringify(event)).not.toContain('SECRET');
    });
  });
});

describe('calendar windows are whole days in the classroom zone', () => {
  function nyStudentCtx(): ToolContext {
    const ctx = studentCtx();
    Object.assign(ctx.classroom as object, {
      timezone: 'America/New_York',
      effectiveTimezone: { timeZone: 'America/New_York', source: 'classroom' },
    });
    return ctx;
  }

  function lastWindow(): { start: string; end: string } {
    const [, start, end] = getClassroomCalendar.mock.lastCall as [string, Date, Date];
    return { start: start.toISOString(), end: end.toISOString() };
  }

  it('reads a Mon-Sun range as New York days, so Sun 11:59 PM EDT is inside', async () => {
    getClassroomCalendar.mockResolvedValue([]);
    const result = (await calendarRangeResource.handler(
      { org: 'o', slug: 's', start: '2026-09-21', end: '2026-09-27' },
      nyStudentCtx(),
      new URL('classmoji://x')
    )) as { range: { start: string; end: string } };

    // Lab2 is due 2026-09-28T03:59Z; a UTC-day window ending Sep 27 missed it.
    expect(lastWindow()).toEqual({
      start: '2026-09-21T04:00:00.000Z',
      end: '2026-09-28T03:59:59.999Z',
    });
    expect(result.range).toEqual(lastWindow());
  });

  it('keeps plain UTC days when the classroom has no zone', async () => {
    getClassroomCalendar.mockResolvedValue([]);
    await calendarRangeResource.handler(
      { org: 'o', slug: 's', start: '2026-09-21', end: '2026-09-27' },
      studentCtx(),
      new URL('classmoji://x')
    );
    expect(lastWindow()).toEqual({
      start: '2026-09-21T00:00:00.000Z',
      end: '2026-09-27T23:59:59.999Z',
    });
  });

  it('refuses an impossible date instead of rolling it into the next month', async () => {
    for (const [start, end] of [
      ['2026-02-30', '2026-03-05'],
      ['2026-02-30T00:00:00Z', '2026-03-05T00:00:00Z'],
    ]) {
      await expect(
        calendarRangeResource.handler(
          { org: 'o', slug: 's', start, end },
          nyStudentCtx(),
          new URL('classmoji://x')
        )
      ).rejects.toMatchObject({ kind: 'invalid_params' });
    }
  });

  it('still refuses a reversed range', async () => {
    await expect(
      calendarRangeResource.handler(
        { org: 'o', slug: 's', start: '2026-09-27', end: '2026-09-21' },
        nyStudentCtx(),
        new URL('classmoji://x')
      )
    ).rejects.toMatchObject({ kind: 'invalid_params' });
  });

  it('anchors the default month on the class calendar, not UTC', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // Sep 30, 10 PM EDT: already October in UTC, still September in class.
      vi.setSystemTime(new Date('2026-10-01T02:00:00Z'));
      getClassroomCalendar.mockResolvedValue([]);
      await calendarResource.handler(
        { org: 'o', slug: 's' },
        nyStudentCtx(),
        new URL('classmoji://x')
      );
      expect(lastWindow()).toEqual({
        start: '2026-08-29T04:00:00.000Z',
        end: '2026-10-05T03:59:59.999Z',
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('calendar windows follow the caller zone when the classroom has none', () => {
  it('uses a caller-supplied zone (Ask Moji) for the day boundaries', async () => {
    const ctx = studentCtx();
    Object.assign(ctx.classroom as object, {
      timezone: null,
      effectiveTimezone: { timeZone: 'America/New_York', source: 'caller' },
    });
    getClassroomCalendar.mockResolvedValue([]);
    await calendarRangeResource.handler(
      { org: 'o', slug: 's', start: '2026-09-21', end: '2026-09-27' },
      ctx,
      new URL('classmoji://x')
    );
    const [, start, end] = getClassroomCalendar.mock.lastCall as [string, Date, Date];
    expect(start.toISOString()).toBe('2026-09-21T04:00:00.000Z');
    expect(end.toISOString()).toBe('2026-09-28T03:59:59.999Z');
  });
});
