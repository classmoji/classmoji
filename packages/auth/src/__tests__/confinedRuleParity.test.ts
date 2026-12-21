/**
 * Every copy of the confined-session membership rule answers alike.
 *
 * A confined launch session (an LMS learner's) may act only as STUDENT, and
 * only in the classroom it was launched into; anywhere else it has no
 * session. The rule is written in several places, because some modules must
 * stay free of the auth server:
 *
 *   - `confinedRoles` here (`../server.ts`), and the gates that read it:
 *     `assertClassroomAccess` and `assertSlideAccess`, through
 *     `getAuthSession(…, { allowConfined: true })` and
 *     `resolveHighestMembership`;
 *   - `confinedRoles` and `confinedMembershipWhere` in services
 *     (`classmoji/confinedScope.ts`);
 *   - `confinedRoles` and `visibleMemberships` in the MCP server;
 *   - `confinedRole` and `sessionInClassroom` in the pages app;
 *   - `confinedRole` in the collab server;
 *   - `confineMemberships` and `socketSessionUser` in the slides app.
 *
 * One table of cases runs through each copy, and each answer is mapped to a
 * common shape: the roles the session may be found under (or refused, or
 * unconfined), the role it acts as, or the membership rows that survive.
 * The intended rule is stated once, in `intended*` below, independently of
 * every copy.
 *
 * The pages and collab copies take the role already read (the highest the
 * user holds there) rather than a lookup. For a user holding STUDENT and a
 * staff role in its own classroom they answer no role, where the gates find
 * the STUDENT row; both answers are below staff. The tests below pin what
 * each copy answers there, and an `it.fails` per copy marks the difference.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  findBySlug: vi.fn(),
  findByClassroomAndUser: vi.fn(),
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
vi.mock('better-auth', () => ({
  betterAuth: () => ({
    api: { getSession: (...a: unknown[]) => mocks.getSession(...a) },
  }),
}));
vi.mock('better-auth/adapters/prisma', () => ({ prismaAdapter: () => ({}) }));
vi.mock('better-auth/plugins', () => ({
  admin: () => ({}),
  emailOTP: () => ({}),
  jwt: () => ({}),
}));
vi.mock('@better-auth/mcp', () => ({ mcp: () => ({}) }));
vi.mock('@better-auth/cimd', () => ({ cimd: () => ({}) }));
vi.mock('@better-auth/cimd/node', () => ({
  fetchClientMetadataResource: () => null,
}));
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

const auth = await import('../server.ts');
const services = await import('../../../services/src/classmoji/confinedScope.ts');
const mcpPure = await import('../../../../apps/mcp/src/authz/pure.ts');
const mcpMemberships = await import('../../../../apps/mcp/src/memberships.ts');
const pages = await import('../../../../apps/pages/app/utils/confined.ts');
const collab = await import('../../../../apps/collab/src/confined.ts');
const slidesRows = await import('../../../../apps/slides/app/utils/confinedMemberships.ts');
const slidesSocket = await import('../../../../apps/slides/server/socketSession.ts');

type Role = 'OWNER' | 'TEACHER' | 'ASSISTANT' | 'STUDENT';
const ROLE_ORDER: Role[] = ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'];
const highest = (roles: readonly Role[]): Role | null =>
  ROLE_ORDER.find(role => roles.includes(role)) ?? null;
const sameRoles = (a: readonly string[], b: readonly string[]) =>
  [...a].sort().join() === [...b].sort().join();

const X = 'class-x';
const Y = 'class-y';
const SLUG = 'cs-x';
const CLASSROOM = { id: X, slug: SLUG, status: 'ACTIVE', settings: {} };

/** The session in each case: a full one, one confined to X, one confined to Y. */
const SESSIONS = {
  full: null,
  'confined to this classroom': { classroomId: X },
  'confined to another classroom': { classroomId: Y },
} as const;
type SessionName = keyof typeof SESSIONS;
const SESSION_NAMES = Object.keys(SESSIONS) as SessionName[];

