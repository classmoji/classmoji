import { describe, it, expect, vi, beforeEach } from 'vitest';

const deleteMany = vi.fn();
const updateMany = vi.fn();
const findFirst = vi.fn();
const findUniqueOrThrow = vi.fn();
const tagFindFirst = vi.fn();
const queryRaw = vi.fn();
const assignmentCount = vi.fn();
const gitRepoCount = vi.fn();
const submissionCount = vi.fn();
const gradeCount = vi.fn();
const graderCount = vi.fn();
const regradeCount = vi.fn();
const tokenCount = vi.fn();
const feedbackCount = vi.fn();
const countCalls = () => [
  assignmentCount,
  gitRepoCount,
  submissionCount,
  gradeCount,
  graderCount,
  regradeCount,
  tokenCount,
  feedbackCount,
];

// Writes that read what they replace run in one interactive transaction: the
// client it hands over is this same one, with the row lock.
const client: Record<string, unknown> = {
  repository: { deleteMany, updateMany, findFirst, findUniqueOrThrow },
  tag: { findFirst: tagFindFirst },
  assignment: { count: assignmentCount },
  gitRepo: { count: gitRepoCount },
  gitRepoAssignment: { count: submissionCount },
  assignmentGrade: { count: gradeCount },
  gitRepoAssignmentGrader: { count: graderCount },
  regradeRequest: { count: regradeCount },
  tokenTransaction: { count: tokenCount },
  submissionFeedback: { count: feedbackCount },
  $queryRaw: queryRaw,
};
const transactionOptions = vi.fn();
client.$transaction = (run: (tx: unknown) => unknown, options?: unknown) => {
  transactionOptions(options);
  return run(client);
};
vi.mock('@classmoji/database', () => ({ default: () => client }));

vi.mock('@classmoji/utils', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/utils')>()),
  titleToIdentifier: (s: string) => s.toLowerCase(),
}));

vi.mock('../notification.service.ts', () => ({
  runSafely: vi.fn(),
  getRepositoryNoticeRecipients: vi.fn(async () => []),
  createNotifications: vi.fn(),
}));

const {
  createFromFormData,
  deleteById,
  deleteIfUnprovisioned,
  REPOSITORY_DELETE_TX,
  findDependents,
  setPublished,
  update,
  updateFromForm,
} = await import('../repository.service.ts');

/** Every prisma method the service could reach — asserted untouched by the guard. */
const allPrismaCalls = () => [deleteMany, updateMany, findFirst, findUniqueOrThrow, tagFindFirst];

/** Ids that survive `if (!id)` but widen a scoped `where` to the whole classroom. */
const unusableIds: [string, unknown][] = [
  ['undefined', undefined],
  ['null', null],
  ['a StringFilter object', { not: '' }],
  ['an empty string', ''],
  ['a number', 7],
];

beforeEach(() => {
  vi.clearAllMocks();
  // Reset implementations too, so no test inherits another's resolved values.
  for (const fn of allPrismaCalls()) fn.mockReset();
  for (const fn of [queryRaw, ...countCalls()]) fn.mockReset();
});

