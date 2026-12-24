import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The git half of joining a class, shared by the picker and the invite link.
 * Pins the outcome per case, that only a fresh Github invitation sends the
 * student to Github's invitation page, and one audit row per attempt.
 */

const mocks = vi.hoisted(() => ({
  userFindUnique: vi.fn(),
  auditCreate: vi.fn(),
  membershipUpdateById: vi.fn(),
  clearLaunchEnrolment: vi.fn(),
  taskTrigger: vi.fn(),
  grantGitLabStaffAccess: vi.fn(),
  getTeam: vi.fn(),
  membershipState: vi.fn(),
  addTeamMember: vi.fn(),
  currentGithubLogin: vi.fn(),
  inviteToOrganization: vi.fn(),
}));

vi.mock('@classmoji/database', async () => ({
  ...(await vi.importActual<typeof import('@classmoji/database/gitIdentity')>(
    '@classmoji/database/gitIdentity'
  )),
  default: () => ({ user: { findUnique: (...a: unknown[]) => mocks.userFindUnique(...a) } }),
}));

class FakeStaffServiceError extends Error {
  code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

vi.mock('@classmoji/services', () => ({
  StaffServiceError: FakeStaffServiceError,
  ClassmojiService: {
    user: { currentGithubLogin: (...a: unknown[]) => mocks.currentGithubLogin(...a) },
    staff: { grantGitLabStaffAccess: (...a: unknown[]) => mocks.grantGitLabStaffAccess(...a) },
    audit: {
      create: (...a: unknown[]) => mocks.auditCreate(...a),
      record: (row: unknown) =>
        import('../../__tests__/support/auditRecord.ts').then(m =>
          m.recordThrough(r => mocks.auditCreate(r))(row)
        ),
    },
    classroomMembership: {
      updateById: (...a: unknown[]) => mocks.membershipUpdateById(...a),
      clearLaunchEnrolment: (...a: unknown[]) => mocks.clearLaunchEnrolment(...a),
    },
  },
  getGitProvider: () => ({
    orgMembershipState: (...a: unknown[]) => mocks.membershipState(...a),
    addTeamMember: (...a: unknown[]) => mocks.addTeamMember(...a),
    inviteToOrganization: (...a: unknown[]) => mocks.inviteToOrganization(...a),
  }),
  ensureClassroomTeam: (...a: unknown[]) => mocks.getTeam(...a),
}));

vi.mock('@trigger.dev/sdk', () => ({
  tasks: { trigger: (...a: unknown[]) => mocks.taskTrigger(...a) },
}));

const { joinGitOrganization } = await import('../joinGitOrganization.server');

const githubIdentity = {
  accounts: [{ provider_id: 'github', account_id: '42', username: 'ada', gitlab_instance_id: '' }],
};

const gitlabIdentity = {
  accounts: [
    { provider_id: 'gitlab', account_id: '43', username: 'ada-gl', gitlab_instance_id: '' },
  ],
};

const classroom = (provider: 'GITHUB' | 'GITLAB') => ({
  id: 'class-x',
  slug: 'cs10',
  name: 'CS 10',
  git_namespace: 'cs10-org/cs10',
  git_organization: { id: 'org-1', provider, login: 'cs10-org' } as never,
});

const run = (
  provider: 'GITHUB' | 'GITLAB' = 'GITHUB',
  role = 'STUDENT',
  tool = 'web:roster.join_link'
) =>
  joinGitOrganization({
    userId: 'user-a',
    membership: { id: 'mem-a', role },
    classroom: classroom(provider),
    tool,
  });

/** The class picker's own join, which it makes on a page load. */
const PICKER_TOOL = 'select-organization:auto';

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.auditCreate.mockResolvedValue(undefined);
  mocks.getTeam.mockResolvedValue({ id: 7, slug: 'cs10-students' });
  // Github still knows the stored account under the stored name.
  mocks.currentGithubLogin.mockResolvedValue('ada');
});

