/**
 * Unit tests for the role RESOLUTION inside `assertClassroomAccess` — the gate
 * behind requireClassroomAdmin / requireClassroomStaff /
 * requireClassroomTeachingTeam, and therefore behind nearly every webapp
 * loader.
 *
 * ClassroomMembership is unique on (classroom_id, user_id, role), so one person
 * routinely holds several roles in the same classroom: promoting a student to
 * assistant ADDS a row rather than replacing one, and the primary dev identity
 * holds OWNER, ASSISTANT and STUDENT at once. The underlying service lookup is
 * an unordered `findFirst`, so asking it once for a set of roles hands back an
 * arbitrary member of that set.
 *
 * That matters because callers do not merely pass or fail this gate — they read
 * `membership.role` back out of it to decide what to SEND: the roster's
 * owner-only contact fields, the slide list's drafts. An arbitrary role means
 * an owner can lose their own columns, or a TA who is also enrolled can lose
 * the drafts they are allowed to open.
 *
 * The gate therefore resolves the caller's HIGHEST role. These tests pin that,
 * and pin that the role FILTER still bounds the answer — a route that admits
 * only students must not start resolving the caller as an owner.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  findBySlug: vi.fn(),
  findByClassroomAndUser: vi.fn(),
  auditCreate: vi.fn(),
  recordNonMemberRefusal: vi.fn(),
  getClassroomForUI: vi.fn(),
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
vi.mock('@classmoji/database', () => ({ default: () => ({}) }));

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

const {
  assertClassroomAccess,
  requireAuth,
  requireClassroomAdmin,
  requireClassroomTeachingTeam,
  resolveHighestMembership,
} = await import('../server.ts');
const { requestImpersonator } = await import('../requestImpersonator.ts');

type Role = 'OWNER' | 'TEACHER' | 'ASSISTANT' | 'STUDENT';

const CLASS_SLUG = 'cs52-26f';
const CLASSROOM = { id: 'class-1', slug: CLASS_SLUG, status: 'ACTIVE', settings: {} };

const request = () => new Request(`http://localhost/admin/${CLASS_SLUG}/students`);

/** The 403 `Response` a denied gate throws, typed — or a rethrow if it resolved instead. */
const rejection = async (promise: Promise<unknown>): Promise<Response> => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Response) return error;
    throw error;
  }
  throw new Error('expected the gate to reject');
};

/**
 * Sign the caller in holding `roles`. The gate probes one role per lookup, so
 * the mock answers per requested role — the arbitrary ordering an unfiltered
 * `findFirst` would impose is deliberately NOT modelled, because the gate must
 * not depend on it.
 */
function signedInHolding(roles: Role[], userId = 'user-1') {
  mocks.getSession.mockResolvedValue({ user: { id: userId, name: userId } });
  mocks.findByClassroomAndUser.mockImplementation(
    (_classroomId: unknown, _userId: unknown, requested: unknown) => {
      const wanted = Array.isArray(requested) ? (requested as Role[]) : null;
      const match = wanted ? wanted.find(role => roles.includes(role)) : roles[0];
      return Promise.resolve(match ? { id: `m-${match}`, role: match } : null);
    }
  );
}

const accessAs = (allowedRoles: Role[]) =>
  assertClassroomAccess({
    request: request(),
    classroomSlug: CLASS_SLUG,
    allowedRoles,
    resourceType: 'STUDENT_ROSTER',
    attemptedAction: 'view_roster',
  });

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.findBySlug.mockResolvedValue(CLASSROOM);
  mocks.getClassroomForUI.mockImplementation((c: unknown) => c);
  mocks.auditCreate.mockResolvedValue(undefined);
  mocks.recordNonMemberRefusal.mockResolvedValue(undefined);
});

// ─── The single-role case is unchanged ───────────────────────────────────────

describe('assertClassroomAccess — a caller holding one role', () => {
  it.each([['OWNER'], ['TEACHER'], ['ASSISTANT']] as const)('resolves %s as itself', async role => {
    signedInHolding([role]);

    const result = await accessAs(['OWNER', 'TEACHER', 'ASSISTANT']);

    expect(result.membership).toMatchObject({ role });
  });

  it('refuses a caller with no membership at all', async () => {
    signedInHolding([]);

    await expect(accessAs(['OWNER'])).rejects.toMatchObject({ status: 403 });
  });
});

