/**
 * Unit tests for staff.addStaff / updateStaff / removeStaff — the teaching-staff
 * logic shared by the web admin.$class.staff action and the MCP staff tools,
 * both of which span ASSISTANT / TEACHER / OWNER. Prisma, the git provider,
 * the sibling services and Trigger.dev are mocked; the tests pin the per-role
 * idempotency short-circuit (no GitHub writes when a membership at the
 * REQUESTED role already exists), the server-side login → profile resolution,
 * that every mutation is scoped to the requested role so a multi-role user
 * keeps their other rows, and that removing the last owner is refused BEFORE
 * anything is queued.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const userFindFirst = vi.fn();
const userCreate = vi.fn();
const accountFindUnique = vi.fn();
const accountFindFirst = vi.fn();
const accountUpdate = vi.fn();
const classroomFindUnique = vi.fn();
const membershipCreate = vi.fn();
const membershipCount = vi.fn();
const membershipFindFirst = vi.fn();
vi.mock('@classmoji/database', async () => ({
  ...(await vi.importActual<typeof import('@classmoji/database/gitIdentity')>(
    '@classmoji/database/gitIdentity'
  )),

  default: () => ({
    user: {
      findFirst: (...a: unknown[]) => userFindFirst(...a),
      create: (...a: unknown[]) => userCreate(...a),
      // The launch-only check: none of these accounts was made by a launch.
      findUnique: async () => ({ lti_created_at: null }),
    },
    account: {
      findUnique: (...a: unknown[]) => accountFindUnique(...a),
      findFirst: (...a: unknown[]) => accountFindFirst(...a),
      update: (...a: unknown[]) => accountUpdate(...a),
    },
    classroom: { findUnique: (...a: unknown[]) => classroomFindUnique(...a) },
    classroomMembership: {
      create: (...a: unknown[]) => membershipCreate(...a),
      count: (...a: unknown[]) => membershipCount(...a),
      findFirst: (...a: unknown[]) => membershipFindFirst(...a),
    },
  }),
}));

const getUserByLogin = vi.fn();
const isUserMemberOfOrganization = vi.fn();
const addTeamMember = vi.fn();
const inviteToOrganization = vi.fn();
const ensureClassroomTeam = vi.fn();
vi.mock('../../git/index.ts', () => ({
  getGitProvider: () => ({
    getUserByLogin: (...a: unknown[]) => getUserByLogin(...a),
    isUserMemberOfOrganization: (...a: unknown[]) => isUserMemberOfOrganization(...a),
    addTeamMember: (...a: unknown[]) => addTeamMember(...a),
    inviteToOrganization: (...a: unknown[]) => inviteToOrganization(...a),
  }),
  ensureClassroomTeam: (...a: unknown[]) => ensureClassroomTeam(...a),
}));

const classroomFindById = vi.fn();
vi.mock('../classroom.service.ts', () => ({
  findById: (...a: unknown[]) => classroomFindById(...a),
}));

const findByClassroomAndUser = vi.fn();
const updateById = vi.fn();
vi.mock('../classroomMembership.service.ts', () => ({
  findByClassroomAndUser: (...a: unknown[]) => findByClassroomAndUser(...a),
  updateById: (...a: unknown[]) => updateById(...a),
}));

const triggerTask = vi.fn();
vi.mock('@trigger.dev/sdk', () => ({
  tasks: { trigger: (...a: unknown[]) => triggerTask(...a) },
}));

const reportErrorMock = vi.fn();
vi.mock('@classmoji/utils/error-report', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/utils/error-report')>()),
  reportError: (...a: unknown[]) => reportErrorMock(...a),
}));

// Rows the service records for an actor land here instead of the database.
const auditCreate = vi.fn();
vi.mock('../audit.service.ts', async importOriginal => {
  const original = await importOriginal<typeof import('../audit.service.ts')>();
  return {
    ...original,
    recordForActor: (
      actor: Parameters<typeof original.recordForActor>[0],
      row: Parameters<typeof original.recordForActor>[1]
    ) => original.recordForActorWith(r => auditCreate(r), actor, row),
  };
});

const staff = await import('../staff.service.ts');

const CLASSROOM = {
  id: 'class-1',
  slug: 'cs1-25f',
  git_organization: { id: 'org-1', login: 'cs1-org', provider: 'GITHUB' },
};

/** Ada's stored Github account (the provider id the canonical lookup matches on). */
const storedAccount = (account_id = '999') => ({
  id: 'acc-1',
  account_id,
  user: { id: 'u-1', name: 'Ada L' },
});

