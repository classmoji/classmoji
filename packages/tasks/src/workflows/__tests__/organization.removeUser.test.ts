/**
 * Unit tests for `remove_user_from_organization` — the single source of truth
 * for taking someone out of a classroom.
 *
 * The shape that matters here is that a user may hold SEVERAL roles in one
 * classroom (memberships are unique on classroom/user/role) while every
 * non-student role shares ONE GitHub staff team, `{slug}-assistants`. So the
 * task has three independent decisions, each scoped to the (classroom, role)
 * pair being removed:
 *  - the shared TEAM membership survives while any other role mapping to the
 *    same team survives — that team is what carries the repository permission;
 *  - ORG membership survives while any other membership in the same git org
 *    survives;
 *  - only the membership row at the named role is deleted.
 *
 * Where the person stands on Github decides what happens there, not only our
 * `has_accepted_invite`: the team goes either way, an invitation still open is
 * withdrawn, and only a member we counted as joined leaves the organization.
 *
 * `@trigger.dev/sdk` and `@classmoji/services` are mocked, so `run` is invoked
 * directly and nothing reaches GitHub.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  hasRole: vi.fn(),
  shouldRemoveFromGitOrg: vi.fn(),
  removeMembership: vi.fn(),
  removeTeamMember: vi.fn(),
  removeFromOrganization: vi.fn(),
  withdrawOrganizationInvitation: vi.fn(),
  orgMembership: vi.fn(),
  currentGithubLogin: vi.fn(),
  githubAccountId: vi.fn(),
  enrolledByLaunchAlone: vi.fn(),
  classroomFindUnique: vi.fn(),
}));

const runMetadata = vi.hoisted(() => new Map<string, unknown>());

// `task()` normally returns a trigger handle; return the config so the test can
// call `run` directly.
vi.mock('@trigger.dev/sdk', () => ({
  task: (config: unknown) => config,
  // The run's own, which its later attempts start with.
  metadata: {
    get: (key: string) => runMetadata.get(key),
    set: (key: string, value: unknown) => runMetadata.set(key, value),
  },
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    classroomMembership: {
      hasRole: (...a: unknown[]) => mocks.hasRole(...a),
      shouldRemoveFromGitOrg: (...a: unknown[]) => mocks.shouldRemoveFromGitOrg(...a),
      remove: (...a: unknown[]) => mocks.removeMembership(...a),
      enrolledByLaunchAlone: (...a: unknown[]) => mocks.enrolledByLaunchAlone(...a),
      rolesLeavingWith: (role: string) => (role === 'OWNER' ? ['OWNER', 'ASSISTANT'] : [role]),
    },
    user: {
      currentGithubLogin: (...a: unknown[]) => mocks.currentGithubLogin(...a),
      githubAccountId: (...a: unknown[]) => mocks.githubAccountId(...a),
    },
  },
  getGitProvider: () => ({
    removeTeamMember: (...a: unknown[]) => mocks.removeTeamMember(...a),
    removeFromOrganization: (...a: unknown[]) => mocks.removeFromOrganization(...a),
    withdrawOrganizationInvitation: (...a: unknown[]) => mocks.withdrawOrganizationInvitation(...a),
    orgMembership: (...a: unknown[]) => mocks.orgMembership(...a),
  }),
  // Mirrors packages/services/src/git/index.ts: the mapping is binary, STUDENT
  // to the students team and EVERY non-student role to the one staff team.
  getTeamNameForClassroom: (classroom: { slug: string }, role: string) =>
    `${classroom.slug}-${role === 'STUDENT' ? 'students' : 'assistants'}`,
}));

// The task's one read of its own: whether the class's students need git.
vi.mock('@classmoji/database', () => ({
  default: () => ({ classroom: { findUnique: mocks.classroomFindUnique } }),
}));

// organization.ts imports the repo-provisioning pipeline at module scope; this
// path never reaches it, so it is stubbed wholesale (same as the sibling test).
vi.mock('../gitRepo.ts', () => ({
  createRepositoriesTask: { trigger: vi.fn() },
}));

const { removeUserFromOrganizationTask } = await import('../organization.ts');

const CLASSROOM = { id: 'class-1', slug: 'cs52-26f' };
const GIT_ORG = {
  id: 'git-org-1',
  login: 'dev-org',
  provider: 'GITHUB',
  github_installation_id: '7' as string | null,
};
const STAFF_TEAM = 'cs52-26f-assistants';
/** Where someone stands in the organization, as Github answers it. */
const ACTIVE = { state: 'active', role: 'member' };
const PENDING = { state: 'pending', role: 'member' };

