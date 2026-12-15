/**
 * Unit tests for `provisionOnly`, the flag that makes join-time provisioning
 * read-only with respect to publish state.
 *
 * The shared `create_git_repos` pipeline has two publish side effects that are
 * correct for an instructor clicking Publish and wrong for a student accepting
 * an org invite:
 *
 *  1. `createRepositoriesTask` ends by calling `repository.setPublished(true)`.
 *     Join runs sit in a concurrency-1 queue, so an instructor who unpublishes
 *     while one is queued would have it silently re-published — and
 *     `setPublished` notifies the ENTIRE roster on a false→true transition.
 *  2. `createRepositoryTask` files issues for every assignment whose
 *     `release_at` has passed and flips each to `is_published: true`. On a join
 *     that lets the first student to arrive accelerate the nightly release cron
 *     and reveal a draft the instructor had not released yet.
 *
 * Neither is reachable from a student action until the join path routes through
 * this pipeline, so both are pinned here: with the flag nothing writes publish
 * state, without it the instructor-driven behaviour is unchanged (the daily
 * release cron depends on both side effects).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findBySlugAndTitle: vi.fn(),
  findRepositoryById: vi.fn(),
  findClassroomBySlug: vi.fn(),
  findStudentsWithGitLogin: vi.fn(),
  findTeamsByClassroomId: vi.fn(),
  findTeamIdsWithoutGitMember: vi.fn(),
  setPublished: vi.fn(),
  assignmentUpdate: vi.fn(),
  getAccessToken: vi.fn(),
  getOrganization: vi.fn(),
  createOrFind: vi.fn(),
  setUp: vi.fn(),
  provisionAutograde: vi.fn(),
  batchTriggerCreateRepo: vi.fn(),
  addAssignment: vi.fn(),
  addCollaborator: vi.fn(),
  gitRepoClaim: vi.fn(),
  storedNames: vi.fn(),
  markSetupFinished: vi.fn(),
  checkTemplate: vi.fn(),
  getRepo: vi.fn(),
  getRepoById: vi.fn(),
  deleteRepo: vi.fn(),
  findOwnRows: vi.fn(),
  findByRepository: vi.fn(),
  OwnerConflict: class GitRepoOwnerConflictError extends Error {},
}));

vi.mock('@trigger.dev/sdk', () => {
  class AbortTaskRunError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'AbortTaskRunError';
    }
  }
  return {
    AbortTaskRunError,
    task: (config: unknown) => config,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    metadata: { set: vi.fn(), flush: vi.fn() },
  };
});

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    repository: {
      findBySlugAndTitle: (...a: unknown[]) => mocks.findBySlugAndTitle(...a),
      findById: (...a: unknown[]) => mocks.findRepositoryById(...a),
      setPublished: (...a: unknown[]) => mocks.setPublished(...a),
      checkTemplate: (...a: unknown[]) => mocks.checkTemplate(...a),
    },
    classroom: { findBySlug: (...a: unknown[]) => mocks.findClassroomBySlug(...a) },
    classroomMembership: {
      findStudentsWithGitLogin: (...a: unknown[]) => mocks.findStudentsWithGitLogin(...a),
    },
    team: {
      findByClassroomId: (...a: unknown[]) => mocks.findTeamsByClassroomId(...a),
      findTeamIdsWithoutGitMember: (...a: unknown[]) => mocks.findTeamIdsWithoutGitMember(...a),
    },
    assignment: { update: (...a: unknown[]) => mocks.assignmentUpdate(...a) },
    gitRepo: {
      claim: (...a: unknown[]) => mocks.gitRepoClaim(...a),
      findOwnRows: (...a: unknown[]) => mocks.findOwnRows(...a),
      findByRepository: (...a: unknown[]) => mocks.findByRepository(...a),
      storedNames: (...a: unknown[]) => mocks.storedNames(...a),
      markSetupFinished: (...a: unknown[]) => mocks.markSetupFinished(...a),
      GitRepoOwnerConflictError: mocks.OwnerConflict,
    },
    // No Gitlab push webhook configured: the hook step only logs.
    gitlabInstance: { webhookUrl: () => null, webhookSecret: () => null },
    // The team's stored id finds its own Github team, on its slug.
    teamAdmin: {
      checkProviderTeam: async (_p: unknown, _org: unknown, team: { slug: string }) => ({
        state: 'own',
        slug: team.slug,
        name: null,
      }),
    },
    // No stored Github id: the add is not cross-checked.
    user: {
      githubAccountId: async () => null,
      findProviderUsernames: async () => new Map([['u-1', 'Student-A-GL']]),
    },
  },
  HelperService: {},
  ensureClassroomTeam: vi.fn(async () => ({ slug: 'assistants' })),
  getGitProvider: () => ({
    getAccessToken: (...a: unknown[]) => mocks.getAccessToken(...a),
    getOrganization: (...a: unknown[]) => mocks.getOrganization(...a),
    addCollaborator: (...a: unknown[]) => mocks.addCollaborator(...a),
    addTeamToRepo: vi.fn(),
    getRepository: (...a: unknown[]) => mocks.getRepo(...a),
    getRepositoryById: (...a: unknown[]) => mocks.getRepoById(...a),
    deleteRepository: (...a: unknown[]) => mocks.deleteRepo(...a),
  }),
}));

vi.mock('@classmoji/utils', async importOriginal => ({
  // The real naming rules: the names each run is handed are what some of
  // these tests pin.
  classSpecificRepoName: (await importOriginal<typeof import('@classmoji/utils')>())
    .classSpecificRepoName,
  repoNameMax: (await importOriginal<typeof import('@classmoji/utils')>()).repoNameMax,
  // The real rule: which assignments a new repo gets is what these tests pin.
  studentReposDue: (
    assignments: { release_at?: Date | string | null; is_published?: boolean | null }[],
    now: Date
  ) =>
    assignments.length === 0 ||
    assignments.some(a =>
      a.release_at == null
        ? a.is_published === true
        : new Date(a.release_at).getTime() <= now.getTime()
    ),
  releasedToRepos: (
    a: { release_at?: Date | string | null; is_published?: boolean | null },
    now: Date
  ) =>
    a.release_at == null
      ? a.is_published === true
      : new Date(a.release_at).getTime() <= now.getTime(),
  // The real one: a Gitlab class's projects are in its `projects` subgroup.
  repoNamespace: (await importOriginal<typeof import('@classmoji/utils')>()).repoNamespace,
  teamsNamespace: () => null,
  scopeGitlabId: (instanceId: string | null, id: string | number) =>
    instanceId ? `${instanceId}:${id}` : String(id),
  parseGitlabId: (await importOriginal<typeof import('@classmoji/utils')>()).parseGitlabId,
  titleToIdentifier: (title: string) => title.toLowerCase().replace(/\s+/g, '-'),
  // The real resolver: the task's template handling is part of what these
  // fixtures exercise, so a stub would pin the stub.
  resolveTemplateRef: (
    template: string | null | undefined,
    orgLogin: string | null | undefined
  ) => {
    const trimmed = (template ?? '').trim().replace(/^\/+|\/+$/g, '');
    if (!trimmed) return null;
    const [first, second] = trimmed.split('/');
    if (second) return { owner: first, repo: second };
    const owner = (orgLogin ?? '').trim();
    return owner ? { owner, repo: first } : null;
  },
}));

vi.mock('../gitRepoAssignment.ts', () => ({
  addAssignmentToRepo: (...a: unknown[]) => mocks.addAssignment(...a),
}));

vi.mock('../../helpers/createRepository.ts', () => ({
  createOrFindRepository: (...a: unknown[]) => mocks.createOrFind(...a),
  setUpRepository: (...a: unknown[]) => mocks.setUp(...a),
}));

vi.mock('../../helpers/updateRepository.ts', () => ({ updateRepository: vi.fn() }));

vi.mock('../autograde.ts', () => ({
  provisionAutogradeWorkflowForRepo: (...a: unknown[]) => mocks.provisionAutograde(...a),
}));

const gitRepo = await import('../gitRepo.ts');
const { metadata } = await import('@trigger.dev/sdk');

// The per-repo run is fanned out through its trigger handle.
(gitRepo.createRepositoryTask as unknown as { batchTriggerAndWait: unknown }).batchTriggerAndWait =
  (...a: unknown[]) => mocks.batchTriggerCreateRepo(...a);

const { createRepositoriesTask, createRepositoryTask } = gitRepo;

const PAST = new Date('2020-01-01T00:00:00Z');

const assignment = (id: string, isPublished: boolean, releaseAt: Date | null = PAST) => ({
  id,
  title: `Assignment ${id}`,
  release_at: releaseAt,
  is_published: isPublished,
});

const repositoryRow = (assignments: ReturnType<typeof assignment>[] = []) => ({
  id: 'repo-1',
  title: 'Lab 1',
  slug: 'lab-1',
  type: 'INDIVIDUAL',
  template: 'dev-org/template',
  project_template_id: null,
  assignments,
});

const classroomRow = {
  id: 'class-1',
  slug: 'cs52-26f',
  git_organization: { login: 'dev-org' },
};

const runCreateRepositories = (provisionOnly?: boolean): Promise<unknown> =>
  (
    createRepositoriesTask as unknown as {
      run: (p: Record<string, unknown>) => Promise<unknown>;
    }
  ).run({
    logins: ['student-a'],
    assignmentTitle: 'Lab 1',
    org: 'cs52-26f',
    sessionId: 'session-1',
    ...(provisionOnly === undefined ? {} : { provisionOnly }),
  });

const runCreateRepository = (
  assignments: ReturnType<typeof assignment>[],
  provisionOnly?: boolean
): Promise<unknown> =>
  (
    createRepositoryTask as unknown as {
      run: (
        p: Record<string, unknown>,
        c: { ctx: { run: { tags: string[] } } }
      ) => Promise<unknown>;
    }
  ).run(
    {
      repoName: 'lab-1-student-a',
      classroom: classroomRow,
      repository: repositoryRow(assignments),
      templateOwner: 'dev-org',
      templateRepo: 'template',
      token: 'tok',
      organizationGithubPlan: 'free',
      student: { id: 'u-1', login: 'student-a' },
      ...(provisionOnly === undefined ? {} : { provisionOnly }),
    },
    { ctx: { run: { tags: [] } } }
  );

/**
 * The row `gitRepo.claim` hands back for the repo it was asked about: that
 * repo's own row (its provider id and name).
 */
