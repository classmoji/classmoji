/**
 * `instructions_page_id`: a teacher's explicit pick for which linked page is
 * this assignment's instructions page (student.$class.assignments_.$id),
 * instead of leaving it to whichever page happens to link earliest. Pinned
 * into the existing PageLink.order column (order -1 beats every unpinned
 * sibling's default 0) rather than a new concept, so every existing reader
 * (page.findFirstLinkedByAssignmentIds, studentCoursework.linkedMaterials,
 * MCP's list_modules) already honors it with no changes of their own.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  assignmentFindFirst: vi.fn(),
  assignmentUpdate: vi.fn(),
  assignmentCreate: vi.fn(),
  moduleFindFirst: vi.fn(),
  repositoryFindFirst: vi.fn(),
  repositoryFindUnique: vi.fn(),
  pageLinkFindMany: vi.fn(),
  pageLinkFindFirst: vi.fn(),
  pageLinkCreateMany: vi.fn(),
  pageLinkDeleteMany: vi.fn(),
  pageLinkUpdateMany: vi.fn(),
  pageLinkUpdate: vi.fn(),
  slideLinkFindMany: vi.fn(),
  formFindFirst: vi.fn(),
  quizFindFirst: vi.fn(),
}));

vi.mock('@classmoji/database', () => {
  const client = {
    // An interactive transaction runs its callback against the same client.
    $transaction: (fn: (tx: unknown) => unknown) => fn(client),
    $queryRaw: async () => [],
    assignment: {
      findFirst: (...a: unknown[]) => mocks.assignmentFindFirst(...a),
      findUnique: async () => ({
        student_deadline: null,
        grades_released: false,
        is_published: false,
        type: 'REPO',
        submission_mode: 'ISSUE',
        feedback_place: 'IN_APP',
      }),
      update: (...a: unknown[]) => mocks.assignmentUpdate(...a),
      create: (...a: unknown[]) => mocks.assignmentCreate(...a),
    },
    module: { findFirst: (...a: unknown[]) => mocks.moduleFindFirst(...a) },
    repository: {
      findFirst: (...a: unknown[]) => mocks.repositoryFindFirst(...a),
      findUnique: (...a: unknown[]) => mocks.repositoryFindUnique(...a),
    },
    pageLink: {
      findMany: (...a: unknown[]) => mocks.pageLinkFindMany(...a),
      findFirst: (...a: unknown[]) => mocks.pageLinkFindFirst(...a),
      createMany: (...a: unknown[]) => mocks.pageLinkCreateMany(...a),
      deleteMany: (...a: unknown[]) => mocks.pageLinkDeleteMany(...a),
      updateMany: (...a: unknown[]) => mocks.pageLinkUpdateMany(...a),
      update: (...a: unknown[]) => mocks.pageLinkUpdate(...a),
    },
    slideLink: { findMany: (...a: unknown[]) => mocks.slideLinkFindMany(...a) },
    form: { findFirst: (...a: unknown[]) => mocks.formFindFirst(...a) },
    quiz: { findFirst: (...a: unknown[]) => mocks.quizFindFirst(...a), update: vi.fn() },
  };
  return { default: () => client };
});

vi.mock('@classmoji/utils', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/utils')>()),
  titleToIdentifier: (t: string) => t.toLowerCase().replace(/\s+/g, '-'),
}));

vi.mock('../notification.service.ts', () => ({
  runSafely: async (_label: string, fn: () => Promise<void>) => fn(),
  notifyAssignmentDueDateChanged: vi.fn(),
  notifyGradesReleased: vi.fn(),
}));

const { createInClassroom, updateInClassroom, pinInstructionsPage } = await import(
  '../assignment.service.ts'
);

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.moduleFindFirst.mockResolvedValue({ id: 'mod-1' });
  mocks.repositoryFindFirst.mockResolvedValue({ id: 'repo-1' });
  mocks.repositoryFindUnique.mockResolvedValue({ id: 'repo-1' });
  mocks.pageLinkFindMany.mockResolvedValue([]);
  mocks.slideLinkFindMany.mockResolvedValue([]);
  mocks.formFindFirst.mockResolvedValue({ id: 'form-1' });
  mocks.quizFindFirst.mockResolvedValue({ id: 'quiz-1' });
  mocks.pageLinkCreateMany.mockResolvedValue({ count: 0 });
  mocks.pageLinkDeleteMany.mockResolvedValue({ count: 0 });
  mocks.pageLinkUpdateMany.mockResolvedValue({ count: 0 });
  mocks.pageLinkUpdate.mockResolvedValue({ id: 'link-b', order: -1 });
  mocks.assignmentCreate.mockImplementation(async (args: { data: Record<string, unknown> }) => ({
    id: 'a-new',
    ...args.data,
  }));
  mocks.assignmentUpdate.mockImplementation(async (args: { data: Record<string, unknown> }) => ({
    id: 'a-1',
    title: 'Lab 1',
    type: 'REPO',
    module: { classroom_id: 'class-1' },
    student_deadline: null,
    grades_released: false,
    ...args.data,
  }));
});

const existing = (overrides: Record<string, unknown> = {}) => ({
  id: 'a-1',
  type: 'REPO',
  submission_mode: 'ISSUE',
  student_deadline: null,
  grades_released: false,
  _count: { git_repo_assignments: 0 },
  ...overrides,
});

/** A minimal `Db`-shaped stand-in for the flat `mocks` fns above. */
const fakeTx = {
  pageLink: {
    updateMany: (...a: unknown[]) => mocks.pageLinkUpdateMany(...a),
    findFirst: (...a: unknown[]) => mocks.pageLinkFindFirst(...a),
    update: (...a: unknown[]) => mocks.pageLinkUpdate(...a),
  },
} as never;