describe('deleteById', () => {
  const NONE = { written: 0, missed: 0 };

  it.each(unusableIds)('rejects %s as an id before issuing any query', async (_label, id) => {
    await expect(deleteById(id as string, 'classroom-1', null)).rejects.toThrow(
      'Invalid repository id'
    );
    for (const fn of allPrismaCalls()) expect(fn).not.toHaveBeenCalled();
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it.each(unusableIds)('rejects %s as a classroom id before any query', async (_label, cid) => {
    await expect(deleteById('repo-1', cid as string, null)).rejects.toThrow('Invalid classroom id');
    for (const fn of allPrismaCalls()) expect(fn).not.toHaveBeenCalled();
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('locks the scoped row, counts, then deletes in the classroom, with the long limits', async () => {
    queryRaw.mockResolvedValueOnce([{ title: 'Lab', is_published: true }]).mockResolvedValue([]);
    for (const count of countCalls()) count.mockResolvedValue(0);
    deleteMany.mockResolvedValue({ count: 1 });

    await expect(deleteById('repo-1', 'classroom-1', null)).resolves.toEqual({
      id: 'repo-1',
      audit: NONE,
    });
    // The repository row first, scoped by id AND classroom.
    expect(queryRaw.mock.calls[0].slice(1)).toEqual(['repo-1', 'classroom-1']);
    expect(queryRaw.mock.calls[0][0].join('?')).toMatch(/FOR UPDATE$/);
    // Repository, its git repos, its assignments, then their submissions.
    expect(queryRaw).toHaveBeenCalledTimes(4);
    expect(queryRaw.mock.calls.map(call => call[0].join('?').match(/FROM (\w+)/)?.[1])).toEqual([
      'repositories',
      'git_repos',
      'assignments',
      'git_repo_assignments',
    ]);
    expect(deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'repo-1', classroom_id: 'classroom-1' },
    });
    for (const count of countCalls()) {
      expect(count.mock.invocationCallOrder[0]).toBeLessThan(
        deleteMany.mock.invocationCallOrder[0]
      );
    }
    expect(transactionOptions).toHaveBeenLastCalledWith(REPOSITORY_DELETE_TX);
    expect(REPOSITORY_DELETE_TX).toEqual({
      isolationLevel: 'ReadCommitted',
      maxWait: 10_000,
      timeout: 10 * 60_000,
    });
  });

  it('throws when the id did not belong to the classroom, deleting nothing', async () => {
    queryRaw.mockResolvedValue([]);
    await expect(deleteById('repo-1', 'other-classroom', null)).rejects.toThrow(
      'Repository not found in classroom'
    );
    expect(deleteMany).not.toHaveBeenCalled();
  });
});

describe('setPublished', () => {
  it.each(unusableIds)('rejects %s as an id before any query', async (_label, id) => {
    await expect(setPublished(id as string, true, 'classroom-1')).rejects.toThrow(
      'Invalid repository id'
    );
    // An unusable id in the filtered write could match an arbitrary
    // repository in the classroom.
    for (const fn of allPrismaCalls()) expect(fn).not.toHaveBeenCalled();
  });

  it.each(unusableIds)('rejects %s as a classroom id before any query', async (_label, cid) => {
    await expect(setPublished('repo-1', true, cid as string)).rejects.toThrow(
      'Invalid classroom id'
    );
    for (const fn of allPrismaCalls()) expect(fn).not.toHaveBeenCalled();
  });

  it('reads the flag under the row lock, flips it in the classroom, and says it changed', async () => {
    queryRaw.mockResolvedValue([{ is_published: false }]);
    updateMany.mockResolvedValue({ count: 1 });
    findUniqueOrThrow.mockResolvedValue({
      id: 'repo-1',
      classroom_id: 'classroom-1',
      title: 'HW1',
    });

    await expect(setPublished('repo-1', true, 'classroom-1')).resolves.toMatchObject({
      id: 'repo-1',
      changed: true,
    });
    expect(queryRaw.mock.calls[0].slice(1)).toEqual(['repo-1', 'classroom-1']);
    // The strength the UPDATE takes, so an open insert referencing the row
    // does not hold it up; and the house transaction limits.
    expect(queryRaw.mock.calls[0][0].join('?')).toMatch(/FOR NO KEY UPDATE$/);
    expect(transactionOptions).toHaveBeenLastCalledWith({
      isolationLevel: 'ReadCommitted',
      maxWait: 5_000,
      timeout: 15_000,
    });
    expect(updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'repo-1', classroom_id: 'classroom-1' },
      data: { is_published: true },
    });
    expect(queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      updateMany.mock.invocationCallOrder[0]
    );
  });

  it('a repository already so: the same write, changed false, no notice', async () => {
    const notifications = await import('../notification.service.ts');
    queryRaw.mockResolvedValue([{ is_published: false }]);
    updateMany.mockResolvedValue({ count: 1 });
    findUniqueOrThrow.mockResolvedValue({
      id: 'repo-1',
      classroom_id: 'classroom-1',
      title: 'HW1',
    });

    await expect(setPublished('repo-1', false, 'classroom-1')).resolves.toMatchObject({
      id: 'repo-1',
      changed: false,
    });
    expect(notifications.runSafely).not.toHaveBeenCalled();
  });

  it('throws without reading the row back when the repo was another classroom', async () => {
    queryRaw.mockResolvedValue([]);
    updateMany.mockResolvedValue({ count: 0 });

    await expect(setPublished('repo-1', true, 'other-classroom')).rejects.toThrow(
      'Repository not found in classroom'
    );
    expect(updateMany.mock.calls[0][0].where).toEqual({
      id: 'repo-1',
      classroom_id: 'other-classroom',
    });
    expect(findUniqueOrThrow).not.toHaveBeenCalled();
  });
});