const claimedAs =
  (id: string, extra: Record<string, unknown> = {}) =>
  async (p: { providerId: string; repoName: string }) => ({
    id,
    project_id: null,
    provider_id: p.providerId,
    name: p.repoName,
    ...extra,
  });

/** What the run passes `gitRepo.claim` besides the repo, for an owner with no row. */
const claimOptions = (createdNow: boolean) => ({ createdNow, replaces: undefined });

beforeEach(() => {
  for (const m of Object.values(mocks)) if ('mockReset' in m) m.mockReset();
  vi.mocked(metadata.set).mockClear();

  mocks.findBySlugAndTitle.mockResolvedValue(repositoryRow());
  mocks.findRepositoryById.mockResolvedValue(repositoryRow());
  mocks.findClassroomBySlug.mockResolvedValue(classroomRow);
  mocks.findStudentsWithGitLogin.mockResolvedValue([{ id: 'u-1', login: 'student-a' }]);
  mocks.findTeamsByClassroomId.mockResolvedValue([]);
  mocks.findTeamIdsWithoutGitMember.mockResolvedValue(new Set());
  mocks.setPublished.mockResolvedValue(undefined);
  mocks.assignmentUpdate.mockResolvedValue(undefined);
  mocks.getAccessToken.mockResolvedValue('tok');
  mocks.getOrganization.mockResolvedValue({ plan: { name: 'free' } });
  mocks.createOrFind.mockResolvedValue({ id: 'gh-repo-1', existed: false });
  mocks.setUp.mockResolvedValue(undefined);
  mocks.provisionAutograde.mockResolvedValue(undefined);
  mocks.batchTriggerCreateRepo.mockResolvedValue(undefined);
  mocks.addAssignment.mockResolvedValue(undefined);
  mocks.addCollaborator.mockResolvedValue(undefined);
  mocks.gitRepoClaim.mockImplementation(claimedAs('gitrepo-1'));
  mocks.storedNames.mockResolvedValue([]);
  mocks.markSetupFinished.mockResolvedValue(true);
  mocks.checkTemplate.mockResolvedValue({ ok: true });
  mocks.deleteRepo.mockResolvedValue(undefined);
  // No row for the student yet, unless a test gives them one.
  mocks.findOwnRows.mockResolvedValue([]);
  mocks.getRepoById.mockResolvedValue(null);
  // The repo under a name is the one the run made (`createOrFind`'s default).
  mocks.getRepo.mockResolvedValue({ id: 'gh-repo-1' });
});

describe('create_git_repos — repository publish side effect', () => {
  it('does NOT publish the repository when provisionOnly is set', async () => {
    await runCreateRepositories(true);

    expect(mocks.batchTriggerCreateRepo).toHaveBeenCalledTimes(1);
    expect(mocks.setPublished).not.toHaveBeenCalled();
  });

  it('publishes the repository on an instructor-driven run (no regression)', async () => {
    await runCreateRepositories();

    expect(mocks.setPublished).toHaveBeenCalledWith('repo-1', true, 'class-1', {
      notify: 'students',
    });
  });

  it("passes the release job's notice rule to the publish", async () => {
    await (
      createRepositoriesTask as unknown as {
        run: (p: Record<string, unknown>) => Promise<unknown>;
      }
    ).run({
      logins: ['student-a'],
      assignmentTitle: 'Lab 1',
      org: 'cs52-26f',
      sessionId: 'session-1',
      notify: 'students_with_git_login',
    });

    expect(mocks.setPublished).toHaveBeenCalledWith('repo-1', true, 'class-1', {
      notify: 'students_with_git_login',
    });
  });

  it('forwards provisionOnly to each per-repo payload', async () => {
    await runCreateRepositories(true);

    const [reposData] = mocks.batchTriggerCreateRepo.mock.calls[0] as [
      Array<{ payload: { provisionOnly?: boolean } }>,
    ];
    expect(reposData).toHaveLength(1);
    expect(reposData[0].payload.provisionOnly).toBe(true);
  });
});

/**
 * The name each run is handed is decided once, here: the stored name of a
 * student or team that already has a repo in this classroom, else the usual
 * name with the class-specific one to fall back on.
 */
