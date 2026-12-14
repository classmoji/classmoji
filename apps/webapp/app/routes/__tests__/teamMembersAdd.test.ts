/**
 * teams.$slug.edit ?/addMembersToTeam: logins go to teamAdmin.addTeamMembers
 * with the classroom the OWNER gate authorized (never one from the body), and
 * a login the service refuses because its user is not a member of this
 * classroom comes back in the action's failure list, with nothing added. The
 * route hands the service its actor (`web:teams.add_members`); the service
 * records the members it added.
 *
 * The membership rule itself is pinned in packages/services
 * (classmoji/__tests__/team.service.test.ts).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireClassroomAdmin: vi.fn(),
  addTeamMembers: vi.fn(),
}));

vi.mock('@classmoji/auth/request-impersonator', () => ({ requestImpersonator: async () => null }));

vi.mock('~/utils/routeAuth.server', () => ({
  requireClassroomAdmin: (...a: unknown[]) => mocks.requireClassroomAdmin(...a),
  assertClassroomMutationAllowed: vi.fn(),
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    teamAdmin: { addTeamMembers: (...a: unknown[]) => mocks.addTeamMembers(...a) },
  },
  TeamServiceError: class TeamServiceError extends Error {},
  describeTeamFailureReason: (reason: string) =>
    reason === 'invalid' ? 'not valid for this classroom' : reason,
}));

const { action } = await import('../admin.$class.teams.$slug.edit/action');

const post = (body: Record<string, unknown>) =>
  action({
    params: { class: 'class-x', slug: 'team-x' },
    request: new Request('http://localhost/admin/class-x/teams/team-x/edit?/addMembersToTeam', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  } as unknown as Parameters<typeof action>[0]) as Promise<Record<string, unknown>>;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireClassroomAdmin.mockResolvedValue({
    userId: 'owner-x',
    classroom: { id: 'class-x', status: 'ACTIVE' },
    membership: { role: 'OWNER' },
  });
});

describe('addMembersToTeam', () => {
  it("uses the gate's classroom and reports a login of another classroom as failed", async () => {
    mocks.addTeamMembers.mockResolvedValue({
      succeeded: [],
      failed: [{ login: 'student-of-class-y', error: 'invalid' }],
      noGitAccountUserIds: [],
    });

    const result = await post({ members: ['student-of-class-y'], classroomId: 'class-y' });

    expect(mocks.addTeamMembers).toHaveBeenCalledWith({
      classroomId: 'class-x',
      slugOrId: 'team-x',
      logins: ['student-of-class-y'],
      userIds: [],
      actor: {
        userId: 'owner-x',
        role: 'OWNER',
        tool: 'web:teams.add_members',
        impersonatedBy: null,
      },
    });
    expect(result).toMatchObject({
      error: expect.stringContaining('Could not add 1'),
      failed: [{ login: 'student-of-class-y', error: 'not valid for this classroom' }],
    });
    expect(result).not.toHaveProperty('success');
  });

  it('adds a member and lists a refused login beside it', async () => {
    mocks.addTeamMembers.mockResolvedValue({
      succeeded: [{ login: 'student-x', user_id: 'u-x' }],
      failed: [{ login: 'outsider', error: 'invalid' }],
      noGitAccountUserIds: [],
    });

    const result = await post({ members: ['student-x', 'outsider'] });

    expect(result).toMatchObject({
      success: expect.stringContaining('1 failed'),
      failed: [{ login: 'outsider', error: 'not valid for this classroom' }],
    });
  });

  it('says which logins reached Github when its Github team went partway through', async () => {
    mocks.addTeamMembers.mockResolvedValue({
      succeeded: [
        { login: 'ada', user_id: 'u-a' },
        { login: 'grace', user_id: 'u-g' },
      ],
      failed: [],
      noGitAccountUserIds: [],
      providerSkipped: 'gone',
      providerAdded: ['ada'],
      providerSkippedLogins: ['grace'],
    });

    const result = await post({ members: ['ada', 'grace'] });

    expect(result.success).toContain('grace was added in Classmoji only');
    expect(result.success).not.toContain('nothing was changed');
  });

  it('says nothing changed on Github when no login reached it', async () => {
    mocks.addTeamMembers.mockResolvedValue({
      succeeded: [{ login: 'ada', user_id: 'u-a' }],
      failed: [],
      noGitAccountUserIds: [],
      providerSkipped: 'not_own',
      providerAdded: [],
      providerSkippedLogins: ['ada'],
    });

    const result = await post({ members: ['ada'] });

    expect(result.success).toContain("isn't linked to a Github team, so nothing was changed");
  });

  it('passes the picker’s user ids, and says who joined in Classmoji only', async () => {
    mocks.addTeamMembers.mockResolvedValue({
      succeeded: [
        { login: 'ada', user_id: 'u-a' },
        { login: null, user_id: 'u-learner' },
      ],
      failed: [],
      noGitAccountUserIds: ['u-learner'],
    });

    // Anything but strings in the list is dropped before the service sees it.
    const result = await post({ userIds: ['u-a', 'u-learner', 7, { id: 'x' }] });

    expect(mocks.addTeamMembers).toHaveBeenCalledWith(
      expect.objectContaining({ classroomId: 'class-x', logins: [], userIds: ['u-a', 'u-learner'] })
    );
    expect(result.success).toContain(
      '1 with no Github or Gitlab account joined the team in Classmoji only'
    );
  });
});