/** The role lookups (and, for the role readers, the roles held in X). */
const ROLE_SETS: Role[][] = [
  [],
  ['STUDENT'],
  ['OWNER'],
  ['OWNER', 'STUDENT'],
  ['TEACHER', 'ASSISTANT'],
];

// ─── The intended rule, stated once ─────────────────────────────────────────

type Allowed = 'unconfined' | 'refused' | { roles: Role[] };

/** Which roles the session may be found under in X, for a role lookup. */
function intendedAllowed(session: SessionName, lookup: readonly Role[]): Allowed {
  if (session === 'full') return 'unconfined';
  if (session === 'confined to another classroom') return 'refused';
  if (lookup.length > 0 && !lookup.includes('STUDENT')) return 'refused';
  return { roles: ['STUDENT'] };
}

/** The role a gate resolves the caller to in X, holding `held` there. */
function intendedRole(
  session: SessionName,
  lookup: readonly Role[],
  held: readonly Role[]
): Role | null {
  const allowed = intendedAllowed(session, lookup);
  if (allowed === 'refused') return null;
  const candidates =
    allowed === 'unconfined' ? (lookup.length ? lookup : ROLE_ORDER) : allowed.roles;
  return highest(held.filter(role => candidates.includes(role)));
}

/** A `confinedRoles`-shaped answer in the common shape. */
function asAllowed(answer: readonly string[] | 'none' | undefined): Allowed {
  if (answer === undefined) return 'unconfined';
  if (answer === 'none') return 'refused';
  return { roles: [...answer] as Role[] };
}

// ─── The rule as a lookup: `confinedRoles` ──────────────────────────────────

describe('confinedRoles, in every copy', () => {
  const COPIES = {
    'auth server': auth.confinedRoles,
    services: (c: { classroomId: string } | null | undefined, id: string, l: readonly Role[]) =>
      services.confinedRoles(c, id, l),
    mcp: mcpPure.confinedRoles,
  };

  for (const session of SESSION_NAMES) {
    for (const lookup of ROLE_SETS) {
      it(`${session}, lookup [${lookup.join(', ')}]`, () => {
        const expected = intendedAllowed(session, lookup);
        for (const [copy, rule] of Object.entries(COPIES)) {
          expect(asAllowed(rule(SESSIONS[session], X, lookup)), copy).toEqual(expected);
        }
      });
    }
  }

  it('services reads an omitted lookup as any role', () => {
    expect(services.confinedRoles({ classroomId: X }, X)).toEqual(['STUDENT']);
    expect(services.confinedRoles(null, X)).toBeUndefined();
  });
});

// ─── The rule as a role already read: pages and collab `confinedRole` ───────

describe('confinedRole (pages, collab), against the role a gate resolves', () => {
  const COPIES = { pages: pages.confinedRole, collab: collab.confinedRole };
  /** Held roles where the copies and the gates give the same answer. */
  const agreeing = (session: SessionName, held: Role[]) =>
    !(
      session === 'confined to this classroom' &&
      held.includes('STUDENT') &&
      held.some(role => role !== 'STUDENT')
    );

  for (const session of SESSION_NAMES) {
    for (const held of ROLE_SETS.filter(h => agreeing(session, h))) {
      it(`${session}, holding [${held.join(', ')}]`, () => {
        const expected = intendedRole(session, [], held);
        for (const [copy, rule] of Object.entries(COPIES)) {
          expect(rule(SESSIONS[session], X, highest(held)), copy).toBe(expected);
        }
      });
    }
  }

  it('never answers a staff role for a confined session', () => {
    for (const session of SESSION_NAMES.filter(s => s !== 'full')) {
      for (const held of ROLE_SETS) {
        for (const [copy, rule] of Object.entries(COPIES)) {
          expect([null, 'STUDENT'], `${copy} ${session} [${held}]`).toContain(
            rule(SESSIONS[session], X, highest(held))
          );
        }
      }
    }
  });

  // Each copy answers no role here, where the gates answer STUDENT.
  for (const [copy, rule] of Object.entries(COPIES)) {
    it(`${copy}: answers no role for a user holding STUDENT and a staff role in its own classroom`, () => {
      expect(rule({ classroomId: X }, X, highest(['OWNER', 'STUDENT']))).toBeNull();
      expect(intendedRole('confined to this classroom', [], ['OWNER', 'STUDENT'])).toBe('STUDENT');
    });

    it.fails(`${copy}: answers STUDENT there, as the gates do`, () => {
      expect(rule({ classroomId: X }, X, highest(['OWNER', 'STUDENT']))).toBe('STUDENT');
    });
  }
});