describe('create_git_repos — the name each run is handed', () => {
  const handedPayloads = () =>
    (
      mocks.batchTriggerCreateRepo.mock.calls[0] as [
        Array<{ payload: { repoName: string; fallbackRepoName?: string } }>,
      ]
    )[0].map(({ payload }) => payload);

  it('the usual name, with the class-specific one to fall back on', async () => {
    await runCreateRepositories();

    // This classroom's rows of this repository only.
    expect(mocks.storedNames).toHaveBeenCalledWith('class-1', 'repo-1');
    expect(handedPayloads()).toEqual([
      expect.objectContaining({
        repoName: 'lab-1-student-a',
        fallbackRepoName: 'lab-1-cs52-26f-student-a',
      }),
    ]);
  });

  it('the stored name of a student who already has a repo here, with no fallback', async () => {
    mocks.storedNames.mockResolvedValue([
      { name: 'lab-1-cs52-26f-student-a', student_id: 'u-1', team_id: null },
      { name: 'lab-1-student-b', student_id: 'u-2', team_id: null },
    ]);

    await runCreateRepositories();

    const [handed] = handedPayloads();
    expect(handed.repoName).toBe('lab-1-cs52-26f-student-a');
    expect(handed).not.toHaveProperty('fallbackRepoName');
  });

  it('the same pattern for a team repo', async () => {
    mocks.findBySlugAndTitle.mockResolvedValue({ ...repositoryRow(), type: 'GROUP' });
    mocks.findTeamsByClassroomId.mockResolvedValue([{ id: 'team-1', slug: 'team-a' }]);

    await (
      createRepositoriesTask as unknown as {
        run: (p: Record<string, unknown>) => Promise<unknown>;
      }
    ).run({ logins: ['team-a'], assignmentTitle: 'Lab 1', org: 'cs52-26f', sessionId: 's' });

    expect(handedPayloads()).toEqual([
      expect.objectContaining({
        repoName: 'lab-1-team-a',
        fallbackRepoName: 'lab-1-cs52-26f-team-a',
      }),
    ]);
  });

  it('passes over a team of learners only, and makes an empty team its repo', async () => {
    mocks.findBySlugAndTitle.mockResolvedValue({ ...repositoryRow(), type: 'GROUP' });
    mocks.findTeamsByClassroomId.mockResolvedValue([
      { id: 'team-1', slug: 'learners' },
      { id: 'team-2', slug: 'empty' },
    ]);
    mocks.findTeamIdsWithoutGitMember.mockResolvedValue(new Set(['team-1']));

    await (
      createRepositoriesTask as unknown as {
        run: (p: Record<string, unknown>) => Promise<unknown>;
      }
    ).run({
      logins: ['learners', 'empty'],
      assignmentTitle: 'Lab 1',
      org: 'cs52-26f',
      sessionId: 's',
    });

    expect(mocks.findTeamIdsWithoutGitMember).toHaveBeenCalledWith('class-1');
    expect(handedPayloads().map(p => p.repoName)).toEqual(['lab-1-empty']);
  });

  it('the Gitlab username form, lowercased', async () => {
    mocks.findClassroomBySlug.mockResolvedValue({
      ...classroomRow,
      git_namespace: 'cs52/26f',
      git_organization: { login: 'cs52', provider: 'GITLAB', gitlab_instance_id: null },
    });
    // On Gitlab a student's login is their username on the classroom's server.
    mocks.findStudentsWithGitLogin.mockResolvedValue([{ id: 'u-1', login: 'Student-A-GL' }]);

    await (
      createRepositoriesTask as unknown as { run: (p: Record<string, unknown>) => Promise<unknown> }
    ).run({
      logins: ['Student-A-GL'],
      assignmentTitle: 'Lab 1',
      org: 'cs52-26f',
      sessionId: 'session-1',
    });

    expect(handedPayloads()).toEqual([
      expect.objectContaining({
        repoName: 'lab-1-student-a-gl',
        fallbackRepoName: 'lab-1-cs52-26f-student-a-gl',
      }),
    ]);
  });
});

describe('create_git_repos: repos wait for the first released assignment', () => {
  const FUTURE = new Date('2999-01-01T00:00:00Z');

  it('creates nothing while every assignment is scheduled, and still publishes the repository', async () => {
    mocks.findBySlugAndTitle.mockResolvedValue(repositoryRow([assignment('a-1', true, FUTURE)]));

    const result = await runCreateRepositories();

    expect(result).toEqual({ created: 0, deferred: true });
    expect(mocks.batchTriggerCreateRepo).not.toHaveBeenCalled();
    // Nothing on Github is touched for a deferred run.
    expect(mocks.getOrganization).not.toHaveBeenCalled();
    expect(mocks.setPublished).toHaveBeenCalledWith('repo-1', true, 'class-1', {
      notify: 'students',
    });
  });

  it('creates nothing for undated drafts', async () => {
    mocks.findBySlugAndTitle.mockResolvedValue(repositoryRow([assignment('a-1', false, null)]));

    expect(await runCreateRepositories()).toEqual({ created: 0, deferred: true });
    expect(mocks.batchTriggerCreateRepo).not.toHaveBeenCalled();
  });

  it('a joining student gets no repo and publishes nothing while it waits', async () => {
    mocks.findBySlugAndTitle.mockResolvedValue(repositoryRow([assignment('a-1', true, FUTURE)]));

    expect(await runCreateRepositories(true)).toEqual({ created: 0, deferred: true });
    expect(mocks.batchTriggerCreateRepo).not.toHaveBeenCalled();
    expect(mocks.setPublished).not.toHaveBeenCalled();
  });

  it('a joining student does not open a draft whose date has passed: the release job does', async () => {
    mocks.findBySlugAndTitle.mockResolvedValue(repositoryRow([assignment('a-1', false, PAST)]));

    expect(await runCreateRepositories(true)).toEqual({ created: 0, deferred: true });
    // The same repository on an instructor-driven run is due.
    await runCreateRepositories();
    expect(mocks.batchTriggerCreateRepo).toHaveBeenCalledTimes(1);
  });

  it('creates the repos once one assignment is released, others still scheduled', async () => {
    mocks.findBySlugAndTitle.mockResolvedValue(
      repositoryRow([assignment('a-1', true, PAST), assignment('a-2', true, FUTURE)])
    );

    await runCreateRepositories();

    expect(mocks.batchTriggerCreateRepo).toHaveBeenCalledTimes(1);
  });

  it('creates the repos of a repository with no assignments at publish', async () => {
    mocks.findBySlugAndTitle.mockResolvedValue(repositoryRow([]));

    await runCreateRepositories();

    expect(mocks.batchTriggerCreateRepo).toHaveBeenCalledTimes(1);
  });
});

