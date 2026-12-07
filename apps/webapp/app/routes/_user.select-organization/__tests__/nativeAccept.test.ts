/**
 * A git-less class's pending membership (a roster invite, a staff add) is
 * accepted only by the person clicking Accept in the picker (the action),
 * never by a page load:
 *
 *   - the loader never accepts one;
 *   - the action accepts only that person's pending rows in that class, every
 *     one of them (two roles), with a conditional write; a row already
 *     accepted changes nothing and writes no audit row;
 *   - refused under View as, and in a class that is not ACTIVE or is archived,
 *     each with a sentence, writing nothing;
 *   - an OWNER row accepted may claim the plan (`claimPlan`).
 *
 * `joinGitOrganization` runs for real; the database and services are stubbed.
 * The conditional write, the plan claim and the row are
 * `classroomMembership.acceptPendingInvite`'s, tested in the services package.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getAuthSession: vi.fn(),
  findById: vi.fn(),
  membershipLookup: vi.fn(),
  membershipFindMany: vi.fn(),
  acceptPendingInvite: vi.fn(),
  recordRefusal: vi.fn(),
  auditRecord: vi.fn(),
  addClassroomAuditLog: vi.fn(),
  autoSendGithubInvites: vi.fn(),
}));

vi.mock('@classmoji/auth/server', () => ({
  getAuthSession: (...a: unknown[]) => mocks.getAuthSession(...a),
  clearRevokedToken: vi.fn(),
}));
vi.mock('@classmoji/auth/client', () => ({ authClient: {} }));
vi.mock('@classmoji/auth/refusal-audit', () => ({
  recordRefusal: (...a: unknown[]) => mocks.recordRefusal(...a),
}));
vi.mock('@classmoji/auth/invite-token', () => ({ verifyInviteToken: vi.fn(() => null) }));
vi.mock('~/utils/helpers', () => ({
  // The real wrapper's shape: the session read, handed on as `user`.
  checkAuth: (fn: (args: unknown) => unknown) => async (args: { request: Request }) => {
    const authData = await mocks.getAuthSession(args.request);
    return fn({ ...args, user: { ...authData, id: authData.userId } });
  },
  addClassroomAuditLog: (...a: unknown[]) => mocks.addClassroomAuditLog(...a),
}));
vi.mock('../autoGithubInvites.server', () => ({
  autoSendGithubInvites: (...a: unknown[]) => mocks.autoSendGithubInvites(...a),
}));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    user: {
      findById: (...a: unknown[]) => mocks.findById(...a),
      findProviderUsernames: vi.fn(async () => new Map()),
    },
    classroomLifecycle: {
      allowanceFor: vi.fn(async () => ({ limit: 1, active: [], canCreate: true })),
      assertCanCreateActive: vi.fn(async () => {}),
      isActiveClassroomLimitError: () => false,
    },
    classroomInvite: {
      claimPendingInvites: vi.fn(async () => ({ claimed: 0 })),
      claimInviteByToken: vi.fn(async () => ({ claimed: false })),
    },
    classroomMembership: {
      updateById: vi.fn(async () => {
        throw new Error('a git-less accept must not write unconditionally');
      }),
      acceptPendingInvite: (...a: unknown[]) => mocks.acceptPendingInvite(...a),
    },
    audit: { record: (...a: unknown[]) => mocks.auditRecord(...a) },
  },
  GitHubProvider: { getUserOctokit: vi.fn() },
  getGitProvider: vi.fn(() => {
    throw new Error('a git-less accept must not ask for a git provider');
  }),
  ensureClassroomTeam: vi.fn(),
  notificationService: { getForBell: vi.fn(async () => ({ items: [], unreadCount: 0 })) },
  pendingSurveyQuestions: vi.fn(async () => []),
}));
vi.mock('@classmoji/database', () => ({
  GIT_IDENTITY: {},
  default: () => ({
    account: { findMany: vi.fn(async () => []) },
    classroomMembership: {
      // The action's first read (with the classroom) picks the row to accept;
      // a second, the native path's, lists the pending rows.
      findMany: (query: { include?: unknown }) =>
        query?.include ? mocks.membershipLookup(query) : mocks.membershipFindMany(query),
      updateManyAndReturn: vi.fn(async () => {
        throw new Error('the accept goes through acceptPendingInvite');
      }),
    },
  }),
}));
vi.mock('@trigger.dev/sdk', () => ({ tasks: { trigger: vi.fn() } }));

vi.mock('antd', () => ({ Modal: () => null, Button: () => null }));
vi.mock('@classmoji/ui-components', () => ({
  useCallout: vi.fn(),
  Button: () => null,
  IconGithub: () => null,
  IconX: () => null,
}));
vi.mock('~/hooks', () => ({ useUser: vi.fn(), useDisclosure: vi.fn(), useGlobalFetcher: vi.fn() }));
vi.mock('~/store', () => ({ default: vi.fn() }));
vi.mock('~/components/features/landing', () => ({ ClassroomsLandingScreen: () => null }));
vi.mock('~/components/features/survey', () => ({ SurveyPrompt: () => null }));

const { loader, action } = await import('../route.tsx');

const NATIVE_CLASSROOM = {
  id: 'class-n',
  slug: 'bio',
  name: 'Biology',
  status: 'ACTIVE',
  is_archived: false,
  git_organization: {
    id: 'org-n',
    provider: 'NATIVE',
    provider_id: 'native:class-n',
    login: '-native-class-n',
  },
};

const session = (impersonatedBy?: string) => ({
  userId: 'user-1',
  token: null,
  session: { session: { id: 'sess-1', ...(impersonatedBy ? { impersonatedBy } : {}) } },
});

const accept = () =>
  action({
    request: new Request('http://localhost/select-organization', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ classroom_id: 'class-n' }),
    }),
    params: {},
  } as unknown as Parameters<typeof action>[0]) as Promise<Record<string, unknown>>;

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.getAuthSession.mockResolvedValue(session());
  mocks.findById.mockResolvedValue({
    id: 'user-1',
    email: 'student@example.edu',
    emailVerified: true,
    classroom_memberships: [],
    memberships: [],
  });
  mocks.membershipLookup.mockResolvedValue([
    { id: 'mem-s', role: 'STUDENT', has_accepted_invite: false, classroom: NATIVE_CLASSROOM },
  ]);
  mocks.membershipFindMany.mockResolvedValue([{ id: 'mem-s', role: 'STUDENT' }]);
  mocks.acceptPendingInvite.mockResolvedValue({ accepted: true });
  mocks.auditRecord.mockResolvedValue({ written: true });
  mocks.autoSendGithubInvites.mockResolvedValue({});
});

describe('the picker page load', () => {
  it('never accepts a pending git-less membership', async () => {
    await loader({
      request: new Request('http://localhost/select-organization'),
    } as unknown as Parameters<typeof loader>[0]);

    const nativeReads = mocks.membershipFindMany.mock.calls.filter(([query]) =>
      JSON.stringify(query).includes('NATIVE')
    );
    expect(nativeReads).toEqual([]);
    expect(mocks.acceptPendingInvite).not.toHaveBeenCalled();
    expect(mocks.auditRecord).not.toHaveBeenCalled();
  });
});

describe('Accept on a git-less class', () => {
  it("accepts the person's own pending row, conditionally, and records it", async () => {
    expect(await accept()).toMatchObject({ success: "You're in.", invitationUrl: null });
    expect(mocks.recordRefusal).not.toHaveBeenCalled();

    expect(mocks.membershipFindMany).toHaveBeenCalledWith({
      where: { classroom_id: 'class-n', user_id: 'user-1', has_accepted_invite: false },
      select: { id: true, role: true },
    });
    expect(mocks.acceptPendingInvite).toHaveBeenCalledExactlyOnceWith(
      'mem-s',
      {
        source: 'select-organization',
        actor: { userId: 'user-1', role: 'STUDENT', tool: 'select-organization' },
        data: { outcome: 'joined', provider: 'NATIVE' },
      },
      { scope: { userId: 'user-1', classroomId: 'class-n' }, claimPlan: true }
    );
  });

  it('accepts every pending role, and an owner row may claim the plan', async () => {
    mocks.membershipFindMany.mockResolvedValue([
      { id: 'mem-s', role: 'STUDENT' },
      { id: 'mem-o', role: 'OWNER' },
    ]);
    mocks.acceptPendingInvite
      .mockResolvedValueOnce({ accepted: true })
      .mockResolvedValueOnce({ accepted: true });

    expect(await accept()).toMatchObject({ success: "You're in." });
    expect(mocks.acceptPendingInvite).toHaveBeenCalledTimes(2);
    expect(
      mocks.acceptPendingInvite.mock.calls.map(([id, audit, opts]) => [
        id,
        audit.actor.role,
        opts.claimPlan,
      ])
    ).toEqual([
      ['mem-s', 'STUDENT', true],
      ['mem-o', 'OWNER', true],
    ]);
  });

  it('an accepted membership changes nothing and writes no row', async () => {
    // Already accepted when the request came: nothing pending.
    mocks.membershipFindMany.mockResolvedValue([]);
    expect(await accept()).toMatchObject({ success: "You're already in this class." });
    expect(mocks.acceptPendingInvite).not.toHaveBeenCalled();
    expect(mocks.auditRecord).not.toHaveBeenCalled();

    // Accepted by a racing request between the read and the write.
    mocks.membershipFindMany.mockResolvedValue([{ id: 'mem-s', role: 'STUDENT' }]);
    mocks.acceptPendingInvite.mockResolvedValue({ accepted: false });
    expect(await accept()).toMatchObject({ success: "You're already in this class." });
    expect(mocks.auditRecord).not.toHaveBeenCalled();
  });

  it('is refused under View as, writing nothing', async () => {
    mocks.getAuthSession.mockResolvedValue(session('admin-1'));
    const result = await accept();
    expect(result.error).toMatch(/Only the person invited can accept/);
    expect(mocks.recordRefusal).toHaveBeenCalledExactlyOnceWith(
      expect.any(Request),
      {
        userId: 'user-1',
        classroom: expect.objectContaining({ id: 'class-n' }),
        role: 'STUDENT',
        impersonatedBy: 'admin-1',
      },
      { tool: 'web:select-organization.accept', reason: 'impersonating' }
    );
    expect(mocks.membershipFindMany).not.toHaveBeenCalled();
    expect(mocks.acceptPendingInvite).not.toHaveBeenCalled();
    expect(mocks.auditRecord).not.toHaveBeenCalled();
  });

  it.each([
    ['archived', { is_archived: true }, 'classroom_locked'],
    ['locked', { status: 'LOCKED' }, 'classroom_locked'],
    ['unpublished', { status: 'UNPUBLISHED' }, 'classroom_unpublished'],
  ])(
    'is refused in a class that is %s, recording only the refusal',
    async (_label, change, reason) => {
      mocks.membershipLookup.mockResolvedValue([
        {
          id: 'mem-s',
          role: 'STUDENT',
          has_accepted_invite: false,
          classroom: { ...NATIVE_CLASSROOM, ...change },
        },
      ]);
      expect((await accept()).error).toBe('This class is not active. Ask your instructor.');
      expect(mocks.acceptPendingInvite).not.toHaveBeenCalled();
      expect(mocks.auditRecord).not.toHaveBeenCalled();
      expect(mocks.recordRefusal).toHaveBeenCalledExactlyOnceWith(
        expect.any(Request),
        {
          userId: 'user-1',
          classroom: expect.objectContaining({ id: 'class-n' }),
          role: 'STUDENT',
          impersonatedBy: null,
        },
        { tool: 'web:select-organization.accept', reason }
      );
    }
  );

  it('answers a class the person has no membership in as not found', async () => {
    mocks.membershipLookup.mockResolvedValue([]);
    expect(await accept()).toEqual({ error: 'Classroom not found' });
    expect(mocks.acceptPendingInvite).not.toHaveBeenCalled();
  });
});
