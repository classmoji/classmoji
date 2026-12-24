/**
 * What the classroom picker (/select-organization) returns.
 *
 * The page reads a membership's id, role, invite state and pin, and its
 * classroom's own fields with the git organization's id, provider, login and
 * avatar, so that is what each membership holds. The page takes the signed-in
 * user from the root.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const GIT_ORG = {
  id: 'org-1',
  provider: 'GITHUB',
  provider_id: '4242',
  login: 'test-org',
  base_url: null,
  github_installation_id: '999',
  access_token: null,
  avatar_url: 'https://avatars.githubusercontent.com/u/4242?v=4',
};

const OWNER_ROW = {
  id: 'mem-owner',
  classroom_id: 'class-1',
  user_id: 'owner-1',
  role: 'OWNER',
  comment: null,
  letter_grade: null,
};

const CLASSROOM = {
  id: 'class-1',
  slug: 'test-class',
  name: 'Test Class',
  status: 'ACTIVE',
  is_archived: false,
  is_example: false,
  // Classroom columns the picker never sends.
  join_code: 'JOIN-CODE-1',
  plan_owner_id: 'owner-1',
  created_by: 'owner-1',
  created_at: new Date('2026-01-01T00:00:00Z'),
  updated_at: new Date('2026-01-02T00:00:00Z'),
  git_organization: GIT_ORG,
  memberships: [OWNER_ROW],
  _count: { repositories: 2 },
};

const OWN_ROW = {
  id: 'mem-1',
  classroom_id: 'class-1',
  user_id: 'user-1',
  role: 'STUDENT',
  is_grader: false,
  has_accepted_invite: true,
  comment: null,
  letter_grade: null,
  pin_order: 2,
  tour_completed_at: null,
};

const SERVICE_USER = {
  id: 'user-1',
  login: 'student-login',
  name: 'Student',
  email: 'student@example.edu',
  emailVerified: true,
  classroom_memberships: [{ ...OWN_ROW, classroom: CLASSROOM }],
  memberships: [
    {
      ...OWN_ROW,
      classroom: CLASSROOM,
      organization: {
        ...CLASSROOM,
        login: CLASSROOM.slug,
        assignments: { _count: 2 },
        memberships: [OWNER_ROW],
      },
    },
  ],
};

// A Github-connected account by default, so the picker lists classrooms.
const accountFindMany = vi.fn();
const findById = vi.fn();
const findForAddress = vi.fn();
const findByLink = vi.fn();

vi.mock('@classmoji/auth/server', () => ({
  getAuthSession: vi.fn(async () => ({
    userId: 'user-1',
    token: 'ghu_token',
    session: { session: { id: 'sess-1' } },
  })),
  clearRevokedToken: vi.fn(),
}));
// The browser auth client: the page's buttons use it, the loader never does.
vi.mock('@classmoji/auth/client', () => ({ authClient: {} }));
vi.mock('@classmoji/auth/invite-token', () => ({
  verifyInviteToken: vi.fn(() => null),
  verifyStaffInviteToken: vi.fn(() => null),
  signStaffInviteToken: (link: { inviteId: string }) => `link-for-${link.inviteId}`,
}));
vi.mock('~/utils/helpers', () => ({ checkAuth: (fn: unknown) => fn }));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    user: { findById: (...a: unknown[]) => findById(...a), findProviderUsernames: vi.fn() },
    // The Free plan's one-active-class rule has its own tests; here there is room.
    classroomLifecycle: {
      allowanceFor: vi.fn(async () => ({ limit: 1, active: [], canCreate: true })),
      assertCanCreateActive: vi.fn(async () => {}),
      isActiveClassroomLimitError: () => false,
    },
    classroomInvite: {
      claimPendingInvites: vi.fn(async () => ({ claimed: 0 })),
      claimInviteByToken: vi.fn(async () => ({ claimed: false })),
    },
    staffInvite: {
      findForAddress: (...a: unknown[]) => findForAddress(...a),
      findByLink: (...a: unknown[]) => findByLink(...a),
    },
    audit: { record: vi.fn(async () => ({ written: true })) },
  },
  GitHubProvider: { getUserOctokit: vi.fn() },
  getGitProvider: vi.fn(),
  ensureClassroomTeam: vi.fn(),
  notificationService: { getForBell: vi.fn(async () => ({ items: [], unreadCount: 0 })) },
  pendingSurveyQuestions: vi.fn(async () => []),
}));
vi.mock('@classmoji/database', () => ({
  default: () => ({
    account: { findMany: (...a: unknown[]) => accountFindMany(...a) },
    // No pending Gitlab course memberships to activate.
    classroomMembership: { findMany: vi.fn(async () => []) },
  }),
}));
vi.mock('@trigger.dev/sdk', () => ({ tasks: {} }));

// Only the loader is under test; the view layer only needs to import.
vi.mock('antd', () => ({ Modal: () => null, Button: () => null }));
vi.mock('@classmoji/ui-components', () => ({
  useCallout: vi.fn(),
  Button: () => null,
  IconGithub: () => null,
}));
vi.mock('~/hooks', () => ({ useUser: vi.fn(), useDisclosure: vi.fn(), useGlobalFetcher: vi.fn() }));
vi.mock('~/store', () => ({ default: vi.fn() }));
vi.mock('~/components/features/landing', () => ({ ClassroomsLandingScreen: () => null }));
vi.mock('~/components/features/survey', () => ({ SurveyPrompt: () => null }));
vi.mock('~/components', () => ({ BannerDismissButton: () => null }));

const { loader } = await import('../route.tsx');

beforeEach(() => {
  vi.clearAllMocks();
  accountFindMany.mockResolvedValue([{ provider_id: 'github', email: null }]);
  findById.mockResolvedValue(SERVICE_USER);
  findForAddress.mockResolvedValue([]);
  findByLink.mockResolvedValue(null);
});

const runLoader = async () =>
  (await loader({
    request: new Request('http://localhost/select-organization'),
  } as unknown as Parameters<typeof loader>[0])) as Record<string, unknown>;

describe('select-organization payload', () => {
  it('returns the fields the picker reads', async () => {
    const data = (await loader({
      request: new Request('http://localhost/select-organization'),
    } as unknown as Parameters<typeof loader>[0])) as Record<string, unknown>;

    expect(Object.keys(data).sort()).toEqual(
      [
        // Classroom id -> Github's accept page, for this viewer's own invites.
        'acceptUrls',
        // The viewer's own Free-plan allowance (their classes only).
        'activeClassAllowance',
        'gitMode',
        // Staff invitations: the cards, the one a link opens, a link that is closed.
        'staffInvites',
        'openInvite',
        'inviteClosed',
        'githubAppName',
        // Connect Github answered that the account is on another Classmoji account.
        'githubElsewhere',
        'inviteEmailMismatch',
        'linkError',
        'membershipRoles',
        'memberships',
        'notifications',
        'surveyQuestions',
        'unreadCount',
      ].sort()
    );

    const [membership] = data.memberships as Array<Record<string, unknown>>;
    expect(Object.keys(membership).sort()).toEqual(
      ['has_accepted_invite', 'id', 'organization', 'pin_order', 'role'].sort()
    );
    expect(membership).toMatchObject({
      id: 'mem-1',
      role: 'STUDENT',
      has_accepted_invite: true,
      pin_order: 2,
    });

    const organization = membership.organization as Record<string, unknown>;
    expect(Object.keys(organization).sort()).toEqual(
      [
        '_count',
        'assignments',
        'created_at',
        'git_organization',
        'id',
        'is_archived',
        'is_example',
        'login',
        'name',
        'slug',
        'status',
        'updated_at',
      ].sort()
    );
    expect(organization).toMatchObject({
      id: 'class-1',
      login: 'test-class',
      name: 'Test Class',
      status: 'ACTIVE',
      is_archived: false,
    });
    expect(organization.git_organization).toEqual({
      id: 'org-1',
      provider: 'GITHUB',
      provider_id: '4242',
      login: 'test-org',
      avatar_url: 'https://avatars.githubusercontent.com/u/4242?v=4',
      base_url: null,
    });
  });
});

describe('select-organization before a Github or Gitlab account is connected', () => {
  beforeEach(() => {
    accountFindMany.mockResolvedValue([]);
  });

  it('still lists the classrooms they were invited to', async () => {
    findById.mockResolvedValue({
      ...SERVICE_USER,
      memberships: SERVICE_USER.memberships.map(m => ({ ...m, has_accepted_invite: false })),
    });

    const data = await runLoader();

    expect(data).not.toHaveProperty('needsGithub');
    expect(data.memberships).toHaveLength(1);
    expect((data.memberships as Array<Record<string, unknown>>)[0]).toMatchObject({
      id: 'mem-1',
      has_accepted_invite: false,
    });
  });

  it('claims email invites before deciding there is nothing to show', async () => {
    const { ClassmojiService } = await import('@classmoji/services');
    findById.mockResolvedValueOnce({ ...SERVICE_USER, memberships: [] }).mockResolvedValueOnce({
      ...SERVICE_USER,
      memberships: SERVICE_USER.memberships.map(m => ({ ...m, has_accepted_invite: false })),
    });
    vi.mocked(ClassmojiService.classroomInvite.claimPendingInvites).mockResolvedValueOnce({
      claimed: 1,
      classroomIds: ['class-1'],
      audit: { written: 1, missed: 0 },
    });

    const data = await runLoader();

    // Each membership the claim creates is recorded for the person themselves.
    expect(ClassmojiService.classroomInvite.claimPendingInvites).toHaveBeenCalledWith('user-1', {
      tool: 'web:roster.invite_email',
      impersonatedBy: null,
    });
    expect(data.memberships).toHaveLength(1);
  });

  it('under View as, the claim names the admin viewing as them', async () => {
    const { getAuthSession } = await import('@classmoji/auth/server');
    const { ClassmojiService } = await import('@classmoji/services');
    vi.mocked(getAuthSession).mockResolvedValueOnce({
      userId: 'user-1',
      token: 'ghu_token',
      session: { session: { id: 'sess-1', impersonatedBy: 'admin-1' } },
    } as never);

    await runLoader();

    expect(ClassmojiService.classroomInvite.claimPendingInvites).toHaveBeenCalledExactlyOnceWith(
      'user-1',
      { tool: 'web:roster.invite_email', impersonatedBy: 'admin-1' }
    );
  });

  it('asks them to connect when they belong to no classroom', async () => {
    findById.mockResolvedValue({ ...SERVICE_USER, memberships: [] });

    const data = await runLoader();

    expect(data).toEqual({
      needsGithub: true,
      linkError: null,
      githubElsewhere: false,
      inviteClosed: null,
    });
  });
});

/**
 * #849: a student who registered first, with an address other than the
 * invited one, opens the invite link. The verified token claims that one
 * invite.
 */