// ─── The rule as a row filter ───────────────────────────────────────────────

describe('membership row filters, in every copy', () => {
  /** A user's rows: mixed roles, in X, Y and Z. */
  const ROWS: Array<{ classroomId: string; role: Role }> = [
    { classroomId: X, role: 'STUDENT' },
    { classroomId: X, role: 'OWNER' },
    { classroomId: X, role: 'TEACHER' },
    { classroomId: Y, role: 'STUDENT' },
    { classroomId: Y, role: 'ASSISTANT' },
    { classroomId: 'class-z', role: 'TEACHER' },
  ];
  const key = (row: { classroomId: string; role: string }) => `${row.classroomId}/${row.role}`;

  const FILTER_SESSIONS: Record<string, { classroomId: string } | null> = {
    full: null,
    'confined to X': { classroomId: X },
    'confined to Y': { classroomId: Y },
    'confined to a classroom with no rows': { classroomId: 'class-w' },
  };

  /** The rows the intended rule keeps. */
  const intendedRows = (confined: { classroomId: string } | null) =>
    ROWS.filter(
      row => !confined || (row.classroomId === confined.classroomId && row.role === 'STUDENT')
    ).map(key);

  const COPIES: Record<
    string,
    (confined: { classroomId: string } | null) => Promise<string[]> | string[]
  > = {
    'services confinedMembershipWhere (per classroom)': confined =>
      ROWS.filter(row => {
        const where = services.confinedMembershipWhere(confined, row.classroomId);
        return where !== null && (where.role === undefined || where.role === row.role);
      }).map(key),
    'mcp visibleMemberships': confined =>
      mcpMemberships
        .visibleMemberships(
          ROWS.map(row => ({
            id: row.classroomId,
            membership: { role: row.role },
          })),
          confined
        )
        .map(row => key({ classroomId: row.id, role: row.membership.role })),
    'slides confineMemberships': confined =>
      slidesRows
        .confineMemberships(
          confined,
          ROWS.map(row => ({
            role: row.role,
            classroom: { id: row.classroomId },
          })),
          auth.confinedRoles
        )
        .map(row => key({ classroomId: row.classroom.id, role: row.role })),
    'slides socketSessionUser': async confined => {
      const handshake = { headers: { cookie: 'session=1', origin: 'https://slides.test' } };
      const user = await slidesSocket.socketSessionUser(handshake, {
        readSession: async () => ({ userId: 'user-1', confined }),
        ownOrigin: () => true,
        loadUser: async () => ({
          classroom_memberships: ROWS.map(row => ({
            role: row.role,
            classroom: { id: row.classroomId },
          })),
        }),
        confinedRoles: auth.confinedRoles,
      });
      return (user?.classroom_memberships ?? []).map(row =>
        key({ classroomId: row.classroom?.id ?? '', role: row.role })
      );
    },
  };

  for (const [name, confined] of Object.entries(FILTER_SESSIONS)) {
    it(name, async () => {
      const expected = intendedRows(confined);
      for (const [copy, filter] of Object.entries(COPIES)) {
        expect(
          sameRoles(await filter(confined), expected),
          `${copy}: ${await filter(confined)}`
        ).toBe(true);
      }
    });
  }

  it('the slides filters answer alike with each copy of confinedRoles injected', () => {
    const rows = ROWS.map(row => ({
      role: row.role,
      classroom: { id: row.classroomId },
    }));
    for (const confined of Object.values(FILTER_SESSIONS)) {
      const byAuth = slidesRows.confineMemberships(confined, rows, auth.confinedRoles);
      expect(slidesRows.confineMemberships(confined, rows, mcpPure.confinedRoles)).toEqual(byAuth);
      expect(
        slidesRows.confineMemberships(confined, rows, (c, id, l) =>
          services.confinedRoles(c, id, l)
        )
      ).toEqual(byAuth);
    }
  });
});

