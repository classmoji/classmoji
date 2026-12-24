/**
 * The hourly release job's system rows (ASSIGNMENT / UPDATE,
 * `event: 'release'`, ids and counts only): a classroom's row is written as
 * soon as its work in a phase is done (its drafts and repositories; then the
 * published assignments it queued runs to open in existing repos), and the
 * run's `finally` writes the row of a classroom an error interrupted.
 *
 * Pinned: each kind of work lands on its own classroom's row, under its own
 * name; a draft counts as released only when this run's write published it;
 * a repository's first release lists its due drafts that were published by
 * the time its creation run finished;
 * a creation run that made nothing is not listed; a classroom's row is
 * written before the next classroom's work starts; a run that released
 * nothing writes none; a failed audit write changes nothing about the run.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findReadyForRelease: vi.fn(),
  findPublishedReleasedSince: vi.fn(),
  findStudentsWithGitLogin: vi.fn(),
  updateWithPrevious: vi.fn(),
  findPublishedAssignments: vi.fn(),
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
      updateWithPrevious: (...a: unknown[]) => mocks.updateWithPrevious(...a),
    },
    classroomMembership: {
      findStudentsWithGitLogin: (...a: unknown[]) => mocks.findStudentsWithGitLogin(...a),
    },
    team: { findByTagId: vi.fn() },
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

vi.mock('@classmoji/database', () => ({
  default: () => ({
    assignment: { findMany: (...a: unknown[]) => mocks.findPublishedAssignments(...a) },
  }),
}));
vi.mock('@classmoji/utils', async importOriginal => ({
  titleToIdentifier: (title: string) => title.toLowerCase().replace(/\s+/g, '-'),
  isRepoSetUp: (await importOriginal<typeof import('@classmoji/utils')>()).isRepoSetUp,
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

const { dailyRepositoryAssignmentsReleaseTask, createGithubRepositoryAssignmentTask } =
  await import('../gitRepoAssignment.ts');
const issueBatch = vi.fn();
(
  createGithubRepositoryAssignmentTask as unknown as { batchTriggerAndWait: unknown }
).batchTriggerAndWait = issueBatch;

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
  issueBatch.mockReset();
  issueBatch.mockResolvedValue({ runs: [] });
  mocks.findReadyForRelease.mockResolvedValue([]);
  mocks.findPublishedReleasedSince.mockResolvedValue([]);
  // An empty roster: the drafts path publishes without any fanout.
  mocks.findStudentsWithGitLogin.mockResolvedValue([]);
  mocks.findGitReposByRepository.mockResolvedValue([]);
  // The draft was unpublished just before this run's write.
  mocks.updateWithPrevious.mockResolvedValue({ previous: { is_published: false }, updated: {} });
  mocks.findPublishedAssignments.mockResolvedValue([]);
  mocks.ensureGitInstallation.mockImplementation(async (gitOrg: unknown) => gitOrg);
  mocks.openAssignmentInExistingRepos.mockResolvedValue({ queued: 3, sessionId: 's' });
  // The full path: repos made and the repository published (no output).
  mocks.createRepositoriesTriggerAndWait.mockResolvedValue({ ok: true, output: undefined });
  mocks.recordSystem.mockResolvedValue({ written: true });
});

describe('release job system rows', () => {
  it('writes each classroom its row, ids and counts only, each kind under its own name', async () => {
    mocks.findReadyForRelease.mockResolvedValue([
      assignmentRow('a1', { classroomId: 'class-x' }),
      assignmentRow('a2', { classroomId: 'class-y', repoPublished: false }),
    ]);
    mocks.findPublishedReleasedSince.mockResolvedValue([
      assignmentRow('p1', { classroomId: 'class-x', published: true }),
    ]);
    mocks.findStudentsWithGitLogin.mockImplementation(async (classroomId: string) =>
      classroomId === 'class-y' ? [{ login: 'student-1' }] : []
    );
    // The first release of Y's repository published its due draft inside the creation run.
    mocks.findPublishedAssignments.mockResolvedValue([{ id: 'a2' }]);

    await runCron();

    const rows = mocks.recordSystem.mock.calls.map(
      ([row]) => row as { classroomId: string; data: Record<string, unknown> }
    );
    // X's drafts, Y's repository, then X's assignments queued to open.
    expect(rows.map(row => row.classroomId)).toEqual(['class-x', 'class-y', 'class-x']);
    expect(rows[0]).toEqual({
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
        issue_runs_queued: 0,
        queued_to_open_assignment_ids: [],
        queued_to_open_count: 0,
        open_runs_queued: 0,
        failures: 0,
      },
    });
    expect(rows[1].data).toMatchObject({
      released_assignment_ids: ['a2'],
      repository_ids: ['repo-a2'],
      repositories_count: 1,
    });
    expect(mocks.findPublishedAssignments).toHaveBeenCalledWith({
      where: { id: { in: ['a2'] }, is_published: true },
      select: { id: true },
    });
    expect(rows[2].data).toMatchObject({
      released_assignment_ids: [],
      queued_to_open_assignment_ids: ['p1'],
      queued_to_open_count: 1,
      open_runs_queued: 3,
    });
  });

  it("a classroom's row is written before the next classroom's work starts", async () => {
    mocks.findReadyForRelease.mockResolvedValue([
      assignmentRow('a1', { classroomId: 'class-x' }),
      assignmentRow('a2', { classroomId: 'class-y' }),
    ]);
    const order: string[] = [];
    mocks.updateWithPrevious.mockImplementation(async (id: string) => {
      order.push(`publish ${id}`);
      return { previous: { is_published: false }, updated: {} };
    });
    mocks.recordSystem.mockImplementation(async (row: { classroomId: string }) => {
      order.push(`row ${row.classroomId}`);
      return { written: true };
    });
    await runCron();
    expect(order).toEqual(['publish a1', 'row class-x', 'publish a2', 'row class-y']);
  });

  it('a draft published by someone else meanwhile is not recorded as released by the run', async () => {
    mocks.findReadyForRelease.mockResolvedValue([assignmentRow('a1', { classroomId: 'class-x' })]);
    mocks.updateWithPrevious.mockResolvedValue({ previous: { is_published: true }, updated: {} });
    await runCron();
    // The same write still ran (same final state).
    expect(mocks.updateWithPrevious).toHaveBeenCalledWith('a1', { is_published: true });
    expect(mocks.recordSystem).not.toHaveBeenCalled();
  });

  it('a creation run that reported nothing created or published is not listed', async () => {
    mocks.findReadyForRelease.mockResolvedValue([
      assignmentRow('a2', { classroomId: 'class-y', repoPublished: false }),
    ]);
    mocks.findStudentsWithGitLogin.mockResolvedValue([{ login: 'student-1' }]);
    mocks.createRepositoriesTriggerAndWait.mockResolvedValue({ ok: true, output: { created: 0 } });
    await runCron();
    expect(mocks.recordSystem).not.toHaveBeenCalled();

    // Deferred: the repository was published (its repos wait): listed.
    mocks.createRepositoriesTriggerAndWait.mockResolvedValue({
      ok: true,
      output: { created: 0, deferred: true },
    });
    await runCron();
    expect(rowFor('class-y')?.data).toMatchObject({
      repository_ids: ['repo-a2'],
      released_assignment_ids: [],
    });
  });

  it('a failed read of what a creation run published never fails the run', async () => {
    mocks.findReadyForRelease.mockResolvedValue([
      assignmentRow('a2', { classroomId: 'class-y', repoPublished: false }),
    ]);
    mocks.findStudentsWithGitLogin.mockResolvedValue([{ login: 'student-1' }]);
    mocks.findPublishedAssignments.mockRejectedValue(new Error('database blip'));
    await expect(runCron()).resolves.toBeUndefined();
    expect(rowFor('class-y')?.data).toMatchObject({
      repository_ids: ['repo-a2'],
      released_assignment_ids: [],
      failures: 0,
    });
  });

  it("each classroom's work runs together, so its row is written before the next one starts", async () => {
    // X, Y, X in the order the drafts come back.
    mocks.findReadyForRelease.mockResolvedValue([
      assignmentRow('a1', { classroomId: 'class-x' }),
      assignmentRow('a2', { classroomId: 'class-y' }),
      assignmentRow('a3', { classroomId: 'class-x' }),
    ]);
    const order: string[] = [];
    mocks.updateWithPrevious.mockImplementation(async (id: string) => {
      order.push(`publish ${id}`);
      return { previous: { is_published: false }, updated: {} };
    });
    mocks.recordSystem.mockImplementation(async (row: { classroomId: string }) => {
      order.push(`row ${row.classroomId}`);
      return { written: true };
    });
    await runCron();
    expect(order).toEqual(['publish a1', 'publish a3', 'row class-x', 'publish a2', 'row class-y']);
    expect(rowFor('class-x')?.data).toMatchObject({ released_assignment_ids: ['a1', 'a3'] });
  });

  it('a run that released nothing writes no row', async () => {
    mocks.findPublishedReleasedSince.mockResolvedValue([assignmentRow('p1', { published: true })]);
    mocks.openAssignmentInExistingRepos.mockResolvedValue({ queued: 0, reason: 'none_missing' });
    await runCron();
    expect(mocks.recordSystem).not.toHaveBeenCalled();
  });

  it('a run that ends failed has written its rows first', async () => {
    mocks.findReadyForRelease.mockResolvedValue([assignmentRow('a1', { classroomId: 'class-x' })]);
    mocks.findPublishedReleasedSince.mockResolvedValue([
      assignmentRow('p1', { classroomId: 'class-x', published: true }),
    ]);
    mocks.openAssignmentInExistingRepos.mockRejectedValue(new Error('Github is down'));

    await expect(runCron()).rejects.toThrow('1 failure(s)');
    expect(mocks.recordSystem).toHaveBeenCalledTimes(1);
    expect(rowFor('class-x')?.data).toMatchObject({ released_assignment_ids: ['a1'] });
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
    expect(mocks.updateWithPrevious).toHaveBeenCalledWith('a1', { is_published: true });
  });
});

describe('release: a repo still being set up', () => {
  const stuckRow = (setupFinishedAt: Date | null) => ({
    id: 'row-stuck',
    name: 'repo-a1-stuck',
    student_id: 'u-stuck',
    team: null,
    setup_finished_at: setupFinishedAt,
  });

  beforeEach(() => {
    mocks.findReadyForRelease.mockResolvedValue([assignmentRow('a1', { classroomId: 'class-x' })]);
    mocks.findStudentsWithGitLogin.mockResolvedValue([{ id: 'u-stuck', login: 'stuck' }]);
  });

  it('creates it again, then opens the assignment once it is set up', async () => {
    mocks.findGitReposByRepository
      .mockResolvedValueOnce([stuckRow(null)])
      .mockResolvedValue([stuckRow(new Date())]);

    await runCron();

    expect(mocks.createRepositoriesTriggerAndWait).toHaveBeenCalledWith(
      expect.objectContaining({ logins: ['stuck'], org: 'class-x-slug' }),
      { concurrencyKey: 'class-x-slug' }
    );
    expect(issueBatch).toHaveBeenCalledTimes(1);
    const [payloads] = issueBatch.mock.calls[0] as [
      Array<{ payload: { studentRepo: { id: string } } }>,
    ];
    expect(payloads.map(p => p.payload.studentRepo.id)).toEqual(['row-stuck']);
  });

  it('opens nothing in it while the setup is still unfinished', async () => {
    mocks.findGitReposByRepository.mockResolvedValue([stuckRow(null)]);

    await expect(runCron()).rejects.toThrow();

    expect(mocks.createRepositoriesTriggerAndWait).toHaveBeenCalledTimes(1);
    expect(issueBatch).not.toHaveBeenCalled();
  });
});