type RemovePayload = {
  user: { id: string; login: string | null; has_accepted_invite: boolean };
  gitOrganization: typeof GIT_ORG;
  classroom: typeof CLASSROOM;
  role: 'OWNER' | 'TEACHER' | 'STUDENT' | 'ASSISTANT';
  actorUserId?: string | null;
  impersonatedBy?: string | null;
  auditActor?: unknown;
};

const run = (overrides: Partial<RemovePayload> = {}) =>
  (
    removeUserFromOrganizationTask as unknown as {
      run: (p: { payload: RemovePayload }) => Promise<unknown>;
    }
  ).run({
    payload: {
      user: { id: 'user-1', login: 'ada', has_accepted_invite: true },
      gitOrganization: GIT_ORG,
      classroom: CLASSROOM,
      role: 'ASSISTANT',
      ...overrides,
    },
  });

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  runMetadata.clear();

  mocks.hasRole.mockResolvedValue(false);
  mocks.shouldRemoveFromGitOrg.mockResolvedValue(true);
  mocks.removeMembership.mockResolvedValue({ count: 1 });
  mocks.removeTeamMember.mockResolvedValue(undefined);
  mocks.removeFromOrganization.mockResolvedValue(undefined);
  mocks.currentGithubLogin.mockResolvedValue('ada');
  mocks.githubAccountId.mockResolvedValue('7');
  mocks.enrolledByLaunchAlone.mockResolvedValue(false);
  mocks.orgMembership.mockResolvedValue(ACTIVE);
  mocks.withdrawOrganizationInvitation.mockResolvedValue(undefined);
  mocks.classroomFindUnique.mockResolvedValue({ students_use_git: true });
});

