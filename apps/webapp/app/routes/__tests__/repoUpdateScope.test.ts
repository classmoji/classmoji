/**
 * Unit tests for the two "Update repositories" routes
 * (admin.$class.repos.update and admin.$class.repos_.$title.update).
 *
 * The loader reads the repository named by `?id=` from the authorized
 * classroom only (404 otherwise). The action takes only the repository id from
 * the body, loads it from the classroom, and builds the task payload from the
 * STORED template — a template in the body is ignored; a bare stored name is a
 * repository in the classroom's organization. A refused id or a malformed body
 * triggers nothing and asks GitHub for nothing. A request that queued runs
 * writes one REPOSITORIES row (`web:repos.update_student_repos`, the count),
 * after the runs are queued; nothing else of the request is kept.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireClassroomAdmin: vi.fn(),
  assertClassroomMutationAllowed: vi.fn(),
  repositoryFindByIdInClassroom: vi.fn(),
  gitRepoFindByRepository: vi.fn(),
  octokitRequest: vi.fn(),
  getGitProvider: vi.fn(),
  batchTrigger: vi.fn(),
  createPublicToken: vi.fn(),
  addClassroomAuditLog: vi.fn(),
}));

vi.mock('~/utils/helpers', () => ({
  addClassroomAuditLog: (...a: unknown[]) => mocks.addClassroomAuditLog(...a),
}));

vi.mock('~/utils/routeAuth.server', () => ({
  requireClassroomAdmin: (...a: unknown[]) => mocks.requireClassroomAdmin(...a),
  assertClassroomMutationAllowed: (...a: unknown[]) => mocks.assertClassroomMutationAllowed(...a),
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    repository: {
      findByIdInClassroom: (...a: unknown[]) => mocks.repositoryFindByIdInClassroom(...a),
    },
    gitRepo: { findByRepository: (...a: unknown[]) => mocks.gitRepoFindByRepository(...a) },
  },
  getGitProvider: (...a: unknown[]) => mocks.getGitProvider(...a),
  GitHubProvider: class {},
}));

vi.mock('@trigger.dev/sdk', () => ({
  auth: { createPublicToken: (...a: unknown[]) => mocks.createPublicToken(...a) },
  tasks: { batchTrigger: (...a: unknown[]) => mocks.batchTrigger(...a) },
}));

vi.mock('nanoid', () => ({ nanoid: () => 'session-1' }));
vi.mock('~/hooks', () => ({ useDisclosure: () => ({}), useGlobalFetcher: () => ({}) }));
vi.mock('react-router', () => ({ useNavigate: () => vi.fn(), useParams: () => ({}) }));

const flat = await import('../admin.$class.repos.update/route.tsx');
const nested = await import('../admin.$class.repos_.$title.update/route.tsx');

const CLASS_SLUG = 'cs52-26f';
const ORG = { login: 'acme', provider: 'GITHUB', github_installation_id: '42' };
const OWN_REPOSITORY = { id: 'repo-1', title: 'lab-1', template: 'acme/lab-1-template' };

type Args = { params: Record<string, string>; request: Request };
type Route = {
  loader: (args: Args) => Promise<unknown>;
  action: (args: Args) => Promise<unknown>;
};

const ROUTES: Array<[string, Route, Record<string, string>]> = [
  ['admin.$class.repos.update', flat as unknown as Route, { class: CLASS_SLUG }],
  [
    'admin.$class.repos_.$title.update',
    nested as unknown as Route,
    { class: CLASS_SLUG, title: 'lab-1' },
  ],
];

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.requireClassroomAdmin.mockResolvedValue({
    userId: 'owner-1',
    classroom: { id: 'class-1', slug: CLASS_SLUG, status: 'ACTIVE', git_organization: ORG },
    membership: { role: 'OWNER' },
  });
  mocks.repositoryFindByIdInClassroom.mockImplementation((id, classroomId) =>
    Promise.resolve(id === 'repo-1' && classroomId === 'class-1' ? OWN_REPOSITORY : null)
  );
  mocks.gitRepoFindByRepository.mockResolvedValue([
    { name: 'lab-1-alice', setup_finished_at: new Date('2026-12-01') },
    { name: 'lab-1-bob', setup_finished_at: null },
  ]);
  mocks.octokitRequest.mockResolvedValue({ data: { token: 'install-token' } });
  mocks.getGitProvider.mockReturnValue({
    getOctokit: async () => ({ request: mocks.octokitRequest }),
  });
  mocks.createPublicToken.mockResolvedValue('public-token');
  mocks.batchTrigger.mockResolvedValue(undefined);
});

describe.each(ROUTES)('%s', (_name, route, params) => {
  const load = (query: string) =>
    route.loader({
      params,
      request: new Request(`http://localhost/admin/${CLASS_SLUG}/repos/update${query}`),
    });

  const submit = (body: unknown) =>
    route.action({
      params,
      request: new Request(`http://localhost/admin/${CLASS_SLUG}/repos/update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    });

  it('loads a repository of this classroom', async () => {
    expect(await load('?id=repo-1')).toEqual({ repository: OWN_REPOSITORY });
    expect(mocks.repositoryFindByIdInClassroom).toHaveBeenCalledWith('repo-1', 'class-1');
  });

  it('answers 404 for a repository outside this classroom, or no id', async () => {
    for (const query of ['?id=repo-elsewhere', '']) {
      await expect(load(query)).rejects.toMatchObject({ status: 404 });
    }
  });

  it('updates from the stored template, ignoring a template in the body', async () => {
    const result = await submit({
      values: { title: 'Sync template', description: 'Pulls in fixes' },
      repository: { id: 'repo-1', template: 'someone/else' },
    });

    expect(result).toEqual({
      triggerSession: { accessToken: 'public-token', id: 'session-1', numReposToUpdate: 2 },
    });
    // Every repo, each saying whether its set-up has finished: the update
    // skips an unfinished one only until its set-up branches are all there.
    expect(mocks.gitRepoFindByRepository).toHaveBeenCalledExactlyOnceWith(CLASS_SLUG, 'repo-1');
    expect(mocks.batchTrigger).toHaveBeenCalledWith('update_git_repo', [
      {
        payload: {
          gitOrganization: ORG,
          repoName: 'lab-1-alice',
          setupFinished: true,
          branchName: undefined,
          prTitle: 'Sync template',
          prDescription: 'Pulls in fixes',
          templateOwner: 'acme',
          templateRepo: 'lab-1-template',
          // Github: repos live in the org, so no separate owner.
          repoOwner: null,
        },
        options: { tags: ['session_session-1'] },
      },
      expect.objectContaining({
        payload: expect.objectContaining({
          repoName: 'lab-1-bob',
          setupFinished: false,
          templateRepo: 'lab-1-template',
        }),
      }),
    ]);
    // One row once the runs are queued: the count, never the branch or text.
    expect(mocks.addClassroomAuditLog).toHaveBeenCalledExactlyOnceWith({
      request: expect.any(Request),
      classroomId: 'class-1',
      userId: 'owner-1',
      role: 'OWNER',
      action: 'UPDATE',
      resourceType: 'REPOSITORIES',
      resourceId: 'repo-1',
      metadata: { tool: 'web:repos.update_student_repos', repos_to_update: 2 },
    });
    expect(mocks.batchTrigger.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.addClassroomAuditLog.mock.invocationCallOrder[0]
    );
  });

  it('writes no row when the repository has no student repos to update', async () => {
    mocks.gitRepoFindByRepository.mockResolvedValue([]);
    await submit({ values: { title: 't' }, repository: { id: 'repo-1' } });
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('refuses a repository outside this classroom with no GitHub call and no task', async () => {
    expect(
      await submit({
        values: { title: 't' },
        repository: { id: 'repo-elsewhere', template: 'a/x' },
      })
    ).toEqual({ error: 'Repository not found.' });
    expect(mocks.getGitProvider).not.toHaveBeenCalled();
    expect(mocks.octokitRequest).not.toHaveBeenCalled();
    expect(mocks.gitRepoFindByRepository).not.toHaveBeenCalled();
    expect(mocks.batchTrigger).not.toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('resolves a stored bare template name against the classroom organization', async () => {
    mocks.repositoryFindByIdInClassroom.mockResolvedValue({
      ...OWN_REPOSITORY,
      template: 'lab-1-template',
    });

    await submit({ values: { title: 't' }, repository: { id: 'repo-1' } });

    expect(mocks.batchTrigger).toHaveBeenCalledWith(
      'update_git_repo',
      expect.arrayContaining([
        expect.objectContaining({
          payload: expect.objectContaining({
            templateOwner: 'acme',
            templateRepo: 'lab-1-template',
          }),
        }),
      ])
    );
  });

  it('keeps the owner of a stored owner/repo template', async () => {
    mocks.repositoryFindByIdInClassroom.mockResolvedValue({
      ...OWN_REPOSITORY,
      template: 'course-templates/lab-1',
    });

    await submit({ values: { title: 't' }, repository: { id: 'repo-1' } });

    expect(mocks.batchTrigger).toHaveBeenCalledWith(
      'update_git_repo',
      expect.arrayContaining([
        expect.objectContaining({
          payload: expect.objectContaining({
            templateOwner: 'course-templates',
            templateRepo: 'lab-1',
          }),
        }),
      ])
    );
  });

  it('refuses a repository with no stored template', async () => {
    for (const template of [null, '', '  /  ']) {
      mocks.repositoryFindByIdInClassroom.mockResolvedValue({ ...OWN_REPOSITORY, template });
      expect(
        await submit({ values: { title: 't' }, repository: { id: 'repo-1', template: 'acme/x' } })
      ).toEqual({ error: 'This repository has no template repository to update from.' });
    }
    expect(mocks.octokitRequest).not.toHaveBeenCalled();
    expect(mocks.batchTrigger).not.toHaveBeenCalled();
  });

  it('answers a malformed body with the error shape and no lookup', async () => {
    const malformed: unknown[] = [
      null,
      'text',
      [],
      { repository: { id: 'repo-1' } },
      { values: 'title', repository: { id: 'repo-1' } },
      { values: { title: 42 }, repository: { id: 'repo-1' } },
      { values: { title: 't', description: { x: 1 } }, repository: { id: 'repo-1' } },
      { values: { title: 't', branchName: 7 }, repository: { id: 'repo-1' } },
      { values: { title: 't' }, repository: { id: { not: '' } } },
      { values: { title: 't' }, repository: null },
    ];
    for (const body of malformed) {
      expect(await submit(body)).toEqual({ error: 'Invalid request.' });
    }

    const notJson = await route.action({
      params,
      request: new Request(`http://localhost/admin/${CLASS_SLUG}/repos/update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{not json',
      }),
    });
    expect(notJson).toEqual({ error: 'Invalid request.' });

    expect(mocks.repositoryFindByIdInClassroom).not.toHaveBeenCalled();
    expect(mocks.octokitRequest).not.toHaveBeenCalled();
    expect(mocks.batchTrigger).not.toHaveBeenCalled();
  });
});