describe('gh-create_git_repo — assignment release side effect', () => {
  it('files issues only for ALREADY published assignments when provisionOnly is set', async () => {
    await runCreateRepository([assignment('a-1', true), assignment('a-2', false)], true);

    const ids = mocks.addAssignment.mock.calls.map(
      ([p]) => (p as { assignment: { id: string } }).assignment.id
    );
    expect(ids).toEqual(['a-1']);
  });

  it('never flips assignment publish state when provisionOnly is set', async () => {
    await runCreateRepository([assignment('a-1', true), assignment('a-2', false)], true);

    expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
  });

  it('files no issues at all when every released assignment is still a draft', async () => {
    await runCreateRepository([assignment('a-2', false)], true);

    expect(mocks.addAssignment).not.toHaveBeenCalled();
    expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
  });

  it('releases drafts whose release_at has passed on an instructor run (no regression)', async () => {
    await runCreateRepository([assignment('a-1', true), assignment('a-2', false)]);

    const ids = mocks.addAssignment.mock.calls.map(
      ([p]) => (p as { assignment: { id: string } }).assignment.id
    );
    expect(ids).toEqual(['a-1', 'a-2']);
    expect(mocks.assignmentUpdate).toHaveBeenCalledWith('a-1', { is_published: true });
    expect(mocks.assignmentUpdate).toHaveBeenCalledWith('a-2', { is_published: true });
  });

  it('still excludes unreleased assignments regardless of the flag', async () => {
    const future = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    await runCreateRepository([assignment('a-1', true, future)], true);

    expect(mocks.addAssignment).not.toHaveBeenCalled();
  });

  it('keeps an undated draft off the repo', async () => {
    await runCreateRepository([assignment('a-1', false, null)], false);

    expect(mocks.addAssignment).not.toHaveBeenCalled();
    expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
  });

  it('adds a published assignment with no release_at (team formed after publish)', async () => {
    await runCreateRepository([assignment('a-1', true, null)], false);

    expect(mocks.addAssignment).toHaveBeenCalledTimes(1);
  });

  it('adds a published undated assignment for a joiner too', async () => {
    await runCreateRepository([assignment('a-1', true, null)], true);

    expect(mocks.addAssignment).toHaveBeenCalledTimes(1);
  });
});

describe('gh-create_git_repo — step failures are not swallowed', () => {
  it('fails the run when adding collaborators failed', async () => {
    mocks.addCollaborator.mockRejectedValueOnce(new Error('no access'));
    await expect(runCreateRepository([assignment('a-1', true)], true)).rejects.toThrow('no access');
  });

  it('fails the run when creating an assignment row failed', async () => {
    mocks.addAssignment.mockRejectedValueOnce(new Error('row write failed'));
    await expect(runCreateRepository([assignment('a-1', true)], true)).rejects.toThrow(
      'row write failed'
    );
  });

  it('still attempts every assignment before failing on the first error', async () => {
    mocks.addAssignment.mockRejectedValueOnce(new Error('row write failed'));
    await expect(
      runCreateRepository([assignment('a-1', true), assignment('a-2', true)], true)
    ).rejects.toThrow('row write failed');
    expect(mocks.addAssignment).toHaveBeenCalledTimes(2);
  });
});

/**
 * An instructor can delete the repository while its per-student runs are still
 * queued. The run then has nothing to save its repo against (prod, Oct 2026: a
 * foreign-key violation on git_repos_repository_id_fkey after the Github repo
 * was already made), so it stops with what happened instead.
 */
describe('gh-create_git_repo — repository deleted meanwhile', () => {
  it('stops before creating anything when the repository row is gone', async () => {
    mocks.findRepositoryById.mockResolvedValueOnce(null);
    await expect(runCreateRepository([assignment('a-1', true)], true)).rejects.toMatchObject({
      name: 'AbortTaskRunError',
      message: expect.stringContaining('was deleted in Classmoji'),
    });
    expect(mocks.createOrFind).not.toHaveBeenCalled();
    expect(mocks.addCollaborator).not.toHaveBeenCalled();
    expect(mocks.gitRepoClaim).not.toHaveBeenCalled();
  });

  it('stops at the claim, before any set-up, when the row goes during the run', async () => {
    mocks.gitRepoClaim.mockRejectedValueOnce(
      Object.assign(new Error('Foreign key constraint violated'), { code: 'P2003' })
    );
    await expect(runCreateRepository([assignment('a-1', true)], true)).rejects.toMatchObject({
      name: 'AbortTaskRunError',
      message: expect.stringContaining('lab-1-student-a'),
    });
    expect(metadata.set).toHaveBeenCalledWith('reason', 'repository_deleted');
    expect(mocks.setUp).not.toHaveBeenCalled();
    expect(mocks.addCollaborator).not.toHaveBeenCalled();
    expect(mocks.addAssignment).not.toHaveBeenCalled();
  });

  // Prod, Nov 2026: the assignment was deleted while the run was queued; its
  // submission row was skipped, then marking it published failed with P2025.
  it('finishes when an assignment is deleted before it is marked published', async () => {
    mocks.assignmentUpdate.mockRejectedValueOnce(
      Object.assign(new Error('No record was found for an update.'), { code: 'P2025' })
    );
    await expect(
      runCreateRepository([assignment('a-1', true), assignment('a-2', true)])
    ).resolves.not.toThrow();
    expect(mocks.assignmentUpdate).toHaveBeenCalledWith('a-2', { is_published: true });
  });

  it('still fails when marking an assignment published fails otherwise', async () => {
    mocks.assignmentUpdate.mockRejectedValueOnce(new Error('connection reset'));
    await expect(runCreateRepository([assignment('a-1', true)])).rejects.toThrow(
      'connection reset'
    );
  });

  it('still throws any other database error as it was', async () => {
    mocks.gitRepoClaim.mockRejectedValueOnce(new Error('unique constraint'));
    await expect(runCreateRepository([assignment('a-1', true)], true)).rejects.toThrow(
      'unique constraint'
    );
  });
});

/**
 * The run claims the repo's row for its student or team right after the
 * repo is created (or found), and sets up only a repo it claimed: a repo of
 * that name that was already there is set up only when its row is already
 * this owner's (`gitRepo.claim`, whose rule the service tests pin). Otherwise
 * the class-specific name is tried, and when no name is free the run stops
 * with nothing set up, shared or written.
 */