/** The case-insensitive Github username filter staff lookups use. */
const usernameWhere = (username: string) => ({
  accounts: {
    some: { provider_id: 'github', username: { equals: username, mode: 'insensitive' } },
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  classroomFindById.mockResolvedValue(CLASSROOM);
  ensureClassroomTeam.mockResolvedValue({ id: 42, slug: 'cs1-25f-assistants' });
  getUserByLogin.mockResolvedValue({ id: 999, login: 'ada', name: 'Ada L', email: 'ada@gh.dev' });
  isUserMemberOfOrganization.mockResolvedValue(false);
  userFindFirst.mockResolvedValue(null);
  accountFindUnique.mockResolvedValue(null);
  accountFindFirst.mockResolvedValue(null);
  userCreate.mockResolvedValue({ id: 'u-1', name: 'Ada L' });
  classroomFindUnique.mockResolvedValue({ git_organization: CLASSROOM.git_organization });
  triggerTask.mockResolvedValue({ id: 'run-1' });
  updateById.mockImplementation(async (id: string, data: object) => ({
    id,
    user_id: 'u-1',
    ...data,
  }));
  membershipCount.mockResolvedValue(2);
  // The owner row being removed, for the last-owner rule.
  membershipFindFirst.mockResolvedValue({ id: 'm-owner', has_accepted_invite: true });
});

describe('staff.addStaff', () => {
  it('resolves the git profile server-side, invites, and creates the membership', async () => {
    const result = await staff.addStaff({
      actor: null,
      classroomId: 'class-1',
      login: '@ada',
      role: 'ASSISTANT',
      name: 'Ada Lovelace',
    });

    // The '@' is stripped and the profile comes from the provider, not the caller.
    expect(getUserByLogin).toHaveBeenCalledWith('ada');
    expect(inviteToOrganization).toHaveBeenCalledWith('cs1-org', '999', [42]);
    expect(addTeamMember).not.toHaveBeenCalled();

    // The instructor's name wins; the git profile fills the account's email.
    // The user gets none: the person confirms their own.
    expect(userCreate.mock.calls[0][0].data).not.toHaveProperty('email');
    expect(userCreate.mock.calls[0][0].data).toMatchObject({
      name: 'Ada Lovelace',
      accounts: {
        create: {
          provider_id: 'github',
          account_id: '999',
          username: 'ada',
          email: 'ada@gh.dev',
        },
      },
    });
    expect(membershipCreate).toHaveBeenCalledWith({
      data: { classroom_id: 'class-1', user_id: 'u-1', role: 'ASSISTANT' },
    });

    // Not already in the org → no activate_membership (the webhook does it).
    expect(triggerTask).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      created: true,
      alreadyExists: false,
      userId: 'u-1',
      role: 'ASSISTANT',
    });
  });

  it.each(['ASSISTANT', 'TEACHER', 'OWNER'] as const)(
    'creates the membership at the requested role (%s) in the shared staff team',
    async role => {
      const result = await staff.addStaff({
        actor: null,
        classroomId: 'class-1',
        login: 'ada',
        role,
      });

      expect(membershipCreate).toHaveBeenCalledWith({
        data: { classroom_id: 'class-1', user_id: 'u-1', role },
      });
      // Every non-student role shares ONE GitHub staff team: the role is passed
      // straight through to ensureClassroomTeam, which maps all of them to the
      // single `{slug}-assistants` team the invite/team-add then targets.
      expect(ensureClassroomTeam).toHaveBeenCalledWith(
        expect.anything(),
        'cs1-org',
        CLASSROOM,
        role
      );
      expect(inviteToOrganization).toHaveBeenCalledWith('cs1-org', '999', [42]);
      expect(result).toMatchObject({ created: true, role });
    }
  );

  it('grants an ADDITIONAL role to someone who already holds a different one', async () => {
    // Ada is already an ASSISTANT here. The role-scoped pre-check asks only
    // about TEACHER, finds nothing, and the add proceeds.
    userFindFirst.mockResolvedValue({ id: 'u-1', login: 'ada', name: 'Ada L' });
    accountFindUnique.mockResolvedValue(storedAccount());
    findByClassroomAndUser.mockResolvedValue(null);

    const result = await staff.addStaff({
      actor: null,
      classroomId: 'class-1',
      login: 'ada',
      role: 'TEACHER',
    });

    // Only TEACHER was ever looked up — the existing ASSISTANT row is never
    // read, updated or deleted; a NEW row is created beside it.
    for (const call of findByClassroomAndUser.mock.calls) {
      expect(call[2]).toBe('TEACHER');
    }
    expect(membershipCreate).toHaveBeenCalledWith({
      data: { classroom_id: 'class-1', user_id: 'u-1', role: 'TEACHER' },
    });
    expect(updateById).not.toHaveBeenCalled();
    // The user record itself is left alone too.
    expect(userCreate).not.toHaveBeenCalled();
    expect(accountUpdate).not.toHaveBeenCalled();
    expect(result).toMatchObject({ created: true, alreadyExists: false, role: 'TEACHER' });
  });

  it('adds already-org-members to the team and activates them instead of inviting', async () => {
    isUserMemberOfOrganization.mockResolvedValue(true);

    const result = await staff.addStaff({
      actor: null,
      classroomId: 'class-1',
      login: 'ada',
      role: 'ASSISTANT',
    });

    expect(addTeamMember).toHaveBeenCalledWith('cs1-org', 'cs1-25f-assistants', 'ada');
    expect(inviteToOrganization).not.toHaveBeenCalled();
    expect(triggerTask).toHaveBeenCalledWith('activate_membership', {
      login: 'ada',
      githubUserId: '999',
      gitOrganizationId: 'org-1',
    });
    expect(result.alreadyOrgMember).toBe(true);
  });

  it.each(['ASSISTANT', 'TEACHER', 'OWNER'] as const)(
    'is idempotent per role: an existing %s membership short-circuits before any GitHub write',
    async role => {
      userFindFirst.mockResolvedValue({ id: 'u-1', login: 'ada', name: 'Ada L' });
      findByClassroomAndUser.mockResolvedValue({ id: 'm-1', role });

      const result = await staff.addStaff({
        actor: null,
        classroomId: 'class-1',
        login: 'ada',
        role,
      });

      expect(findByClassroomAndUser).toHaveBeenCalledWith('class-1', 'u-1', role);
      expect(result).toMatchObject({ created: false, alreadyExists: true, userId: 'u-1', role });
      expect(getUserByLogin).not.toHaveBeenCalled();
      expect(ensureClassroomTeam).not.toHaveBeenCalled();
      expect(inviteToOrganization).not.toHaveBeenCalled();
      expect(membershipCreate).not.toHaveBeenCalled();
    }
  );

  it('matches the stored login case-insensitively', async () => {
    userFindFirst.mockResolvedValue({ id: 'u-1', login: 'ada', name: 'Ada L' });
    findByClassroomAndUser.mockResolvedValue({ id: 'm-1', role: 'ASSISTANT' });

    await staff.addStaff({ actor: null, classroomId: 'class-1', login: 'Ada', role: 'ASSISTANT' });

    expect(userFindFirst.mock.calls[0][0].where).toEqual(usernameWhere('Ada'));
  });

  it('leaves an existing user record untouched: no user is created or rewritten', async () => {
    accountFindUnique.mockResolvedValue(storedAccount());
    findByClassroomAndUser.mockResolvedValue(null);

    const result = await staff.addStaff({
      actor: null,
      classroomId: 'class-1',
      login: 'ada',
      role: 'ASSISTANT',
      name: 'Ada Lovelace',
    });

    // Adding someone as staff must not rewrite any field of a user row that
    // already exists — the supplied name only applies to a newly created user.
    expect(userCreate).not.toHaveBeenCalled();
    expect(accountUpdate).not.toHaveBeenCalled();
    expect(result).toMatchObject({ created: true, userId: 'u-1', name: 'Ada L' });
  });

  it('re-checks with the canonical casing after resolution and skips the GitHub writes', async () => {
    // The caller typed 'Ada'; nothing matches until the provider hands back the
    // canonical 'ada', which the second lookup finds with a live membership.
    getUserByLogin.mockResolvedValue({ id: 999, login: 'ada', name: 'Ada L' });
    accountFindUnique.mockResolvedValue(storedAccount('999'));
    findByClassroomAndUser.mockResolvedValue({ id: 'm-1', role: 'ASSISTANT' });

    const result = await staff.addStaff({
      actor: null,
      classroomId: 'class-1',
      login: 'Ada',
      role: 'ASSISTANT',
    });

    expect(result).toMatchObject({ created: false, alreadyExists: true, userId: 'u-1' });
    // Resolution itself is required (it is what yields the canonical casing),
    // but nothing may be written to GitHub afterwards.
    expect(getUserByLogin).toHaveBeenCalledWith('Ada');
    expect(ensureClassroomTeam).not.toHaveBeenCalled();
    expect(addTeamMember).not.toHaveBeenCalled();
    expect(inviteToOrganization).not.toHaveBeenCalled();
    expect(membershipCreate).not.toHaveBeenCalled();
  });

  it('refuses when the stored row is keyed to a different provider account', async () => {
    // No account carries the resolved provider id, but one stores the username.
    accountFindFirst.mockResolvedValue(storedAccount('111'));

    await expect(
      staff.addStaff({ actor: null, classroomId: 'class-1', login: 'ada', role: 'ASSISTANT' })
    ).rejects.toMatchObject({ code: 'login_conflict' });
    expect(ensureClassroomTeam).not.toHaveBeenCalled();
    expect(userCreate).not.toHaveBeenCalled();
    expect(accountUpdate).not.toHaveBeenCalled();
  });

  it('maps only a 404 to git_user_not_found and propagates everything else', async () => {
    const rateLimited = Object.assign(new Error('API rate limit exceeded'), { status: 403 });
    getUserByLogin.mockRejectedValue(rateLimited);

    await expect(
      staff.addStaff({ actor: null, classroomId: 'class-1', login: 'ada', role: 'ASSISTANT' })
    ).rejects.toThrow('API rate limit exceeded');
    expect(ensureClassroomTeam).not.toHaveBeenCalled();

    getUserByLogin.mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 }));
    await expect(
      staff.addStaff({ actor: null, classroomId: 'class-1', login: 'ada', role: 'ASSISTANT' })
    ).rejects.toMatchObject({ code: 'git_user_not_found' });
  });

  it('reports already-exists when the membership row turns up on create', async () => {
    membershipCreate.mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }));

    const result = await staff.addStaff({
      actor: null,
      classroomId: 'class-1',
      login: 'ada',
      role: 'ASSISTANT',
    });

    expect(result).toMatchObject({ created: false, alreadyExists: true, userId: 'u-1' });
  });
});

