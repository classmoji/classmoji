import { describe, it, expect, vi, beforeEach } from 'vitest';

const findUniqueMock = vi.fn();
const findManyMock = vi.fn();
const createMock = vi.fn();
const updateMock = vi.fn();
const countMock = vi.fn();
const updateManyMock = vi.fn();
const findFirstMock = vi.fn();
const executeRawMock = vi.fn();

vi.mock('@classmoji/database', () => {
  const client = {
    gitRepo: {
      findUnique: findUniqueMock,
      findFirst: findFirstMock,
      findMany: findManyMock,
      create: createMock,
      update: updateMock,
      count: countMock,
      updateMany: updateManyMock,
    },
    $executeRaw: executeRawMock,
    // The interactive transaction runs its callback on the same client.
    $transaction: async (fn: (tx: unknown) => unknown) => fn(client),
  };
  return { default: () => client };
});

const {
  claim,
  findOwnRows,
  storedNames,
  countForRepository,
  countInClassroom,
  findForStudent,
  markSetupFinished,
  GitRepoOwnerConflictError,
} = await import('../gitRepo.service.ts');

describe('gitRepo.countForRepository', () => {
  beforeEach(() => countMock.mockReset());

  it("counts one repository's repos in one classroom only", async () => {
    countMock.mockResolvedValue(3);
    await expect(countForRepository('classroom-1', 'repository-1')).resolves.toBe(3);
    expect(countMock).toHaveBeenCalledWith({
      where: { classroom_id: 'classroom-1', repository_id: 'repository-1' },
    });
  });

  it('narrows to the repos with no project board yet', async () => {
    countMock.mockResolvedValue(1);
    await countForRepository('classroom-1', 'repository-1', { withoutProject: true });
    expect(countMock).toHaveBeenCalledWith({
      where: { classroom_id: 'classroom-1', repository_id: 'repository-1', project_id: null },
    });
  });

  it("counts a classroom's repos on one provider", async () => {
    countMock.mockResolvedValue(4);
    await expect(countInClassroom('classroom-1', 'GITLAB')).resolves.toBe(4);
    expect(countMock).toHaveBeenCalledWith({
      where: { classroom_id: 'classroom-1', provider: 'GITLAB' },
    });
    countMock.mockClear();
    await expect(countInClassroom('', 'GITLAB')).resolves.toBe(0);
    expect(countMock).not.toHaveBeenCalled();
  });

  it('is 0 without querying for an id that is not one', async () => {
    await expect(countForRepository('', 'repository-1')).resolves.toBe(0);
    await expect(countForRepository('classroom-1', undefined as unknown as string)).resolves.toBe(
      0
    );
    expect(countMock).not.toHaveBeenCalled();
  });
});

describe('gitRepo.storedNames', () => {
  it("reads each owner's stored name for one repository in one classroom, nothing more", async () => {
    findManyMock.mockResolvedValue([]);
    await storedNames('classroom-1', 'repository-1');
    expect(findManyMock).toHaveBeenCalledWith({
      where: { classroom_id: 'classroom-1', repository_id: 'repository-1' },
      select: { name: true, student_id: true, team_id: true },
    });
  });
});