// ─── The gates, driven ──────────────────────────────────────────────────────

const live = (classroomId: string) => ({
  sessionId: 'conf-1',
  userId: 'user-1',
  classroomId,
  classroomSlug: SLUG,
  courseLinkId: 'link-1',
  userKey: 'key-1',
  embedded: true,
  frameResizeOrigins: [] as string[],
});

/** Sign in as `session`, holding `held` in X (and nothing elsewhere). */
function signIn(session: SessionName, held: readonly Role[]) {
  const confined = SESSIONS[session];
  mocks.getSession.mockResolvedValue({
    user: { id: 'user-1' },
    session: confined ? { id: 'conf-1', lti_classroom_id: confined.classroomId } : { id: 'web-1' },
  });
  mocks.liveConfinedSession.mockResolvedValue(confined ? live(confined.classroomId) : null);
  mocks.findByClassroomAndUser.mockImplementation(
    (classroomId: unknown, _userId: unknown, requested: unknown) => {
      const rows = classroomId === X ? held : [];
      const wanted = Array.isArray(requested) ? (requested as Role[]) : null;
      const match = wanted ? wanted.find(role => rows.includes(role)) : rows[0];
      return Promise.resolve(match ? { id: `m-${match}`, role: match } : null);
    }
  );
}

const request = () => new Request(`http://localhost/student/${SLUG}/dashboard`);

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.findBySlug.mockResolvedValue(CLASSROOM);
  mocks.getClassroomForUI.mockImplementation((c: unknown) => c);
  mocks.auditCreate.mockResolvedValue(undefined);
  mocks.recordNonMemberRefusal.mockResolvedValue(undefined);
});

describe('getAuthSession and the pages reader helpers', () => {
  it('reads a confined session only with allowConfined', async () => {
    signIn('confined to this classroom', ['STUDENT']);
    expect(await auth.getAuthSession(request())).toBeNull();
    const read = await auth.getAuthSession(request(), { allowConfined: true });
    expect(read?.confined?.classroomId).toBe(X);
  });

  for (const session of SESSION_NAMES) {
    it(`pages sees the session the gates see: ${session}`, async () => {
      signIn(session, ['STUDENT']);
      const read = await auth.getAuthSession(request(), {
        allowConfined: true,
      });
      const confinement = pages.confinementOf(read);
      expect(confinement?.classroomId ?? null).toBe(SESSIONS[session]?.classroomId ?? null);
      // A session the rule refuses in X is no session there.
      const refused = intendedAllowed(session, []) === 'refused';
      expect(pages.sessionInClassroom(read, X) === null).toBe(refused);
      expect(asAllowed(auth.confinedRoles(read?.confined, X, [])) === 'refused').toBe(refused);
    });
  }
});

