/**
 * The Autograde button (api.gitRepoAssignment.$class, intent `autograde`)
 * writes one audit row per dispatch, once the run is queued: REPOSITORIES /
 * UPDATE on the repository the gate's classroom holds, for the gate's user and
 * role, with how many of its repos the run commits the workflow to. A refused
 * call (a repository of another classroom, a trigger that fails) writes none,
 * and the answer is what it was.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  gate: vi.fn(),
  assertClassroomMutationAllowed: vi.fn(),
  addClassroomAuditLog: vi.fn(),
  repositoryFindById: vi.fn(),
  countForRepository: vi.fn(),
  tasksTrigger: vi.fn(),
  createPublicToken: vi.fn(),
}));

vi.mock('~/utils/helpers', () => ({
  assertClassroomAccess: (...a: unknown[]) => mocks.gate(...a),
  assertClassroomMutationAllowed: (...a: unknown[]) => mocks.assertClassroomMutationAllowed(...a),
  addClassroomAuditLog: (...a: unknown[]) => mocks.addClassroomAuditLog(...a),
}));
vi.mock('@trigger.dev/sdk', () => ({
  auth: { createPublicToken: (...a: unknown[]) => mocks.createPublicToken(...a) },
  tasks: { trigger: (...a: unknown[]) => mocks.tasksTrigger(...a) },
}));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    repository: { findById: (...a: unknown[]) => mocks.repositoryFindById(...a) },
    gitRepo: { countForRepository: (...a: unknown[]) => mocks.countForRepository(...a) },
  },
  HelperService: {},
}));

const api = await import('../api.gitRepoAssignment.$class/route.ts');

const CLASSROOM_X = { id: 'class-x', slug: 'cs-x', status: 'ACTIVE' };

const autograde = (body: Record<string, unknown>) =>
  api.action({
    params: { class: 'cs-x' },
    request: new Request('http://localhost/api/gitRepoAssignment/cs-x?action=autograde', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  } as unknown as Parameters<typeof api.action>[0]);

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.gate.mockResolvedValue({
    userId: 'teacher-1',
    classroom: CLASSROOM_X,
    membership: { role: 'TEACHER' },
  });
  mocks.repositoryFindById.mockImplementation(async (id: string) =>
    id === 'repo-y' ? { id, classroom_id: 'class-y' } : { id, classroom_id: 'class-x' }
  );
  mocks.countForRepository.mockResolvedValue(12);
  mocks.tasksTrigger.mockResolvedValue({ id: 'run-1' });
  mocks.createPublicToken.mockResolvedValue('token');
});

describe('autograde dispatch audit', () => {
  it('writes one row after the run is queued, with the repos it reaches', async () => {
    const order: string[] = [];
    mocks.tasksTrigger.mockImplementation(async () => {
      order.push('trigger');
      return { id: 'run-1' };
    });
    mocks.addClassroomAuditLog.mockImplementation(async () => {
      order.push('audit');
    });

    const result = (await autograde({ repositoryId: 'repo-x' })) as {
      triggerSession: { accessToken: string; id: string };
    };

    expect(result.triggerSession.accessToken).toBe('token');
    expect(order).toEqual(['trigger', 'audit']);
    expect(mocks.tasksTrigger).toHaveBeenCalledWith(
      'dispatch_autograde_workflow',
      { repositoryId: 'repo-x', classroomSlug: 'cs-x' },
      { tags: [`session_${result.triggerSession.id}`] }
    );
    expect(mocks.countForRepository).toHaveBeenCalledWith('class-x', 'repo-x');
    expect(mocks.addClassroomAuditLog).toHaveBeenCalledTimes(1);
    expect(mocks.addClassroomAuditLog.mock.calls[0][0]).toEqual({
      request: expect.any(Request),
      classroomId: 'class-x',
      userId: 'teacher-1',
      role: 'TEACHER',
      action: 'UPDATE',
      resourceType: 'REPOSITORIES',
      resourceId: 'repo-x',
      metadata: { tool: 'web:repos.autograde', repos: 12 },
    });
  });

  it("refuses another classroom's repository: no run, no row", async () => {
    const result = (await autograde({ repositoryId: 'repo-y' })) as {
      init: { status: number } | null;
    };
    expect(result.init?.status).toBe(404);
    expect(mocks.tasksTrigger).not.toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('a gate refusal writes no row', async () => {
    mocks.gate.mockRejectedValue(new Response('Forbidden', { status: 403 }));
    await expect(autograde({ repositoryId: 'repo-x' })).rejects.toBeInstanceOf(Response);
    expect(mocks.tasksTrigger).not.toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('a trigger that fails writes no row, and answers as before', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.tasksTrigger.mockRejectedValue(new Error('no workflows permission'));
    const result = await autograde({ repositoryId: 'repo-x' });
    expect(result).toEqual({
      action: 'AUTOGRADE_GIT_REPO_ASSIGNMENT',
      error:
        'Autograding failed to provision. Make sure the Classmoji app has the "workflows" permission for this organization, then try again.',
    });
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('a repository with no repos yet: the run is queued as before, with no row', async () => {
    mocks.countForRepository.mockResolvedValue(0);
    const result = (await autograde({ repositoryId: 'repo-x' })) as {
      triggerSession: { accessToken: string };
    };
    expect(result.triggerSession.accessToken).toBe('token');
    expect(mocks.tasksTrigger).toHaveBeenCalledTimes(1);
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('keeps the dispatch when the repos cannot be counted', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.countForRepository.mockRejectedValue(new Error('database away'));
    const result = (await autograde({ repositoryId: 'repo-x' })) as {
      triggerSession: { accessToken: string };
    };
    expect(result.triggerSession.accessToken).toBe('token');
    expect(mocks.addClassroomAuditLog.mock.calls[0][0].metadata).toEqual({
      tool: 'web:repos.autograde',
      repos: null,
    });
  });
});
