/**
 * Unit tests for the admin quiz action.
 *
 * Two properties, and they hold each other up:
 *
 * 1. Every branch here mutates and, until now, none of them recorded anything —
 *    while the MCP quiz tools have always audited theirs. The rows are shaped to
 *    match: resource_type 'QUIZ', the quiz id, and the AuditLogAction enum.
 *
 *    That enum has no PUBLISH, so publishing and re-weighting are both UPDATE
 *    with the intent carried in `data.tool`, which tells a publish from a
 *    weight change on the same quiz.
 *
 * 2. Each write is bound to a quiz IN THE AUTHORIZED CLASSROOM. Authorization
 *    binds to `params.class`, but the quiz id arrives in the JSON body and
 *    `quiz.service` resolves quizzes by id alone — so without the binding the
 *    two are unrelated, and an audit row naming the authorized classroom would
 *    be describing a write that landed somewhere else. Same invariant the MCP
 *    quiz tools get from `loadQuizInClassroom`.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { sameObject } from '../../../__tests__/support/sameObject.ts';

/** The request the route under test was last called with. */
let routeRequest: Request;

const mocks = vi.hoisted(() => ({
  assertClassroomAccess: vi.fn(),
  assertClassroomMutationAllowed: vi.fn(),
  quizzesVisibleOrThrow: vi.fn(),
  addClassroomAuditLog: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  publish: vi.fn(),
  findById: vi.fn(),
  repositoryFindById: vi.fn(),
  clearForUser: vi.fn(),
}));

vi.mock('~/utils/helpers', () => ({
  assertClassroomAccess: (...a: unknown[]) => mocks.assertClassroomAccess(...a),
  assertClassroomMutationAllowed: (...a: unknown[]) => mocks.assertClassroomMutationAllowed(...a),
  addClassroomAuditLog: (...a: unknown[]) => mocks.addClassroomAuditLog(...a),
}));

vi.mock('@classmoji/ui-components', () => ({ useCallout: () => ({ show: vi.fn() }) }));

vi.mock('~/utils/classroomProFlag.server', () => ({
  quizzesVisibleOrThrow: (...a: unknown[]) => mocks.quizzesVisibleOrThrow(...a),
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    // The classroom's scale: the list shows the average grade as its emoji.
    emojiMapping: {
      findScaleByClassroomId: async () => ({ rocket: 100, '+1': 85, eyes: 70, '-1': 50 }),
    },
    quiz: {
      create: (...a: unknown[]) => mocks.create(...a),
      update: (...a: unknown[]) => mocks.update(...a),
      delete: (...a: unknown[]) => mocks.remove(...a),
      publish: (...a: unknown[]) => mocks.publish(...a),
      findById: (...a: unknown[]) => mocks.findById(...a),
      findByClassroom: vi.fn(),
    },
    repository: { findById: (...a: unknown[]) => mocks.repositoryFindById(...a) },
    quizAttempt: { clearForUser: (...a: unknown[]) => mocks.clearForUser(...a) },
    classroom: { getClassroomSettingsForServer: vi.fn() },
    user: { findById: vi.fn() },
  },
  QuizAccessError: class QuizAccessError extends Error {},
}));

// The action is what is under test; the view layer only needs to import.
vi.mock('~/components', () => ({
  TableActionButtons: () => null,
  EditableCell: () => null,
  ButtonNew: () => null,
}));
vi.mock('~/components/features/quizzes/QuizFormDrawer', () => ({ default: () => null }));
vi.mock('antd', () => ({
  Table: () => null,
  Button: () => null,
  Typography: { Text: () => null },
  Tag: () => null,
  Space: () => null,
  Tooltip: () => null,
  Popconfirm: () => null,
}));
vi.mock('@tabler/icons-react', () => ({
  IconSend: () => null,
  IconBook: () => null,
  IconTrash: () => null,
}));
vi.mock('~/components/ui/display/tablerIcons', () => ({
  IconCalendar: () => null,
}));
vi.mock('react-router', () => ({
  useFetcher: () => ({ submit: vi.fn() }),
  useLocation: () => ({ pathname: '/admin/cs52-26f/quizzes' }),
  useNavigate: () => vi.fn(),
  useParams: () => ({ class: 'cs52-26f' }),
  Outlet: () => null,
}));