describe('select-organization with an invite link for another address', () => {
  const TOKEN = { email: 'ada@school.edu', classroomId: 'class-x' };
  const runWithInvite = async () =>
    (await loader({
      request: new Request('http://localhost/select-organization?invite=tok'),
    } as unknown as Parameters<typeof loader>[0])) as Record<string, unknown>;

  beforeEach(async () => {
    const { verifyInviteToken } = await import('@classmoji/auth/invite-token');
    vi.mocked(verifyInviteToken).mockReturnValue(TOKEN);
  });

  it('claims the invite, audits it, and shows no mismatch', async () => {
    const { ClassmojiService } = await import('@classmoji/services');
    vi.mocked(ClassmojiService.classroomInvite.claimInviteByToken).mockResolvedValueOnce({
      claimed: true,
      classroomId: 'class-x',
      membershipId: 'mem-x',
      blocksLifted: 0,
    });
    findById.mockResolvedValueOnce(SERVICE_USER).mockResolvedValueOnce({
      ...SERVICE_USER,
      memberships: [
        ...SERVICE_USER.memberships,
        {
          ...SERVICE_USER.memberships[0],
          id: 'mem-x',
          classroom_id: 'class-x',
          has_accepted_invite: false,
          organization: { ...SERVICE_USER.memberships[0].organization, id: 'class-x' },
        },
      ],
    });

    const data = await runWithInvite();

    expect(ClassmojiService.classroomInvite.claimInviteByToken).toHaveBeenCalledWith(
      'user-1',
      TOKEN
    );
    expect(ClassmojiService.audit.record).toHaveBeenCalledWith({
      user_id: 'user-1',
      classroom_id: 'class-x',
      role: 'STUDENT',
      action: 'CREATE',
      resource_type: 'CLASSROOM_MEMBERSHIP',
      // The person by user id; their new membership beside it.
      resource_id: 'user-1',
      data: { tool: 'web:roster.invite_token', membership_id: 'mem-x' },
    });
    // No address in the audit row.
    expect(JSON.stringify(vi.mocked(ClassmojiService.audit.record).mock.calls)).not.toContain(
      'ada@school.edu'
    );
    expect(data.memberships).toHaveLength(2);
    expect(data.inviteEmailMismatch).toBeNull();
  });

  it('keeps the mismatch callout when the invite is gone, and audits nothing', async () => {
    const { ClassmojiService } = await import('@classmoji/services');

    const data = await runWithInvite();

    expect(ClassmojiService.audit.record).not.toHaveBeenCalled();
    expect(data.inviteEmailMismatch).toBe('ada@school.edu');
  });

  it('shows no callout to someone already in the invited classroom', async () => {
    findById.mockResolvedValue({
      ...SERVICE_USER,
      memberships: [
        {
          ...SERVICE_USER.memberships[0],
          classroom_id: 'class-x',
          organization: { ...SERVICE_USER.memberships[0].organization, id: 'class-x' },
        },
      ],
    });

    const data = await runWithInvite();

    expect(data.inviteEmailMismatch).toBeNull();
  });

  it('claims nothing for an expired or invalid token', async () => {
    const { verifyInviteToken } = await import('@classmoji/auth/invite-token');
    const { ClassmojiService } = await import('@classmoji/services');
    vi.mocked(verifyInviteToken).mockReturnValue(null);

    await runWithInvite();

    expect(ClassmojiService.classroomInvite.claimInviteByToken).not.toHaveBeenCalled();
  });

  it('claims nothing while viewing as someone', async () => {
    const { getAuthSession } = await import('@classmoji/auth/server');
    const { ClassmojiService } = await import('@classmoji/services');
    vi.mocked(getAuthSession).mockResolvedValueOnce({
      userId: 'user-1',
      token: 'ghu_token',
      session: { session: { id: 'sess-1', impersonatedBy: 'admin-1' } },
    } as never);

    await runWithInvite();

    expect(ClassmojiService.classroomInvite.claimInviteByToken).not.toHaveBeenCalled();
  });
});