/**
 * Where a co-owner added on Github is left when the add's own acceptance step
 * does not happen: the membership stays pending, and adding them again sends
 * nothing (the class picker is what sends the invite again or accepts them).
 */
describe('staff.addStaff: a co-owner on Github', () => {
  beforeEach(() => {
    findByClassroomAndUser.mockResolvedValue(null);
    membershipCreate.mockResolvedValue({ id: 'm-owner' });
    inviteToOrganization.mockResolvedValue(undefined);
    addTeamMember.mockResolvedValue(undefined);
    triggerTask.mockResolvedValue({ id: 'run-1' });
  });

  /** Ada already holds the OWNER row the first add created. */
  const ownerRowExists = () => {
    userFindFirst.mockResolvedValue({ id: 'u-1', login: 'ada', name: 'Ada L' });
    findByClassroomAndUser.mockResolvedValue({
      id: 'm-owner',
      role: 'OWNER',
      has_accepted_invite: false,
    });
  };

  it('keeps the membership pending when the organization invite cannot be sent', async () => {
    inviteToOrganization.mockRejectedValue(Object.assign(new Error('boom'), { status: 502 }));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await staff.addStaff({
      actor: null,
      classroomId: 'class-1',
      login: 'ada',
      role: 'OWNER',
    });

    // The add goes on: the row is written pending (the column's default),
    // and nothing is queued to accept it.
    expect(result).toMatchObject({ created: true, role: 'OWNER', alreadyOrgMember: false });
    expect(membershipCreate).toHaveBeenCalledWith({
      data: { classroom_id: 'class-1', user_id: 'u-1', role: 'OWNER' },
    });
    expect(triggerTask).not.toHaveBeenCalled();
    expect(updateById).not.toHaveBeenCalled();
    logged.mockRestore();

    // Adding them again answers "already there" before any Github call.
    vi.clearAllMocks();
    ownerRowExists();
    const again = await staff.addStaff({
      actor: null,
      classroomId: 'class-1',
      login: 'ada',
      role: 'OWNER',
    });
    expect(again).toMatchObject({ created: false, alreadyExists: true });
    expect(inviteToOrganization).not.toHaveBeenCalled();
    expect(triggerTask).not.toHaveBeenCalled();
  });

  it('makes the add when an organization member cannot be activated, and reports it', async () => {
    isUserMemberOfOrganization.mockResolvedValue(true);
    const failure = new Error('trigger down');
    triggerTask.mockRejectedValue(failure);
    auditCreate.mockResolvedValue({ id: 'row-1' });

    const result = await staff.addStaff({
      actor: { userId: 'owner-1', role: 'OWNER', tool: 'web:staff.create' },
      classroomId: 'class-1',
      login: 'ada',
      role: 'OWNER',
    });

    // The add stands: the row is written (pending), the team add happened,
    // and the caller is told it was created.
    expect(membershipCreate).toHaveBeenCalledWith({
      data: { classroom_id: 'class-1', user_id: 'u-1', role: 'OWNER' },
    });
    expect(addTeamMember).toHaveBeenCalledWith('cs1-org', 'cs1-25f-assistants', 'ada');
    expect(updateById).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      created: true,
      alreadyExists: false,
      role: 'OWNER',
      alreadyOrgMember: true,
      activationQueued: false,
      audit: { written: 1, missed: 0 },
    });
    // Its STAFF / CREATE row, as for any other add, saying the activation
    // was not queued.
    expect(auditCreate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        user_id: 'owner-1',
        classroom_id: 'class-1',
        action: 'CREATE',
        resource_type: 'STAFF',
        resource_id: 'u-1',
        data: expect.objectContaining({
          tool: 'web:staff.create',
          role: 'OWNER',
          already_org_member: true,
          activation_queued: false,
        }),
      })
    );
    // Reported with ids only.
    expect(reportErrorMock).toHaveBeenCalledExactlyOnceWith(failure, {
      surface: 'staff.activate',
      tags: { classroom_id: 'class-1', user_id: 'u-1' },
    });
  });

  it('says nothing of the activation when it was queued', async () => {
    isUserMemberOfOrganization.mockResolvedValue(true);
    auditCreate.mockResolvedValue({ id: 'row-1' });

    const result = await staff.addStaff({
      actor: { userId: 'owner-1', role: 'OWNER', tool: 'web:staff.create' },
      classroomId: 'class-1',
      login: 'ada',
      role: 'OWNER',
    });

    expect(triggerTask).toHaveBeenCalledTimes(1);
    expect(result).not.toHaveProperty('activationQueued');
    expect(auditCreate.mock.calls[0][0].data).not.toHaveProperty('activation_queued');
    expect(reportErrorMock).not.toHaveBeenCalled();
  });

  it.each([
    [
      'the team add',
      () => addTeamMember.mockRejectedValue(Object.assign(new Error('nope'), { status: 500 })),
    ],
    ['the membership write', () => membershipCreate.mockRejectedValue(new Error('db down'))],
  ])('a failure at %s still fails the add and records nothing', async (_step, fail) => {
    isUserMemberOfOrganization.mockResolvedValue(true);
    auditCreate.mockResolvedValue({ id: 'row-1' });
    fail();

    await expect(
      staff.addStaff({
        actor: { userId: 'owner-1', role: 'OWNER', tool: 'web:staff.create' },
        classroomId: 'class-1',
        login: 'ada',
        role: 'OWNER',
      })
    ).rejects.toThrow();

    expect(triggerTask).not.toHaveBeenCalled();
    expect(auditCreate).not.toHaveBeenCalled();
    expect(reportErrorMock).not.toHaveBeenCalled();
  });
});