const route = await import('../route.tsx');

const CLASS_SLUG = 'cs52-26f';
const CLASSROOM = { id: 'class-1', slug: CLASS_SLUG, status: 'ACTIVE' };
const OWN_QUIZ = 'quiz-1';
const FOREIGN_QUIZ = 'quiz-in-another-classroom';

const submit = (body: Record<string, unknown>) =>
  route.action({
    params: { class: CLASS_SLUG },
    request: (routeRequest = new Request(`http://localhost/admin/${CLASS_SLUG}/quizzes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })),
  } as unknown as Parameters<typeof route.action>[0]);

/** The single audit entry the action wrote. */
const auditEntry = () =>
  mocks.addClassroomAuditLog.mock.calls[0][0] as {
    action: string;
    resourceType: string;
    resourceId: string;
    metadata: Record<string, unknown>;
  };

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.assertClassroomAccess.mockResolvedValue({
    userId: 'owner-1',
    classroom: CLASSROOM,
    membership: { id: 'm-1', role: 'TEACHER' },
  });
  mocks.quizzesVisibleOrThrow.mockResolvedValue(true);
  mocks.create.mockResolvedValue({
    id: 'quiz-new',
    name: 'Week 1',
    repository_id: 'repo-1',
    code_sandbox_enabled: false,
    hint_cost: 15,
    max_answers: 5,
    // quiz.create writes the quiz's assignment in the same transaction.
    assignment: { module_id: 'mod-1', is_published: false },
  });
  mocks.update.mockResolvedValue({});
  mocks.remove.mockResolvedValue({});
  mocks.publish.mockResolvedValue({});
  // By default the named quiz lives in the authorized classroom.
  mocks.findById.mockResolvedValue({ id: OWN_QUIZ, classroom_id: 'class-1', name: 'Week 1' });
  mocks.repositoryFindById.mockResolvedValue({ id: 'repo-1', classroom_id: 'class-1' });
  mocks.clearForUser.mockResolvedValue({ deletedCount: 3 });
});

describe('admin quizzes action — audit rows', () => {
  it('audits createQuiz as CREATE against the new quiz, with the module it went in', async () => {
    await submit({ _action: 'createQuiz', name: 'Week 1', assignment: { moduleId: 'mod-1' } });

    expect(mocks.addClassroomAuditLog).toHaveBeenCalledExactlyOnceWith({
      request: sameObject(routeRequest),
      classroomId: 'class-1',
      userId: 'owner-1',
      // The role the gate ENFORCED, matching what MCP's writeAudit records.
      role: 'TEACHER',
      action: 'CREATE',
      resourceType: 'QUIZ',
      resourceId: 'quiz-new',
      metadata: {
        tool: 'web:quizzes.create',
        name: 'Week 1',
        repository_id: 'repo-1',
        module_id: 'mod-1',
        code_sandbox_enabled: false,
        hint_cost: 15,
        max_answers: 5,
      },
    });
  });

  it('records no module for a created quiz the service returned without an assignment', async () => {
    mocks.create.mockResolvedValue({ id: 'quiz-new', name: 'Week 1', repository_id: null });

    await submit({ _action: 'createQuiz', name: 'Week 1' });

    expect(auditEntry().metadata).toEqual({
      tool: 'web:quizzes.create',
      name: 'Week 1',
      repository_id: null,
      module_id: null,
      code_sandbox_enabled: false,
    });
  });

  it('records the code sandbox switch on a created quiz as the row was saved', async () => {
    mocks.create.mockResolvedValue({
      id: 'quiz-new',
      name: 'Week 1',
      repository_id: null,
      code_sandbox_enabled: true,
      assignment: { module_id: 'mod-1', is_published: false },
    });

    await submit({
      _action: 'createQuiz',
      name: 'Week 1',
      codeSandboxEnabled: true,
      assignment: { moduleId: 'mod-1' },
    });

    // The body reaches the service as is.
    expect(mocks.create.mock.calls[0][0]).toMatchObject({ codeSandboxEnabled: true });
    expect(auditEntry().metadata).toMatchObject({
      tool: 'web:quizzes.create',
      code_sandbox_enabled: true,
    });
  });

  it.each([true, false])(
    'records the code sandbox switch (%s) on an update, beside the field names',
    async value => {
      await submit({ _action: 'updateQuiz', id: 'quiz-1', name: 'R', codeSandboxEnabled: value });

      expect(mocks.update).toHaveBeenCalledWith('quiz-1', {
        _action: 'updateQuiz',
        id: 'quiz-1',
        name: 'R',
        codeSandboxEnabled: value,
      });
      expect(auditEntry().metadata).toEqual({
        tool: 'web:quizzes.update',
        fields: ['name', 'codeSandboxEnabled'],
        code_sandbox_enabled: value,
      });
    }
  );

  it('lets an assistant change the code sandbox switch, as a content setting', async () => {
    mocks.assertClassroomAccess.mockResolvedValue({
      userId: 'ta-1',
      classroom: CLASSROOM,
      membership: { id: 'm-2', role: 'ASSISTANT' },
    });

    const response = (await submit({
      _action: 'updateQuiz',
      id: 'quiz-1',
      codeSandboxEnabled: true,
    })) as Response;

    expect(response.status).toBe(200);
    expect(mocks.update).toHaveBeenCalled();
    expect(auditEntry()).toMatchObject({
      role: 'ASSISTANT',
      metadata: { code_sandbox_enabled: true },
    });
  });

  it('records the hint cost and answers per question on a created quiz as saved', async () => {
    mocks.create.mockResolvedValue({
      id: 'quiz-new',
      name: 'Week 1',
      repository_id: null,
      code_sandbox_enabled: false,
      hint_cost: 0,
      max_answers: 12,
      assignment: { module_id: 'mod-1', is_published: false },
    });

    await submit({
      _action: 'createQuiz',
      name: 'Week 1',
      hintCost: 0,
      maxAnswers: 12,
      assignment: { moduleId: 'mod-1' },
    });

    expect(mocks.create.mock.calls[0][0]).toMatchObject({ hintCost: 0, maxAnswers: 12 });
    expect(auditEntry().metadata).toMatchObject({
      tool: 'web:quizzes.create',
      hint_cost: 0,
      max_answers: 12,
    });
  });

  it('records the hint cost and answers per question on an update, as numbers', async () => {
    // An older client's numeric text is stored as the number it says.
    await submit({ _action: 'updateQuiz', id: 'quiz-1', hintCost: '20', maxAnswers: 3 });

    expect(auditEntry().metadata).toEqual({
      tool: 'web:quizzes.update',
      fields: ['hintCost', 'maxAnswers'],
      hint_cost: 20,
      max_answers: 3,
    });
  });

  it('records no hint cost or answers per question for an update that does not carry them', async () => {
    await submit({ _action: 'updateQuiz', id: 'quiz-1', name: 'R' });

    expect(auditEntry().metadata).not.toHaveProperty('hint_cost');
    expect(auditEntry().metadata).not.toHaveProperty('max_answers');
  });

  it.each([
    ['hintCost', 51, 'Hint cost must be a whole number from 0 to 50.'],
    ['maxAnswers', 0, 'Answers per question must be a whole number from 1 to 20.'],
  ])(
    'answers 400 with the service’s message for %s out of range, unaudited',
    async (key, value, message) => {
      mocks.update.mockRejectedValue(
        Object.assign(new Error(message), {
          name: 'QuizAssignmentError',
          code: 'invalid_value',
          status: 400,
        })
      );

      const response = (await submit({
        _action: 'updateQuiz',
        id: 'quiz-1',
        [key]: value,
      })) as Response;

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: message });
      expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
    }
  );

  it('answers 400 for a created quiz out of range, creating and auditing nothing', async () => {
    mocks.create.mockRejectedValue(
      Object.assign(new Error('Hint cost must be a whole number from 0 to 50.'), {
        name: 'QuizAssignmentError',
        code: 'invalid_value',
        status: 400,
      })
    );

    const response = (await submit({
      _action: 'createQuiz',
      name: 'Week 1',
      hintCost: -5,
      assignment: { moduleId: 'mod-1' },
    })) as Response;

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'Hint cost must be a whole number from 0 to 50.',
    });
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it.each([
    ['hintCost', { hintCost: 10 }],
    ['maxAnswers', { maxAnswers: 3 }],
  ])('refuses an assistant’s save carrying %s with 403, writing nothing', async (_key, fields) => {
    mocks.assertClassroomAccess.mockResolvedValue({
      userId: 'ta-1',
      classroom: CLASSROOM,
      membership: { id: 'm-2', role: 'ASSISTANT' },
    });

    const response = (await submit({
      _action: 'updateQuiz',
      id: 'quiz-1',
      name: 'R',
      ...fields,
    })) as Response;

    expect(response.status).toBe(403);
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('refuses hintCost on another classroom’s quiz like an unknown one, writing nothing', async () => {
    mocks.findById.mockResolvedValue({ id: FOREIGN_QUIZ, classroom_id: 'other-class' });
    const foreign = (await submit({
      _action: 'updateQuiz',
      id: FOREIGN_QUIZ,
      hintCost: 10,
    })) as Response;
    mocks.findById.mockResolvedValue(null);
    const missing = (await submit({
      _action: 'updateQuiz',
      id: FOREIGN_QUIZ,
      hintCost: 10,
    })) as Response;

    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toEqual(await missing.json());
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('audits an updateQuiz that carries the Assignment panel with its field names', async () => {
    await submit({
      _action: 'updateQuiz',
      id: 'quiz-1',
      name: 'Renamed',
      assignment: { moduleId: 'mod-1', weight: 10, isPublished: false },
    });

    expect(auditEntry().metadata).toEqual({
      tool: 'web:quizzes.update',
      fields: ['name', 'assignment'],
    });
  });

  it('writes no audit row for a refused assignment write', async () => {
    mocks.update.mockRejectedValue(
      Object.assign(new Error('Module not found in this classroom'), {
        name: 'QuizAssignmentError',
        code: 'module_not_found',
        status: 404,
      })
    );

    const response = (await submit({
      _action: 'updateQuiz',
      id: 'quiz-1',
      assignment: { moduleId: 'mod-elsewhere' },
    })) as Response;

    expect(response.status).toBe(404);
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('audits updateQuiz with field NAMES only', async () => {
    // The body carries system and rubric prompts — long free text that has no
    // business in an audit payload.
    await submit({
      _action: 'updateQuiz',
      id: 'quiz-1',
      name: 'Renamed',
      system_prompt: 'x'.repeat(5000),
    });

    const entry = auditEntry();
    expect(entry).toMatchObject({ action: 'UPDATE', resourceType: 'QUIZ', resourceId: 'quiz-1' });
    expect(entry.metadata.fields).toEqual(['name', 'system_prompt']);
    expect(JSON.stringify(entry.metadata)).not.toContain('xxxxx');
  });

  it('audits deleteQuiz as DELETE against the quiz id', async () => {
    await submit({ _action: 'deleteQuiz', id: 'quiz-1' });

    expect(auditEntry()).toMatchObject({
      action: 'DELETE',
      resourceType: 'QUIZ',
      resourceId: 'quiz-1',
      metadata: { tool: 'web:quizzes.delete' },
    });
  });

  it('audits publishQuiz as UPDATE, since the enum has no PUBLISH', async () => {
    await submit({ _action: 'publishQuiz', id: 'quiz-1' });

    expect(auditEntry()).toMatchObject({
      action: 'UPDATE',
      resourceType: 'QUIZ',
      resourceId: 'quiz-1',
      metadata: { tool: 'web:quizzes.publish', published: true },
    });
  });

  it('audits closeQuiz as UPDATE, with the closesAt field it set', async () => {
    await submit({ _action: 'closeQuiz', id: 'quiz-1' });

    expect(mocks.update).toHaveBeenCalledWith('quiz-1', {
      assignment: { closesAt: expect.any(String) },
    });
    expect(auditEntry()).toMatchObject({
      action: 'UPDATE',
      resourceType: 'QUIZ',
      resourceId: 'quiz-1',
      metadata: { tool: 'web:quizzes.close', fields: ['closesAt'] },
    });
  });

  it('audits updateWeight with the weight it set', async () => {
    await submit({ _action: 'updateWeight', id: 'quiz-1', weight: 25 });

    // The weight is the quiz's assignment's.
    expect(mocks.update).toHaveBeenCalledWith('quiz-1', { assignment: { weight: 25 } });
    expect(auditEntry()).toMatchObject({
      action: 'UPDATE',
      resourceId: 'quiz-1',
      metadata: { tool: 'web:quizzes.update_weight', fields: ['weight'], weight: 25 },
    });
  });

  it('keeps publish and weight distinguishable', async () => {
    // Same user, classroom, role, resource and action — `tool` is the only
    // thing keeping these two rows apart.
    await submit({ _action: 'publishQuiz', id: 'quiz-1' });
    await submit({ _action: 'updateWeight', id: 'quiz-1', weight: 10 });

    const tools = mocks.addClassroomAuditLog.mock.calls.map(
      ([entry]) => (entry as { metadata: { tool: string } }).metadata.tool
    );
    expect(new Set(tools).size).toBe(2);
  });

  it('audits clearMyAttempts against the classroom, since it spans every quiz', async () => {
    await submit({ _action: 'clearMyAttempts' });

    expect(auditEntry()).toMatchObject({
      action: 'DELETE',
      resourceType: 'QUIZ',
      resourceId: 'class-1',
      metadata: { tool: 'web:quizzes.clear_my_attempts', scope: 'classroom', deleted_count: 3 },
    });
  });

  it('writes no DELETE row for clearMyAttempts when there was nothing to clear', async () => {
    mocks.clearForUser.mockResolvedValue({ success: true, deletedCount: 0 });

    const response = (await submit({ _action: 'clearMyAttempts' })) as Response;

    expect(await response.json()).toMatchObject({ deletedCount: 0 });
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('writes nothing when the authorization gate throws', async () => {
    mocks.assertClassroomAccess.mockRejectedValue(new Response('Forbidden', { status: 403 }));

    await expect(submit({ _action: 'deleteQuiz', id: 'quiz-1' })).rejects.toBeInstanceOf(Response);
    expect(mocks.remove).not.toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it("names one of the route's own actions to the gate, never the body's text", async () => {
    mocks.assertClassroomAccess.mockRejectedValue(new Response('Forbidden', { status: 403 }));

    for (const sent of [
      'publishQuiz',
      'not an action at all',
      { nested: 'object' },
      42,
      undefined,
    ]) {
      mocks.assertClassroomAccess.mockClear();
      await submit({ _action: sent, id: 'quiz-1' }).catch(() => {});
      expect(mocks.assertClassroomAccess).toHaveBeenCalledTimes(1);
      expect(mocks.assertClassroomAccess.mock.calls[0][0]).toMatchObject({
        attemptedAction: sent === 'publishQuiz' ? 'publishQuiz' : 'unknown',
      });
    }
  });
});

/**
 * The loader 404s a classroom whose quizzes are hidden, but a tab opened
 * before that can still post here — and publishQuiz emails the class. The
 * action carries its own check, so none of its branches writes.
 */
describe('admin quizzes action — hidden quizzes', () => {
  it.each([
    ['createQuiz', { _action: 'createQuiz', name: 'Week 1' }],
    ['updateQuiz', { _action: 'updateQuiz', id: OWN_QUIZ, name: 'Renamed' }],
    ['deleteQuiz', { _action: 'deleteQuiz', id: OWN_QUIZ }],
    ['publishQuiz', { _action: 'publishQuiz', id: OWN_QUIZ }],
    ['closeQuiz', { _action: 'closeQuiz', id: OWN_QUIZ }],
    ['updateWeight', { _action: 'updateWeight', id: OWN_QUIZ, weight: 40 }],
    ['clearMyAttempts', { _action: 'clearMyAttempts' }],
  ])('%s answers 404 and writes nothing', async (_name, body) => {
    mocks.quizzesVisibleOrThrow.mockResolvedValue(false);

    const thrown = await submit(body).catch((e: unknown) => e);

    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(404);
    expect(mocks.quizzesVisibleOrThrow).toHaveBeenCalledWith('class-1');
    for (const write of [mocks.create, mocks.update, mocks.remove, mocks.publish]) {
      expect(write).not.toHaveBeenCalled();
    }
    expect(mocks.clearForUser).not.toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('asks only after the access gate has passed', async () => {
    mocks.assertClassroomAccess.mockRejectedValue(new Response('Forbidden', { status: 403 }));

    await expect(submit({ _action: 'publishQuiz', id: OWN_QUIZ })).rejects.toBeInstanceOf(Response);
    expect(mocks.quizzesVisibleOrThrow).not.toHaveBeenCalled();
  });
});

describe('admin quizzes action — writes stay inside the authorized classroom', () => {
  /** Every mutation that takes a quiz id from the request body. */
  const bodyIdMutations: Array<[string, Record<string, unknown>]> = [
    ['updateQuiz', { _action: 'updateQuiz', id: FOREIGN_QUIZ, name: 'Renamed' }],
    ['deleteQuiz', { _action: 'deleteQuiz', id: FOREIGN_QUIZ }],
    ['publishQuiz', { _action: 'publishQuiz', id: FOREIGN_QUIZ }],
    ['closeQuiz', { _action: 'closeQuiz', id: FOREIGN_QUIZ }],
    ['updateWeight', { _action: 'updateWeight', id: FOREIGN_QUIZ, weight: 40 }],
  ];

  it.each(bodyIdMutations)(
    '%s refuses a quiz belonging to another classroom, and audits nothing',
    async (_name, body) => {
      mocks.findById.mockResolvedValue({ id: FOREIGN_QUIZ, classroom_id: 'other-class' });

      const response = (await submit(body)) as Response;

      expect(response.status).toBe(404);
      expect(mocks.update).not.toHaveBeenCalled();
      expect(mocks.remove).not.toHaveBeenCalled();
      expect(mocks.publish).not.toHaveBeenCalled();
      expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
    }
  );

  it.each(bodyIdMutations)('%s refuses a quiz id that does not exist', async (_name, body) => {
    mocks.findById.mockResolvedValue(null);

    const response = (await submit(body)) as Response;

    expect(response.status).toBe(404);
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('resolves the quiz before writing, not after', async () => {
    // The ordering is the point: a write that lands and is only then found to
    // be out of scope has already happened.
    await submit({ _action: 'publishQuiz', id: OWN_QUIZ });

    expect(mocks.findById).toHaveBeenCalledWith(OWN_QUIZ);
    expect(mocks.findById.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.publish.mock.invocationCallOrder[0]
    );
  });

  it('refuses to link a quiz to a repository from another classroom', async () => {
    // quiz.create/update connect the repository relation by id with no
    // classroom check of their own.
    mocks.repositoryFindById.mockResolvedValue({ id: 'repo-9', classroom_id: 'other-class' });

    const response = (await submit({
      _action: 'createQuiz',
      name: 'Week 1',
      repositoryId: 'repo-9',
    })) as Response;

    expect(response.status).toBe(404);
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('allows an unlinked quiz, where no repository is named at all', async () => {
    await submit({ _action: 'createQuiz', name: 'Week 1' });

    expect(mocks.repositoryFindById).not.toHaveBeenCalled();
    expect(mocks.create).toHaveBeenCalled();
  });

  it('clearMyAttempts is scoped by the caller and the classroom, not by a body id', async () => {
    await submit({ _action: 'clearMyAttempts', classroomId: 'other-class' });

    expect(mocks.clearForUser).toHaveBeenCalledWith('owner-1', 'class-1');
  });
});