describe('gh-create_git_repo — claiming the repo before set-up', () => {
  const FALLBACK = 'lab-1-cs52-26f-student-a';
  const notTheirs = () =>
    new mocks.OwnerConflict('lab-1-student-a is not this student’s or team’s repo');

  const runWith = (overrides: Record<string, unknown> = {}) =>
    (
      createRepositoryTask as unknown as {
        run: (p: Record<string, unknown>, c: unknown) => Promise<unknown>;
      }
    ).run(
      {
        repoName: 'lab-1-student-a',
        fallbackRepoName: FALLBACK,
        classroom: classroomRow,
        repository: repositoryRow([assignment('a-1', true)]),
        templateOwner: 'dev-org',
        templateRepo: 'template',
        organizationGithubPlan: 'free',
        student: { id: 'u-1', login: 'student-a' },
        ...overrides,
      },
      { ctx: { run: { tags: [] } } }
    );

  /** Every name a set-up step, an invitation, autograding or an issue reached. */
  const namesTouched = () => [
    ...mocks.setUp.mock.calls.map(([p]) => (p as { repoName: string }).repoName),
    ...mocks.addCollaborator.mock.calls.map(([, repo]) => repo as string),
    ...mocks.provisionAutograde.mock.calls.map(([p]) => (p as { repoName: string }).repoName),
    ...mocks.addAssignment.mock.calls.map(([p]) => (p as { repoName: string }).repoName),
  ];

  /** The student's row for this repository, not set up unless a test says so. */
  const ownRow = (row: Record<string, unknown> = {}) => ({
    id: 'gitrepo-1',
    project_id: null,
    provider_id: 'gh-own-1',
    name: 'lab-1-student-a',
    setup_finished_at: null,
    ...row,
  });

  /** The provider's answer for a repo found in the class's organization. */
  const foundAt = (name: string) => ({ name, namespace: 'dev-org', pendingDeletion: false });

  const expectNothingSetUp = () => {
    expect(mocks.setUp).not.toHaveBeenCalled();
    expect(mocks.provisionAutograde).not.toHaveBeenCalled();
    expect(mocks.addCollaborator).not.toHaveBeenCalled();
    expect(mocks.addAssignment).not.toHaveBeenCalled();
    expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
  };

  it('claims a repo it just created before anything is pushed to it or shared', async () => {
    const order: string[] = [];
    mocks.gitRepoClaim.mockImplementation(async () => {
      order.push('claim');
      return claimedAs('gitrepo-1')({ providerId: 'gh-repo-1', repoName: 'lab-1-student-a' });
    });
    mocks.setUp.mockImplementation(async () => void order.push('set up'));
    mocks.provisionAutograde.mockImplementation(async () => void order.push('autograde'));
    mocks.addCollaborator.mockImplementation(async () => void order.push('invite'));
    mocks.markSetupFinished.mockImplementation(async () => {
      order.push('ready');
      return true;
    });
    mocks.addAssignment.mockImplementation(async () => void order.push('issue'));

    await runWith();

    // Ready once everything the student needs is done, before any assignment
    // is opened in it.
    expect(order).toEqual(['claim', 'set up', 'autograde', 'invite', 'ready', 'issue']);
    expect(mocks.markSetupFinished).toHaveBeenCalledWith('gitrepo-1');
    expect(mocks.gitRepoClaim).toHaveBeenCalledWith(
      {
        repositoryId: 'repo-1',
        classroom: classroomRow,
        repoName: 'lab-1-student-a',
        student: { id: 'u-1', login: 'student-a' },
        team: null,
        providerId: 'gh-repo-1',
      },
      claimOptions(true)
    );
    // The issue is opened against the claimed row.
    expect(mocks.addAssignment).toHaveBeenCalledWith(
      expect.objectContaining({ studentRepo: expect.objectContaining({ id: 'gitrepo-1' }) }),
      expect.anything()
    );
  });

  it('heals a retry: the student’s own repo, found by its id, is set up again', async () => {
    mocks.findOwnRows.mockResolvedValueOnce([ownRow({ provider_id: 'gh-mine-3' })]);
    mocks.getRepoById.mockResolvedValueOnce(foundAt('lab-1-student-a'));

    await runWith();

    expect(mocks.getRepoById).toHaveBeenCalledWith('gh-mine-3');
    expect(mocks.createOrFind).not.toHaveBeenCalled();
    expect(mocks.gitRepoClaim).toHaveBeenCalledWith(
      expect.objectContaining({ repoName: 'lab-1-student-a', providerId: 'gh-mine-3' }),
      { createdNow: false }
    );
    expect(new Set(namesTouched())).toEqual(new Set(['lab-1-student-a']));
    expect(mocks.addAssignment).toHaveBeenCalledTimes(1);
    expect(mocks.markSetupFinished).toHaveBeenCalledWith('gitrepo-1');
  });

  it('a stop after the claim leaves the repo not ready; the retry Sync queues finishes it', async () => {
    // The first run claims the row, then the invitation fails.
    mocks.addCollaborator.mockRejectedValueOnce(new Error('no access'));
    await expect(runWith()).rejects.toThrow('no access');
    expect(mocks.gitRepoClaim).toHaveBeenCalledTimes(1);
    expect(mocks.markSetupFinished).not.toHaveBeenCalled();
    expect(mocks.addAssignment).not.toHaveBeenCalled();

    // Sync sees the row not set up and runs the create again: the repo is
    // there, its row is this student's, so it is set up again and marked.
    mocks.findOwnRows.mockResolvedValueOnce([ownRow({ provider_id: 'gh-repo-1' })]);
    mocks.getRepoById.mockResolvedValueOnce(foundAt('lab-1-student-a'));
    await runWith();

    expect(mocks.createOrFind).toHaveBeenCalledTimes(1);
    expect(mocks.gitRepoClaim).toHaveBeenLastCalledWith(
      expect.objectContaining({ repoName: 'lab-1-student-a', providerId: 'gh-repo-1' }),
      { createdNow: false }
    );
    expect(mocks.setUp).toHaveBeenCalledTimes(2);
    expect(mocks.provisionAutograde).toHaveBeenCalledTimes(2);
    expect(mocks.markSetupFinished).toHaveBeenCalledTimes(1);
    expect(mocks.markSetupFinished).toHaveBeenCalledWith('gitrepo-1');
    expect(mocks.addAssignment).toHaveBeenCalledTimes(1);
  });

  it('a stop during set-up leaves the repo not ready, with nothing opened in it', async () => {
    mocks.setUp.mockRejectedValueOnce(new Error('push failed'));

    await expect(runWith()).rejects.toThrow('push failed');

    expect(mocks.markSetupFinished).not.toHaveBeenCalled();
    expect(mocks.addAssignment).not.toHaveBeenCalled();
  });

  it('finishes a repo an older worker made (row there, no mark): set up again, then marked', async () => {
    // Mid-deploy, the previous worker wrote the row after its own setup but
    // knew no mark. Sync or the release runs the create for it; the claim
    // hands back the row, and the setup steps run again over a finished repo.
    mocks.findOwnRows.mockResolvedValueOnce([
      ownRow({ id: 'gitrepo-old', provider_id: 'gh-old-1', setup_finished_at: new Date() }),
    ]);
    mocks.getRepoById.mockResolvedValueOnce(foundAt('lab-1-student-a'));
    mocks.gitRepoClaim.mockImplementationOnce(claimedAs('gitrepo-old'));

    await runWith();

    expect(mocks.setUp).toHaveBeenCalledTimes(1);
    expect(mocks.addCollaborator).toHaveBeenCalled();
    expect(mocks.markSetupFinished).toHaveBeenCalledWith('gitrepo-old');
  });

  it("does not adopt a repo that was already there and isn't theirs: the class-specific name is used", async () => {
    // Another owner's row, or none at all: the claim refuses both.
    mocks.createOrFind
      .mockResolvedValueOnce({ id: 'gh-old-9', existed: true })
      .mockResolvedValueOnce({ id: 'gh-new-1', existed: false });
    mocks.gitRepoClaim
      .mockRejectedValueOnce(notTheirs())
      .mockImplementationOnce(claimedAs('gitrepo-2'));

    await runWith();

    expect(mocks.gitRepoClaim).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ repoName: 'lab-1-student-a', providerId: 'gh-old-9' }),
      claimOptions(false)
    );
    expect(mocks.gitRepoClaim).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ repoName: FALLBACK, providerId: 'gh-new-1' }),
      claimOptions(true)
    );
    // Nothing reached the repo under the refused name.
    expect(new Set(namesTouched())).toEqual(new Set([FALLBACK]));
    expect(mocks.addCollaborator).toHaveBeenCalledWith(
      'dev-org',
      FALLBACK,
      'student-a',
      'maintain'
    );
    expect(metadata.set).not.toHaveBeenCalledWith('reason', 'repo_name_taken');
  });

  it('loses a race for a repo it created (another run claimed it first): the class-specific name', async () => {
    mocks.createOrFind
      .mockResolvedValueOnce({ id: 'gh-raced-4', existed: false })
      .mockResolvedValueOnce({ id: 'gh-new-1', existed: false });
    mocks.gitRepoClaim
      .mockRejectedValueOnce(notTheirs())
      .mockImplementationOnce(claimedAs('gitrepo-2'));

    await runWith();

    expect(new Set(namesTouched())).toEqual(new Set([FALLBACK]));
    expect(mocks.addCollaborator).not.toHaveBeenCalledWith(
      'dev-org',
      'lab-1-student-a',
      expect.anything(),
      expect.anything()
    );
  });

  it('comes back to its class-specific repo on a retry', async () => {
    // Attempt 2 is handed the original payload; the class-specific repo the
    // first attempt made is found through its row, by id, and nothing else
    // is created or claimed.
    mocks.findOwnRows.mockResolvedValueOnce([ownRow({ provider_id: 'gh-new-1', name: FALLBACK })]);
    mocks.getRepoById.mockResolvedValueOnce(foundAt(FALLBACK));
    mocks.gitRepoClaim.mockImplementationOnce(claimedAs('gitrepo-2'));

    await runWith();

    expect(mocks.createOrFind).not.toHaveBeenCalled();
    expect(mocks.gitRepoClaim).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ repoName: FALLBACK, providerId: 'gh-new-1' }),
      { createdNow: false }
    );
    expect(new Set(namesTouched())).toEqual(new Set([FALLBACK]));
  });

  it('fails clearly, with nothing set up, when the class-specific name is not free either', async () => {
    mocks.createOrFind
      .mockResolvedValueOnce({ id: 'gh-old-9', existed: true })
      .mockResolvedValueOnce({ id: 'gh-other-7', existed: true });
    mocks.gitRepoClaim.mockRejectedValueOnce(notTheirs()).mockRejectedValueOnce(notTheirs());

    await expect(runWith()).rejects.toMatchObject({
      name: 'AbortTaskRunError',
      message: expect.stringContaining(
        `lab-1-student-a and ${FALLBACK} are both repositories in the organization`
      ),
    });
    expect(metadata.set).toHaveBeenCalledWith('reason', 'repo_name_taken');
    // The panel lists both names beside the student.
    expect(metadata.set).toHaveBeenCalledWith('detail', `lab-1-student-a, ${FALLBACK}`);
    expectNothingSetUp();
  });

  it('fails clearly with the one name it had when it had no other', async () => {
    mocks.createOrFind.mockResolvedValueOnce({ id: 'gh-old-9', existed: true });
    mocks.gitRepoClaim.mockRejectedValueOnce(notTheirs());

    await expect(runWith({ fallbackRepoName: undefined })).rejects.toMatchObject({
      name: 'AbortTaskRunError',
      message: expect.stringContaining('lab-1-student-a is already a repository'),
    });
    expect(mocks.createOrFind).toHaveBeenCalledTimes(1);
    expect(metadata.set).toHaveBeenCalledWith('reason', 'repo_name_taken');
    expectNothingSetUp();
  });

  it('fails clearly, creating nothing more, when the class-specific name is too long for Github', async () => {
    mocks.createOrFind.mockResolvedValueOnce({ id: 'gh-old-9', existed: true });
    mocks.gitRepoClaim.mockRejectedValueOnce(notTheirs());
    const tooLong = `lab-1-${'x'.repeat(95)}-student-a`;

    await expect(runWith({ fallbackRepoName: tooLong })).rejects.toMatchObject({
      name: 'AbortTaskRunError',
      message: expect.stringContaining('longer than the 100 characters allowed'),
    });
    expect(metadata.set).toHaveBeenCalledWith('reason', 'repo_name_too_long');
    expect(metadata.set).toHaveBeenCalledWith('detail', 'lab-1-student-a');
    expect(mocks.createOrFind).toHaveBeenCalledTimes(1);
    expectNothingSetUp();
  });

  it('allows a Gitlab project path up to 255 characters', async () => {
    mocks.createOrFind
      .mockResolvedValueOnce({ id: '9', existed: true })
      .mockResolvedValueOnce({ id: '10', existed: false });
    mocks.gitRepoClaim
      .mockRejectedValueOnce(notTheirs())
      .mockImplementationOnce(claimedAs('gitrepo-2'));
    const long = `lab-1-${'x'.repeat(150)}-student-a`;

    await runWith({
      fallbackRepoName: long,
      classroom: {
        ...classroomRow,
        git_namespace: 'cs52/26f',
        git_organization: { login: 'cs52', provider: 'GITLAB', gitlab_instance_id: null },
      },
      student: { id: 'u-1', login: 'student-a', git_login: 'student-a' },
    });

    expect(mocks.setUp).toHaveBeenCalledWith(expect.objectContaining({ repoName: long }));
  });

  it('keeps the student’s own repo: a repo it just made is deleted, and the own one is set up', async () => {
    // A retry under the usual name after an earlier attempt took the
    // class-specific one: the claim hands back the student's own row.
    mocks.createOrFind.mockResolvedValueOnce({ id: 'gh-new-2', existed: false });
    mocks.gitRepoClaim.mockImplementationOnce(async () => ({
      id: 'gitrepo-own',
      project_id: null,
      provider_id: 'gh-own-1',
      name: FALLBACK,
    }));

    mocks.getRepo.mockResolvedValueOnce({ id: 'gh-new-2' });

    await runWith();

    expect(mocks.gitRepoClaim).toHaveBeenCalledTimes(1);
    expect(mocks.deleteRepo).toHaveBeenCalledWith('dev-org', 'lab-1-student-a');
    expect(new Set(namesTouched())).toEqual(new Set([FALLBACK]));
    expect(mocks.markSetupFinished).toHaveBeenCalledWith('gitrepo-own');
  });

  it('keeps the student’s own repo without deleting one it found already there', async () => {
    mocks.createOrFind.mockResolvedValueOnce({ id: 'gh-found-3', existed: true });
    mocks.gitRepoClaim.mockImplementationOnce(async () => ({
      id: 'gitrepo-own',
      project_id: null,
      provider_id: 'gh-own-1',
      name: FALLBACK,
    }));

    await runWith();

    expect(mocks.deleteRepo).not.toHaveBeenCalled();
    expect(new Set(namesTouched())).toEqual(new Set([FALLBACK]));
  });

  it('carries on with the own repo when deleting the one it made fails', async () => {
    mocks.deleteRepo.mockRejectedValueOnce(new Error('forbidden'));
    mocks.gitRepoClaim.mockImplementationOnce(async () => ({
      id: 'gitrepo-own',
      project_id: null,
      provider_id: 'gh-own-1',
      name: FALLBACK,
    }));

    await runWith();

    expect(mocks.deleteRepo).toHaveBeenCalledWith('dev-org', 'lab-1-student-a');
    expect(new Set(namesTouched())).toEqual(new Set([FALLBACK]));
  });

  it('deletes nothing when the name no longer holds the repo it made', async () => {
    mocks.gitRepoClaim.mockImplementationOnce(async () => ({
      id: 'gitrepo-own',
      project_id: null,
      provider_id: 'gh-own-1',
      name: FALLBACK,
    }));
    mocks.getRepo.mockResolvedValueOnce({ id: 'gh-someone-else' });

    await runWith();

    expect(mocks.deleteRepo).not.toHaveBeenCalled();
    expect(new Set(namesTouched())).toEqual(new Set([FALLBACK]));
  });

  it('stops, setting nothing up, when the own row names the repo it just made', async () => {
    // Their row's repo left that name while this run created one there.
    mocks.gitRepoClaim.mockImplementationOnce(async () => ({
      id: 'gitrepo-own',
      project_id: null,
      provider_id: 'gh-own-1',
      name: 'lab-1-student-a',
    }));

    await expect(runWith()).rejects.toThrow(/changed while it was being created/);

    expect(mocks.deleteRepo).toHaveBeenCalledWith('dev-org', 'lab-1-student-a');
    expectNothingSetUp();
  });

  it('follows a rename: the own repo is set up under its new name, and the row takes it', async () => {
    mocks.findOwnRows.mockResolvedValueOnce([
      ownRow({ provider_id: 'gh-own-1', setup_finished_at: new Date() }),
    ]);
    mocks.getRepoById.mockResolvedValueOnce(foundAt('lab-1-renamed'));

    await runWith();

    expect(mocks.createOrFind).not.toHaveBeenCalled();
    expect(mocks.gitRepoClaim).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ repoName: 'lab-1-renamed', providerId: 'gh-own-1' }),
      { createdNow: false }
    );
    expect(new Set(namesTouched())).toEqual(new Set(['lab-1-renamed']));
  });

  it('makes a new repo for a row whose set-up never finished and whose repo is gone', async () => {
    mocks.findOwnRows.mockResolvedValueOnce([
      ownRow({ id: 'gitrepo-own', provider_id: 'gh-gone-1' }),
    ]);
    mocks.getRepoById.mockResolvedValueOnce(null);

    await runWith();

    expect(mocks.checkTemplate).toHaveBeenCalled();
    expect(mocks.gitRepoClaim).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ repoName: 'lab-1-student-a', providerId: 'gh-repo-1' }),
      { createdNow: true, replaces: { id: 'gitrepo-own', providerId: 'gh-gone-1' } }
    );
    expect(mocks.setUp).toHaveBeenCalledWith(
      expect.objectContaining({ repoName: 'lab-1-student-a' })
    );
  });

  it.each([
    ['set up, and deleted', { setup_finished_at: new Date() }, null],
    [
      'moved to another organization',
      {},
      { ...foundAt('lab-1-student-a'), namespace: 'elsewhere' },
    ],
    ['waiting to be deleted', {}, { ...foundAt('lab-1-student-a'), pendingDeletion: true }],
  ])('stops, moving and creating nothing, for an own repo %s', async (_case, row, found) => {
    mocks.findOwnRows.mockResolvedValueOnce([ownRow({ name: 'lab-1-student-a-old', ...row })]);
    mocks.getRepoById.mockResolvedValueOnce(found);

    await expect(runWith()).rejects.toMatchObject({
      name: 'AbortTaskRunError',
      message: expect.stringContaining("lab-1-student-a-old, can't be reached"),
    });
    expect(metadata.set).toHaveBeenCalledWith('reason', 'repo_missing');
    expect(metadata.set).toHaveBeenCalledWith('detail', 'lab-1-student-a-old');
    expect(mocks.createOrFind).not.toHaveBeenCalled();
    expect(mocks.gitRepoClaim).not.toHaveBeenCalled();
    expectNothingSetUp();
  });

  it('stops without deciding when the lookup by id fails', async () => {
    mocks.findOwnRows.mockResolvedValueOnce([ownRow()]);
    const outage = Object.assign(new Error('Service Unavailable'), { status: 503 });
    mocks.getRepoById.mockRejectedValueOnce(outage);

    await expect(runWith()).rejects.toBe(outage);
    expect(mocks.createOrFind).not.toHaveBeenCalled();
    expect(mocks.gitRepoClaim).not.toHaveBeenCalled();
  });

  it('looks a self-managed Gitlab project up by the id Gitlab gave it', async () => {
    mocks.findOwnRows.mockResolvedValueOnce([ownRow({ provider_id: 'inst-1:55' })]);
    mocks.getRepoById.mockResolvedValueOnce({
      name: 'lab-1-student-a',
      namespace: 'CS52/26f/projects',
      pendingDeletion: false,
    });

    await runWith({
      classroom: {
        ...classroomRow,
        git_namespace: 'cs52/26f',
        git_organization: { login: 'cs52', provider: 'GITLAB', gitlab_instance_id: 'inst-1' },
      },
      student: { id: 'u-1', login: 'student-a', git_login: 'student-a' },
    });

    expect(mocks.getRepoById).toHaveBeenCalledWith('55');
    expect(mocks.gitRepoClaim).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'inst-1:55' }),
      { createdNow: false }
    );
  });

  it('counts a Gitlab project outside the class projects subgroup as out of reach', async () => {
    mocks.findOwnRows.mockResolvedValueOnce([
      ownRow({ provider_id: 'inst-1:55', setup_finished_at: new Date() }),
    ]);
    mocks.getRepoById.mockResolvedValueOnce({
      name: 'lab-1-student-a',
      namespace: 'cs52/26f',
      pendingDeletion: false,
    });

    await expect(
      runWith({
        classroom: {
          ...classroomRow,
          git_namespace: 'cs52/26f',
          git_organization: { login: 'cs52', provider: 'GITLAB', gitlab_instance_id: 'inst-1' },
        },
        student: { id: 'u-1', login: 'student-a', git_login: 'student-a' },
      })
    ).rejects.toMatchObject({ name: 'AbortTaskRunError' });
    expect(metadata.set).toHaveBeenCalledWith('reason', 'repo_missing');
    expect(mocks.gitRepoClaim).not.toHaveBeenCalled();
  });

  describe('an owner with two rows from before the claim', () => {
    const lookUp = (found: Record<string, ReturnType<typeof foundAt> | null>) =>
      mocks.getRepoById.mockImplementation(async (id: string) => found[id] ?? null);

    it('is set up with the newer row when the older one’s repo is gone', async () => {
      mocks.findOwnRows.mockResolvedValueOnce([
        ownRow({ id: 'gitrepo-old', provider_id: 'gh-old', setup_finished_at: new Date() }),
        ownRow({ id: 'gitrepo-new', provider_id: 'gh-new', name: 'lab-1-student-a-2' }),
      ]);
      lookUp({ 'gh-new': foundAt('lab-1-student-a-2') });

      await runWith();

      expect(mocks.getRepoById).toHaveBeenCalledWith('gh-old');
      expect(mocks.getRepoById).toHaveBeenCalledWith('gh-new');
      expect(mocks.createOrFind).not.toHaveBeenCalled();
      expect(mocks.gitRepoClaim).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ repoName: 'lab-1-student-a-2', providerId: 'gh-new' }),
        { createdNow: false }
      );
      expect(metadata.set).not.toHaveBeenCalledWith('reason', 'repo_missing');
      expect(new Set(namesTouched())).toEqual(new Set(['lab-1-student-a-2']));
    });

    it('stops with repo_missing only when no row’s repo can be reached', async () => {
      mocks.findOwnRows.mockResolvedValueOnce([
        ownRow({ id: 'gitrepo-old', provider_id: 'gh-old', name: 'lab-1-old' }),
        ownRow({
          id: 'gitrepo-new',
          provider_id: 'gh-new',
          name: 'lab-1-new',
          setup_finished_at: new Date(),
        }),
      ]);
      lookUp({});

      await expect(runWith()).rejects.toMatchObject({ name: 'AbortTaskRunError' });
      expect(metadata.set).toHaveBeenCalledWith('reason', 'repo_missing');
      expect(metadata.set).toHaveBeenCalledWith('detail', 'lab-1-new');
      expect(mocks.createOrFind).not.toHaveBeenCalled();
      expectNothingSetUp();
    });

    it('moves the oldest row when neither was ever set up and both repos are gone', async () => {
      mocks.findOwnRows.mockResolvedValueOnce([
        ownRow({ id: 'gitrepo-old', provider_id: 'gh-old' }),
        ownRow({ id: 'gitrepo-new', provider_id: 'gh-new' }),
      ]);
      lookUp({});

      await runWith();

      expect(mocks.gitRepoClaim).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ providerId: 'gh-repo-1' }),
        { createdNow: true, replaces: { id: 'gitrepo-old', providerId: 'gh-old' } }
      );
    });
  });

  it('ends quietly, giving no access and opening nothing, when another run is setting the repo up', async () => {
    mocks.setUp.mockResolvedValueOnce('set_up_elsewhere');

    await expect(runWith()).resolves.toBeUndefined();

    expect(metadata.set).toHaveBeenCalledWith('skipped', 'set_up_elsewhere');
    expect(metadata.set).not.toHaveBeenCalledWith('reason', expect.anything());
    expect(mocks.addCollaborator).not.toHaveBeenCalled();
    expect(mocks.markSetupFinished).not.toHaveBeenCalled();
    expect(mocks.addAssignment).not.toHaveBeenCalled();
    expect(mocks.provisionAutograde).not.toHaveBeenCalled();
    expect(mocks.assignmentUpdate).not.toHaveBeenCalled();
  });

  it('sets up an own repo even when the template is gone: no template check', async () => {
    mocks.findOwnRows.mockResolvedValueOnce([ownRow()]);
    mocks.getRepoById.mockResolvedValueOnce(foundAt('lab-1-student-a'));
    mocks.checkTemplate.mockResolvedValue({ ok: false, reason: 'TEMPLATE_UNREACHABLE' });

    await runWith();

    expect(mocks.checkTemplate).not.toHaveBeenCalled();
    expect(mocks.markSetupFinished).toHaveBeenCalled();
  });

  it('stops on a missing template before any repo or row exists', async () => {
    mocks.checkTemplate.mockResolvedValueOnce({
      ok: false,
      reason: 'TEMPLATE_UNREACHABLE',
      error: 'gone',
    });

    await expect(runWith()).rejects.toMatchObject({
      name: 'AbortTaskRunError',
      message: expect.stringContaining('dev-org/template'),
    });
    expect(mocks.checkTemplate).toHaveBeenCalledWith('dev-org/template', 'class-1');
    expect(metadata.set).toHaveBeenCalledWith('reason', 'template_not_found');
    expect(mocks.createOrFind).not.toHaveBeenCalled();
    expect(mocks.gitRepoClaim).not.toHaveBeenCalled();
    expectNothingSetUp();
  });

  it('names the team’s repository in a team’s message', async () => {
    mocks.createOrFind.mockResolvedValueOnce({ id: 'gh-old-9', existed: true });
    mocks.gitRepoClaim.mockRejectedValueOnce(notTheirs());

    await expect(
      runWith({
        repoName: 'lab-1-team-a',
        fallbackRepoName: undefined,
        repository: { ...repositoryRow([]), type: 'GROUP' },
        student: undefined,
        team: { id: 'team-1', slug: 'team-a' },
      })
    ).rejects.toMatchObject({
      message: expect.stringContaining("that is not this team's"),
    });
  });

  it('claims a team repository for its team', async () => {
    await runWith({
      repoName: 'lab-1-team-a',
      fallbackRepoName: 'lab-1-cs52-26f-team-a',
      repository: { ...repositoryRow([]), type: 'GROUP' },
      student: undefined,
      team: { id: 'team-1', slug: 'team-a' },
    });

    expect(mocks.gitRepoClaim).toHaveBeenCalledWith(
      expect.objectContaining({ student: null, team: { id: 'team-1', slug: 'team-a' } }),
      claimOptions(true)
    );
  });

  it('claims a self-managed Gitlab project by its stored, instance-scoped id', async () => {
    mocks.createOrFind.mockResolvedValueOnce({ id: '55', existed: true });

    await runWith({
      classroom: {
        ...classroomRow,
        git_namespace: 'cs52/26f',
        git_organization: { login: 'cs52', provider: 'GITLAB', gitlab_instance_id: 'inst-1' },
      },
      student: { id: 'u-1', login: 'student-a', git_login: 'student-a' },
    });

    expect(mocks.gitRepoClaim).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'inst-1:55' }),
      claimOptions(false)
    );
  });
});

