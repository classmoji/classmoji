/**
 * "Repair webhooks" on a Gitlab classroom's repository settings
 * (admin.$class.settings.repos, intent `repairWebhooks`) writes one audit row
 * once the repair run is queued: REPO_SETTINGS / UPDATE on the gate's
 * classroom, for the gate's owner, with how many projects the run checks (its
 * student and team projects, and the content project). A refused call writes
 * none, and the answer is what it was.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  gate: vi.fn(),
  assertClassroomMutationAllowed: vi.fn(),
  addClassroomAuditLog: vi.fn(),
  repairTrigger: vi.fn(),
  countInClassroom: vi.fn(),
  updateOrgRepoSettings: vi.fn(),
  getAuthSession: vi.fn(),
}));

vi.mock('~/utils/helpers', () => ({
  assertClassroomAccess: (...a: unknown[]) => mocks.gate(...a),
  assertClassroomMutationAllowed: (...a: unknown[]) => mocks.assertClassroomMutationAllowed(...a),
  addClassroomAuditLog: (...a: unknown[]) => mocks.addClassroomAuditLog(...a),
}));
vi.mock('@classmoji/auth/server', () => ({
  getAuthSession: (...a: unknown[]) => mocks.getAuthSession(...a),
  clearRevokedToken: vi.fn(),
}));
vi.mock('@classmoji/auth/request-impersonator', () => ({ requestImpersonator: async () => null }));
vi.mock('@classmoji/tasks', () => ({
  default: {
    repairGitlabWebhooksTask: { trigger: (...a: unknown[]) => mocks.repairTrigger(...a) },
  },
}));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    gitRepo: { countInClassroom: (...a: unknown[]) => mocks.countInClassroom(...a) },
    orgRepoSettings: {
      updateOrgRepoSettings: (...a: unknown[]) => mocks.updateOrgRepoSettings(...a),
    },
  },
  OrgRepoSettingsError: class OrgRepoSettingsError extends Error {},
  getGitProvider: vi.fn(),
}));

// The view only needs to import.
vi.mock('antd', () => ({ Select: () => null, Switch: () => null, Alert: () => null }));
vi.mock('~/hooks', () => ({ useNotifiedFetcher: () => ({ fetcher: { submit: vi.fn() } }) }));
vi.mock('~/components/features/InstallAppBanner', () => ({ default: () => null }));
vi.mock('react-router', () => ({ useParams: () => ({}) }));

const route = await import('../admin.$class.settings.repos/route.tsx');

const GITLAB_CLASSROOM = {
  id: 'class-x',
  slug: 'cs-x',
  status: 'ACTIVE',
  content_repo: 'content-cs-x',
  git_namespace: 'school/cs/cs-x',
  git_organization: { login: 'school/cs', provider: 'GITLAB' },
};

const post = (body: unknown) =>
  route.action({
    params: { class: 'cs-x' },
    request: new Request('http://localhost/admin/cs-x/settings/repos', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  } as unknown as Parameters<typeof route.action>[0]) as Promise<Record<string, unknown>>;

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.gate.mockResolvedValue({
    userId: 'owner-1',
    classroom: GITLAB_CLASSROOM,
    membership: { role: 'OWNER' },
  });
  mocks.repairTrigger.mockResolvedValue({ id: 'run-1' });
  mocks.countInClassroom.mockResolvedValue(9);
});

describe('repair webhooks audit', () => {
  it('writes one row once the repair is queued, counting the projects it checks', async () => {
    const order: string[] = [];
    mocks.repairTrigger.mockImplementation(async () => {
      order.push('trigger');
      return { id: 'run-1' };
    });
    mocks.addClassroomAuditLog.mockImplementation(async () => {
      order.push('audit');
    });

    const result = await post({ intent: 'repairWebhooks' });

    expect(result).toEqual({
      success: 'Repairing webhooks. Every repository will be fixed within a few minutes.',
      action: 'REPAIR_GITLAB_WEBHOOKS',
    });
    expect(order).toEqual(['trigger', 'audit']);
    expect(mocks.repairTrigger).toHaveBeenCalledWith({ classroomId: 'class-x' });
    expect(mocks.countInClassroom).toHaveBeenCalledWith('class-x', 'GITLAB');
    expect(mocks.addClassroomAuditLog).toHaveBeenCalledTimes(1);
    expect(mocks.addClassroomAuditLog.mock.calls[0][0]).toEqual({
      request: expect.any(Request),
      classroomId: 'class-x',
      userId: 'owner-1',
      role: 'OWNER',
      action: 'UPDATE',
      resourceType: 'REPO_SETTINGS',
      resourceId: 'class-x',
      // Nine student and team projects, and the content project.
      metadata: { tool: 'web:settings.repos.repair_webhooks', projects: 10 },
    });
    // Not the organization settings path.
    expect(mocks.updateOrgRepoSettings).not.toHaveBeenCalled();
  });

  it('a gate refusal writes no row and queues nothing', async () => {
    mocks.gate.mockRejectedValue(new Response('Forbidden', { status: 403 }));
    await expect(post({ intent: 'repairWebhooks' })).rejects.toBeInstanceOf(Response);
    expect(mocks.repairTrigger).not.toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('a trigger that fails writes no row', async () => {
    mocks.repairTrigger.mockRejectedValue(new Error('trigger down'));
    await expect(post({ intent: 'repairWebhooks' })).rejects.toThrow('trigger down');
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('any other Gitlab intent is refused, with no row', async () => {
    await expect(post({ intent: 'somethingElse' })).rejects.toBeInstanceOf(Response);
    expect(mocks.repairTrigger).not.toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });
});