/**
 * Neither invite claim can reach an account an LMS launch made: a confined
 * launch session reads as signed out here, and the account itself has no
 * address, so it is sent to registration (which refuses it) before any claim.
 */
describe('select-organization and an account an LMS launch made', () => {
  const runWithInvite = async () =>
    (await loader({
      request: new Request('http://localhost/select-organization?invite=tok'),
    } as unknown as Parameters<typeof loader>[0])) as unknown;

  beforeEach(async () => {
    const { verifyInviteToken } = await import('@classmoji/auth/invite-token');
    vi.mocked(verifyInviteToken).mockReturnValue({ email: 'ada@school.edu', classroomId: 'c-x' });
  });

  it('reads the session without allowConfined, so a launch session gets the sign-in page', async () => {
    const { getAuthSession } = await import('@classmoji/auth/server');
    const { ClassmojiService } = await import('@classmoji/services');
    // What getAuthSession answers a confined session that did not opt in.
    vi.mocked(getAuthSession).mockResolvedValueOnce(null);

    const res = await runWithInvite();

    expect(vi.mocked(getAuthSession).mock.calls[0]).toHaveLength(1);
    expect(res).toBeInstanceOf(Response);
    expect((res as Response).headers.get('Location')).toBe('/');
    expect(ClassmojiService.classroomInvite.claimPendingInvites).not.toHaveBeenCalled();
    expect(ClassmojiService.classroomInvite.claimInviteByToken).not.toHaveBeenCalled();
  });

  it('sends an account with no address to registration before either claim', async () => {
    const { ClassmojiService } = await import('@classmoji/services');
    findById.mockResolvedValue({
      ...SERVICE_USER,
      email: null,
      emailVerified: false,
      lti_created_at: new Date('2026-12-01T00:00:00Z'),
    });

    const res = await runWithInvite();

    expect(res).toBeInstanceOf(Response);
    expect((res as Response).headers.get('Location')).toMatch(/^\/registration\?invite=tok&/);
    expect(ClassmojiService.classroomInvite.claimPendingInvites).not.toHaveBeenCalled();
    expect(ClassmojiService.classroomInvite.claimInviteByToken).not.toHaveBeenCalled();
  });
});