/**
 * The installation token is minted inside each repository's run, not by the
 * fan-out: one minted up front sat in every child payload on the dashboard and
 * expired an hour later, however long the children queued.
 */
describe('installation token', () => {
  it('create_git_repos neither mints a token nor puts one in the payloads', async () => {
    await runCreateRepositories();

    expect(mocks.getAccessToken).not.toHaveBeenCalled();
    const [reposData] = mocks.batchTriggerCreateRepo.mock.calls[0] as [
      Array<{ payload: Record<string, unknown> }>,
    ];
    expect(reposData).toHaveLength(1);
    expect(reposData[0].payload).not.toHaveProperty('token');
  });

  it('gh-create_git_repo drops a token a queued run still carries', async () => {
    // runCreateRepository passes `token: 'tok'`, as runs queued before did.
    await runCreateRepository([]);

    expect(mocks.createOrFind.mock.calls[0][0]).not.toHaveProperty('token');
    expect(mocks.setUp.mock.calls[0][0]).not.toHaveProperty('token');
    // Collaborators and the row are written in this run; neither sees the token.
    expect(JSON.stringify(mocks.addCollaborator.mock.calls)).not.toContain('"tok"');
    expect(JSON.stringify(mocks.gitRepoClaim.mock.calls)).not.toContain('"tok"');
  });
});

