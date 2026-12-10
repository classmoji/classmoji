/**
 * The repositories page's actions each write one audit row (AGENTS.md audit rule):
 * publish, unpublish and sync on a repository, and publishing one assignment
 * from the module card; a delete goes through `repository.deleteById`, which
 * writes its row with counts of what went. Rows are bound to the classroom the caller
 * was authorized for, never the body, and a refused publish writes none. A
 * publish, unpublish or sync that changed nothing and queued nothing writes
 * none (MCP repo_publish / repo_unpublish / repo_sync's rule); one that fails
 * after queuing part of its work still writes a `partial` row with what was
 * queued.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireClassroomAdmin: vi.fn(),
  assertClassroomMutationAllowed: vi.fn(),
  repositoryFindByIdInClassroom: vi.fn(),
  repositoryDeleteById: vi.fn(),
  auditActor: vi.fn(),
  repositorySetPublished: vi.fn(),
  publishAssignment: vi.fn(),
  publishAssignmentAndRepository: vi.fn(),
  syncAssignment: vi.fn(),
  gitRepoFindByRepository: vi.fn(),
  addClassroomAuditLog: vi.fn(),
}));

vi.mock('~/utils/routeAuth.server', () => ({
  requireClassroomAdmin: (...a: unknown[]) => mocks.requireClassroomAdmin(...a),
  assertClassroomMutationAllowed: (...a: unknown[]) => mocks.assertClassroomMutationAllowed(...a),
}));

vi.mock('~/utils/gitlabGuard.server', () => ({ isGitLabClassroom: () => false }));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    repository: {
      findByIdInClassroom: (...a: unknown[]) => mocks.repositoryFindByIdInClassroom(...a),
      deleteById: (...a: unknown[]) => mocks.repositoryDeleteById(...a),
      setPublished: (...a: unknown[]) => mocks.repositorySetPublished(...a),
    },
    gitRepo: { findByRepository: (...a: unknown[]) => mocks.gitRepoFindByRepository(...a) },
  },
}));

// The three operations are mocked; the team tag answer is the real one
// (helpers.ts), and the rule is the real `needsTeamTag` from @classmoji/utils.
vi.mock('../helpers', async importOriginal => ({
  teamTagRefusal: (await importOriginal<typeof import('../helpers')>()).teamTagRefusal,
  publishAssignment: (...a: unknown[]) => mocks.publishAssignment(...a),
  publishAssignmentAndRepository: (...a: unknown[]) => mocks.publishAssignmentAndRepository(...a),
  syncAssignment: (...a: unknown[]) => mocks.syncAssignment(...a),
}));

vi.mock('@classmoji/tasks/repo-sync', () => ({
  RepositorySyncNotFoundError: class RepositorySyncNotFoundError extends Error {},
  RepositorySyncPartialError: class RepositorySyncPartialError extends Error {
    readonly sessionId: string;
    readonly reposToCreate: number;
    readonly assignmentsToAdd: number;
    constructor(queued: { sessionId: string; reposToCreate: number; assignmentsToAdd: number }) {
      super('partly queued');
      this.sessionId = queued.sessionId;
      this.reposToCreate = queued.reposToCreate;
      this.assignmentsToAdd = queued.assignmentsToAdd;
    }
  },
}));

vi.mock('~/utils/repoContributions.server', () => ({ startContributionsCalculation: vi.fn() }));

vi.mock('~/utils/auditActor.server', () => ({
  auditActor: (...a: unknown[]) => mocks.auditActor(...a),
}));

vi.mock('~/utils/helpers', () => ({
  addClassroomAuditLog: (...a: unknown[]) => mocks.addClassroomAuditLog(...a),
}));

const { action } = await import('../action.ts');
const { RepositorySyncNotFoundError, RepositorySyncPartialError } =
  await import('@classmoji/tasks/repo-sync');

const run = (name: string, body: Record<string, unknown>) =>
  (action as unknown as (args: { params: object; request: Request }) => Promise<unknown>)({
    params: { class: 'cs-1' },
    request: new Request(`http://localhost/admin/cs-1/repos?/${name}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });

const row = () => mocks.addClassroomAuditLog.mock.calls[0]?.[0];

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.requireClassroomAdmin.mockResolvedValue({
    userId: 'owner-1',
    classroom: { id: 'class-1', slug: 'cs-1', status: 'ACTIVE' },
    membership: { role: 'OWNER' },
  });
  mocks.repositoryFindByIdInClassroom.mockResolvedValue({
    id: 'repo-1',
    title: 'lab-1',
    type: 'INDIVIDUAL',
    team_formation_mode: null,
    tag_id: null,
  });
  mocks.repositorySetPublished.mockResolvedValue({ changed: true });
  mocks.auditActor.mockImplementation(
    async (
      _req: Request,
      gate: { userId: string; membership: { role: string } },
      tool: string
    ) => ({
      userId: gate.userId,
      role: gate.membership.role,
      tool,
      impersonatedBy: null,
    })
  );
});

describe('repositories page audit rows', () => {
  it('publish: one row with the repos it provisions, in the authorized classroom', async () => {
    mocks.publishAssignment.mockResolvedValue({
      triggerSession: { accessToken: 't', id: 's', numReposToCreate: 50, numIssuesToCreate: 0 },
    });

    await run('publish', { assignment_id: 'repo-1', classroom_id: 'class-other' });

    expect(mocks.addClassroomAuditLog).toHaveBeenCalledTimes(1);
    expect(row()).toMatchObject({
      classroomId: 'class-1',
      userId: 'owner-1',
      role: 'OWNER',
      action: 'UPDATE',
      resourceType: 'REPOSITORIES',
      resourceId: 'repo-1',
      metadata: { tool: 'web:repos.publish', is_published: true, repos_to_create: 25 },
    });
  });

  it('publish that flipped the flag but queued nothing: one row', async () => {
    mocks.publishAssignment.mockImplementation(async (...a: unknown[]) => {
      (a[4] as { changed: boolean }).changed = true;
      return { success: 'Repository published! Students can now form teams.' };
    });

    await run('publish', { assignment_id: 'repo-1' });

    expect(mocks.addClassroomAuditLog).toHaveBeenCalledTimes(1);
    expect(row().metadata).toEqual({ tool: 'web:repos.publish', is_published: true });
  });

  it('publish of a repository already published, queuing nothing: the same answer, no row', async () => {
    mocks.publishAssignment.mockResolvedValue({ success: 'Repository re-published.' });

    const result = await run('publish', { assignment_id: 'repo-1' });

    expect(result).toEqual({ success: 'Repository re-published.' });
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('publish refused (missing template): no row', async () => {
    mocks.publishAssignment.mockResolvedValue({ error: 'Template not found' });

    await run('publish', { assignment_id: 'repo-1' });

    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('unpublish: one row', async () => {
    await run('unpublish', { assignment_id: 'repo-1' });

    expect(mocks.repositorySetPublished).toHaveBeenCalledWith('repo-1', false, 'class-1');
    expect(row()).toMatchObject({
      action: 'UPDATE',
      resourceId: 'repo-1',
      metadata: { tool: 'web:repos.unpublish', is_published: false },
    });
  });

  it('unpublish of a repository already unpublished: the same answer, no row', async () => {
    mocks.repositorySetPublished.mockResolvedValue({ changed: false });

    const result = await run('unpublish', { assignment_id: 'repo-1' });

    expect(result).toEqual({ success: 'Repository unpublished' });
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('sync that found everything in sync: the same answer, no row', async () => {
    mocks.syncAssignment.mockResolvedValue({
      triggerSession: { accessToken: 't', id: 's', numReposToCreate: 0, numIssuesToCreate: 0 },
    });

    const result = await run('sync', { assignment_id: 'repo-1' });

    expect(result).toEqual({ info: 'No missing repo or issue' });
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('sync: one row with what it queued, counted per repo and per assignment', async () => {
    mocks.syncAssignment.mockResolvedValue({
      triggerSession: { accessToken: 't', id: 's', numReposToCreate: 4, numIssuesToCreate: 6 },
    });

    await run('sync', { assignment_id: 'repo-1' });

    expect(row()).toMatchObject({
      metadata: { tool: 'web:repos.sync', repos_to_create: 2, assignments_to_add: 3 },
    });
    expect(row().metadata).not.toHaveProperty('partial');
  });

  it('sync partly queued: a partial row with what was queued, and a plain error', async () => {
    mocks.syncAssignment.mockRejectedValue(
      new RepositorySyncPartialError(
        { sessionId: 's', reposToCreate: 4, assignmentsToAdd: 0 },
        new Error('batch down')
      )
    );

    const result = await run('sync', { assignment_id: 'repo-1' });

    expect(result).toEqual({ error: 'Sync could not finish. Try again in a minute.' });
    expect(mocks.addClassroomAuditLog).toHaveBeenCalledTimes(1);
    expect(row()).toMatchObject({
      classroomId: 'class-1',
      action: 'UPDATE',
      resourceType: 'REPOSITORIES',
      resourceId: 'repo-1',
      metadata: {
        tool: 'web:repos.sync',
        partial: true,
        repos_to_create: 4,
        assignments_to_add: 0,
      },
    });
  });

  it('sync failing with nothing queued: the same plain error, no row', async () => {
    mocks.syncAssignment.mockRejectedValue(new Error('Trigger.dev unavailable'));

    const result = await run('sync', { assignment_id: 'repo-1' });

    expect(result).toEqual({ error: 'Sync could not finish. Try again in a minute.' });
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  const NO_TAG_TEAM_REPO = {
    id: 'repo-1',
    type: 'GROUP',
    team_formation_mode: 'INSTRUCTOR',
    tag_id: null,
  };

  it('sync of an instructor-assigned team repository with no tag and no team repositories: refused, nothing run, no row', async () => {
    mocks.repositoryFindByIdInClassroom.mockResolvedValue(NO_TAG_TEAM_REPO);
    mocks.gitRepoFindByRepository.mockResolvedValue([]);

    const result = await run('sync', { assignment_id: 'repo-1' });

    expect(result).toEqual({ error: 'Pick the team tag whose teams each get a repository.' });
    expect(mocks.repositoryFindByIdInClassroom).toHaveBeenCalledWith('repo-1', 'class-1');
    expect(mocks.gitRepoFindByRepository).toHaveBeenCalledWith('cs-1', 'repo-1');
    expect(mocks.syncAssignment).not.toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('sync of one with no tag whose team repositories exist runs as before', async () => {
    mocks.repositoryFindByIdInClassroom.mockResolvedValue(NO_TAG_TEAM_REPO);
    mocks.gitRepoFindByRepository.mockResolvedValue([{ id: 'gitrepo-1' }]);
    mocks.syncAssignment.mockResolvedValue({
      triggerSession: { accessToken: 't', id: 's', numReposToCreate: 0, numIssuesToCreate: 4 },
    });

    const result = await run('sync', { assignment_id: 'repo-1' });

    expect(mocks.syncAssignment).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ triggerSession: { numReposToCreate: 0, numIssuesToCreate: 4 } });
  });

  it('sync of a repository outside the classroom: not found, no row', async () => {
    mocks.syncAssignment.mockRejectedValue(new RepositorySyncNotFoundError());

    const result = await run('sync', { assignment_id: 'repo-other' });

    expect(result).toEqual({ error: 'Repository not found.' });
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  const WEB_DELETE_ACTOR = {
    userId: 'owner-1',
    role: 'OWNER',
    tool: 'web:repos.delete',
    impersonatedBy: null,
  };

  it('delete: through repository.deleteById for the authorized classroom, the service writes the row', async () => {
    mocks.repositoryDeleteById.mockResolvedValue({
      id: 'repo-1',
      audit: { written: 1, missed: 0 },
    });

    // A classroom id in the body is ignored: the gate's classroom is the scope.
    const result = await run('delete', { assignment_id: 'repo-1', classroom_id: 'class-other' });

    expect(result).toEqual({ success: 'Repository deleted', action: 'delete-assignment' });
    expect(mocks.repositoryDeleteById).toHaveBeenCalledExactlyOnceWith(
      'repo-1',
      'class-1',
      WEB_DELETE_ACTOR
    );
    // One row, the service's: the route writes none of its own.
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('delete whose audit row could not be written: the same answer', async () => {
    mocks.repositoryDeleteById.mockResolvedValue({
      id: 'repo-1',
      audit: { written: 0, missed: 1 },
    });

    const result = await run('delete', { assignment_id: 'repo-1' });

    expect(result).toEqual({ success: 'Repository deleted', action: 'delete-assignment' });
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('delete of a repository not in the classroom: the service throws, as before, no row', async () => {
    mocks.repositoryDeleteById.mockRejectedValue(new Error('Repository not found in classroom'));

    await expect(run('delete', { assignment_id: 'repo-other' })).rejects.toThrow(
      'Repository not found in classroom'
    );
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('delete is owner-gated: a refused gate reaches no service', async () => {
    mocks.requireClassroomAdmin.mockRejectedValue(new Response('Forbidden', { status: 403 }));

    await expect(run('delete', { assignment_id: 'repo-1' })).rejects.toBeInstanceOf(Response);

    expect(mocks.requireClassroomAdmin).toHaveBeenCalledWith(
      expect.any(Request),
      'cs-1',
      expect.objectContaining({ resourceType: 'REPOSITORIES' })
    );
    expect(mocks.repositoryDeleteById).not.toHaveBeenCalled();
    expect(mocks.auditActor).not.toHaveBeenCalled();
  });

  it('publishAssignment provisioning repos: counts each repo once', async () => {
    mocks.publishAssignmentAndRepository.mockResolvedValue({
      triggerSession: { accessToken: 't', id: 's', numReposToCreate: 50, numIssuesToCreate: 0 },
    });

    await run('publishAssignment', { assignment_id: 'asg-1' });

    expect(row()).toMatchObject({
      resourceType: 'ASSIGNMENT',
      resourceId: 'asg-1',
      metadata: { tool: 'web:repos.publish_assignment', repos_to_create: 25 },
    });
    expect(row().metadata).not.toHaveProperty('opened_in_repos');
  });

  it('publishAssignment: one ASSIGNMENTS row with the repos it reached', async () => {
    mocks.publishAssignmentAndRepository.mockResolvedValue({
      triggerSession: { accessToken: 't', id: 's', numReposToCreate: 0, numIssuesToCreate: 76 },
    });

    await run('publishAssignment', { assignment_id: 'asg-1' });

    expect(row()).toMatchObject({
      resourceType: 'ASSIGNMENT',
      resourceId: 'asg-1',
      metadata: { tool: 'web:repos.publish_assignment', opened_in_repos: 38 },
    });
  });
});