describe('staff.updateStaff', () => {
  it.each(['ASSISTANT', 'TEACHER'] as const)(
    'updates the %s membership row specifically',
    async role => {
      userFindFirst.mockResolvedValue({ id: 'u-1', login: 'ada' });
      findByClassroomAndUser.mockResolvedValue({ id: 'm-1', role });

      await staff.updateStaff({
        actor: null,
        classroomId: 'class-1',
        login: 'ada',
        role,
        isGrader: true,
      });

      // Role-scoped lookup — a multi-role user must not have another row updated.
      expect(findByClassroomAndUser).toHaveBeenCalledWith('class-1', 'u-1', role);
      expect(updateById).toHaveBeenCalledWith('m-1', { is_grader: true });
    }
  );

  it('leaves a flag already at that value as it is, and reports no change', async () => {
    userFindFirst.mockResolvedValue({ id: 'u-1', login: 'ada' });
    findByClassroomAndUser.mockResolvedValue({ id: 'm-1', role: 'ASSISTANT', is_grader: true });

    const result = await staff.updateStaff({
      actor: null,
      classroomId: 'class-1',
      login: 'ada',
      role: 'ASSISTANT',
      isGrader: true,
    });

    expect(updateById).not.toHaveBeenCalled();
    expect(result).toMatchObject({ changed: false, audit: { written: 0, missed: 0 } });
  });

  it('refuses is_grader on an OWNER membership before touching anything', async () => {
    // is_grader is a grading-pool flag; the RANDOM pool draws from ASSISTANT +
    // TEACHER only, so setting it on an OWNER row would set a flag nothing reads.
    await expect(
      staff.updateStaff({
        actor: null,
        classroomId: 'class-1',
        login: 'ada',
        role: 'OWNER',
        isGrader: true,
      })
    ).rejects.toMatchObject({ code: 'grader_flag_invalid' });
    expect(userFindFirst).not.toHaveBeenCalled();
    expect(updateById).not.toHaveBeenCalled();
  });

  it('throws staff_not_found when the user holds no membership at that role here', async () => {
    userFindFirst.mockResolvedValue({ id: 'u-1', login: 'ada' });
    findByClassroomAndUser.mockResolvedValue(null);

    await expect(
      staff.updateStaff({
        actor: null,
        classroomId: 'class-1',
        login: 'ada',
        role: 'ASSISTANT',
        isGrader: true,
      })
    ).rejects.toMatchObject({ code: 'staff_not_found' });
    expect(updateById).not.toHaveBeenCalled();
  });

  it('resolves the login the way addStaff stored it: case-insensitively', async () => {
    // addStaff stores the canonical casing the provider returns, which is often
    // not what the caller typed, so 'ada' has to find the row stored as 'Ada'.
    userFindFirst.mockResolvedValue({ id: 'u-1', login: 'Ada' });
    findByClassroomAndUser.mockResolvedValue({ id: 'm-1', role: 'ASSISTANT' });

    await staff.updateStaff({
      actor: null,
      classroomId: 'class-1',
      login: '@ada',
      role: 'ASSISTANT',
      isGrader: true,
    });

    expect(userFindFirst.mock.calls[0][0].where).toEqual(usernameWhere('ada'));
    expect(updateById).toHaveBeenCalledWith('m-1', { is_grader: true });
  });
});

