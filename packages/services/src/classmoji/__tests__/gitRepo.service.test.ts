import { describe, it, expect, vi, beforeEach } from 'vitest';

const findUniqueMock = vi.fn();
const createMock = vi.fn();
const updateMock = vi.fn();
const countMock = vi.fn();

vi.mock('@classmoji/database', () => ({
  default: () => ({
    gitRepo: {
      findUnique: findUniqueMock,
      create: createMock,
      update: updateMock,
      count: countMock,
    },
  }),
}));

const { create, assertReusable, countForRepository, countInClassroom, GitRepoOwnerConflictError } =
  await import('../gitRepo.service.ts');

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

describe('gitRepo.create', () => {
  const payload = {
    repositoryId: 'repository-1',
    classroom: { id: 'classroom-1', git_organization: { provider: 'GITHUB' } },
    repoName: 'assignment-alice',
    student: { id: 'student-1' },
    team: null,
    providerId: 'github-repo-id',
  };
  const teamPayload = { ...payload, student: null, team: { id: 'team-1' } };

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
    createMock.mockReset();
    updateMock.mockReset();
  });

  it('looks the repo up by its provider id', async () => {
    findUniqueMock.mockResolvedValue(null);
    createMock.mockResolvedValue(row());

    await create(payload);

    expect(findUniqueMock).toHaveBeenCalledWith({
      where: { provider_provider_id: { provider: 'GITHUB', provider_id: 'github-repo-id' } },
    });
  });

  it('adopts a repo with no row: saves it for this student', async () => {
    findUniqueMock.mockResolvedValue(null);
    createMock.mockResolvedValue(row());

    await expect(create(payload)).resolves.toEqual(row());
    expect(createMock).toHaveBeenCalledWith({
      data: {
        name: 'assignment-alice',
        classroom_id: 'classroom-1',
        repository_id: 'repository-1',
        team_id: null,
        student_id: 'student-1',
        provider: 'GITHUB',
        provider_id: 'github-repo-id',
      },
    });
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('heals a row of the same owner: returned as it is, never duplicated', async () => {
    findUniqueMock.mockResolvedValue(row());

    await expect(create(payload)).resolves.toEqual(row());
    expect(createMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('heals a row of the same owner whose name went stale', async () => {
    findUniqueMock.mockResolvedValue(row({ name: 'old-name' }));
    updateMock.mockResolvedValue(row());

    await expect(create(payload)).resolves.toEqual(row());
    expect(updateMock).toHaveBeenCalledWith({
      where: { id: 'git-repo-1' },
      data: { name: 'assignment-alice' },
    });
    expect(createMock).not.toHaveBeenCalled();
  });

  it('heals a team row of the same team', async () => {
    findUniqueMock.mockResolvedValue(row({ student_id: null, team_id: 'team-1' }));

    await expect(create(teamPayload)).resolves.toMatchObject({ team_id: 'team-1' });
    expect(createMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it.each([
    ['another student', row({ student_id: 'student-2' }), payload],
    ['another classroom', row({ classroom_id: 'classroom-2' }), payload],
    ['another repository', row({ repository_id: 'repository-2' }), payload],
    ['another team', row({ student_id: null, team_id: 'team-2' }), teamPayload],
    ['a team, asked for a student', row({ student_id: null, team_id: 'team-1' }), payload],
  ])('refuses a row of %s and changes nothing', async (_label, existing, request) => {
    findUniqueMock.mockResolvedValue(existing);

    const error = await create(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitRepoOwnerConflictError);
    expect(error).toMatchObject({ code: 'GIT_REPO_OWNER_CONFLICT', repoName: 'assignment-alice' });
    expect(createMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('decides a row a concurrent run saved first by the same rule', async () => {
    const uniqueViolation = Object.assign(new Error('Unique constraint failed'), {
      code: 'P2002',
    });
    createMock.mockRejectedValue(uniqueViolation);

    // Saved for this same student: returned.
    findUniqueMock.mockResolvedValueOnce(null).mockResolvedValueOnce(row());
    await expect(create(payload)).resolves.toEqual(row());

    // Saved for another student: refused.
    findUniqueMock
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(row({ student_id: 'student-2' }));
    await expect(create(payload)).rejects.toBeInstanceOf(GitRepoOwnerConflictError);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('passes on any other write failure', async () => {
    findUniqueMock.mockResolvedValue(null);
    const fkViolation = Object.assign(new Error('Foreign key'), { code: 'P2003' });
    createMock.mockRejectedValue(fkViolation);

    await expect(create(payload)).rejects.toBe(fkViolation);
  });
});

describe('gitRepo.assertReusable', () => {
  const payload = {
    repositoryId: 'repository-1',
    classroom: { id: 'classroom-1', git_organization: { provider: 'GITLAB' } },
    repoName: 'lab-1-team-a',
    student: null,
    team: { id: 'team-1' },
    providerId: 'instance-1:77',
  };
  const owned = (overrides: Record<string, unknown> = {}) => ({
    classroom_id: 'classroom-1',
    repository_id: 'repository-1',
    student_id: null,
    team_id: 'team-1',
    ...overrides,
  });

  beforeEach(() => findUniqueMock.mockReset());

  it('allows a repo with no row (adopted), looked up by its stored id', async () => {
    findUniqueMock.mockResolvedValue(null);
    await expect(assertReusable(payload)).resolves.toBeUndefined();
    expect(findUniqueMock).toHaveBeenCalledWith({
      where: { provider_provider_id: { provider: 'GITLAB', provider_id: 'instance-1:77' } },
    });
  });

  it('allows a row of the same owner (healed)', async () => {
    findUniqueMock.mockResolvedValue(owned());
    await expect(assertReusable(payload)).resolves.toBeUndefined();
  });

  it.each([
    ['another team', owned({ team_id: 'team-2' })],
    ['another classroom', owned({ classroom_id: 'classroom-2' })],
    ['another repository', owned({ repository_id: 'repository-2' })],
    ['a student', owned({ team_id: null, student_id: 'student-1' })],
  ])('refuses a row of %s', async (_label, existing) => {
    findUniqueMock.mockResolvedValue(existing);
    await expect(assertReusable(payload)).rejects.toMatchObject({
      code: 'GIT_REPO_OWNER_CONFLICT',
      repoName: 'lab-1-team-a',
    });
  });
});