// ─── Multi-role callers resolve to their highest role ────────────────────────

describe('assertClassroomAccess — a caller holding several roles', () => {
  it('resolves OWNER+STUDENT as OWNER', async () => {
    signedInHolding(['OWNER', 'STUDENT']);

    const result = await accessAs(['OWNER', 'TEACHER', 'ASSISTANT']);

    expect(result.membership).toMatchObject({ role: 'OWNER' });
  });

  it('resolves ASSISTANT+STUDENT as ASSISTANT', async () => {
    signedInHolding(['ASSISTANT', 'STUDENT']);

    const result = await accessAs(['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT']);

    expect(result.membership).toMatchObject({ role: 'ASSISTANT' });
  });

  it('resolves OWNER+ASSISTANT+STUDENT — the dev identity — as OWNER', async () => {
    signedInHolding(['OWNER', 'ASSISTANT', 'STUDENT']);

    const result = await accessAs(['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT']);

    expect(result.membership).toMatchObject({ role: 'OWNER' });
  });

  it('is not swayed by the order the roles happen to exist in', async () => {
    signedInHolding(['STUDENT', 'ASSISTANT', 'OWNER']);

    const result = await accessAs(['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT']);

    expect(result.membership).toMatchObject({ role: 'OWNER' });
  });

  it('probes each candidate role separately rather than in one filtered lookup', async () => {
    // The mechanism, pinned: a single lookup over four roles is exactly the
    // unordered query whose answer was arbitrary.
    signedInHolding(['OWNER', 'STUDENT']);

    await accessAs(['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT']);

    for (const call of mocks.findByClassroomAndUser.mock.calls) {
      expect(call[2]).toHaveLength(1);
    }
  });
});

// ─── The role filter still bounds the answer ─────────────────────────────────

describe('assertClassroomAccess — the allowed-role filter still applies', () => {
  it('resolves an OWNER+STUDENT as STUDENT on a student-only route', async () => {
    // Highest-role-wins picks among the roles the ROUTE allows — it never
    // reaches outside them.
    signedInHolding(['OWNER', 'STUDENT']);

    const result = await accessAs(['STUDENT']);

    expect(result.membership).toMatchObject({ role: 'STUDENT' });
  });

  it('still refuses a STUDENT-only caller on an owner-only route', async () => {
    signedInHolding(['STUDENT']);

    await expect(accessAs(['OWNER'])).rejects.toMatchObject({ status: 403 });
  });
});

// ─── #403: a real member denied for role must not be told they aren't one ──