describe('update', () => {
  it.each(unusableIds)('rejects %s as an id before issuing any query', async (_label, id) => {
    await expect(
      update(id as string, { description: 'updated' }, 'classroom-1', null)
    ).rejects.toThrow('Invalid repository id');
    for (const fn of allPrismaCalls()) expect(fn).not.toHaveBeenCalled();
  });

  it.each(unusableIds)('rejects %s as a classroom id before any query', async (_label, cid) => {
    await expect(update('repo-1', { description: 'updated' }, cid as string, null)).rejects.toThrow(
      'Invalid classroom id'
    );
    for (const fn of allPrismaCalls()) expect(fn).not.toHaveBeenCalled();
  });

  it('scopes the write to the authorized classroom and returns the row', async () => {
    updateMany.mockResolvedValue({ count: 1 });
    findFirst.mockResolvedValue({
      id: 'repo-1',
      description: 'updated',
      assignments: [],
      tag: null,
    });

    await expect(
      update('repo-1', { description: 'updated' }, 'classroom-1', null)
    ).resolves.toMatchObject({
      repository: { id: 'repo-1', description: 'updated' },
      audit: { written: 0, missed: 0 },
    });
    expect(updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'repo-1', classroom_id: 'classroom-1' },
      data: { description: 'updated' },
    });
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'repo-1', classroom_id: 'classroom-1' } })
    );
  });

  it('throws when the repository lives in another classroom', async () => {
    updateMany.mockResolvedValue({ count: 0 });

    await expect(
      update('repo-1', { description: 'updated' }, 'other-classroom', null)
    ).rejects.toThrow('Repository not found in classroom');
    // Only the read of what the write would replace, under the row lock.
    expect(findFirst).toHaveBeenCalledTimes(1);
  });
});

describe('findDependents', () => {
  it.each(unusableIds)('rejects %s as an id before issuing any query', async (_label, id) => {
    await expect(findDependents(id as string, 'classroom-1')).rejects.toThrow(
      'Invalid repository id'
    );
    for (const fn of allPrismaCalls()) expect(fn).not.toHaveBeenCalled();
  });

  it.each(unusableIds)('rejects %s as a classroom id before any query', async (_label, cid) => {
    await expect(findDependents('repo-1', cid as string)).rejects.toThrow('Invalid classroom id');
    for (const fn of allPrismaCalls()) expect(fn).not.toHaveBeenCalled();
  });

  it('reads inside the authorized classroom and counts the git repos', async () => {
    findFirst.mockResolvedValue(null);

    await expect(findDependents('repo-1', 'other-classroom')).resolves.toBeNull();
    const query = findFirst.mock.calls[0][0] as {
      where: unknown;
      select: { _count: { select: Record<string, boolean> } };
    };
    expect(query.where).toEqual({ id: 'repo-1', classroom_id: 'other-classroom' });
    expect(query.select._count.select).toMatchObject({ git_repos: true, module_items: true });
  });

  it('counts the links hanging off each assignment', async () => {
    findFirst.mockResolvedValue(null);
    await findDependents('repo-1', 'classroom-1');
    const query = findFirst.mock.calls[0][0] as {
      select: { assignments: { select: { _count: { select: Record<string, boolean> } } } };
    };
    expect(query.select.assignments.select._count.select).toEqual({
      pages: true,
      slides: true,
      calendarEventLinks: true,
    });
  });
});

describe('update — immutable columns', () => {
  it('strips id, classroom_id, slug and title at runtime, whatever the type says', async () => {
    updateMany.mockResolvedValue({ count: 1 });
    findFirst.mockResolvedValue({ id: 'repo-1' });

    const smuggled = {
      description: 'ok',
      id: 'other-id',
      classroom_id: 'other-classroom',
      slug: 'renamed',
      title: 'Renamed',
    } as unknown as Parameters<typeof update>[1];
    await update('repo-1', smuggled, 'classroom-1', null);

    expect(updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'repo-1', classroom_id: 'classroom-1' },
      data: { description: 'ok' },
    });
  });
});