describe('gitRepo.claim', () => {
  const payload = {
    repositoryId: 'repository-1',
    classroom: { id: 'classroom-1', git_organization: { provider: 'GITHUB' } },
    repoName: 'assignment-alice',
    student: { id: 'student-1' },
    team: null,
    providerId: 'github-repo-id',
  };
  const teamPayload = { ...payload, student: null, team: { id: 'team-1' } };
  const CREATED = { createdNow: true };
  const FOUND = { createdNow: false };

  const row = (overrides: Record<string, unknown> = {}) => ({
    id: 'git-repo-1',
    name: 'assignment-alice',
    provider: 'GITHUB',
    provider_id: 'github-repo-id',
    classroom_id: 'classroom-1',
    repository_id: 'repository-1',
    student_id: 'student-1',
    team_id: null,
    ...overrides,
  });

  beforeEach(() => {
    findUniqueMock.mockReset();
    findFirstMock.mockReset().mockResolvedValue(null);
    createMock.mockReset();
    updateMock.mockReset();
    executeRawMock.mockReset();
  });

  /** The key the owner lock was taken on (the tagged template's one value). */
  const lockKey = () => (executeRawMock.mock.calls[0] as unknown[])[1];

  it('looks the repo up by its stored provider id (Gitlab: instance-scoped)', async () => {
    findUniqueMock.mockResolvedValue(null);
    createMock.mockResolvedValue(row());

    await claim(
      {
        ...payload,
        classroom: { id: 'classroom-1', git_organization: { provider: 'GITLAB' } },
        providerId: 'instance-1:77',
      },
      CREATED
    );

    expect(findUniqueMock).toHaveBeenCalledWith({
      where: { provider_provider_id: { provider: 'GITLAB', provider_id: 'instance-1:77' } },
    });
  });

  it('saves a repo this run just created for this student', async () => {
    findUniqueMock.mockResolvedValue(null);
    createMock.mockResolvedValue(row());

    await expect(claim(payload, CREATED)).resolves.toEqual(row());
    expect(createMock).toHaveBeenCalledWith({
      data: {
        name: 'assignment-alice',
        classroom_id: 'classroom-1',
        repository_id: 'repository-1',
        team_id: null,
        student_id: 'student-1',
        provider: 'GITHUB',
        provider_id: 'github-repo-id',
        // Written null on purpose: the column's default counts a row as set up.
        setup_finished_at: null,
      },
    });
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('decides under a lock on the repository and the student or team', async () => {
    findUniqueMock.mockResolvedValue(null);
    createMock.mockResolvedValue(row());

    await claim(payload, CREATED);
    expect(lockKey()).toBe('git-repo-owner:repository-1:student-1');

    executeRawMock.mockReset();
    await claim(teamPayload, CREATED);
    expect(lockKey()).toBe('git-repo-owner:repository-1:team-1');
  });

  it("looks for the owner's own row of this repository in this classroom", async () => {
    findUniqueMock.mockResolvedValue(null);
    createMock.mockResolvedValue(row());

    await claim(payload, CREATED);
    expect(findFirstMock).toHaveBeenCalledWith({
      where: {
        classroom_id: 'classroom-1',
        repository_id: 'repository-1',
        student_id: 'student-1',
      },
      orderBy: { created_at: 'asc' },
    });

    await claim(teamPayload, CREATED);
    expect(findFirstMock).toHaveBeenLastCalledWith({
      where: { classroom_id: 'classroom-1', repository_id: 'repository-1', team_id: 'team-1' },
      orderBy: { created_at: 'asc' },
    });
  });

  it('gives back the owner’s own row, not a second one, for a repo just created under another name', async () => {
    // Another run for the same student claimed first; nothing to replace.
    const own = row({
      name: 'assignment-cs52-alice',
      provider_id: 'github-own-id',
      setup_finished_at: null,
    });
    findUniqueMock.mockResolvedValue(null);
    findFirstMock.mockResolvedValue(own);

    await expect(claim(payload, CREATED)).resolves.toBe(own);
    expect(createMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('gives back the owner’s own row for a repo found under another name with no row', async () => {
    const own = row({ name: 'assignment-cs52-alice', provider_id: 'github-own-id' });
    findUniqueMock.mockResolvedValue(null);
    findFirstMock.mockResolvedValue(own);

    await expect(claim(payload, FOUND)).resolves.toBe(own);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('refuses a repo found under the row’s own name that is not the row’s repo', async () => {
    findUniqueMock.mockResolvedValue(null);
    findFirstMock.mockResolvedValue(
      row({ provider_id: 'github-gone-id', setup_finished_at: null })
    );

    const error = await claim(payload, { createdNow: false }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitRepoOwnerConflictError);
    expect(createMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  describe('replacing a repo the provider no longer has', () => {
    const replaces = { id: 'git-repo-1', providerId: 'github-gone-id' };
    const unfinished = row({
      name: 'assignment-cs52-alice',
      provider_id: 'github-gone-id',
      setup_finished_at: null,
    });

    it('moves the row onto the new repo, not set up, when it is still that unfinished row', async () => {
      findUniqueMock.mockResolvedValue(null);
      findFirstMock.mockResolvedValue(unfinished);
      updateMock.mockResolvedValue(row());

      await expect(claim(payload, { createdNow: true, replaces })).resolves.toEqual(row());
      expect(updateMock).toHaveBeenCalledWith({
        where: { id: 'git-repo-1' },
        data: { name: 'assignment-alice', provider_id: 'github-repo-id', setup_finished_at: null },
      });
      expect(createMock).not.toHaveBeenCalled();
    });

    it.each([
      ['its set-up has finished', { setup_finished_at: new Date() }],
      ['its repo changed meanwhile', { provider_id: 'github-other-id' }],
      ['it is another row', { id: 'git-repo-2' }],
    ])('keeps the row as it is when %s', async (_case, change) => {
      const own = { ...unfinished, ...change };
      findUniqueMock.mockResolvedValue(null);
      findFirstMock.mockResolvedValue(own);

      await expect(claim(payload, { createdNow: true, replaces })).resolves.toBe(own);
      expect(updateMock).not.toHaveBeenCalled();
    });

    it('moves nothing for a repo this run did not create', async () => {
      findUniqueMock.mockResolvedValue(null);
      findFirstMock.mockResolvedValue(unfinished);

      await expect(claim(payload, { createdNow: false, replaces })).resolves.toBe(unfinished);
      expect(updateMock).not.toHaveBeenCalled();
    });
  });

  it('never moves a set-up row, even onto a repo just created under its own name', async () => {
    const own = row({ provider_id: 'github-gone-id', setup_finished_at: new Date() });
    findUniqueMock.mockResolvedValue(null);
    findFirstMock.mockResolvedValue(own);

    await expect(claim(payload, CREATED)).resolves.toBe(own);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('never adopts a repo that was already there with no row', async () => {
    findUniqueMock.mockResolvedValue(null);

    const error = await claim(payload, FOUND).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitRepoOwnerConflictError);
    expect(error).toMatchObject({ code: 'GIT_REPO_OWNER_CONFLICT', repoName: 'assignment-alice' });
    expect(createMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('gives a retry back the row of the same owner, never a second one', async () => {
    findUniqueMock.mockResolvedValue(row());

    await expect(claim(payload, FOUND)).resolves.toEqual(row());
    expect(createMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('heals a row of the same owner whose name went stale', async () => {
    findUniqueMock.mockResolvedValue(row({ name: 'old-name' }));
    updateMock.mockResolvedValue(row());

    await expect(claim(payload, FOUND)).resolves.toEqual(row());
    expect(updateMock).toHaveBeenCalledWith({
      where: { id: 'git-repo-1' },
      data: { name: 'assignment-alice' },
    });
    expect(createMock).not.toHaveBeenCalled();
  });

  it('gives a team back the row of the same team', async () => {
    findUniqueMock.mockResolvedValue(row({ student_id: null, team_id: 'team-1' }));

    await expect(claim(teamPayload, FOUND)).resolves.toMatchObject({ team_id: 'team-1' });
    expect(createMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it.each([
    ['another student', row({ student_id: 'student-2' }), payload],
    ['another classroom', row({ classroom_id: 'classroom-2' }), payload],
    ['another repository', row({ repository_id: 'repository-2' }), payload],
    ['another team', row({ student_id: null, team_id: 'team-2' }), teamPayload],
    ['a team, asked for a student', row({ student_id: null, team_id: 'team-1' }), payload],
    ['a student, asked for a team', row(), teamPayload],
  ])('refuses a row of %s and changes nothing', async (_label, existing, request) => {
    for (const how of [FOUND, CREATED]) {
      findUniqueMock.mockResolvedValue(existing);
      const error = await claim(request, how).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(GitRepoOwnerConflictError);
      expect(error).toMatchObject({ code: 'GIT_REPO_OWNER_CONFLICT' });
    }
    expect(createMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('decides a row another run saved first by the same rule', async () => {
    const uniqueViolation = Object.assign(new Error('Unique constraint failed'), {
      code: 'P2002',
    });
    createMock.mockRejectedValue(uniqueViolation);

    // Saved for this same student: returned.
    findUniqueMock.mockResolvedValueOnce(null).mockResolvedValueOnce(row());
    await expect(claim(payload, CREATED)).resolves.toEqual(row());

    // Saved for another student: refused, and that row is left as it is.
    findUniqueMock
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(row({ student_id: 'student-2' }));
    await expect(claim(payload, CREATED)).rejects.toBeInstanceOf(GitRepoOwnerConflictError);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('passes on any other write failure', async () => {
    findUniqueMock.mockResolvedValue(null);
    const fkViolation = Object.assign(new Error('Foreign key'), { code: 'P2003' });
    createMock.mockRejectedValue(fkViolation);

    await expect(claim(payload, CREATED)).rejects.toBe(fkViolation);
  });
});

describe('gitRepo.markSetupFinished', () => {
  beforeEach(() => updateManyMock.mockReset());

  it('sets the time only while it is unset', async () => {
    updateManyMock.mockResolvedValue({ count: 1 });

    await expect(markSetupFinished('gitrepo-1')).resolves.toBe(true);
    expect(updateManyMock).toHaveBeenCalledWith({
      where: { id: 'gitrepo-1', setup_finished_at: null },
      data: { setup_finished_at: expect.any(Date) },
    });
  });

  it('leaves a time already set as it is (a retry)', async () => {
    updateManyMock.mockResolvedValue({ count: 0 });

    await expect(markSetupFinished('gitrepo-1')).resolves.toBe(false);
  });
});

describe('gitRepo.findOwnRows', () => {
  const owner = {
    repositoryId: 'repository-1',
    classroom: { id: 'classroom-1', git_organization: { provider: 'GITHUB' } },
  };

  beforeEach(() => findManyMock.mockReset().mockResolvedValue([]));

  it("reads every row of the student's or the team's, of one repository in one classroom, oldest first", async () => {
    await findOwnRows({ ...owner, student: { id: 'student-1' }, team: null });
    expect(findManyMock).toHaveBeenLastCalledWith({
      where: {
        classroom_id: 'classroom-1',
        repository_id: 'repository-1',
        student_id: 'student-1',
      },
      orderBy: { created_at: 'asc' },
    });

    await findOwnRows({ ...owner, student: null, team: { id: 'team-1' } });
    expect(findManyMock).toHaveBeenLastCalledWith({
      where: { classroom_id: 'classroom-1', repository_id: 'repository-1', team_id: 'team-1' },
      orderBy: { created_at: 'asc' },
    });
  });

  it('reads nothing for an owner with neither a student nor a team', async () => {
    await expect(findOwnRows({ ...owner, student: null, team: null })).resolves.toEqual([]);
    expect(findManyMock).not.toHaveBeenCalled();
  });
});

describe('gitRepo.findForStudent', () => {
  beforeEach(() => findManyMock.mockReset());

  it('lists only repos that are set up', async () => {
    findManyMock.mockResolvedValue([]);

    await findForStudent('classroom-1', 'user-1');

    expect(findManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          classroom_id: 'classroom-1',
          setup_finished_at: { not: null },
        }),
      })
    );
  });
});