/**
 * Staff invitations: a card for each sent to this person's confirmed address,
 * and a dialog for whoever a link brings. Loading the page changes nothing.
 */
describe('select-organization with a staff invitation', () => {
  const LINK = {
    inviteId: 'inv-1',
    classroomId: 'class-s',
    expiresAt: new Date(Date.now() + 60_000),
  };
  const INVITE = {
    id: 'inv-1',
    role: 'TEACHER',
    expires_at: LINK.expiresAt,
    invited_by: { name: 'Ada Lovelace' },
    classroom: {
      ...CLASSROOM,
      id: 'class-s',
      slug: 'staff-class',
      name: 'Staff Class',
      memberships: [],
      git_organization: { ...GIT_ORG, id: 'org-s' },
    },
  };
  const run = async (query = '?invite=tok') =>
    (await loader({
      request: new Request(`http://localhost/select-organization${query}`),
    } as unknown as Parameters<typeof loader>[0])) as Record<string, unknown>;

  beforeEach(async () => {
    const { verifyInviteToken, verifyStaffInviteToken } =
      await import('@classmoji/auth/invite-token');
    vi.mocked(verifyInviteToken).mockReturnValue(null);
    vi.mocked(verifyStaffInviteToken).mockImplementation(token => (token === 'tok' ? LINK : null));
  });

  it('opens the dialog for whoever the link brings', async () => {
    findByLink.mockResolvedValue(INVITE);
    const data = await run();

    expect(findByLink).toHaveBeenCalledExactlyOnceWith(LINK);
    expect(data).toMatchObject({
      inviteClosed: null,
      staffInvites: [],
      openInvite: {
        token: 'tok',
        role: 'TEACHER',
        invitedBy: 'Ada Lovelace',
        className: 'Staff Class',
        provider: 'GITHUB',
        gitAccount: 'ready',
        notOpenYet: false,
      },
    });
    // Nothing of the class or the invited address beyond that.
    expect(Object.keys(data.openInvite as object).sort()).toEqual(
      [
        'token',
        'role',
        'invitedBy',
        'className',
        'provider',
        'gitlabHost',
        'gitAccount',
        'notOpenYet',
      ].sort()
    );
    // It is no role of theirs yet, anywhere on the page.
    expect(data.membershipRoles).toEqual({ 'class-1': ['STUDENT'] });
  });

  it('says a class that is not published opens later, except to a co-owner', async () => {
    const classroom = { ...INVITE.classroom, status: 'UNPUBLISHED' };
    findByLink.mockResolvedValue({ ...INVITE, classroom });
    expect((await run()).openInvite).toMatchObject({ notOpenYet: true });
    findByLink.mockResolvedValue({ ...INVITE, role: 'OWNER', classroom });
    expect((await run()).openInvite).toMatchObject({ notOpenYet: false });
  });

  it('gives a card to the invited address, with the link that opens it', async () => {
    findForAddress.mockResolvedValue([
      INVITE,
      { ...INVITE, id: 'inv-2', expires_at: new Date(Date.now() - 1000) },
    ]);
    const data = await run('');

    expect(findForAddress).toHaveBeenCalledExactlyOnceWith('user-1');
    expect(data).toMatchObject({ openInvite: null, inviteClosed: null });
    const cards = data.staffInvites as Array<Record<string, unknown>>;
    expect(cards.map(c => c.token)).toEqual(['link-for-inv-1', null]);
    expect(cards[0]).toMatchObject({
      invitedBy: 'Ada Lovelace',
      membership: { id: 'inv-1', role: 'TEACHER', organization: { id: 'class-s' } },
    });
    // The same allowlist as any other class on the page.
    expect(JSON.stringify(cards)).not.toContain('JOIN-CODE-1');
    expect(data.memberships).toHaveLength(1);
  });

  it('says a link that opens nothing no longer works', async () => {
    expect(await run()).toMatchObject({ openInvite: null, inviteClosed: 'closed' });
    // Expired, or not one of ours.
    expect(await run('?invite=old')).toMatchObject({ openInvite: null, inviteClosed: 'closed' });
  });

  it('tells someone on that staff already that the link adds nothing', async () => {
    findById.mockResolvedValue({
      ...SERVICE_USER,
      memberships: [
        {
          ...SERVICE_USER.memberships[0],
          role: 'TEACHER',
          organization: { ...SERVICE_USER.memberships[0].organization, id: 'class-s' },
        },
      ],
    });
    // Open, at the role they hold; and one cancelled or replaced since.
    for (const found of [INVITE, null]) {
      findByLink.mockResolvedValue(found);
      expect(await run()).toMatchObject({ openInvite: null, inviteClosed: 'member' });
    }
    // An open one for another role is offered.
    findByLink.mockResolvedValue({ ...INVITE, role: 'OWNER' });
    expect(await run()).toMatchObject({ openInvite: { role: 'OWNER' }, inviteClosed: null });
  });

  it('offers the merge only for a Github account that is on another Classmoji account', async () => {
    findById.mockResolvedValue({ ...SERVICE_USER, memberships: [] });
    const code = 'account_already_linked_to_different_user';
    expect(await run(`?connect=github&error=${code}`)).toMatchObject({ githubElsewhere: true });
    // Gitlab's connect answers with the same code: the plain message, no offer.
    const gitlab = await run(`?error=${code}`);
    expect(gitlab).toMatchObject({ githubElsewhere: false });
    expect(gitlab.linkError).toContain('already belongs to another Classmoji account');
    expect(await run('?connect=github&error=unable_to_link_account')).toMatchObject({
      githubElsewhere: false,
    });
  });

  it('shows none while viewing as someone: a card carries the link that accepts it', async () => {
    const { getAuthSession } = await import('@classmoji/auth/server');
    vi.mocked(getAuthSession).mockResolvedValueOnce({
      userId: 'user-1',
      token: 'ghu_token',
      session: { session: { id: 'sess-1', impersonatedBy: 'admin-1' } },
    } as never);
    findForAddress.mockResolvedValue([INVITE]);
    findByLink.mockResolvedValue(INVITE);
    expect(await run()).toMatchObject({ openInvite: null, staffInvites: [], inviteClosed: null });
    expect(findForAddress).not.toHaveBeenCalled();
    expect(findByLink).not.toHaveBeenCalled();
  });

  it('comes before connecting a Github or Gitlab account', async () => {
    accountFindMany.mockResolvedValue([]);
    findById.mockResolvedValue({ ...SERVICE_USER, memberships: [] });
    findByLink.mockResolvedValue(INVITE);
    expect(await run()).toMatchObject({ openInvite: { gitAccount: 'missing' } });
    findByLink.mockResolvedValue(null);
    expect(await run()).toEqual({
      needsGithub: true,
      linkError: null,
      githubElsewhere: false,
      inviteClosed: 'closed',
    });
  });

  it('sends someone who has not registered to registration with the link, and back', async () => {
    findById.mockResolvedValue({ ...SERVICE_USER, emailVerified: false });
    const response = (await run()) as unknown as Response;
    const to = new URL(response.headers.get('location')!, 'http://localhost');
    expect(to.pathname).toBe('/registration');
    expect(to.searchParams.get('invite')).toBe('tok');
    expect(to.searchParams.get('next')).toBe('/select-organization?invite=tok');
  });
});