describe('deleteIfUnprovisioned', () => {
  it.each(unusableIds)('rejects %s as an id before issuing any query', async (_label, id) => {
    await expect(deleteIfUnprovisioned(id as string, 'classroom-1', null)).rejects.toThrow(
      'Invalid repository id'
    );
    for (const fn of allPrismaCalls()) expect(fn).not.toHaveBeenCalled();
  });

  it.each(unusableIds)('rejects %s as a classroom id before any query', async (_label, cid) => {
    await expect(deleteIfUnprovisioned('repo-1', cid as string, null)).rejects.toThrow(
      'Invalid classroom id'
    );
    for (const fn of allPrismaCalls()) expect(fn).not.toHaveBeenCalled();
  });

  it('puts "unpublished and nothing provisioned" into the DELETE itself', async () => {
    deleteMany.mockResolvedValue({ count: 1 });
    await expect(deleteIfUnprovisioned('repo-1', 'classroom-1', null)).resolves.toEqual({
      status: 'deleted',
      audit: { written: 0, missed: 0 },
    });
    expect(deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: {
        id: 'repo-1',
        classroom_id: 'classroom-1',
        is_published: false,
        git_repos: { none: {} },
      },
    });
    // The one read is the cascade's count for the audit row, under the lock.
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  const NONE = { written: 0, missed: 0 };
  it.each([
    ['not_found', null, { status: 'not_found', audit: NONE }],
    [
      'published',
      { is_published: true, _count: { git_repos: 0 } },
      { status: 'published', audit: NONE },
    ],
    [
      'provisioned',
      { is_published: false, _count: { git_repos: 3 } },
      { status: 'provisioned', gitRepos: 3, audit: NONE },
    ],
  ])('reports %s when nothing was deleted', async (_label, row, expected) => {
    deleteMany.mockResolvedValue({ count: 0 });
    findFirst.mockResolvedValue(row);
    await expect(deleteIfUnprovisioned('repo-1', 'classroom-1', null)).resolves.toEqual(expected);
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'repo-1', classroom_id: 'classroom-1' } })
    );
  });
});

/** A repository-form body as FormModule submits it, plus columns the form does not own. */
const FORM_BODY = {
  id: 'repo-1',
  title: 'lab-2',
  type: 'GROUP' as const,
  template: 'org/lab-template',
  description: 'Pairs',
  team_formation_mode: 'INSTRUCTOR',
  team_formation_deadline: '2026-10-02T03:59:00.000Z',
  max_team_size: 2,
  project_template_id: null,
  project_template_title: null,
  tag: 'tag-1',
};

/**
 * Keys a body may carry that the form does not own: other columns, relation
 * writes, and an own `__proto__` key (built with JSON.parse, since an object
 * literal would set the prototype instead). None may reach Prisma.
 */
const NON_FORM_COLUMNS: Record<string, unknown> = {
  id: 'other-id',
  classroom_id: 'other-classroom',
  tag_id: 'other-tag',
  slug: 'renamed-slug',
  is_published: true,
  created_at: '2020-01-01T00:00:00.000Z',
  classroom: { connect: { id: 'other-classroom' } },
  tag: { connect: { id: 'other-tag' } },
  assignments: { create: [{ title: 'extra' }] },
  ...JSON.parse('{"__proto__": {"is_published": true}}'),
};

/** The data handed to Prisma carries no own `__proto__` and a plain prototype. */
function expectPlainData(data: object) {
  expect(Object.prototype.hasOwnProperty.call(data, '__proto__')).toBe(false);
  expect(Object.getPrototypeOf(data)).toBe(Object.prototype);
  expect((data as { is_published?: unknown }).is_published).toBeUndefined();
}

