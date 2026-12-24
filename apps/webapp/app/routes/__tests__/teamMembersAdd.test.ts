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
  findUsers: vi.fn(),
  teamBySlug: vi.fn(),
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({ user: { findMany: (...a: unknown[]) => mocks.findUsers(...a) } }),
  gitAccountFilter: () => ({ provider_id: 'github' }),
}));

vi.mock('@classmoji/auth/request-impersonator', () => ({ requestImpersonator: async () => null }));

vi.mock('~/utils/routeAuth.server', () => ({
  requireClassroomAdmin: (...a: unknown[]) => mocks.requireClassroomAdmin(...a),
  assertClassroomMutationAllowed: vi.fn(),
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    team: { findBySlugAndClassroomId: (...a: unknown[]) => mocks.teamBySlug(...a) },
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
  mocks.findUsers.mockResolvedValue([]);
  mocks.teamBySlug.mockResolvedValue({ id: 'team-x-id' });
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

    // The team the page shows: the one with the slug in the address.
    expect(mocks.teamBySlug).toHaveBeenCalledWith('team-x', 'class-x');
    expect(mocks.addTeamMembers).toHaveBeenCalledWith({
      classroomId: 'class-x',
      slugOrId: 'team-x-id',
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

  const U_A = '6f1c2b9e-3d4a-4c5b-8e7f-1a2b3c4d5e6f';
  const U_LEARNER = '9a8b7c6d-5e4f-4a3b-9c2d-1e0f2a3b4c5d';

  it('passes the picker’s user ids, and says who joined in Classmoji only', async () => {
    mocks.addTeamMembers.mockResolvedValue({
      succeeded: [
        { login: 'ada', user_id: U_A },
        { login: null, user_id: U_LEARNER },
      ],
      failed: [],
      noGitAccountUserIds: [U_LEARNER],
    });

    // Anything but a uuid in the list is dropped before the service sees it.
    const result = await post({ userIds: [U_A, U_LEARNER, 'not-an-id', 7, { id: 'x' }] });

    expect(mocks.addTeamMembers).toHaveBeenCalledWith(
      expect.objectContaining({ classroomId: 'class-x', logins: [], userIds: [U_A, U_LEARNER] })
    );
    expect(result.success).toContain(
      '1 with no Github or Gitlab account joined the team in Classmoji only'
    );
  });

  it('passes at most 100 people, and no login longer than 100 characters', async () => {
    mocks.addTeamMembers.mockResolvedValue({ succeeded: [], failed: [], noGitAccountUserIds: [] });
    const ids = Array.from(
      { length: 150 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`
    );

    await post({ userIds: ids, members: ['ada', 'x'.repeat(101)] });

    const args = mocks.addTeamMembers.mock.calls[0][0] as { userIds: string[]; logins: string[] };
    expect(args.userIds).toEqual(ids.slice(0, 100));
    // The ids filled the 100: no login is passed beside them.
    expect(args.logins).toEqual([]);

    await post({ userIds: ids.slice(0, 2), members: ['ada', 'x'.repeat(101)] });
    const second = mocks.addTeamMembers.mock.calls[1][0] as { logins: string[] };
    expect(second.logins).toEqual(['ada']);
  });

  it('counts ids and logins toward one cap, and says how many past it were not added', async () => {
    const ids = Array.from(
      { length: 99 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`
    );
    mocks.addTeamMembers.mockResolvedValue({
      succeeded: ids.map(user_id => ({ login: null, user_id })),
      failed: [],
      noGitAccountUserIds: [],
    });

    const result = await post({ userIds: ids, members: ['ada', 'grace', 'ada', 'linus'] });

    const args = mocks.addTeamMembers.mock.calls[0][0] as { userIds: string[]; logins: string[] };
    expect(args.logins).toEqual(['ada']);
    expect(result.success).toContain(
      '2 more were not added: at most 100 people can be added at a time.'
    );
  });

  it('counts a person named by id and by login once toward the cap', async () => {
    const ids = Array.from(
      { length: 99 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`
    );
    mocks.findUsers.mockResolvedValue([
      { accounts: [{ username: 'Grace' }] },
      { accounts: [{ username: 'linus' }] },
    ]);
    mocks.addTeamMembers.mockResolvedValue({
      succeeded: ids.map(user_id => ({ login: null, user_id })),
      failed: [],
      noGitAccountUserIds: [],
    });

    const result = await post({ userIds: ids, members: ['ada', '@grace', 'linus'] });

    // Only members of this classroom, read by the ids the picker sent.
    expect(mocks.findUsers).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: ids }, classroom_memberships: { some: { classroom_id: 'class-x' } } },
      })
    );
    const args = mocks.addTeamMembers.mock.calls[0][0] as { userIds: string[]; logins: string[] };
    expect(args.logins).toEqual(['ada']);
    expect(result.success).not.toContain('not added');
  });

  it('reads no one while the two lists stay within the cap', async () => {
    mocks.addTeamMembers.mockResolvedValue({ succeeded: [], failed: [], noGitAccountUserIds: [] });
    await post({ userIds: [U_A], members: ['ada'] });
    expect(mocks.findUsers).not.toHaveBeenCalled();
  });

  it('says how many people past the first 100 were not added', async () => {
    const ids = Array.from(
      { length: 101 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`
    );
    mocks.addTeamMembers.mockResolvedValue({
      succeeded: ids.slice(0, 100).map(user_id => ({ login: null, user_id })),
      failed: [],
      noGitAccountUserIds: [],
    });

    // A repeated id is one person, not one more left out.
    const result = await post({ userIds: [...ids, ids[0]] });

    expect(result.success).toContain(
      '1 more was not added: at most 100 people can be added at a time.'
    );
  });

  it('says nothing about a limit at 100 people or fewer', async () => {
    mocks.addTeamMembers.mockResolvedValue({
      succeeded: [{ login: 'ada', user_id: U_A }],
      failed: [],
      noGitAccountUserIds: [],
    });

    const result = await post({ userIds: [U_A, U_A] });

    expect(result.success).not.toContain('at most 100');
  });
});