describe('remove_user_from_organization — the shared staff team', () => {
  it.each(['TEACHER', 'ASSISTANT'] as const)(
    'keeps the staff team when %s is removed but another staff role remains',
    async role => {
      mocks.hasRole.mockResolvedValue(true);

      await run({ role });

      // The other roles they hold here map to the SAME team, and that team is
      // what grants their repository permission.
      expect(mocks.removeTeamMember).not.toHaveBeenCalled();
      // The role being removed is excluded from the question asked.
      const [classroomId, userId, roles] = mocks.hasRole.mock.calls[0];
      expect(classroomId).toBe('class-1');
      expect(userId).toBe('user-1');
      expect(roles).not.toContain(role);
      expect(roles).toEqual(
        expect.arrayContaining(['OWNER', 'TEACHER', 'ASSISTANT'].filter(r => r !== role))
      );
      // The membership row itself is still deleted.
      expect(mocks.removeMembership).toHaveBeenCalledWith('class-1', 'user-1', role, {
        actorUserId: undefined,
        audit: null,
        hadAcceptedInvite: true,
      });
    }
  );

  it('hands the membership delete the owner who asked for the removal', async () => {
    await run({ role: 'OWNER', actorUserId: 'owner-9' });

    // The delete is where a plan-owner hand-off happens, and it is audited as them.
    expect(mocks.removeMembership).toHaveBeenCalledWith('class-1', 'user-1', 'OWNER', {
      actorUserId: 'owner-9',
      audit: null,
      hadAcceptedInvite: true,
    });
  });

  it('also hands it the admin viewing as that owner, when there is one', async () => {
    await run({ role: 'OWNER', actorUserId: 'owner-9', impersonatedBy: 'admin-1' });

    expect(mocks.removeMembership).toHaveBeenCalledWith('class-1', 'user-1', 'OWNER', {
      actorUserId: 'owner-9',
      impersonatedBy: 'admin-1',
      audit: null,
      hadAcceptedInvite: true,
    });
  });

  it.each(['OWNER', 'TEACHER', 'ASSISTANT'] as const)(
    'removes the staff team membership when %s is their only staff role',
    async role => {
      mocks.hasRole.mockResolvedValue(false);

      await run({ role });

      expect(mocks.removeTeamMember).toHaveBeenCalledWith('dev-org', STAFF_TEAM, 'ada');
      expect(mocks.removeMembership).toHaveBeenCalledWith('class-1', 'user-1', role, {
        actorUserId: undefined,
        audit: null,
        hadAcceptedInvite: true,
      });
    }
  );

  it('never asks about the students team, which no other role shares', async () => {
    await run({ role: 'STUDENT' });

    expect(mocks.hasRole).not.toHaveBeenCalled();
    expect(mocks.removeTeamMember).toHaveBeenCalledWith('dev-org', 'cs52-26f-students', 'ada');
  });

  it('removes only the membership of a student who needs no git account', async () => {
    mocks.classroomFindUnique.mockResolvedValue({ students_use_git: false });

    await run({ role: 'STUDENT' });

    expect(mocks.orgMembership).not.toHaveBeenCalled();
    expect(mocks.removeTeamMember).not.toHaveBeenCalled();
    expect(mocks.removeFromOrganization).not.toHaveBeenCalled();
    expect(mocks.removeMembership).toHaveBeenCalledWith(
      'class-1',
      'user-1',
      'STUDENT',
      expect.anything()
    );
  });

  it('staff of such a class leave Github as in every class', async () => {
    mocks.classroomFindUnique.mockResolvedValue({ students_use_git: false });

    await run({ role: 'ASSISTANT' });

    expect(mocks.classroomFindUnique).not.toHaveBeenCalled();
    expect(mocks.removeTeamMember).toHaveBeenCalledWith('dev-org', STAFF_TEAM, 'ada');
  });

  it('keeps the staff team but still removes them from the org when told to', async () => {
    // The two decisions are independent: the team check is classroom-scoped,
    // the org check spans every classroom in the git organization.
    mocks.hasRole.mockResolvedValue(true);
    mocks.shouldRemoveFromGitOrg.mockResolvedValue(true);

    await run({ role: 'TEACHER' });

    expect(mocks.removeTeamMember).not.toHaveBeenCalled();
    expect(mocks.removeFromOrganization).toHaveBeenCalledWith('dev-org', 'ada');
  });

  it('removing OWNER takes their ASSISTANT access too: only a TEACHER role keeps the staff team', async () => {
    mocks.hasRole.mockResolvedValue(false);

    await run({ role: 'OWNER' });

    const [, , roles] = mocks.hasRole.mock.calls[0];
    expect(roles).toEqual(['TEACHER']);
    expect(mocks.removeTeamMember).toHaveBeenCalled();
  });

  it('keeps them in the org when another membership in that org remains', async () => {
    mocks.shouldRemoveFromGitOrg.mockResolvedValue(false);

    await run({ role: 'TEACHER' });

    expect(mocks.shouldRemoveFromGitOrg).toHaveBeenCalledWith(
      'git-org-1',
      'user-1',
      'class-1',
      'TEACHER'
    );
    expect(mocks.removeFromOrganization).not.toHaveBeenCalled();
  });

  it('continues to the org check when the team removal fails', async () => {
    mocks.removeTeamMember.mockRejectedValue(
      Object.assign(new Error('Not Found'), { status: 404 })
    );

    await run({ role: 'ASSISTANT' });

    expect(mocks.removeFromOrganization).toHaveBeenCalledWith('dev-org', 'ada');
    expect(mocks.removeMembership).toHaveBeenCalledWith('class-1', 'user-1', 'ASSISTANT', {
      actorUserId: undefined,
      audit: null,
      hadAcceptedInvite: true,
    });
  });
});