describe('assertClassroomAccess resolves the role the rule allows', () => {
  for (const session of SESSION_NAMES) {
    for (const lookup of ROLE_SETS) {
      for (const held of ROLE_SETS) {
        it(`${session}, allowed [${lookup.join(', ')}], holding [${held.join(', ')}]`, async () => {
          signIn(session, held);
          const expected = intendedRole(session, lookup, held);
          const outcome = await auth
            .assertClassroomAccess({
              request: request(),
              classroomSlug: SLUG,
              allowedRoles: lookup,
              resourceType: 'CLASSROOM',
              attemptedAction: 'view',
            })
            .then(
              result => result.membership?.role ?? null,
              (error: unknown) => {
                if (error instanceof Response && error.status === 403) return null;
                throw error;
              }
            );
          expect(outcome).toBe(expected);
        });
      }
    }
  }

  it('looks a confined session up as STUDENT only, and never in another classroom', async () => {
    signIn('confined to this classroom', ['OWNER', 'STUDENT']);
    await auth.assertClassroomAccess({
      request: request(),
      classroomSlug: SLUG,
      allowedRoles: ['OWNER', 'STUDENT'],
      resourceType: 'CLASSROOM',
      attemptedAction: 'view',
    });
    for (const call of mocks.findByClassroomAndUser.mock.calls)
      expect(call[2]).toEqual(['STUDENT']);

    mocks.findByClassroomAndUser.mockClear();
    signIn('confined to another classroom', ['OWNER', 'STUDENT']);
    await expect(
      auth.assertClassroomAccess({
        request: request(),
        classroomSlug: SLUG,
        allowedRoles: [],
        resourceType: 'CLASSROOM',
        attemptedAction: 'view',
      })
    ).rejects.toMatchObject({ status: 403 });
    expect(mocks.findByClassroomAndUser).not.toHaveBeenCalled();
  });
});

describe('assertSlideAccess resolves the role the rule allows', () => {
  /** A public deck in X: everyone may view it, so the answer is who they are. */
  const slide = {
    id: 'slide-1',
    classroom_id: X,
    is_draft: false,
    is_public: true,
    created_by: 'someone-else',
    allow_team_edit: false,
    show_speaker_notes: false,
    multiplex_id: null,
  };

  for (const session of SESSION_NAMES) {
    for (const held of ROLE_SETS) {
      it(`${session}, holding [${held.join(', ')}]`, async () => {
        signIn(session, held);
        const result = await auth.assertSlideAccess({
          request: request(),
          slideId: slide.id,
          slide: slide as never,
          accessType: 'view',
        });
        expect(result.membership?.role ?? null).toBe(intendedRole(session, [], held));
        // In another classroom a confined session is anonymous.
        expect(result.userId).toBe(intendedAllowed(session, []) === 'refused' ? null : 'user-1');
      });
    }
  }
});

describe('assertSlideAccess hands out a Canvas launch frame’s origins', () => {
  const CANVAS = 'https://school-a.instructure.com';
  const slide = {
    id: 'slide-1',
    classroom_id: X,
    is_draft: false,
    is_public: true,
    created_by: 'someone-else',
    allow_team_edit: false,
    show_speaker_notes: false,
    multiplex_id: null,
  };
  const origins = async () =>
    (
      await auth.assertSlideAccess({
        request: request(),
        slideId: slide.id,
        slide: slide as never,
        accessType: 'view',
      })
    ).frameResizeOrigins;

  // MUTATION: hand them to a session counted nowhere, to a course link that
  // frames nothing, or to every session → this fails.
  it('only to a confined session counted in its own classroom, on a course link that frames Classmoji', async () => {
    signIn('confined to this classroom', ['STUDENT']);
    mocks.liveConfinedSession.mockResolvedValue({ ...live(X), frameResizeOrigins: [CANVAS] });
    expect(await origins()).toEqual([CANVAS]);

    mocks.liveConfinedSession.mockResolvedValue({
      ...live(X),
      embedded: false,
      frameResizeOrigins: [CANVAS],
    });
    expect(await origins()).toBeNull();

    // A Coursera or other platform's launch: Canvas's messages only.
    mocks.liveConfinedSession.mockResolvedValue(live(X));
    expect(await origins()).toBeNull();

    signIn('confined to another classroom', ['STUDENT']);
    mocks.liveConfinedSession.mockResolvedValue({
      ...live(Y),
      frameResizeOrigins: [CANVAS],
    });
    expect(await origins()).toBeNull();

    signIn('full', ['STUDENT']);
    expect(await origins()).toBeNull();
  });
});