describe('staff.removeStaff', () => {
  it.each(['ASSISTANT', 'TEACHER'] as const)(
    'builds the %s task payload from DB records and returns the run handle',
    async role => {
      userFindFirst.mockResolvedValue({ id: 'u-1', login: 'ada' });
      findByClassroomAndUser.mockResolvedValue({ id: 'm-1', has_accepted_invite: true });

      const result = await staff.removeStaff({
        actor: null,
        classroomId: 'class-1',
        login: 'ada',
        role,
      });

      expect(triggerTask).toHaveBeenCalledWith('remove_user_from_organization', {
        payload: {
          // has_accepted_invite comes from the MEMBERSHIP, not the user record.
          user: { id: 'u-1', login: 'ada', has_accepted_invite: true },
          // Field by field: the classroom id and slug the task needs for the
          // team name and the membership delete, and the git-org fields the
          // provider factory resolves — not the loaded records themselves.
          gitOrganization: {
            id: 'org-1',
            login: 'cs1-org',
            provider: 'GITHUB',
            github_installation_id: null,
            base_url: null,
            gitlab_connection_id: null,
            gitlab_instance_id: null,
            provider_id: null,
          },
          classroom: { id: 'class-1', slug: 'cs1-25f' },
          role,
          actorUserId: null,
        },
      });
      expect(result).toEqual({ userId: 'u-1', login: 'ada', role, runId: 'run-1' });
      // Only OWNER removals need the owner-count guard.
      expect(membershipCount).not.toHaveBeenCalled();
    }
  );

  it.each(['ASSISTANT', 'TEACHER', 'OWNER'] as const)(
    'looks the %s membership up at that role specifically',
    async role => {
      userFindFirst.mockResolvedValue({ id: 'u-1', login: 'ada' });
      findByClassroomAndUser.mockResolvedValue({ id: 'm-1', has_accepted_invite: true });

      const result = await staff.removeStaff({
        actor: null,
        classroomId: 'class-1',
        login: 'ada',
        role,
      });

      // Role-scoped: the other roles this user holds here are never the target.
      expect(findByClassroomAndUser).toHaveBeenCalledWith('class-1', 'u-1', role);
      // The role travels through to the task and back to the caller unchanged.
      const { payload } = triggerTask.mock.calls[0][1] as { payload: { role: string } };
      expect(payload.role).toBe(role);
      expect(result.role).toBe(role);
    }
  );

  it('refuses to remove a user who does not hold that role in this classroom', async () => {
    userFindFirst.mockResolvedValue({ id: 'u-1', login: 'ada' });
    findByClassroomAndUser.mockResolvedValue(null);

    await expect(
      staff.removeStaff({ actor: null, classroomId: 'class-1', login: 'ada', role: 'ASSISTANT' })
    ).rejects.toMatchObject({ code: 'staff_not_found' });
    expect(triggerTask).not.toHaveBeenCalled();
  });

  it('resolves the login the way addStaff stored it: case-insensitively', async () => {
    userFindFirst.mockResolvedValue({ id: 'u-1', login: 'Ada' });
    findByClassroomAndUser.mockResolvedValue({ id: 'm-1', has_accepted_invite: true });

    await staff.removeStaff({
      actor: null,
      classroomId: 'class-1',
      login: '@ada',
      role: 'ASSISTANT',
    });

    expect(userFindFirst.mock.calls[0][0].where).toEqual(usernameWhere('ada'));
  });

  it('refuses to remove the LAST owner before anything is queued', async () => {
    userFindFirst.mockResolvedValue({ id: 'u-1', login: 'ada' });
    findByClassroomAndUser.mockResolvedValue({ id: 'm-1', has_accepted_invite: true });
    // No OTHER accepted owner: a pending co-owner invitation does not count.
    membershipCount.mockResolvedValue(0);

    await expect(
      staff.removeStaff({ actor: null, classroomId: 'class-1', login: 'ada', role: 'OWNER' })
    ).rejects.toMatchObject({ code: 'last_owner' });

    expect(membershipCount).toHaveBeenCalledWith({
      where: {
        classroom_id: 'class-1',
        role: 'OWNER',
        id: { not: 'm-owner' },
        has_accepted_invite: true,
      },
    });
    // The removal is fire-and-forget, so the guard MUST run before the trigger —
    // otherwise the failure would surface inside the task and the caller would
    // have been told the removal succeeded.
    expect(triggerTask).not.toHaveBeenCalled();
  });

  it("hands the run the owner's actor, so the run records the completed removal", async () => {
    userFindFirst.mockResolvedValue({ id: 'u-1', login: 'ada' });
    findByClassroomAndUser.mockResolvedValue({ id: 'm-1', has_accepted_invite: true });
    const actor = {
      userId: 'owner-1',
      role: 'OWNER' as const,
      tool: 'web:staff.remove',
      impersonatedBy: 'admin-1',
    };

    await staff.removeStaff({ actor, classroomId: 'class-1', login: 'ada', role: 'ASSISTANT' });

    const { payload } = triggerTask.mock.calls[0][1] as { payload: Record<string, unknown> };
    expect(payload.auditActor).toEqual(actor);
    expect(payload.actorUserId).toBe('owner-1');
    expect(payload.impersonatedBy).toBe('admin-1');
  });

  it('sends the task only the fields it reads', async () => {
    // classroom.findById returns the classroom WITH its settings row and its
    // git organization. The task reads the classroom id/slug and the git-org
    // fields the provider factory resolves; run payloads are stored and
    // rendered by the task runner, so nothing else travels with them.
    classroomFindById.mockResolvedValue({
      ...CLASSROOM,
      git_organization: { ...CLASSROOM.git_organization, access_token: 'glpat-secret' },
      settings: {
        openai_api_key: 'sk-secret',
        anthropic_api_key: 'sk-ant-secret',
        llm_model: 'claude',
      },
      tags: [],
    });
    userFindFirst.mockResolvedValue({ id: 'u-1', login: 'ada' });
    findByClassroomAndUser.mockResolvedValue({ id: 'm-1', has_accepted_invite: true });

    await staff.removeStaff({
      actor: null,
      classroomId: 'class-1',
      login: 'ada',
      role: 'ASSISTANT',
    });

    const { payload } = triggerTask.mock.calls[0][1] as { payload: Record<string, unknown> };
    expect(Object.keys(payload).sort()).toEqual([
      'actorUserId',
      'classroom',
      'gitOrganization',
      'role',
      'user',
    ]);
    expect(Object.keys(payload.classroom as object)).toEqual(['id', 'slug']);
    expect(Object.keys(payload.gitOrganization as object).sort()).toEqual([
      'base_url',
      'github_installation_id',
      'gitlab_connection_id',
      'gitlab_instance_id',
      'id',
      'login',
      'provider',
      'provider_id',
    ]);
    expect(JSON.stringify(payload)).not.toMatch(/secret/);
  });

  it('removes a non-last owner normally', async () => {
    userFindFirst.mockResolvedValue({ id: 'u-1', login: 'ada' });
    findByClassroomAndUser.mockResolvedValue({ id: 'm-1', has_accepted_invite: true });
    membershipCount.mockResolvedValue(2);

    const result = await staff.removeStaff({
      actor: null,
      classroomId: 'class-1',
      login: 'ada',
      role: 'OWNER',
    });

    expect(triggerTask).toHaveBeenCalledWith(
      'remove_user_from_organization',
      expect.objectContaining({ payload: expect.objectContaining({ role: 'OWNER' }) })
    );
    expect(result).toEqual({ userId: 'u-1', login: 'ada', role: 'OWNER', runId: 'run-1' });
  });
});