describe.each(['STUDENT', 'ASSISTANT', 'TEACHER', 'OWNER'] as const)(
  'remove_user_from_organization — a %s who has not finished joining',
  role => {
    const team = role === 'STUDENT' ? 'cs52-26f-students' : STAFF_TEAM;
    const pending = { id: 'user-1', login: 'ada', has_accepted_invite: false };
    const removed = () =>
      expect(mocks.removeMembership).toHaveBeenCalledExactlyOnceWith('class-1', 'user-1', role, {
        actorUserId: undefined,
        audit: null,
        hadAcceptedInvite: false,
      });

    it('leaves the team, and their open invitation is withdrawn', async () => {
      mocks.orgMembership.mockResolvedValue(PENDING);
      await run({ role, user: pending });

      expect(mocks.removeTeamMember).toHaveBeenCalledExactlyOnceWith('dev-org', team, 'ada');
      expect(mocks.withdrawOrganizationInvitation).toHaveBeenCalledExactlyOnceWith(
        'dev-org',
        'ada'
      );
      expect(mocks.removeFromOrganization).not.toHaveBeenCalled();
      removed();
    });

    it('keeps the invitation another class of theirs needs, and still leaves the team', async () => {
      mocks.orgMembership.mockResolvedValue(PENDING);
      mocks.shouldRemoveFromGitOrg.mockResolvedValue(false);
      await run({ role, user: pending });

      expect(mocks.removeTeamMember).toHaveBeenCalledExactlyOnceWith('dev-org', team, 'ada');
      expect(mocks.withdrawOrganizationInvitation).not.toHaveBeenCalled();
      expect(mocks.removeFromOrganization).not.toHaveBeenCalled();
      removed();
    });

    it('stays in an organization they are an active member of', async () => {
      await run({ role, user: pending });

      expect(mocks.removeTeamMember).toHaveBeenCalledExactlyOnceWith('dev-org', team, 'ada');
      expect(mocks.withdrawOrganizationInvitation).not.toHaveBeenCalled();
      expect(mocks.removeFromOrganization).not.toHaveBeenCalled();
      removed();
    });

    it('is removed when Github has nothing of theirs', async () => {
      mocks.orgMembership.mockResolvedValue(null);
      mocks.removeTeamMember.mockRejectedValue(
        Object.assign(new Error('Not Found'), { status: 404 })
      );
      await run({ role, user: pending });

      expect(mocks.withdrawOrganizationInvitation).not.toHaveBeenCalled();
      removed();
    });
  }
);