describe('pinInstructionsPage (direct)', () => {
  it('resets any previous pin, then pins the chosen link to order -1', async () => {
    mocks.pageLinkFindFirst.mockResolvedValue({ id: 'link-b' });

    await pinInstructionsPage('a-1', 'page-b', fakeTx);

    expect(mocks.pageLinkUpdateMany).toHaveBeenCalledWith({
      where: { assignment_id: 'a-1', order: { lt: 0 } },
      data: { order: 0 },
    });
    expect(mocks.pageLinkFindFirst).toHaveBeenCalledWith({
      where: {
        assignment_id: 'a-1',
        page_id: 'page-b',
        // Only a page of the assignment's own classroom can be its pin.
        page: { classroom: { modules: { some: { assignments: { some: { id: 'a-1' } } } } } },
      },
      select: { id: true },
    });
    expect(mocks.pageLinkUpdate).toHaveBeenCalledWith({
      where: { id: 'link-b' },
      data: { order: -1 },
    });
  });

  it('clears a pin (resets, does not re-pin) when given null', async () => {
    await pinInstructionsPage('a-1', null, fakeTx);

    expect(mocks.pageLinkUpdateMany).toHaveBeenCalledTimes(1);
    expect(mocks.pageLinkFindFirst).not.toHaveBeenCalled();
    expect(mocks.pageLinkUpdate).not.toHaveBeenCalled();
  });

  it('does nothing when the caller never names this field (undefined)', async () => {
    await pinInstructionsPage('a-1', undefined, fakeTx);

    expect(mocks.pageLinkUpdateMany).not.toHaveBeenCalled();
    expect(mocks.pageLinkFindFirst).not.toHaveBeenCalled();
    expect(mocks.pageLinkUpdate).not.toHaveBeenCalled();
  });

  it('rejects a page that is not one of the assignment’s own linked pages', async () => {
    mocks.pageLinkFindFirst.mockResolvedValue(null);

    await expect(pinInstructionsPage('a-1', 'page-x', fakeTx)).rejects.toThrow(
      /must be one of the assignment's linked pages/
    );
    expect(mocks.pageLinkUpdate).not.toHaveBeenCalled();
  });
});

describe('updateInClassroom', () => {
  it('pins the instructions page alongside an unrelated field change', async () => {
    mocks.assignmentFindFirst.mockResolvedValue(existing());
    mocks.pageLinkFindFirst.mockResolvedValue({ id: 'link-b' });

    await updateInClassroom('a-1', 'class-1', {
      title: 'Lab 1 (revised)',
      instructions_page_id: 'page-b',
    });

    expect(mocks.pageLinkUpdate).toHaveBeenCalledWith({
      where: { id: 'link-b' },
      data: { order: -1 },
    });
  });

  it('leaves a previous pin alone on a save that never mentions instructions_page_id', async () => {
    mocks.assignmentFindFirst.mockResolvedValue(existing());

    await updateInClassroom('a-1', 'class-1', { title: 'Lab 1 (again)' });

    expect(mocks.pageLinkUpdateMany).not.toHaveBeenCalled();
    expect(mocks.pageLinkUpdate).not.toHaveBeenCalled();
  });
});

describe('createInClassroom', () => {
  const baseInput = {
    module_id: 'mod-1',
    type: 'REPO' as const,
    repository_id: 'repo-1',
    title: 'Lab 1',
  };

  it('pins the instructions page once its link exists, on create', async () => {
    mocks.pageLinkFindFirst.mockResolvedValue({ id: 'link-new' });

    await createInClassroom('class-1', {
      ...baseInput,
      page_ids: ['page-a', 'page-b'],
      instructions_page_id: 'page-b',
    });

    expect(mocks.pageLinkCreateMany).toHaveBeenCalled();
    expect(mocks.pageLinkUpdate).toHaveBeenCalledWith({
      where: { id: 'link-new' },
      data: { order: -1 },
    });
  });
});
