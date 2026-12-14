/**
 * `assertAskMojiAccess` (R2): the gate every Ask Moji route runs. It admits
 * all four bot roles, returns every role held and the strongest, carries the
 * impersonation fields of the web session, and audits a denial with resource
 * type ASK_MOJI, as `assertClassroomAccess` does.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  findBySlug: vi.fn(),
  findByClassroomAndUser: vi.fn(),
  membershipFindMany: vi.fn(),
  auditCreate: vi.fn(),
  recordNonMemberRefusal: vi.fn(),
  getClassroomForUI: vi.fn(),
  liveConfinedSession: vi.fn(),
  endSessionRow: vi.fn(),
}));

vi.mock('@classmoji/services/lti-launch', async importOriginal => ({
  ...(await importOriginal<object>()),
  liveConfinedSession: (...a: unknown[]) => mocks.liveConfinedSession(...a),
  endSessionRow: (...a: unknown[]) => mocks.endSessionRow(...a),
}));
// No link session here (the LTI link screen's sign-in): every session read is a launch's.
vi.mock('@classmoji/services/lti-link', async importOriginal => ({
  ...(await importOriginal<object>()),
  isLinkSession: async () => false,
}));

vi.mock('better-auth', () => ({
  betterAuth: () => ({ api: { getSession: (...a: unknown[]) => mocks.getSession(...a) } }),
}));
vi.mock('better-auth/adapters/prisma', () => ({ prismaAdapter: () => ({}) }));
vi.mock('better-auth/plugins', () => ({
  admin: () => ({}),
  emailOTP: () => ({}),
  jwt: () => ({}),
}));
vi.mock('@better-auth/mcp', () => ({ mcp: () => ({}) }));
vi.mock('@better-auth/cimd', () => ({ cimd: () => ({}) }));
vi.mock('@better-auth/cimd/node', () => ({ fetchClientMetadataResource: () => null }));
vi.mock('@better-auth/oauth-provider', () => ({
  oauthProviderAuthServerMetadata: () => () => new Response(),
  oauthProviderOpenIdConfigMetadata: () => () => new Response(),
}));
vi.mock('@classmoji/database', () => ({
  default: () => ({
    classroomMembership: { findMany: (...a: unknown[]) => mocks.membershipFindMany(...a) },
  }),
}));
// `@classmoji/auth/server` imports these services from their own subpaths:
// each is the same member of the ClassmojiService fake below.
const { fromServicesFake } = await vi.hoisted(() => import('./support/servicesFake.ts'));
vi.mock('@classmoji/services/audit', () => fromServicesFake('audit'));
vi.mock('@classmoji/services/auth-email', () => fromServicesFake('authEmail'));
vi.mock('@classmoji/services/classroom', () => fromServicesFake('classroom'));
vi.mock('@classmoji/services/classroom-membership', () => fromServicesFake('classroomMembership'));
vi.mock('@classmoji/services/github-user-token', () => fromServicesFake('githubUserToken'));
vi.mock('@classmoji/services/subscription', () => fromServicesFake('subscription'));
vi.mock('@classmoji/services/gitlab-instance', () => fromServicesFake('gitlabInstance'));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    classroom: {
      findBySlug: (...a: unknown[]) => mocks.findBySlug(...a),
      getClassroomForUI: (...a: unknown[]) => mocks.getClassroomForUI(...a),
    },
    classroomMembership: {
      findByClassroomAndUser: (...a: unknown[]) => mocks.findByClassroomAndUser(...a),
    },
    audit: {
      create: (...a: unknown[]) => mocks.auditCreate(...a),
      record: (row: unknown) =>
        import('./support/auditRecord.ts').then(m =>
          m.recordThrough(r => mocks.auditCreate(r))(row)
        ),
      recordNonMemberRefusal: (...a: unknown[]) => mocks.recordNonMemberRefusal(...a),
    },
    githubUserToken: { getGitHubTokenForUser: vi.fn() },
  },
}));

const { assertAskMojiAccess } = await import('../server.ts');

type Role = 'OWNER' | 'TEACHER' | 'ASSISTANT' | 'STUDENT';
const SLUG = 'cs-1';
const CLASSROOM = { id: 'class-1', slug: SLUG, status: 'ACTIVE', settings: {} };
const request = () => new Request(`http://localhost/api/ask-moji/${SLUG}/start`);

const signedIn = (
  roles: Role[],
  session: Record<string, unknown> = { id: 'web-1' },
  userId = 'user-1'
) => {
  mocks.getSession.mockResolvedValue({ user: { id: userId }, session });
  mocks.findByClassroomAndUser.mockImplementation(
    (_c: unknown, _u: unknown, requested: unknown) => {
      const wanted = Array.isArray(requested) ? (requested as Role[]) : null;
      const match = wanted ? wanted.find(r => roles.includes(r)) : roles[0];
      return Promise.resolve(match ? { id: `m-${match}`, role: match } : null);
    }
  );
  mocks.membershipFindMany.mockImplementation((args: { where: { role: { in: Role[] } } }) =>
    Promise.resolve(
      roles
        .filter(r => args.where.role.in.includes(r))
        .map(role => ({ role, has_accepted_invite: role !== 'STUDENT' }))
    )
  );
};

const rejection = async (p: Promise<unknown>): Promise<Response> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof Response) return e;
    throw e;
  }
  throw new Error('expected a refusal');
};

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.findBySlug.mockResolvedValue(CLASSROOM);
  mocks.getClassroomForUI.mockImplementation((c: unknown) => c);
  mocks.auditCreate.mockResolvedValue(undefined);
  mocks.recordNonMemberRefusal.mockResolvedValue(undefined);
});

describe('assertAskMojiAccess', () => {
  it.each<Role>(['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'])('admits a %s', async role => {
    signedIn([role]);
    const access = await assertAskMojiAccess(request(), SLUG);
    expect(access).toMatchObject({
      userId: 'user-1',
      actorUserId: 'user-1',
      impersonation: null,
      webSessionId: 'web-1',
      classroom: { id: 'class-1' },
      roles: [role],
      highestRole: role,
    });
  });

  it('returns every role held, strongest first', async () => {
    signedIn(['STUDENT', 'ASSISTANT']);
    const access = await assertAskMojiAccess(request(), SLUG);
    expect(access.roles).toEqual(['ASSISTANT', 'STUDENT']);
    expect(access.highestRole).toBe('ASSISTANT');
  });

  it('reads the roles held in one query of role and acceptance only', async () => {
    signedIn(['TEACHER', 'STUDENT']);
    const access = await assertAskMojiAccess(request(), SLUG);
    expect(mocks.membershipFindMany).toHaveBeenCalledTimes(1);
    expect(mocks.membershipFindMany).toHaveBeenCalledWith({
      where: {
        classroom_id: 'class-1',
        user_id: 'user-1',
        role: { in: ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'] },
      },
      select: { role: true, has_accepted_invite: true },
    });
    // An unaccepted row still counts (the rule assertClassroomAccess admits by).
    expect(access.roles).toEqual(['TEACHER', 'STUDENT']);
    expect(access.highestRole).toBe('TEACHER');
  });

  it('carries the impersonation behind the web session', async () => {
    const expiresAt = new Date('2026-10-18T12:00:00Z');
    signedIn(['STUDENT'], { id: 'web-imp', impersonatedBy: 'admin-1', expiresAt });
    const access = await assertAskMojiAccess(request(), SLUG);
    expect(access).toMatchObject({
      userId: 'user-1',
      actorUserId: 'admin-1',
      webSessionId: 'web-imp',
      impersonation: { by: 'admin-1', sessionId: 'web-imp', expiresAt: expiresAt.toISOString() },
    });
  });

  describe('a confined launch session', () => {
    const live = (classroomId = 'class-1') => ({
      sessionId: 'conf-1',
      userId: 'user-1',
      classroomId,
      classroomSlug: SLUG,
      courseLinkId: 'link-1',
      userKey: 'key-1',
      embedded: true,
    });
    const confinedTo = (classroomId: string) => {
      signedIn(['STUDENT'], { id: 'conf-1', lti_classroom_id: classroomId });
      mocks.liveConfinedSession.mockResolvedValue(live(classroomId));
    };

    it('asks as STUDENT, its conversations and tokens bound to that session', async () => {
      confinedTo('class-1');
      const access = await assertAskMojiAccess(request(), SLUG);
      expect(access).toMatchObject({
        userId: 'user-1',
        actorUserId: 'user-1',
        impersonation: null,
        confinedSessionId: 'conf-1',
        webSessionId: 'conf-1',
        classroom: { id: 'class-1' },
        roles: ['STUDENT'],
        highestRole: 'STUDENT',
      });
      expect(mocks.liveConfinedSession).toHaveBeenCalledWith('conf-1');
      // The gate looked the membership up as STUDENT only.
      expect(mocks.findByClassroomAndUser).toHaveBeenCalledWith('class-1', 'user-1', ['STUDENT']);
    });

    it('is refused in another classroom', async () => {
      confinedTo('class-other');
      const refused = await rejection(assertAskMojiAccess(request(), SLUG));
      expect(refused.status).toBe(403);
    });

    it('is signed out once its session has ended', async () => {
      confinedTo('class-1');
      mocks.liveConfinedSession.mockResolvedValue(null);
      expect((await rejection(assertAskMojiAccess(request(), SLUG))).status).toBe(401);
    });

    it('a full session carries no confined session id', async () => {
      signedIn(['STUDENT']);
      expect((await assertAskMojiAccess(request(), SLUG)).confinedSessionId).toBeNull();
    });
  });

  it("refuses a non-member, recorded as the classroom's non-member refusal", async () => {
    signedIn([]);
    const refused = await rejection(assertAskMojiAccess(request(), SLUG));
    expect(refused.status).toBe(403);
    expect(mocks.recordNonMemberRefusal.mock.calls).toEqual([
      [{ userId: 'user-1', classroomId: 'class-1' }],
    ]);
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('refuses a signed-out caller and an unknown classroom', async () => {
    mocks.getSession.mockResolvedValue(null);
    expect((await rejection(assertAskMojiAccess(request(), SLUG))).status).toBe(401);
    signedIn(['STUDENT']);
    mocks.findBySlug.mockResolvedValue(null);
    expect((await rejection(assertAskMojiAccess(request(), SLUG))).status).toBe(404);
  });

  it('refuses a student in an unpublished classroom, admits its owner', async () => {
    mocks.findBySlug.mockResolvedValue({ ...CLASSROOM, status: 'UNPUBLISHED' });
    signedIn(['STUDENT']);
    expect((await rejection(assertAskMojiAccess(request(), SLUG))).status).toBe(403);
    signedIn(['OWNER']);
    expect((await assertAskMojiAccess(request(), SLUG)).highestRole).toBe('OWNER');
  });
});