describe('updateFromForm', () => {
  it.each(unusableIds)('rejects %s as an id before issuing any query', async (_label, id) => {
    await expect(
      updateFromForm({ ...FORM_BODY, id: id as string }, 'classroom-1', null)
    ).rejects.toThrow('Invalid repository id');
    for (const fn of allPrismaCalls()) expect(fn).not.toHaveBeenCalled();
  });

  it.each(unusableIds)('rejects %s as a classroom id before any query', async (_label, cid) => {
    await expect(updateFromForm(FORM_BODY, cid as string, null)).rejects.toThrow(
      'Invalid classroom id'
    );
    for (const fn of allPrismaCalls()) expect(fn).not.toHaveBeenCalled();
  });

  it('scopes the write to the classroom and writes only the form-owned columns', async () => {
    tagFindFirst.mockResolvedValue({ id: 'tag-1' });
    updateMany.mockResolvedValue({ count: 1 });
    findFirst.mockResolvedValue({ id: 'repo-1', title: 'lab-2' });

    // The form's own id and tag win; every other key in the body is ignored.
    const body = { ...NON_FORM_COLUMNS, ...FORM_BODY };
    expect(Object.prototype.hasOwnProperty.call(body, '__proto__')).toBe(true);
    await expect(updateFromForm(body, 'classroom-1', null)).resolves.toMatchObject({
      repository: { id: 'repo-1' },
    });

    expect(updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'repo-1', classroom_id: 'classroom-1' },
      data: {
        title: 'lab-2',
        type: 'GROUP',
        template: 'org/lab-template',
        description: 'Pairs',
        team_formation_mode: 'INSTRUCTOR',
        team_formation_deadline: new Date('2026-10-02T03:59:00.000Z'),
        max_team_size: 2,
        project_template_id: null,
        project_template_title: null,
        tag_id: 'tag-1',
      },
    });
    expectPlainData((updateMany.mock.calls[0][0] as { data: object }).data);
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'repo-1', classroom_id: 'classroom-1' } })
    );
  });

  it('checks the tag against the same classroom', async () => {
    tagFindFirst.mockResolvedValue({ id: 'tag-1' });
    updateMany.mockResolvedValue({ count: 1 });
    findFirst.mockResolvedValue({ id: 'repo-1' });

    await updateFromForm(FORM_BODY, 'classroom-1', null);
    expect(tagFindFirst).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'tag-1', classroom_id: 'classroom-1' },
      select: { id: true },
    });
  });

  it('refuses a tag of another classroom and writes nothing', async () => {
    tagFindFirst.mockResolvedValue(null);

    await expect(updateFromForm(FORM_BODY, 'classroom-1', null)).rejects.toThrow(
      'Tag not found in classroom'
    );
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('refuses a tag that is not a string the same way, and writes nothing', async () => {
    tagFindFirst.mockResolvedValue({ id: 'tag-1' });

    for (const tag of [42, ['tag-1'], { id: 'tag-1' }, true]) {
      await expect(
        updateFromForm({ ...FORM_BODY, tag } as never, 'classroom-1', null)
      ).rejects.toThrow('Tag not found in classroom');
    }
    expect(tagFindFirst).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('leaves the tag alone for an INDIVIDUAL repository, as the form always has', async () => {
    updateMany.mockResolvedValue({ count: 1 });
    findFirst.mockResolvedValue({ id: 'repo-1' });

    await updateFromForm({ ...FORM_BODY, type: 'INDIVIDUAL' }, 'classroom-1', null);
    expect(tagFindFirst).not.toHaveBeenCalled();
    expect((updateMany.mock.calls[0][0] as { data: object }).data).not.toHaveProperty('tag_id');
  });

  it('throws and reads nothing back after the write when the repository is in another classroom', async () => {
    tagFindFirst.mockResolvedValue({ id: 'tag-1' });
    updateMany.mockResolvedValue({ count: 0 });

    await expect(updateFromForm(FORM_BODY, 'other-classroom', null)).rejects.toThrow(
      'Repository not found in classroom'
    );
    // Only the read of what the write would replace, under the row lock.
    expect(findFirst).toHaveBeenCalledTimes(1);
  });
});

describe('createFromFormData', () => {
  it('keeps only form-owned columns and takes the classroom and tag from the caller', () => {
    const { id: _id, tag: _tag, ...body } = FORM_BODY;
    const data = createFromFormData({ ...body, ...NON_FORM_COLUMNS }, 'classroom-1', 'tag-1');
    expectPlainData(data);
    expect(data).toEqual({
      title: 'lab-2',
      type: 'GROUP',
      template: 'org/lab-template',
      description: 'Pairs',
      team_formation_mode: 'INSTRUCTOR',
      team_formation_deadline: new Date('2026-10-02T03:59:00.000Z'),
      max_team_size: 2,
      project_template_id: null,
      project_template_title: null,
      classroom_id: 'classroom-1',
      tag_id: 'tag-1',
    });
  });

  it('leaves out fields the body does not carry', () => {
    expect(
      createFromFormData({ title: 'lab-3', type: 'INDIVIDUAL', template: 't' }, 'classroom-1', null)
    ).toEqual({
      title: 'lab-3',
      type: 'INDIVIDUAL',
      template: 't',
      classroom_id: 'classroom-1',
      tag_id: null,
    });
  });
});
