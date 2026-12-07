/**
 * Where a repository assignment's feedback goes (`feedback_place`), on every
 * assignment write path: `create` (MCP assignment_create) and
 * `createInClassroom` (the web form) check a place sent; `updateInClassroom`
 * (the web form) and `updateWithPrevious` (MCP assignment_update) decide it
 * under the row lock from the row as it stands, refuse a place the row cannot
 * have, and take an Issue place back to In Classmoji when the mode moves to
 * push in the same write.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  assignmentFindFirst: vi.fn(),
  assignmentFindUnique: vi.fn(),
  assignmentUpdate: vi.fn(),
  assignmentCreate: vi.fn(),
  queryRaw: vi.fn(),
}));

vi.mock('@classmoji/database', () => {
  const client = {
    $transaction: (fn: (tx: unknown) => unknown) => fn(client),
    $queryRaw: (...a: unknown[]) => mocks.queryRaw(...a),
    assignment: {
      findFirst: (...a: unknown[]) => mocks.assignmentFindFirst(...a),
      findUnique: (...a: unknown[]) => mocks.assignmentFindUnique(...a),
      update: (...a: unknown[]) => mocks.assignmentUpdate(...a),
      create: (...a: unknown[]) => mocks.assignmentCreate(...a),
    },
    module: { findFirst: async () => ({ id: 'mod-1' }) },
    repository: {
      findFirst: async () => ({ id: 'repo-1' }),
      findUnique: async () => ({ id: 'repo-1' }),
    },
    form: { findFirst: async () => ({ id: 'form-1' }) },
    quiz: { findFirst: async () => ({ id: 'quiz-1' }), update: vi.fn() },
    pageLink: { findMany: async () => [] },
    slideLink: { findMany: async () => [] },
  };
  return { default: () => client };
});

vi.mock('../notification.service.ts', () => ({
  runSafely: async (_label: string, fn: () => Promise<void>) => fn(),
  createNotifications: vi.fn(),
  getStudentsForAssignment: vi.fn(async () => ({ studentIds: [], classroomId: 'class-1' })),
}));

const { create, createInClassroom, updateInClassroom, updateWithPrevious, FeedbackPlaceError } =
  await import('../assignment.service.ts');

/** The row as `updateInClassroom` reads it before the lock. */
const unlocked = (overrides: Record<string, unknown> = {}) => ({
  id: 'a-1',
  type: 'REPO',
  submission_mode: 'ISSUE',
  student_deadline: null,
  grades_released: false,
  is_published: false,
  release_at: null,
  _count: { git_repo_assignments: 0 },
  ...overrides,
});

/** The row as read again under the lock (both update paths). */
const locked = (overrides: Record<string, unknown> = {}) => ({
  title: 'Lab 1',
  student_deadline: null,
  grader_deadline: null,
  weight: 100,
  grades_released: false,
  is_published: false,
  release_at: null,
  closes_at: null,
  tokens_per_hour: null,
  type: 'REPO',
  submission_mode: 'ISSUE',
  feedback_place: 'ISSUE',
  ...overrides,
});

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.queryRaw.mockResolvedValue([]);
  mocks.assignmentCreate.mockImplementation(async (args: { data: Record<string, unknown> }) => ({
    id: 'a-new',
    ...args.data,
  }));
  mocks.assignmentUpdate.mockImplementation(async (args: { data: Record<string, unknown> }) => ({
    id: 'a-1',
    type: 'REPO',
    title: 'Lab 1',
    quiz_id: null,
    module_id: 'mod-1',
    module: { classroom_id: 'class-1' },
    student_deadline: null,
    grades_released: false,
    is_published: false,
    release_at: null,
    closes_at: null,
    weight: 100,
    tokens_per_hour: null,
    ...args.data,
  }));
});

const refusalOf = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    () => null,
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(FeedbackPlaceError);
  return (error as InstanceType<typeof FeedbackPlaceError>).reason;
};

const repoInput = {
  module_id: 'mod-1',
  type: 'REPO' as const,
  repository_id: 'repo-1',
  title: 'Lab 1',
};

describe('creating', () => {
  it('takes the default when no place is sent', async () => {
    await createInClassroom('class-1', { ...repoInput, submission_mode: 'ISSUE' });
    expect(mocks.assignmentCreate.mock.calls[0][0].data).not.toHaveProperty('feedback_place');
  });

  it('stores a place the mode allows', async () => {
    await createInClassroom('class-1', {
      ...repoInput,
      submission_mode: 'ISSUE',
      feedback_place: 'ISSUE',
    });
    expect(mocks.assignmentCreate.mock.calls[0][0].data).toMatchObject({
      submission_mode: 'ISSUE',
      feedback_place: 'ISSUE',
    });
  });

  it('refuses Issue on a push assignment, the pull request, and any place on a form', async () => {
    expect(
      await refusalOf(
        createInClassroom('class-1', {
          ...repoInput,
          submission_mode: 'REPO',
          feedback_place: 'ISSUE',
        })
      )
    ).toBe('issue_needs_issue_mode');
    expect(
      await refusalOf(
        createInClassroom('class-1', {
          ...repoInput,
          submission_mode: 'ISSUE',
          feedback_place: 'PULL_REQUEST',
        })
      )
    ).toBe('not_offered');
    expect(
      await refusalOf(
        createInClassroom('class-1', {
          module_id: 'mod-1',
          type: 'FORM',
          form_id: 'form-1',
          title: 'Survey',
          feedback_place: 'IN_APP',
        })
      )
    ).toBe('not_repo');
    expect(mocks.assignmentCreate).not.toHaveBeenCalled();
  });

  it('checks the place on the plain create the MCP uses (mode defaults to ISSUE there)', async () => {
    expect(
      await refusalOf(
        create({
          module_id: 'mod-1',
          type: 'REPO',
          repository_id: 'repo-1',
          title: 'Lab 1',
          submission_mode: 'REPO',
          feedback_place: 'ISSUE',
        })
      )
    ).toBe('issue_needs_issue_mode');
    await create({
      module_id: 'mod-1',
      type: 'REPO',
      repository_id: 'repo-1',
      title: 'Lab 2',
      feedback_place: 'ISSUE',
    });
    expect(mocks.assignmentCreate.mock.calls[0][0].data.feedback_place).toBe('ISSUE');
  });
});