describe('remove_user_from_organization — who is removed on Github', () => {
  const failure = (status: number) => Object.assign(new Error(`Github ${status}`), { status });
  const accepted = {
    actorUserId: undefined,
    audit: null,
    hadAcceptedInvite: true,
  };

  it('goes by the account id: a renamed account is removed under its current name', async () => {
    mocks.currentGithubLogin.mockResolvedValue('ada-renamed');
    await run({ role: 'STUDENT' });

    expect(mocks.currentGithubLogin).toHaveBeenCalledWith(expect.anything(), 'user-1', 'ada');
    expect(mocks.removeTeamMember).toHaveBeenCalledWith(
      'dev-org',
      'cs52-26f-students',
      'ada-renamed'
    );
    expect(mocks.orgMembership).toHaveBeenCalledWith('dev-org', 'ada-renamed');
    expect(mocks.removeFromOrganization).toHaveBeenCalledExactlyOnceWith('dev-org', 'ada-renamed');
  });

  it('only the membership goes when Github no longer has the account, or there is none', async () => {
    mocks.currentGithubLogin.mockResolvedValue(null);
    await run({ role: 'STUDENT' });

    for (const m of ['removeTeamMember', 'orgMembership', 'removeFromOrganization'] as const) {
      expect(mocks[m]).not.toHaveBeenCalled();
    }
    expect(mocks.removeMembership).toHaveBeenCalledWith('class-1', 'user-1', 'STUDENT', accepted);
  });

  it.each([
    ['accepted', true, '7'],
    ['accepted, the app not installed', true, null],
    ['pending', false, '7'],
    ['pending, the app not installed', false, null],
  ])(
    'a learner with no Github account: only the membership goes, and nothing is said to be skipped (%s)',
    async (_label, has_accepted_invite, github_installation_id) => {
      mocks.githubAccountId.mockResolvedValue(null);
      const output = await run({
        role: 'STUDENT',
        user: { id: 'user-1', login: null, has_accepted_invite },
        gitOrganization: { ...GIT_ORG, github_installation_id },
      });

      expect(output).toEqual({ count: 1 });
      for (const m of ['currentGithubLogin', 'removeTeamMember', 'orgMembership'] as const) {
        expect(mocks[m]).not.toHaveBeenCalled();
      }
      expect(mocks.removeMembership.mock.calls[0][3]).not.toHaveProperty('providerSkipped');
    }
  );

  describe('a learner an LMS launch enrolled, whom Classmoji never invited on Github', () => {
    beforeEach(() => mocks.enrolledByLaunchAlone.mockResolvedValue(true));

    it('leaves the class where the app is not installed, and says so', async () => {
      const gitOrganization = { ...GIT_ORG, github_installation_id: null };
      expect(await run({ role: 'STUDENT', gitOrganization })).toEqual({
        count: 1,
        provider_skipped: 'github_not_installed',
      });
      expect(mocks.enrolledByLaunchAlone).toHaveBeenCalledWith('class-1', 'user-1');
      // The membership was accepted all the same, and its row says that.
      expect(mocks.removeMembership.mock.calls[0][3]).toMatchObject({ hadAcceptedInvite: true });
    });

    it('stays in an organization they are an active member of', async () => {
      await run({ role: 'STUDENT' });
      expect(mocks.removeTeamMember).toHaveBeenCalledTimes(1);
      expect(mocks.removeFromOrganization).not.toHaveBeenCalled();
      expect(mocks.removeMembership).toHaveBeenCalledTimes(1);
    });
  });

  it('asks only of a student counted as joined', async () => {
    await run({ role: 'TEACHER' });
    await run({
      role: 'STUDENT',
      user: { id: 'user-1', login: 'ada', has_accepted_invite: false },
    });
    expect(mocks.enrolledByLaunchAlone).not.toHaveBeenCalled();
  });

  it('one with a stored account but no username is still looked up by its id', async () => {
    await run({
      role: 'STUDENT',
      user: { id: 'user-1', login: null, has_accepted_invite: true },
    });
    expect(mocks.removeFromOrganization).toHaveBeenCalledExactlyOnceWith('dev-org', 'ada');
  });

  it('an accepted member whose invitation is open on Github has it withdrawn', async () => {
    mocks.orgMembership.mockResolvedValue(PENDING);
    await run({ role: 'STUDENT' });
    expect(mocks.withdrawOrganizationInvitation).toHaveBeenCalledWith('dev-org', 'ada');
    expect(mocks.removeFromOrganization).not.toHaveBeenCalled();
  });

  it('one gone from the organization in between is no failure', async () => {
    mocks.removeFromOrganization.mockRejectedValue(failure(404));
    await run({ role: 'STUDENT' });
    mocks.orgMembership.mockResolvedValue(PENDING);
    mocks.withdrawOrganizationInvitation.mockRejectedValue(failure(404));
    await run({ role: 'STUDENT' });
    expect(mocks.removeMembership).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])(
    'an outage, a rate limit or a fault of ours fails the run before the row goes (accepted: %s)',
    async has_accepted_invite => {
      const user = { id: 'user-1', login: 'ada', has_accepted_invite };
      const throttled = Object.assign(failure(403), {
        response: { headers: { 'x-ratelimit-remaining': '0' } },
      });
      const faults = [
        failure(502),
        throttled,
        failure(429),
        // The database, dropped mid-run and slow to answer; then a plain bug.
        new Error('Connection terminated unexpectedly'),
        Object.assign(new Error('Timed out fetching a connection'), { code: 'P2024' }),
        new TypeError('x is not a function'),
      ];
      mocks.orgMembership.mockResolvedValue(PENDING);
      for (const step of [
        'currentGithubLogin',
        'shouldRemoveFromGitOrg',
        'orgMembership',
        'removeTeamMember',
        'withdrawOrganizationInvitation',
      ] as const) {
        for (const fault of faults) {
          mocks[step].mockRejectedValueOnce(fault);
          await expect(run({ role: 'STUDENT', user })).rejects.toBe(fault);
        }
      }
      expect(mocks.removeMembership).not.toHaveBeenCalled();
    }
  );

  describe('a refusal by Github', () => {
    const pending = { id: 'user-1', login: 'ada', has_accepted_invite: false };

    it.each(['orgMembership', 'withdrawOrganizationInvitation'] as const)(
      'lets a pending member go, and says so (%s)',
      async step => {
        mocks.orgMembership.mockResolvedValue(PENDING);
        mocks[step].mockRejectedValue(failure(403));

        const output = await run({ role: 'STUDENT', user: pending });

        expect(output).toMatchObject({ count: 1, provider_skipped: 'github_refused' });
        expect(mocks.removeMembership.mock.calls[0][3]).toMatchObject({
          providerSkipped: 'github_refused',
        });
      }
    );

    it('stops an accepted member’s removal', async () => {
      mocks.orgMembership.mockRejectedValue(failure(403));
      await expect(run({ role: 'STUDENT' })).rejects.toThrow('Github 403');
      expect(mocks.removeMembership).not.toHaveBeenCalled();
    });

    it('about the team alone stops nobody’s, and is said too', async () => {
      mocks.removeTeamMember.mockRejectedValue(failure(403));
      expect(await run({ role: 'STUDENT' })).toMatchObject({
        provider_skipped: 'github_team_refused',
      });
      expect(mocks.removeFromOrganization).toHaveBeenCalledTimes(1);
    });

    it('an organization the app is not installed in has nothing to ask', async () => {
      const gitOrganization = { ...GIT_ORG, github_installation_id: null };
      expect(await run({ role: 'STUDENT', user: pending, gitOrganization })).toMatchObject({
        provider_skipped: 'github_not_installed',
      });
      expect(mocks.currentGithubLogin).not.toHaveBeenCalled();
    });

    it('says nothing when Github did its part', async () => {
      expect(await run({ role: 'STUDENT' })).toEqual({ count: 1 });
      expect(mocks.removeMembership.mock.calls[0][3]).not.toHaveProperty('providerSkipped');
    });
  });

  it.each([
    ['active', true],
    ['active', false],
    ['pending', true],
    ['pending', false],
  ])('an owner of the organization only leaves the team (%s, accepted: %s)', async (...of) => {
    const [state, has_accepted_invite] = of as [string, boolean];
    mocks.orgMembership.mockResolvedValue({ state, role: 'admin' });
    await run({ role: 'OWNER', user: { id: 'user-1', login: 'ada', has_accepted_invite } });

    expect(mocks.removeTeamMember).toHaveBeenCalledTimes(1);
    expect(mocks.withdrawOrganizationInvitation).not.toHaveBeenCalled();
    expect(mocks.removeFromOrganization).not.toHaveBeenCalled();
    expect(mocks.removeMembership).toHaveBeenCalledTimes(1);
  });

  it('removes a pending member who accepted between two attempts of the run', async () => {
    const user = { id: 'user-1', login: 'ada', has_accepted_invite: false };
    mocks.orgMembership.mockResolvedValueOnce(PENDING);
    mocks.removeTeamMember.mockRejectedValueOnce(failure(502));
    await expect(run({ role: 'STUDENT', user })).rejects.toThrow('Github 502');

    mocks.orgMembership.mockResolvedValueOnce(ACTIVE);
    await run({ role: 'STUDENT', user });
    expect(mocks.removeFromOrganization).toHaveBeenCalledExactlyOnceWith('dev-org', 'ada');
  });
});

