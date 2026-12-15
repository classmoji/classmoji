/**
 * The hourly release job in a class whose students have no git login (a
 * class of learners an LMS launch enrolled, thousands of them in a MOOC).
 * They are no row of `findStudentsWithGitLogin`, so the job does no work per
 * learner: one read of the students with a login, no repository creation, no
 * issue run, no provider call, no lookup of repos.
 *
 * Pinned:
 *  - an unpublished INDIVIDUAL repository with no student able to own a repo
 *    is published (as the web's Publish does with no students), its due
 *    drafts are released, and the system row lists both, whatever the number
 *    of learners; the publish names no recipients of its own (the service's
 *    one rule decides who is notified, as for the web and the MCP);
 *  - a repository another write published meanwhile is not listed as this
 *    run's;
 *  - an already published repository's due drafts open with no repo read;
 *  - one Github student among the learners still gets the usual creation run,
 *    which publishes with the same notice rule;
 *  - a team of learners only gets no repository; an empty team still does;
 *  - a GROUP repository whose teams are all learners only is released as an
 *    INDIVIDUAL one nobody can own is: published, its due drafts released
 *    (so no later run selects them again), no repos; parked in a locked or
 *    archived classroom, and while its tag has no teams yet.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findReadyForRelease: vi.fn(),
  findPublishedReleasedSince: vi.fn(),
  findStudentsWithGitLogin: vi.fn(),
  findUsersByRole: vi.fn(),
  updateWithPrevious: vi.fn(),
  setPublished: vi.fn(),
  findGitReposByRepository: vi.fn(),
  ensureGitInstallation: vi.fn(),
  openAssignmentInExistingRepos: vi.fn(),
  createRepositoriesTriggerAndWait: vi.fn(),
  getGitProvider: vi.fn(),
  recordSystem: vi.fn(),
  findTeamsByTagId: vi.fn(),
  findTeamIdsWithoutGitMember: vi.fn(),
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
      // The whole roster, learners included: the job must not read it.
      findUsersByRole: (...a: unknown[]) => mocks.findUsersByRole(...a),
    },
    repository: { setPublished: (...a: unknown[]) => mocks.setPublished(...a) },
    team: {
      findByTagId: (...a: unknown[]) => mocks.findTeamsByTagId(...a),
      findTeamIdsWithoutGitMember: (...a: unknown[]) => mocks.findTeamIdsWithoutGitMember(...a),
    },
    gitRepo: { findByRepository: (...a: unknown[]) => mocks.findGitReposByRepository(...a) },
    gitRepoAssignment: { findFirst: vi.fn() },
  },
  HelperService: {},
  getGitProvider: (...a: unknown[]) => mocks.getGitProvider(...a),
}));

vi.mock('@classmoji/services/audit', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/services/audit')>()),
  recordSystem: (...a: unknown[]) => mocks.recordSystem(...a),
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({ assignment: { findMany: vi.fn(async () => []) } }),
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

const CLASSROOM = {
  id: 'class-mooc',
  slug: 'mooc',
  status: 'ACTIVE',
  is_archived: false,
  git_organization: { id: 'org-mooc', provider: 'GITHUB', login: 'mooc-org' },
};

const draft = (
  id: string,
  {
    repoPublished = false,
    classroom = CLASSROOM,
  }: { repoPublished?: boolean; classroom?: typeof CLASSROOM } = {}
) => ({
  id,
  title: `Assignment ${id}`,
  is_published: false,
  release_at: new Date(),
  repository_id: 'repo-1',
  repository: {
    id: 'repo-1',
    title: 'Labs',
    slug: 'labs',
    type: 'INDIVIDUAL',
    tag_id: null,
    is_published: repoPublished,
    classroom,
  },
});

const releaseRow = () =>
  mocks.recordSystem.mock.calls
    .map(([row]) => row as { classroomId: string; data: Record<string, unknown> })
    .find(row => row.classroomId === CLASSROOM.id)?.data;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findPublishedReleasedSince.mockResolvedValue([]);
  // However many learners the class has, none has a git login.
  mocks.findStudentsWithGitLogin.mockResolvedValue([]);
  mocks.findUsersByRole.mockResolvedValue(
    Array.from({ length: 5000 }, (_, i) => ({ id: `learner-${i}`, login: null }))
  );
  mocks.updateWithPrevious.mockResolvedValue({ previous: { is_published: false }, updated: {} });
  mocks.setPublished.mockResolvedValue({ id: 'repo-1', changed: true });
  mocks.ensureGitInstallation.mockImplementation(async (gitOrg: unknown) => gitOrg);
  mocks.createRepositoriesTriggerAndWait.mockResolvedValue({ ok: true, output: {} });
  mocks.recordSystem.mockResolvedValue(undefined);
  mocks.findTeamsByTagId.mockResolvedValue([]);
  mocks.findTeamIdsWithoutGitMember.mockResolvedValue(new Set());
});

describe('release job, a class of learners with no git login', () => {
  it('publishes the repository and releases its due drafts, with no per-learner work', async () => {
    mocks.findReadyForRelease.mockResolvedValue([draft('a-1'), draft('a-2')]);

    await runCron();

    expect(mocks.findStudentsWithGitLogin).toHaveBeenCalledTimes(1);
    expect(mocks.findStudentsWithGitLogin).toHaveBeenCalledWith(CLASSROOM.id);
    expect(mocks.findUsersByRole).not.toHaveBeenCalled();
    expect(mocks.setPublished.mock.calls).toEqual([['repo-1', true, CLASSROOM.id]]);
    expect(mocks.updateWithPrevious.mock.calls.map(([id]) => id)).toEqual(['a-1', 'a-2']);

    // Nothing reached the provider or looked for a repo.
    expect(mocks.createRepositoriesTriggerAndWait).not.toHaveBeenCalled();
    expect(issueBatch).not.toHaveBeenCalled();
    expect(mocks.findGitReposByRepository).not.toHaveBeenCalled();
    expect(mocks.getGitProvider).not.toHaveBeenCalled();

    expect(releaseRow()).toMatchObject({
      event: 'release',
      released_assignment_ids: ['a-1', 'a-2'],
      repository_ids: ['repo-1'],
      issue_runs_queued: 0,
      failures: 0,
    });
  });

  it('does not list a repository another write published meanwhile', async () => {
    mocks.findReadyForRelease.mockResolvedValue([draft('a-1')]);
    mocks.setPublished.mockResolvedValue({ id: 'repo-1', changed: false });

    await runCron();

    expect(releaseRow()).toMatchObject({ released_assignment_ids: ['a-1'], repository_ids: [] });
  });

  it.each([
    ['locked', { ...CLASSROOM, status: 'LOCKED' }],
    ['archived', { ...CLASSROOM, is_archived: true }],
  ])('leaves the drafts parked in a %s classroom, with no notice', async (_, classroom) => {
    mocks.findReadyForRelease.mockResolvedValue([draft('a-1', { classroom })]);

    await runCron();

    expect(mocks.setPublished).not.toHaveBeenCalled();
    expect(mocks.updateWithPrevious).not.toHaveBeenCalled();
    expect(mocks.createRepositoriesTriggerAndWait).not.toHaveBeenCalled();
  });

  it("opens a published repository's due drafts with no repo read", async () => {
    mocks.findReadyForRelease.mockResolvedValue([draft('a-1', { repoPublished: true })]);

    await runCron();

    expect(mocks.setPublished).not.toHaveBeenCalled();
    expect(mocks.updateWithPrevious).toHaveBeenCalledWith('a-1', { is_published: true });
    expect(mocks.findGitReposByRepository).not.toHaveBeenCalled();
    expect(mocks.findStudentsWithGitLogin).toHaveBeenCalledTimes(1);
    expect(issueBatch).not.toHaveBeenCalled();
  });

  it('still runs the creation for the one Github student among the learners', async () => {
    mocks.findReadyForRelease.mockResolvedValue([draft('a-1')]);
    mocks.findStudentsWithGitLogin.mockResolvedValue([{ id: 'u-gh', login: 'gh-student' }]);

    await runCron();

    expect(mocks.setPublished).not.toHaveBeenCalled();
    expect(mocks.createRepositoriesTriggerAndWait).toHaveBeenCalledWith(
      expect.objectContaining({ logins: ['gh-student'], org: 'mooc' })
    );
    // Its trailing publish notifies by the service's one rule: nothing to pass.
    expect(mocks.createRepositoriesTriggerAndWait.mock.calls[0][0]).not.toHaveProperty('notify');
  });

  it('gives a team of learners only no repository, and an empty team one', async () => {
    const group = (id: string) => {
      const row = draft(id);
      return { ...row, repository: { ...row.repository, type: 'GROUP', tag_id: 'tag-1' } };
    };
    mocks.findReadyForRelease.mockResolvedValue([group('a-1')]);
    mocks.findTeamsByTagId.mockResolvedValue([
      { id: 'team-learners', slug: 'learners' },
      { id: 'team-empty', slug: 'empty' },
      { id: 'team-mixed', slug: 'mixed' },
    ]);
    mocks.findTeamIdsWithoutGitMember.mockResolvedValue(new Set(['team-learners']));

    await runCron();

    expect(mocks.findTeamIdsWithoutGitMember).toHaveBeenCalledWith(CLASSROOM.id);
    expect(mocks.createRepositoriesTriggerAndWait).toHaveBeenCalledWith(
      expect.objectContaining({ logins: ['empty', 'mixed'] })
    );
  });

  const groupDraft = (id: string, classroom = CLASSROOM) => {
    const row = draft(id, { classroom });
    return { ...row, repository: { ...row.repository, type: 'GROUP', tag_id: 'tag-1' } };
  };

  it('releases a group repository whose teams are all learners only, with no repos', async () => {
    mocks.findReadyForRelease.mockResolvedValue([groupDraft('a-1'), groupDraft('a-2')]);
    mocks.findTeamsByTagId.mockResolvedValue([
      { id: 'team-learners', slug: 'learners' },
      { id: 'team-more', slug: 'more' },
    ]);
    mocks.findTeamIdsWithoutGitMember.mockResolvedValue(new Set(['team-learners', 'team-more']));

    await runCron();

    expect(mocks.setPublished.mock.calls).toEqual([['repo-1', true, CLASSROOM.id]]);
    // Released, so no later run selects them again.
    expect(mocks.updateWithPrevious.mock.calls).toEqual([
      ['a-1', { is_published: true }],
      ['a-2', { is_published: true }],
    ]);
    expect(mocks.createRepositoriesTriggerAndWait).not.toHaveBeenCalled();
    expect(issueBatch).not.toHaveBeenCalled();
    expect(mocks.findGitReposByRepository).not.toHaveBeenCalled();
    expect(releaseRow()).toMatchObject({
      released_assignment_ids: ['a-1', 'a-2'],
      repository_ids: ['repo-1'],
      issue_runs_queued: 0,
      failures: 0,
    });
  });

  it.each([
    ['locked', { ...CLASSROOM, status: 'LOCKED' }],
    ['archived', { ...CLASSROOM, is_archived: true }],
  ])('parks a group repository of learner-only teams in a %s classroom', async (_, classroom) => {
    mocks.findReadyForRelease.mockResolvedValue([groupDraft('a-1', classroom)]);
    mocks.findTeamsByTagId.mockResolvedValue([{ id: 'team-learners', slug: 'learners' }]);
    mocks.findTeamIdsWithoutGitMember.mockResolvedValue(new Set(['team-learners']));

    await runCron();

    expect(mocks.setPublished).not.toHaveBeenCalled();
    expect(mocks.updateWithPrevious).not.toHaveBeenCalled();
    expect(mocks.createRepositoriesTriggerAndWait).not.toHaveBeenCalled();
  });

  it('parks a group repository whose tag has no teams yet', async () => {
    mocks.findReadyForRelease.mockResolvedValue([groupDraft('a-1')]);
    mocks.findTeamsByTagId.mockResolvedValue([]);

    await runCron();

    expect(mocks.setPublished).not.toHaveBeenCalled();
    expect(mocks.updateWithPrevious).not.toHaveBeenCalled();
    expect(mocks.createRepositoriesTriggerAndWait).not.toHaveBeenCalled();
  });
});