/**
 * A run's payload is stored and shown in the Trigger dashboard, so the
 * classroom handed to each repo-creation run must not carry its settings
 * (an instructor's saved API keys live there).
 */
describe('classroom in the payload', () => {
  it('create_git_repos hands each run only the classroom fields it reads', async () => {
    mocks.findClassroomBySlug.mockResolvedValue({
      ...classroomRow,
      name: 'CS52',
      settings: { anthropic_api_key: 'sk-test', openai_api_key: 'sk-test' },
    });

    await runCreateRepositories();

    const [reposData] = mocks.batchTriggerCreateRepo.mock.calls[0] as [
      Array<{ payload: { classroom: Record<string, unknown> } }>,
    ];
    const { classroom } = reposData[0].payload;
    expect(Object.keys(classroom).sort()).toEqual(
      ['git_namespace', 'git_organization', 'id', 'slug'].sort()
    );
    expect(classroom).not.toHaveProperty('settings');
    expect(classroom.slug).toBe('cs52-26f');
  });
});

describe('gh-create_projects_for_repository', () => {
  it('backfills boards on set-up repos only: one still being set up gets its own', async () => {
    mocks.findByRepository.mockResolvedValue([]);

    await (
      gitRepo.createProjectsForModuleTask as unknown as {
        run: (p: Record<string, unknown>, c: unknown) => Promise<unknown>;
      }
    ).run({ repositoryId: 'repo-1', classroomSlug: 'cs52-26f' }, { ctx: { run: { tags: [] } } });

    expect(mocks.findByRepository).toHaveBeenCalledExactlyOnceWith('cs52-26f', 'repo-1', {
      setUpOnly: true,
    });
  });
});
