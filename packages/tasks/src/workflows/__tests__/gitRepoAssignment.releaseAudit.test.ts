/**
 * The hourly release job's system rows: one per classroom in which a run
 * released something (ASSIGNMENT / UPDATE, `event: 'release'`, ids and counts
 * only), written when the run ends, before a failure fails it.
 *
 * Pinned: drafts it published, repositories whose creation it ran and
 * published assignments it opened in existing repos land on their own
 * classroom's row; a run that released nothing writes none; a run that ends
 * failed still writes its rows first; a failed audit write changes nothing
 * about the run.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findReadyForRelease: vi.fn(),
  findPublishedReleasedSince: vi.fn(),
  findUsersByRole: vi.fn(),
  updateAssignment: vi.fn(),
  findGitReposByRepository: vi.fn(),
  ensureGitInstallation: vi.fn(),
  openAssignmentInExistingRepos: vi.fn(),
  createRepositoriesTriggerAndWait: vi.fn(),
  recordSystem: vi.fn(),
}));

vi.mock('@trigger.dev/sdk', () => ({
  task: (config: unknown) => config,
  schedules: { task: (config: unknown) => config },
  tasks: {},
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    assignment: {
      findReadyForRelease: (...a: unknown[]) => mocks.findReadyForRelease(...a),
      findPublishedReleasedSince: (...a: unknown[]) => mocks.findPublishedReleasedSince(...a),
      update: (...a: unknown[]) => mocks.updateAssignment(...a),
    },
    classroomMembership: { findUsersByRole: (...a: unknown[]) => mocks.findUsersByRole(...a) },
    organizationTag: { findTeamsByTag: vi.fn() },
    gitRepo: { findByRepository: (...a: unknown[]) => mocks.findGitReposByRepository(...a) },
    gitRepoAssignment: { findFirst: vi.fn() },
  },
  HelperService: {},
  getGitProvider: vi.fn(),
}));

vi.mock('@classmoji/services/audit', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/services/audit')>()),
  recordSystem: (...a: unknown[]) => mocks.recordSystem(...a),
}));

vi.mock('@classmoji/database', () => ({ default: () => ({}) }));
vi.mock('@classmoji/utils', () => ({
  titleToIdentifier: (title: string) => title.toLowerCase().replace(/\s+/g, '-'),
}));

vi.mock('../gitRepo.ts', () => ({
  createRepositoriesTask: {
    triggerAndWait: (...a: unknown[]) => mocks.createRepositoriesTriggerAndWait(...a),
  },
}));

vi.mock('../../helpers/gitInstallation.ts', () => {
  class GitAppNotInstalledError extends Error {}
  return {
    GitAppNotInstalledError,
    ensureGitInstallation: (...a: unknown[]) => mocks.ensureGitInstallation(...a),
  };
});

vi.mock('../../helpers/openAssignmentInRepos.ts', () => ({
  openAssignmentInExistingRepos: (...a: unknown[]) => mocks.openAssignmentInExistingRepos(...a),
}));

const { dailyRepositoryAssignmentsReleaseTask } = await import('../gitRepoAssignment.ts');

const runCron = (): Promise<unknown> =>
  (
    dailyRepositoryAssignmentsReleaseTask as unknown as {
      run: (p: unknown, ctx: unknown) => Promise<unknown>;
    }
  ).run({}, { ctx: { run: { tags: [] } } });

const classroom = (id: string) => ({
  id,
  slug: `${id}-slug`,
  git_organization: { id: `org-${id}`, provider: 'GITHUB', login: `${id}-login` },
});

const assignmentRow = (
  id: string,
  { classroomId = 'class-x', repoPublished = true, published = false } = {}
) => ({
  id,
  title: `Assignment ${id}`,
  is_published: published,
  release_at: new Date(),
  repository_id: `repo-${id}`,
  repository: {
    id: `repo-${id}`,
    title: `Repo ${id}`,
    slug: null,
    type: 'INDIVIDUAL',
    tag_id: null,
    is_published: repoPublished,
    classroom: classroom(classroomId),
  },
});

const rowFor = (classroomId: string) =>
  mocks.recordSystem.mock.calls
    .map(([row]) => row as { classroomId: string; data: Record<string, unknown> })
    .find(row => row.classroomId === classroomId);

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.findReadyForRelease.mockResolvedValue([]);
  mocks.findPublishedReleasedSince.mockResolvedValue([]);
  // An empty roster: the drafts path publishes without any fanout.
  mocks.findUsersByRole.mockResolvedValue([]);
  mocks.findGitReposByRepository.mockResolvedValue([]);
  mocks.updateAssignment.mockResolvedValue(undefined);
  mocks.ensureGitInstallation.mockImplementation(async (gitOrg: unknown) => gitOrg);
  mocks.openAssignmentInExistingRepos.mockResolvedValue({ queued: 3, sessionId: 's' });
  mocks.createRepositoriesTriggerAndWait.mockResolvedValue({ ok: true });
  mocks.recordSystem.mockResolvedValue({ written: true });
});

describe('release job system rows', () => {
  it('writes one row per classroom with what it released there, ids and counts only', async () => {
    mocks.findReadyForRelease.mockResolvedValue([
      assignmentRow('a1', { classroomId: 'class-x' }),
      assignmentRow('a2', { classroomId: 'class-y', repoPublished: false }),
    ]);
    mocks.findPublishedReleasedSince.mockResolvedValue([
      assignmentRow('p1', { classroomId: 'class-x', published: true }),
    ]);
    mocks.findUsersByRole.mockImplementation(async (classroomId: string) =>
      classroomId === 'class-y' ? [{ login: 'student-1' }] : []
    );

    await runCron();

    expect(mocks.recordSystem).toHaveBeenCalledTimes(2);
    expect(rowFor('class-x')).toEqual({
      classroomId: 'class-x',
      action: 'UPDATE',
      resourceType: 'ASSIGNMENT',
      resourceId: null,
      source: 'daily_git_repo_assignments_release',
      data: {
        event: 'release',
        released_assignment_ids: ['a1'],
        released_count: 1,
        repository_ids: [],
        repositories_count: 0,
        opened_assignment_ids: ['p1'],
        opened_count: 1,
        queued_runs: 3,
        failures: 0,
      },
    });
    // The unpublished repository's creation ran (and published it): on Y's row.
    expect(rowFor('class-y')?.data).toMatchObject({
      released_assignment_ids: [],
      repository_ids: ['repo-a2'],
      repositories_count: 1,
    });
  });

  it('a run that released nothing writes no row', async () => {
    mocks.findPublishedReleasedSince.mockResolvedValue([
      assignmentRow('p1', { published: true }),
    ]);
    mocks.openAssignmentInExistingRepos.mockResolvedValue({ queued: 0, reason: 'none_missing' });
    await runCron();
    expect(mocks.recordSystem).not.toHaveBeenCalled();
  });

  it('a run that ends failed writes its rows first', async () => {
    mocks.findReadyForRelease.mockResolvedValue([assignmentRow('a1', { classroomId: 'class-x' })]);
    mocks.findPublishedReleasedSince.mockResolvedValue([
      assignmentRow('p1', { classroomId: 'class-x', published: true }),
    ]);
    mocks.openAssignmentInExistingRepos.mockRejectedValue(new Error('Github is down'));

    await expect(runCron()).rejects.toThrow('1 failure(s)');
    expect(rowFor('class-x')?.data).toMatchObject({
      released_assignment_ids: ['a1'],
      opened_assignment_ids: [],
      failures: 1,
    });
  });

  it('an unexpected failure mid-run still writes the rows of what was released', async () => {
    mocks.findReadyForRelease.mockResolvedValue([assignmentRow('a1', { classroomId: 'class-x' })]);
    mocks.findPublishedReleasedSince.mockRejectedValue(new Error('database down'));

    await expect(runCron()).rejects.toThrow('database down');
    expect(rowFor('class-x')?.data).toMatchObject({ released_assignment_ids: ['a1'] });
  });

  it('a failed audit write changes nothing about the run', async () => {
    mocks.findReadyForRelease.mockResolvedValue([assignmentRow('a1', { classroomId: 'class-x' })]);
    mocks.recordSystem.mockResolvedValue({ written: false });
    await expect(runCron()).resolves.toBeUndefined();
    expect(mocks.updateAssignment).toHaveBeenCalledWith('a1', { is_published: true });
  });
});