describe('assertClassroomAccess — denial wording and audit data for a real member', () => {
  it('tells an OWNER refused by a student-only route their role, not that they are not a member', async () => {
    signedInHolding(['OWNER']);

    const error = await rejection(accessAs(['STUDENT']));

    expect(error.status).toBe(403);
    await expect(error.text()).resolves.toBe('Required role: STUDENT');
  });

  it('records that denied OWNER as a member, with their real role, in the audit log', async () => {
    signedInHolding(['OWNER']);

    await accessAs(['STUDENT']).catch(() => {});

    expect(mocks.auditCreate).toHaveBeenCalledTimes(1);
    const [entry] = mocks.auditCreate.mock.calls[0];
    expect(entry.role).toBe('OWNER');
    expect(entry.data).toMatchObject({
      has_membership: true,
      denial_reasons: ['insufficient_role'],
    });
  });

  it('records a true non-member through recordNonMemberRefusal with only the person and classroom', async () => {
    signedInHolding([]);

    const error = await rejection(accessAs(['STUDENT']));

    expect(error.status).toBe(403);
    await expect(error.text()).resolves.toBe('Not a member of this classroom');

    expect(mocks.recordNonMemberRefusal).toHaveBeenCalledTimes(1);
    expect(mocks.recordNonMemberRefusal.mock.calls[0]).toEqual([
      { userId: 'user-1', classroomId: CLASSROOM.id },
    ]);
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('passes nothing from the request for a non-member: no action, roles, owner id or metadata', async () => {
    signedInHolding([]);

    await assertClassroomAccess({
      request: request(),
      classroomSlug: CLASS_SLUG,
      allowedRoles: ['STUDENT'],
      resourceType: 'TOKEN_BALANCE',
      attemptedAction: 'purchase_extension',
      resourceOwnerId: 'an-id-from-the-request',
      metadata: { hours_requested: 'anything' },
    }).catch(() => {});

    expect(mocks.recordNonMemberRefusal.mock.calls).toEqual([
      [{ userId: 'user-1', classroomId: CLASSROOM.id }],
    ]);
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('records a refused member with the full row, request metadata and resource id included', async () => {
    signedInHolding(['STUDENT']);

    await assertClassroomAccess({
      request: request(),
      classroomSlug: CLASS_SLUG,
      allowedRoles: ['OWNER'],
      resourceType: 'TOKEN_BALANCE',
      attemptedAction: 'purchase_extension',
      resourceOwnerId: 'someone-else',
      metadata: { hours_requested: 3 },
    }).catch(() => {});

    expect(mocks.recordNonMemberRefusal).not.toHaveBeenCalled();
    expect(mocks.auditCreate.mock.calls).toEqual([
      [
        {
          classroom_id: CLASSROOM.id,
          user_id: 'user-1',
          role: 'STUDENT',
          resource_id: 'someone-else',
          resource_type: 'TOKEN_BALANCE',
          action: 'ACCESS_DENIED',
          data: {
            tool: 'gate',
            attempted_action: 'purchase_extension',
            required_roles: ['OWNER'],
            has_membership: true,
            denial_reasons: ['insufficient_role', 'not_resource_owner'],
            is_resource_owner: false,
            self_access_attempted: true,
            hours_requested: 3,
          },
        },
      ],
    ]);
  });

  it('names the admin viewing as a refused member on their row', async () => {
    signedInHolding(['STUDENT']);
    mocks.getSession.mockResolvedValue({
      user: { id: 'user-1', name: 'user-1' },
      session: { impersonatedBy: 'admin-1' },
    });

    await accessAs(['OWNER']).catch(() => {});

    expect(mocks.auditCreate.mock.calls).toEqual([
      [
        {
          classroom_id: CLASSROOM.id,
          user_id: 'user-1',
          role: 'STUDENT',
          resource_id: CLASSROOM.id,
          resource_type: 'STUDENT_ROSTER',
          action: 'ACCESS_DENIED',
          data: {
            tool: 'gate',
            attempted_action: 'view_roster',
            required_roles: ['OWNER'],
            has_membership: true,
            denial_reasons: ['insufficient_role'],
            is_resource_owner: false,
            self_access_attempted: false,
            impersonated_by: 'admin-1',
          },
        },
      ],
    ]);
  });

  it('keeps a caller-named tool on a refused member row', async () => {
    signedInHolding(['STUDENT']);

    await assertClassroomAccess({
      request: request(),
      classroomSlug: CLASS_SLUG,
      allowedRoles: ['OWNER'],
      resourceType: 'FORMS',
      attemptedAction: 'mutate_form',
      metadata: { tool: 'forms.list' },
    }).catch(() => {});

    expect(mocks.auditCreate.mock.calls[0][0].data.tool).toBe('forms.list');
    expect(mocks.auditCreate.mock.calls[0][0].data).not.toHaveProperty('impersonated_by');
  });

  it('hands a refused non-member under View as to recordNonMemberRefusal with the admin', async () => {
    signedInHolding([]);
    mocks.getSession.mockResolvedValue({
      user: { id: 'user-1', name: 'user-1' },
      session: { impersonatedBy: 'admin-1' },
    });

    await accessAs(['STUDENT']).catch(() => {});

    expect(mocks.recordNonMemberRefusal.mock.calls).toEqual([
      [{ userId: 'user-1', classroomId: CLASSROOM.id, impersonatedBy: 'admin-1' }],
    ]);
  });

  it('returns the admin viewing as the caller, and null for their own session', async () => {
    signedInHolding(['OWNER']);
    await expect(accessAs(['OWNER'])).resolves.toMatchObject({ impersonatedBy: null });

    mocks.getSession.mockResolvedValue({
      user: { id: 'user-1', name: 'user-1' },
      session: { impersonatedBy: 'admin-1' },
    });
    await expect(accessAs(['OWNER'])).resolves.toMatchObject({ impersonatedBy: 'admin-1' });
  });

  it('still answers 403 when writing the refusal fails', async () => {
    signedInHolding([]);
    mocks.recordNonMemberRefusal.mockRejectedValue(new Error('database down'));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    const error = await rejection(accessAs(['STUDENT']));

    expect(mocks.recordNonMemberRefusal).toHaveBeenCalledTimes(1);
    expect(error.status).toBe(403);
    await expect(error.text()).resolves.toBe('Not a member of this classroom');
    logged.mockRestore();
  });

  it('still answers 403 to a member when writing the refusal fails', async () => {
    signedInHolding(['STUDENT']);
    mocks.auditCreate.mockRejectedValue(new Error('database down'));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    const error = await rejection(accessAs(['OWNER']));

    // Tried once more, then reported as one audit_miss line.
    expect(mocks.auditCreate).toHaveBeenCalledTimes(2);
    expect(logged.mock.calls.filter(c => c[0] === 'audit_miss')).toHaveLength(1);
    expect(error.status).toBe(403);
    await expect(error.text()).resolves.toBe('Required role: OWNER');
    logged.mockRestore();
  });

  it('writes nothing for a request with no session', async () => {
    mocks.getSession.mockResolvedValue(null);

    const error = await rejection(accessAs(['STUDENT']));

    expect(error.status).toBe(401);
    expect(mocks.auditCreate).not.toHaveBeenCalled();
    expect(mocks.recordNonMemberRefusal).not.toHaveBeenCalled();
  });

  it('writes nothing for a classroom that does not exist', async () => {
    signedInHolding([]);
    mocks.findBySlug.mockResolvedValue(null);

    const error = await rejection(accessAs(['STUDENT']));

    expect(error.status).toBe(404);
    expect(mocks.auditCreate).not.toHaveBeenCalled();
    expect(mocks.recordNonMemberRefusal).not.toHaveBeenCalled();
  });

  it("records user A's refusal in classroom X for X only, whatever A holds in classroom Y", async () => {
    const CLASS_X = { id: 'class-x', slug: 'class-x', status: 'ACTIVE', settings: {} };
    const CLASS_Y = { id: 'class-y', slug: 'class-y', status: 'ACTIVE', settings: {} };
    mocks.getSession.mockResolvedValue({ user: { id: 'user-a', name: 'user-a' } });
    mocks.findBySlug.mockImplementation((slug: unknown) =>
      Promise.resolve(slug === CLASS_X.slug ? CLASS_X : slug === CLASS_Y.slug ? CLASS_Y : null)
    );
    // User A is an OWNER of Y and nothing in X.
    mocks.findByClassroomAndUser.mockImplementation(
      (classroomId: unknown, userId: unknown, requested: unknown) => {
        const held = classroomId === CLASS_Y.id && userId === 'user-a' ? 'OWNER' : null;
        const wanted = Array.isArray(requested) ? (requested as Role[]) : null;
        const match = held && (!wanted || wanted.includes(held)) ? held : null;
        return Promise.resolve(match ? { id: `m-${match}`, role: match } : null);
      }
    );

    const error = await rejection(
      assertClassroomAccess({
        request: request(),
        classroomSlug: CLASS_X.slug,
        allowedRoles: ['OWNER'],
        resourceType: 'STUDENT_ROSTER',
        attemptedAction: 'view_roster',
      })
    );

    expect(error.status).toBe(403);
    expect(mocks.auditCreate).not.toHaveBeenCalled();
    expect(mocks.recordNonMemberRefusal.mock.calls).toEqual([
      [{ userId: 'user-a', classroomId: CLASS_X.id }],
    ]);
  });

  it("records user B's refusal as B's, not as anyone else's", async () => {
    signedInHolding([], 'user-b');

    await accessAs(['STUDENT']).catch(() => {});

    expect(mocks.recordNonMemberRefusal.mock.calls).toEqual([
      [{ userId: 'user-b', classroomId: CLASSROOM.id }],
    ]);
  });
});

// ─── What this buys the routes that read membership.role back ────────────────

describe('the gates the roster and slide-list routes actually call', () => {
  it('requireClassroomAdmin admits an OWNER who is also a STUDENT', async () => {
    signedInHolding(['OWNER', 'STUDENT']);

    const result = await requireClassroomAdmin(request(), CLASS_SLUG);

    expect(result.membership).toMatchObject({ role: 'OWNER' });
  });

  it('requireClassroomTeachingTeam reports OWNER for an OWNER who is also a STUDENT', async () => {
    // This is what `isOwner` in the students loader hangs off: resolving the
    // STUDENT row would strip an owner of their own columns and actions.
    signedInHolding(['OWNER', 'STUDENT']);

    const result = await requireClassroomTeachingTeam(request(), CLASS_SLUG);

    expect(result.membership?.role).toBe('OWNER');
  });

  it('requireClassroomTeachingTeam reports ASSISTANT for a TA who is also enrolled', async () => {
    // And this is what the slides list's `isStaff` hangs off — a TA enrolled as
    // a student must still be shown the drafts they are allowed to open.
    signedInHolding(['ASSISTANT', 'STUDENT']);

    const result = await requireClassroomTeachingTeam(request(), CLASS_SLUG);

    expect(result.membership?.role).toBe('ASSISTANT');
  });
});

// ─── The resolver itself, now that it is exported ────────────────────────────

/**
 * `resolveHighestMembership` used to be private to this module. It is exported
 * because the webapp's audit trail needs the same answer the gates get: its
 * audit helper resolved the actor with the service's unordered `findFirst`, so
 * a multi-role user's action could be attributed to whichever row came back
 * first — an owner's page delete recorded against their STUDENT membership.
 *
 * These pin the contract that helper depends on, directly rather than through a
 * gate: highest role wins, `null` means "consider every role", an explicit
 * filter still bounds the answer, and no membership resolves to null.
 */
describe('resolveHighestMembership', () => {
  it.each([
    [['OWNER', 'STUDENT'], 'OWNER'],
    [['TEACHER', 'STUDENT'], 'TEACHER'],
    [['ASSISTANT', 'STUDENT'], 'ASSISTANT'],
    [['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'], 'OWNER'],
  ] as const)('resolves a caller holding %s to %s when roles is null', async (held, expected) => {
    signedInHolding([...held]);

    await expect(resolveHighestMembership('class-1', 'user-1', null)).resolves.toMatchObject({
      role: expected,
    });
  });

  it('stays bounded by an explicit role filter', async () => {
    // The filter still narrows the answer: asking only about STUDENT must not
    // start reporting the caller's OWNER row.
    signedInHolding(['OWNER', 'STUDENT']);

    await expect(resolveHighestMembership('class-1', 'user-1', ['STUDENT'])).resolves.toMatchObject(
      { role: 'STUDENT' }
    );
  });

  it('returns null for a user with no membership', async () => {
    signedInHolding([]);

    await expect(resolveHighestMembership('class-1', 'user-1', null)).resolves.toBeNull();
  });
});

// ─── Who is viewing as the user, remembered per request ─────────────────────

describe('requestImpersonator — the answer a gate left for its request', () => {
  const viewedAs = (by: string) =>
    mocks.getSession.mockResolvedValue({
      user: { id: 'user-1', name: 'user-1' },
      session: { impersonatedBy: by },
    });

  it("answers from the gate's session read, without reading the session again", async () => {
    signedInHolding(['OWNER']);
    viewedAs('admin-1');
    const req = request();

    await assertClassroomAccess({
      request: req,
      classroomSlug: CLASS_SLUG,
      allowedRoles: ['OWNER'],
      resourceType: 'STUDENT_ROSTER',
      attemptedAction: 'view_roster',
    });
    expect(mocks.getSession).toHaveBeenCalledTimes(1);

    await expect(requestImpersonator(req)).resolves.toBe('admin-1');
    await expect(requestImpersonator(req)).resolves.toBe('admin-1');
    expect(mocks.getSession).toHaveBeenCalledTimes(1);
  });

  it("remembers the user's own session as nobody, after requireAuth too", async () => {
    signedInHolding(['OWNER']);
    const req = request();

    await requireAuth(req);
    await expect(requestImpersonator(req)).resolves.toBeNull();
    expect(mocks.getSession).toHaveBeenCalledTimes(1);
  });

  it('keys by the Request object: a clone, or a request no gate read, is read on its own', async () => {
    signedInHolding(['OWNER']);
    viewedAs('admin-1');
    const req = request();
    await requireAuth(req);

    await expect(requestImpersonator(req.clone())).resolves.toBe('admin-1');
    await expect(requestImpersonator(request())).resolves.toBe('admin-1');
    expect(mocks.getSession).toHaveBeenCalledTimes(3);
  });

  it('answers null and logs when that read fails', async () => {
    mocks.getSession.mockRejectedValue(new Error('session store away'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(requestImpersonator(request())).resolves.toBeNull();
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('Failed to read the session'),
      expect.any(Error)
    );
    error.mockRestore();
  });
});

// ─── Student view: a class creator's test student on /student pages ──────────

describe('assertClassroomAccess — Student view', () => {
  /** Holding `roles`, the STUDENT row flagged as the creator's test student or not. */
  function holdingWithStudentRow(roles: Role[], isTestStudent: boolean) {
    signedInHolding(roles);
    const base = mocks.findByClassroomAndUser.getMockImplementation()!;
    mocks.findByClassroomAndUser.mockImplementation(async (...args: unknown[]) => {
      const row = await base(...args);
      return row?.role === 'STUDENT' ? { ...row, is_test_student: isTestStudent } : row;
    });
  }
  const memberAt = (path: string) =>
    assertClassroomAccess({
      request: new Request(`http://localhost${path}`),
      classroomSlug: CLASS_SLUG,
      allowedRoles: ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'],
      resourceType: 'CLASSROOM_RESOURCE',
      attemptedAction: 'access',
    });

  it('resolves the creator as their test student on a /student page', async () => {
    holdingWithStudentRow(['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'], true);
    const result = await memberAt(`/student/${CLASS_SLUG}/modules`);
    expect(result.membership).toMatchObject({ role: 'STUDENT', is_test_student: true });
  });

  it('does so for the data request too', async () => {
    holdingWithStudentRow(['OWNER', 'STUDENT'], true);
    const result = await memberAt(`/student/${CLASS_SLUG}/modules.data`);
    expect(result.membership).toMatchObject({ role: 'STUDENT' });
  });

  it('keeps the owner as owner off the /student pages', async () => {
    holdingWithStudentRow(['OWNER', 'STUDENT'], true);
    const result = await memberAt(`/admin/${CLASS_SLUG}/modules`);
    expect(result.membership).toMatchObject({ role: 'OWNER' });
  });

  it('keeps a TA who is also a real student as a TA on /student pages', async () => {
    holdingWithStudentRow(['ASSISTANT', 'STUDENT'], false);
    const result = await memberAt(`/student/${CLASS_SLUG}/modules`);
    expect(result.membership).toMatchObject({ role: 'ASSISTANT' });
  });

  it('never applies to a route that does not admit students', async () => {
    holdingWithStudentRow(['OWNER', 'STUDENT'], true);
    const result = await assertClassroomAccess({
      request: new Request(`http://localhost/student/${CLASS_SLUG}/x`),
      classroomSlug: CLASS_SLUG,
      allowedRoles: ['OWNER'],
      resourceType: 'CLASSROOM_RESOURCE',
      attemptedAction: 'access',
    });
    expect(result.membership).toMatchObject({ role: 'OWNER' });
  });
});