describe('updateInClassroom', () => {
  it('moving to push resets an Issue place to In Classmoji in the same write, and says so', async () => {
    mocks.assignmentFindFirst.mockResolvedValue(unlocked());
    mocks.assignmentFindUnique.mockResolvedValue(locked());

    const updated = await updateInClassroom('a-1', 'class-1', { submission_mode: 'REPO' });

    expect(mocks.assignmentUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.assignmentUpdate.mock.calls[0][0].data).toMatchObject({
      submission_mode: 'REPO',
      feedback_place: 'IN_APP',
    });
    expect(updated.feedbackPlaceReset).toBe(true);
  });

  it('keeps a valid place sent with the mode change (no reset), refuses an invalid one', async () => {
    mocks.assignmentFindFirst.mockResolvedValue(unlocked());
    mocks.assignmentFindUnique.mockResolvedValue(locked());
    const updated = await updateInClassroom('a-1', 'class-1', {
      submission_mode: 'REPO',
      feedback_place: 'IN_APP',
    });
    expect(mocks.assignmentUpdate.mock.calls[0][0].data.feedback_place).toBe('IN_APP');
    expect(updated.feedbackPlaceReset).toBe(false);

    mocks.assignmentUpdate.mockClear();
    expect(
      await refusalOf(
        updateInClassroom('a-1', 'class-1', { submission_mode: 'REPO', feedback_place: 'ISSUE' })
      )
    ).toBe('issue_needs_issue_mode');
    expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
  });

  it('checks a place sent alone against the mode the row has under the lock', async () => {
    mocks.assignmentFindFirst.mockResolvedValue(unlocked({ submission_mode: 'REPO' }));
    mocks.assignmentFindUnique.mockResolvedValue(
      locked({ submission_mode: 'REPO', feedback_place: 'IN_APP' })
    );
    expect(await refusalOf(updateInClassroom('a-1', 'class-1', { feedback_place: 'ISSUE' }))).toBe(
      'issue_needs_issue_mode'
    );
    expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
  });

  it('leaves the place alone on an edit that does not touch it', async () => {
    mocks.assignmentFindFirst.mockResolvedValue(unlocked());
    mocks.assignmentFindUnique.mockResolvedValue(locked());
    const updated = await updateInClassroom('a-1', 'class-1', { title: 'Lab 1b' });
    expect(mocks.assignmentUpdate.mock.calls[0][0].data).toEqual({ title: 'Lab 1b' });
    expect(updated.feedbackPlaceReset).toBe(false);
  });

  it('refuses any place on a quiz or form assignment', async () => {
    mocks.assignmentFindFirst.mockResolvedValue(unlocked({ type: 'FORM' }));
    mocks.assignmentFindUnique.mockResolvedValue(
      locked({ type: 'FORM', submission_mode: 'ISSUE', feedback_place: 'IN_APP' })
    );
    expect(await refusalOf(updateInClassroom('a-1', 'class-1', { feedback_place: 'IN_APP' }))).toBe(
      'not_repo'
    );
  });
});

describe('updateWithPrevious (MCP assignment_update)', () => {
  it('answers the place it replaced, so the caller can list it among the changed fields', async () => {
    mocks.assignmentFindUnique.mockResolvedValue(
      locked({ submission_mode: 'ISSUE', feedback_place: 'IN_APP' })
    );
    const { previous, updated } = await updateWithPrevious('a-1', { feedback_place: 'ISSUE' });
    expect(previous?.feedback_place).toBe('IN_APP');
    expect(updated.feedback_place).toBe('ISSUE');
  });

  it('refuses a place the row cannot have, written plainly or as { set }', async () => {
    mocks.assignmentFindUnique.mockResolvedValue(
      locked({ submission_mode: 'REPO', feedback_place: 'IN_APP' })
    );
    expect(await refusalOf(updateWithPrevious('a-1', { feedback_place: 'ISSUE' }))).toBe(
      'issue_needs_issue_mode'
    );
    expect(await refusalOf(updateWithPrevious('a-1', { feedback_place: { set: 'ISSUE' } }))).toBe(
      'issue_needs_issue_mode'
    );
    expect(await refusalOf(updateWithPrevious('a-1', { feedback_place: 'PULL_REQUEST' }))).toBe(
      'not_offered'
    );
    expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
  });

  it('resets an Issue place when the same write moves the mode to push', async () => {
    mocks.assignmentFindUnique.mockResolvedValue(locked());
    await updateWithPrevious('a-1', { submission_mode: 'REPO' });
    expect(mocks.assignmentUpdate.mock.calls[0][0].data).toEqual({
      submission_mode: 'REPO',
      feedback_place: 'IN_APP',
    });
  });

  it('reads nothing extra and writes as given when neither field is in the write', async () => {
    mocks.assignmentFindUnique.mockResolvedValue(locked());
    await updateWithPrevious('a-1', { title: 'Renamed' });
    expect(mocks.assignmentUpdate.mock.calls[0][0].data).toEqual({ title: 'Renamed' });
  });
});