describe('remove_user_from_organization — the removal row', () => {
  const OWNER = {
    userId: 'owner-9',
    role: 'OWNER',
    tool: 'roster_remove_student',
    impersonatedBy: 'admin-1',
    clientId: 'client-1',
    via: 'mcp',
  };

  it('hands the membership delete the actor the payload names, field by field', async () => {
    await run({ role: 'STUDENT', auditActor: { ...OWNER, extra: 'not an actor field' } });

    // The delete records the completed removal for them (classroomMembership.remove).
    expect(mocks.removeMembership).toHaveBeenCalledWith('class-1', 'user-1', 'STUDENT', {
      actorUserId: undefined,
      audit: OWNER,
      hadAcceptedInvite: true,
    });
  });

  it('a retried run hands the delete the same actor again', async () => {
    // The first attempt deletes the row (and the service records it); the
    // retry finds nothing to delete, so the service records nothing (pinned
    // against the database in @classmoji/services' peopleAudit test).
    mocks.removeMembership
      .mockResolvedValueOnce({ count: 1, audit: { written: 1, missed: 0 } })
      .mockResolvedValueOnce({ count: 0, audit: { written: 0, missed: 0 } });

    await run({ role: 'STUDENT', auditActor: OWNER });
    await run({ role: 'STUDENT', auditActor: OWNER });

    expect(mocks.removeMembership.mock.calls).toEqual([
      [
        'class-1',
        'user-1',
        'STUDENT',
        { actorUserId: undefined, audit: OWNER, hadAcceptedInvite: true },
      ],
      [
        'class-1',
        'user-1',
        'STUDENT',
        { actorUserId: undefined, audit: OWNER, hadAcceptedInvite: true },
      ],
    ]);
  });

  it('a payload with no actor, or one that is not valid, records nothing', async () => {
    await run({ role: 'STUDENT' });
    await run({ role: 'STUDENT', auditActor: { ...OWNER, role: 'NOBODY' } });

    for (const call of mocks.removeMembership.mock.calls) {
      expect(call[3]).toMatchObject({ audit: null });
    }
  });

  it('a staff removal hands the delete its actor the same way (the STAFF completion row)', async () => {
    const webOwner = {
      userId: 'owner-9',
      role: 'OWNER',
      tool: 'web:staff.remove',
      impersonatedBy: 'admin-1',
    };
    await run({ role: 'ASSISTANT', auditActor: webOwner });

    expect(mocks.removeMembership).toHaveBeenCalledWith('class-1', 'user-1', 'ASSISTANT', {
      actorUserId: undefined,
      audit: webOwner,
      hadAcceptedInvite: true,
    });
  });

  it('a staff removal queued by an older caller, with no actor, records nothing and removes the same', async () => {
    await run({ role: 'TEACHER' });

    expect(mocks.removeMembership).toHaveBeenCalledWith('class-1', 'user-1', 'TEACHER', {
      actorUserId: undefined,
      audit: null,
      hadAcceptedInvite: true,
    });
  });

  it('a failed run never reaches the delete, so nothing is recorded', async () => {
    mocks.removeFromOrganization.mockRejectedValue(
      Object.assign(new Error('Server Error'), { status: 500 })
    );

    await expect(run({ role: 'STUDENT', auditActor: OWNER })).rejects.toThrow('Server Error');
    expect(mocks.removeMembership).not.toHaveBeenCalled();
  });
});