describe('joinGitOrganization', () => {
  // A step that did something ends a launch's claim to have joined the person,
  // exactly when its audit row is written; one that failed or changed nothing
  // does not.
  afterEach(() => {
    const rows = mocks.auditCreate.mock.calls.map(([row]) => row as { user_id: string });
    expect(mocks.clearLaunchEnrolment.mock.calls).toEqual(rows.map(r => ['org-1', r.user_id]));
  });

  it('invites to the Github org and points at the invitation page', async () => {
    mocks.userFindUnique.mockResolvedValue(githubIdentity);
    mocks.membershipState.mockResolvedValue('none');

    const result = await run();

    // Still pending until they accept on Github (the member_added webhook).
    expect(mocks.membershipUpdateById).not.toHaveBeenCalled();
    expect(mocks.inviteToOrganization).toHaveBeenCalledWith('cs10-org', '42', [7]);
    expect(result).toMatchObject({
      ok: true,
      outcome: 'invited',
      invitationUrl: 'https://github.com/orgs/cs10-org/invitation',
    });
    expect(mocks.auditCreate).toHaveBeenCalledTimes(1);
    expect(mocks.auditCreate.mock.calls[0][0]).toMatchObject({
      user_id: 'user-a',
      classroom_id: 'class-x',
      resource_type: 'CLASSROOM_MEMBERSHIP',
      // The person by user id; the membership the step is for beside it.
      resource_id: 'user-a',
      data: {
        tool: 'web:roster.join_link',
        membership_id: 'mem-a',
        outcome: 'invited',
        login: 'ada',
      },
    });
  });

  it('adds an existing org member to the team and activates, with no invitation page', async () => {
    mocks.userFindUnique.mockResolvedValue(githubIdentity);
    mocks.membershipState.mockResolvedValue('active');

    const result = await run();

    expect(mocks.inviteToOrganization).not.toHaveBeenCalled();
    expect(mocks.addTeamMember).toHaveBeenCalledWith('cs10-org', 'cs10-students', 'ada');
    expect(mocks.taskTrigger).toHaveBeenCalledWith(
      'activate_membership',
      expect.objectContaining({ login: 'ada', gitOrganizationId: 'org-1' })
    );
    expect(result).toMatchObject({ ok: true, outcome: 'added_to_team' });
    expect(result.ok && result.invitationUrl).toBeUndefined();
    // Accepted in the request, so the picker shows their role at once.
    expect(mocks.membershipUpdateById).toHaveBeenCalledWith(
      'mem-a',
      { has_accepted_invite: true },
      { actorUserId: 'user-a', impersonatedBy: null }
    );
  });

  it("hands the acceptance the admin viewing as the user, for an owner's plan-owner claim", async () => {
    mocks.userFindUnique.mockResolvedValue(githubIdentity);
    mocks.membershipState.mockResolvedValue('active');

    await joinGitOrganization({
      userId: 'user-a',
      membership: { id: 'mem-a', role: 'OWNER' },
      classroom: classroom('GITHUB'),
      tool: 'select-organization',
      impersonatedBy: 'admin-1',
    });

    expect(mocks.membershipUpdateById).toHaveBeenCalledExactlyOnceWith(
      'mem-a',
      { has_accepted_invite: true },
      { actorUserId: 'user-a', impersonatedBy: 'admin-1' }
    );
  });

  it("sends a co-owner's invite with the staff team and leaves the row pending", async () => {
    mocks.userFindUnique.mockResolvedValue(githubIdentity);
    mocks.membershipState.mockResolvedValue('none');
    mocks.getTeam.mockResolvedValue({ id: 9, slug: 'cs10-assistants' });

    const result = await run('GITHUB', 'OWNER', PICKER_TOOL);

    // The team of the membership's own role: every staff role shares one.
    expect(mocks.getTeam).toHaveBeenCalledWith(
      expect.anything(),
      'cs10-org',
      expect.objectContaining({ id: 'class-x' }),
      'OWNER'
    );
    expect(mocks.inviteToOrganization).toHaveBeenCalledWith('cs10-org', '42', [9]);
    // Accepted later, when Github says they joined.
    expect(mocks.membershipUpdateById).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      ok: true,
      outcome: 'invited',
      invitationUrl: 'https://github.com/orgs/cs10-org/invitation',
    });
    expect(mocks.auditCreate).toHaveBeenCalledTimes(1);
    expect(mocks.auditCreate.mock.calls[0][0]).toMatchObject({
      user_id: 'user-a',
      classroom_id: 'class-x',
      role: 'OWNER',
      resource_id: 'user-a',
      data: { tool: PICKER_TOOL, membership_id: 'mem-a', outcome: 'invited' },
    });
  });

  it("accepts a co-owner who is already in the organization, from the picker's load", async () => {
    mocks.userFindUnique.mockResolvedValue(githubIdentity);
    mocks.membershipState.mockResolvedValue('active');
    mocks.getTeam.mockResolvedValue({ id: 9, slug: 'cs10-assistants' });

    const result = await run('GITHUB', 'OWNER', PICKER_TOOL);

    expect(mocks.getTeam).toHaveBeenCalledWith(
      expect.anything(),
      'cs10-org',
      expect.objectContaining({ id: 'class-x' }),
      'OWNER'
    );
    expect(mocks.addTeamMember).toHaveBeenCalledExactlyOnceWith(
      'cs10-org',
      'cs10-assistants',
      'ada'
    );
    expect(mocks.inviteToOrganization).not.toHaveBeenCalled();
    expect(mocks.taskTrigger).toHaveBeenCalledExactlyOnceWith('activate_membership', {
      login: 'ada',
      githubUserId: '42',
      gitOrganizationId: 'org-1',
    });
    // Accepted as the person themselves: `updateById` runs the owner hand-off
    // for an OWNER row it accepts (classroomMembership.service.test.ts).
    expect(mocks.membershipUpdateById).toHaveBeenCalledExactlyOnceWith(
      'mem-a',
      { has_accepted_invite: true },
      { actorUserId: 'user-a', impersonatedBy: null }
    );
    expect(result).toMatchObject({ ok: true, outcome: 'added_to_team' });
    expect(mocks.auditCreate).toHaveBeenCalledTimes(1);
    expect(mocks.auditCreate.mock.calls[0][0]).toMatchObject({
      user_id: 'user-a',
      classroom_id: 'class-x',
      role: 'OWNER',
      action: 'UPDATE',
      resource_type: 'CLASSROOM_MEMBERSHIP',
      resource_id: 'user-a',
    });
    expect(mocks.auditCreate.mock.calls[0][0].data).toEqual({
      tool: PICKER_TOOL,
      membership_id: 'mem-a',
      outcome: 'added_to_team',
      provider: 'GITHUB',
      organization: 'cs10-org',
      login: 'ada',
    });
  });

  it('leaves the membership pending when the activation cannot be queued', async () => {
    mocks.userFindUnique.mockResolvedValue(githubIdentity);
    mocks.membershipState.mockResolvedValue('active');
    mocks.taskTrigger.mockRejectedValue(new Error('trigger down'));

    const result = await run();

    expect(result).toMatchObject({ ok: false, reason: 'failed' });
    expect(mocks.membershipUpdateById).not.toHaveBeenCalled();
    // The team add went through on Github: that is recorded, with the
    // activation not queued, and nothing of the error.
    expect(mocks.addTeamMember).toHaveBeenCalledTimes(1);
    expect(mocks.auditCreate).toHaveBeenCalledTimes(1);
    const row = mocks.auditCreate.mock.calls[0][0] as { data: Record<string, unknown> };
    expect(row).toMatchObject({
      user_id: 'user-a',
      classroom_id: 'class-x',
      resource_type: 'CLASSROOM_MEMBERSHIP',
      resource_id: 'user-a',
      action: 'UPDATE',
    });
    expect(row.data).toEqual({
      tool: 'web:roster.join_link',
      membership_id: 'mem-a',
      outcome: 'added_to_team',
      activation_queued: false,
      provider: 'GITHUB',
      organization: 'cs10-org',
      login: 'ada',
    });
    expect(JSON.stringify(row)).not.toContain('trigger down');
  });

  it('a team add that Github refuses writes no row', async () => {
    mocks.userFindUnique.mockResolvedValue(githubIdentity);
    mocks.membershipState.mockResolvedValue('active');
    mocks.addTeamMember.mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 }));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await run();

    logged.mockRestore();
    expect(result).toMatchObject({ ok: false, reason: 'failed' });
    expect(mocks.taskTrigger).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it.each([
    ['STUDENT', 'STUDENT'],
    ['ASSISTANT', 'ASSISTANT'],
    ['TEACHER', 'TEACHER'],
  ])('puts a %s in the team for their own role', async role => {
    mocks.userFindUnique.mockResolvedValue(githubIdentity);
    mocks.membershipState.mockResolvedValue('active');

    await run('GITHUB', role);

    expect(mocks.getTeam).toHaveBeenCalledWith(
      expect.anything(),
      'cs10-org',
      expect.objectContaining({ slug: 'cs10' }),
      role
    );
  });

  describe.each(['STUDENT', 'TEACHER'])(
    'a %s whose Github account was renamed or is gone',
    role => {
      // Somebody else may hold `ada`, the stored name, by now.
      beforeEach(() => mocks.userFindUnique.mockResolvedValue(githubIdentity));

      it.each(['none', 'pending', 'active'])('goes by the new name (%s)', async state => {
        mocks.currentGithubLogin.mockResolvedValue('ada-renamed');
        mocks.membershipState.mockResolvedValue(state);

        expect(await run('GITHUB', role)).toMatchObject({ ok: true });

        expect(mocks.currentGithubLogin).toHaveBeenCalledWith(expect.anything(), 'user-a', 'ada');
        expect(mocks.membershipState).toHaveBeenCalledExactlyOnceWith('cs10-org', 'ada-renamed');
        const named = [...mocks.addTeamMember.mock.calls, ...mocks.taskTrigger.mock.calls];
        expect(JSON.stringify(named)).not.toContain('"ada"');
        if (state === 'none') {
          // By the stored account id, which never changes hands.
          expect(mocks.inviteToOrganization).toHaveBeenCalledExactlyOnceWith('cs10-org', '42', [7]);
        }
      });

      it('is told, and nothing is done, when Github no longer has the account', async () => {
        mocks.currentGithubLogin.mockResolvedValue(null);
        mocks.membershipState.mockResolvedValue('active');

        expect(await run('GITHUB', role)).toEqual({
          ok: false,
          reason: 'failed',
          message:
            'Github cannot find the account you connected: it may be deleted or suspended. Nothing was sent. Write to hello@classmoji.io to connect another one.',
        });
        for (const m of ['membershipState', 'inviteToOrganization', 'addTeamMember'] as const) {
          expect(mocks[m]).not.toHaveBeenCalled();
        }
        expect(mocks.taskTrigger).not.toHaveBeenCalled();
        expect(mocks.membershipUpdateById).not.toHaveBeenCalled();
        expect(mocks.auditCreate).not.toHaveBeenCalled();
      });
    }
  );

  it('puts staff in this class’s team while another class’s Github invitation is open', async () => {
    mocks.userFindUnique.mockResolvedValue(githubIdentity);
    mocks.membershipState.mockResolvedValue('pending');
    mocks.getTeam.mockResolvedValue({ id: 9, slug: 'cs10-assistants' });

    expect(await run('GITHUB', 'TEACHER')).toMatchObject({
      ok: true,
      outcome: 'already_invited',
      message: 'Your invite is waiting. Accept it on Github to finish joining.',
    });
    expect(mocks.inviteToOrganization).not.toHaveBeenCalled();
    expect(mocks.addTeamMember).toHaveBeenCalledExactlyOnceWith(
      'cs10-org',
      'cs10-assistants',
      'ada'
    );
  });

  describe('staff on Gitlab', () => {
    beforeEach(() => mocks.userFindUnique.mockResolvedValue(gitlabIdentity));

    it('join the class’s group, then are accepted; no student activation runs', async () => {
      expect(await run('GITLAB', 'TEACHER')).toMatchObject({ ok: true, message: "You're in." });
      expect(mocks.grantGitLabStaffAccess).toHaveBeenCalledExactlyOnceWith(
        classroom('GITLAB'),
        'user-a'
      );
      expect(mocks.membershipUpdateById).toHaveBeenCalledExactlyOnceWith(
        'mem-a',
        { has_accepted_invite: true },
        { actorUserId: 'user-a', impersonatedBy: null }
      );
      expect(mocks.taskTrigger).not.toHaveBeenCalled();
    });

    it('stay pending when the group does not take them, to try again', async () => {
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      mocks.grantGitLabStaffAccess.mockRejectedValue(new Error('gitlab is down'));
      expect(await run('GITLAB', 'TEACHER')).toMatchObject({ ok: false, reason: 'failed' });
      mocks.grantGitLabStaffAccess.mockRejectedValue(
        new FakeStaffServiceError('git_account_changed')
      );
      expect(await run('GITLAB', 'TEACHER')).toMatchObject({ ok: false, reason: 'needs_connect' });
      logged.mockRestore();
      expect(mocks.membershipUpdateById).not.toHaveBeenCalled();
    });
  });

  it('sends nothing while Github still holds an open invitation, and writes no row', async () => {
    mocks.userFindUnique.mockResolvedValue(githubIdentity);
    mocks.membershipState.mockResolvedValue('pending');

    const result = await run();

    expect(mocks.inviteToOrganization).not.toHaveBeenCalled();
    expect(mocks.getTeam).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      ok: true,
      outcome: 'already_invited',
      invitationUrl: 'https://github.com/orgs/cs10-org/invitation',
    });
  });

  it('asks a student with no account on the course provider to connect one', async () => {
    mocks.userFindUnique.mockResolvedValue(githubIdentity);
    const result = await run('GITLAB');
    expect(result).toMatchObject({ ok: false, reason: 'needs_connect', provider: 'GITLAB' });
    expect(mocks.taskTrigger).not.toHaveBeenCalled();
  });

  it('turns a Github error into a failure the student can read, with no audit row', async () => {
    mocks.userFindUnique.mockResolvedValue(githubIdentity);
    mocks.membershipState.mockResolvedValue('none');
    mocks.inviteToOrganization.mockRejectedValue(
      Object.assign(new Error('Forbidden: secret detail from Github'), { status: 403 })
    );
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await run();

    expect(result).toMatchObject({ ok: false, reason: 'failed' });
    // Nothing changed: logged, never recorded, and Github's text in no row.
    expect(mocks.auditCreate).not.toHaveBeenCalled();
    expect(logged).toHaveBeenCalledWith(
      expect.stringMatching(/^Github invite failed/),
      expect.objectContaining({ status: 403 })
    );
    logged.mockRestore();
  });

  it('a Gitlab activation that cannot be queued: the same answer, no audit row', async () => {
    mocks.userFindUnique.mockResolvedValue(gitlabIdentity);
    mocks.taskTrigger.mockRejectedValue(new Error('trigger down: internal detail'));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await run('GITLAB');

    expect(result).toEqual({
      ok: false,
      reason: 'failed',
      message: 'Could not join the class right now. Try again in a minute.',
    });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
    logged.mockRestore();
  });

  it('a join that went through still writes its row', async () => {
    mocks.userFindUnique.mockResolvedValue(githubIdentity);
    mocks.membershipState.mockResolvedValue('none');

    const result = await run();

    expect(result).toMatchObject({ ok: true, outcome: 'invited' });
    expect(mocks.auditCreate).toHaveBeenCalledTimes(1);
    expect(mocks.auditCreate.mock.calls[0][0]).toMatchObject({
      action: 'UPDATE',
      resource_type: 'CLASSROOM_MEMBERSHIP',
      data: { tool: 'web:roster.join_link', outcome: 'invited' },
    });
  });
});
