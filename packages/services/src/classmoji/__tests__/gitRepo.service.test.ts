import { describe, it, expect, vi, beforeEach } from 'vitest';

const upsertMock = vi.fn();
const countMock = vi.fn();

vi.mock('@classmoji/database', () => ({
  default: () => ({
    gitRepo: {
      upsert: upsertMock,
      count: countMock,
    },
  }),
}));

const { create, countForRepository, countInClassroom } = await import('../gitRepo.service.ts');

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
  beforeEach(() => {
    upsertMock.mockReset();
  });

  it('upserts by provider repo id so retries return the existing repo', async () => {
    upsertMock.mockResolvedValue({ id: 'git-repo-1' });

    await create({
      repositoryId: 'repository-1',
      classroom: { id: 'classroom-1', git_organization: { provider: 'GITHUB' } },
      repoName: 'assignment-alice',
      student: { id: 'student-1' },
      team: null,
      providerId: 'github-repo-id',
    });

    expect(upsertMock).toHaveBeenCalledWith({
      where: {
        provider_provider_id: {
          provider: 'GITHUB',
          provider_id: 'github-repo-id',
        },
      },
      create: {
        name: 'assignment-alice',
        classroom_id: 'classroom-1',
        repository_id: 'repository-1',
        team_id: null,
        student_id: 'student-1',
        provider: 'GITHUB',
        provider_id: 'github-repo-id',
      },
      update: {
        name: 'assignment-alice',
        classroom_id: 'classroom-1',
        repository_id: 'repository-1',
        team_id: null,
        student_id: 'student-1',
      },
    });
  });
});