describe('the staff role is checked at runtime', () => {
  // StaffRole is a TYPE and is gone at runtime, so a caller that is not the MCP
  // schema — a script, a future route — can hand these functions any string.
  // STUDENT memberships belong to the roster service and must not be creatable,
  // flaggable or deletable through this path.
  const notStaff = ['STUDENT', 'owner', ''] as const;

  it.each(notStaff)('addStaff refuses %s before doing anything', async role => {
    await expect(
      staff.addStaff({ actor: null, classroomId: 'class-1', login: 'ada', role: role as never })
    ).rejects.toMatchObject({ code: 'invalid_role' });
    expect(classroomFindById).not.toHaveBeenCalled();
    expect(membershipCreate).not.toHaveBeenCalled();
  });

  it.each(notStaff)('updateStaff refuses %s before doing anything', async role => {
    await expect(
      staff.updateStaff({
        actor: null,
        classroomId: 'class-1',
        login: 'ada',
        role: role as never,
        isGrader: true,
      })
    ).rejects.toMatchObject({ code: 'invalid_role' });
    expect(updateById).not.toHaveBeenCalled();
  });

  it.each(notStaff)('removeStaff refuses %s before anything is queued', async role => {
    await expect(
      staff.removeStaff({ actor: null, classroomId: 'class-1', login: 'ada', role: role as never })
    ).rejects.toMatchObject({ code: 'invalid_role' });
    expect(triggerTask).not.toHaveBeenCalled();
  });
});
