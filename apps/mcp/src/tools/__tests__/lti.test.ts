/**
 * The LTI setup tools (`lti_connections_list`, `lti_install_register`,
 * `lti_install_withdraw`, `lti_course_unbind`, `lti_course_link_update`) and
 * `lti_pairing_undo`, through the real registry:
 *   - OWNER only: a TEACHER is refused by the role gate, recorded; the gate
 *     is the shared OWNER gate, applied as every OWNER tool applies it;
 *   - setup tools only: LTI not open to the caller (not a platform admin while
 *     `LTI_ADMINS_ONLY`) answered as not found, recording nothing, an owner
 *     whose invite is not accepted refused and recorded as `role`, and a
 *     classroom that is not open (locked, archived, example) refused and
 *     recorded as `feature_off`; `lti_pairing_undo` is not setup, so any
 *     accepted OWNER may undo (a pending one is refused, recorded as `role`);
 *   - `lti_pairing_undo` with remove needs confirm: true, and says whether
 *     the removal started, did not, or may have (timed out);
 *   - refused under View as (`impersonating`) and for Ask Moji, which is
 *     never offered them;
 *   - each change goes through the LTI service with the resolved classroom
 *     and the caller's actor (`serviceActor`); a course link of another
 *     classroom answers like a missing one, recorded as `other_classroom`.
 */

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { ASK_MOJI_CLIENT_ID } from '@classmoji/auth/mcp-token';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Role } from '@classmoji/database/client';
import type { Viewer } from '../../auth/resolveViewer.ts';

const mocks = vi.hoisted(() => ({
  findAll: vi.fn(),
  findByClassroomAndUser: vi.fn(),
  rolesInClassroom: vi.fn(),
  auditCreate: vi.fn(),
  nonMember: vi.fn(),
  connectionsForOwner: vi.fn(),
  registerInstall: vi.fn(),
  withdrawInstall: vi.fn(),
  unbindCourseLink: vi.fn(),
  setCourseLinkEmbedded: vi.fn(),
  setCourseLinkGradebookSync: vi.fn(),
  gradebookSyncLink: vi.fn(),
  undoPairing: vi.fn(),
}));

vi.mock('@classmoji/services/lti-gradebook', async () => {
  const real = await vi.importActual<typeof import('@classmoji/services/lti-gradebook')>(
    '@classmoji/services/lti-gradebook'
  );
  return {
    ...real,
    setCourseLinkGradebookSync: (...a: unknown[]) => mocks.setCourseLinkGradebookSync(...a),
    gradebookSyncLink: (...a: unknown[]) => mocks.gradebookSyncLink(...a),
  };
});

vi.mock('@classmoji/database', async () =>
  (await import('../../__tests__/prismaSchemaStub.ts')).databaseModuleMock()
);

vi.mock('@classmoji/services/lti', async () => {
  const real =
    await vi.importActual<typeof import('@classmoji/services/lti')>('@classmoji/services/lti');
  return {
    ...real,
    connectionsForOwner: (...a: unknown[]) => mocks.connectionsForOwner(...a),
    registerInstall: (...a: unknown[]) => mocks.registerInstall(...a),
    withdrawInstall: (...a: unknown[]) => mocks.withdrawInstall(...a),
    unbindCourseLink: (...a: unknown[]) => mocks.unbindCourseLink(...a),
    setCourseLinkEmbedded: (...a: unknown[]) => mocks.setCourseLinkEmbedded(...a),
  };
});

vi.mock('@classmoji/services/lti-pairing', async () => {
  const real = await vi.importActual<typeof import('@classmoji/services/lti-pairing')>(
    '@classmoji/services/lti-pairing'
  );
  return { ...real, undoPairing: (...a: unknown[]) => mocks.undoPairing(...a) };
});

vi.mock('@classmoji/services', () => ({
  GitHubProvider: {},
  ClassmojiService: {
    classroom: {
      findAll: (...a: unknown[]) => mocks.findAll(...a),
      getClassroomForUI: (c: unknown) => c,
      getTimeZone: async () => null,
      findByUserId: async () => [],
    },
    classroomMembership: {
      findByClassroomAndUser: (...a: unknown[]) => mocks.findByClassroomAndUser(...a),
      rolesInClassroom: (...a: unknown[]) => mocks.rolesInClassroom(...a),
    },
    audit: {
      create: (...a: unknown[]) => mocks.auditCreate(...a),
      recordNonMemberRefusal: (...a: unknown[]) => mocks.nonMember(...a),
      record: (row: unknown) =>
        import('../../__tests__/support/auditRecord.ts').then(m =>
          m.recordThrough(r => mocks.auditCreate(r))(row)
        ),
    },
  },
}));

const { LtiRefusal } = await import('@classmoji/services/lti');
const { LtiPairingRefusal } = await import('@classmoji/services/lti-pairing');
const {
  ltiConnectionsListTool,
  ltiInstallRegisterTool,
  ltiInstallWithdrawTool,
  ltiCourseUnbindTool,
  ltiCourseLinkUpdateTool,
  ltiPairingUndoTool,
} = await import('../lti.ts');
const { buildMcpServer, registerToolDefinition, toolAnnotations, hiddenFromClient } =
  await import('../../mcp/registry.ts');
const { resetRateLimits } = await import('../../mcp/rateLimit.ts');
const { resetPrismaStub, setPrismaRows } = await import('../../__tests__/prismaSchemaStub.ts');

const TOOLS = [
  ltiConnectionsListTool,
  ltiInstallRegisterTool,
  ltiInstallWithdrawTool,
  ltiCourseUnbindTool,
  ltiCourseLinkUpdateTool,
  ltiPairingUndoTool,
];
const NAMES = TOOLS.map(t => t.name);

const ADMIN_OWNER = 'owner-x';
const classroomRow = (id: string, slug: string, over: Record<string, unknown> = {}) => ({
  id,
  slug,
  status: 'ACTIVE',
  is_archived: false,
  is_example: false,
  ...over,
});
let classrooms = [classroomRow('class-x', 'x'), classroomRow('class-y', 'y')];
const SECOND_OWNER = 'second-owner';
const PENDING_OWNER = 'pending-owner';
const MEMBERSHIPS: Array<{
  classroom_id: string;
  user_id: string;
  role: Role;
  has_accepted_invite?: boolean;
}> = [
  { classroom_id: 'class-x', user_id: ADMIN_OWNER, role: 'OWNER', has_accepted_invite: true },
  { classroom_id: 'class-x', user_id: SECOND_OWNER, role: 'OWNER', has_accepted_invite: true },
  { classroom_id: 'class-x', user_id: 'teacher-x', role: 'TEACHER', has_accepted_invite: true },
  { classroom_id: 'class-x', user_id: 'plain-owner', role: 'OWNER', has_accepted_invite: true },
  { classroom_id: 'class-x', user_id: PENDING_OWNER, role: 'OWNER', has_accepted_invite: false },
  { classroom_id: 'class-y', user_id: ADMIN_OWNER, role: 'OWNER', has_accepted_invite: true },
];
const STUDENT_ID = '11111111-1111-4111-8111-111111111111';
const links: Record<string, { classroom_id: string }> = { 'link-x': { classroom_id: 'class-x' } };

/** One valid call of each tool in classroom `slug`. */
const CALLS = (slug = 'x'): Array<[string, Record<string, unknown>]> => [
  ['lti_connections_list', { classroom: `org/${slug}` }],
  [
    'lti_install_register',
    { classroom: `org/${slug}`, platform_id: 'p1', client_id: 'c1', deployment_id: 'd1' },
  ],
  ['lti_install_withdraw', { classroom: `org/${slug}`, install_id: 'i1' }],
  ['lti_course_unbind', { classroom: `org/${slug}`, course_link_id: 'link-x' }],
  [
    'lti_course_link_update',
    { classroom: `org/${slug}`, course_link_id: 'link-x', embedded: false },
  ],
  ['lti_pairing_undo', { classroom: `org/${slug}`, user_id: STUDENT_ID }],
];
/** The setup tools: `ltiSetupRefusal` applies to these, not to `lti_pairing_undo`. */
const SETUP_CALLS = (slug = 'x') => CALLS(slug).filter(([name]) => name !== 'lti_pairing_undo');
const SETUP_NAMES = NAMES.filter(name => name !== 'lti_pairing_undo');

beforeAll(() => {
  for (const tool of TOOLS) registerToolDefinition(tool as never);
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('PLATFORM_ADMIN_USER_IDS', `${ADMIN_OWNER},${SECOND_OWNER},${PENDING_OWNER}`);
  resetRateLimits();
  resetPrismaStub();
  classrooms = [classroomRow('class-x', 'x'), classroomRow('class-y', 'y')];
  mocks.findAll.mockImplementation(async (where: { slug: string }) =>
    classrooms.filter(c => c.slug === where.slug)
  );
  mocks.findByClassroomAndUser.mockImplementation(
    async (classroomId: string, userId: string, roles: Role[]) => {
      const m = MEMBERSHIPS.find(
        r => r.classroom_id === classroomId && r.user_id === userId && roles.includes(r.role)
      );
      return m ? { id: `m-${classroomId}-${userId}`, ...m } : null;
    }
  );
  mocks.rolesInClassroom.mockImplementation(async (classroomId: string, userId: string) =>
    MEMBERSHIPS.filter(m => m.classroom_id === classroomId && m.user_id === userId).map(m => m.role)
  );
  mocks.auditCreate.mockResolvedValue({ id: 'row' });
  mocks.nonMember.mockResolvedValue({ written: true });
  mocks.connectionsForOwner.mockResolvedValue({
    platforms: [{ id: 'p1', name: 'Coursera', kind: 'coursera' }],
    installs: [],
    courseLinks: [],
    learnerAccounts: null,
    otherClassroomsInOrganization: 2,
    toolUrls: {
      loginUrl: 'https://app.example/lti/login',
      redirectUrl: 'https://app.example/lti/launch',
      targetLinkUrl: 'https://app.example/lti/launch',
      jwksUrl: 'https://app.example/lti/jwks.json',
      canvasCustomFields: 'masquerading_user=$Canvas.masqueradingUser.userId',
    },
    permissions: [
      { scope: 'https://lms.example/scope/score', name: 'Scores', needed: 'always', use: 'u' },
    ],
  });
  mocks.registerInstall.mockResolvedValue({
    created: true,
    audit: { written: 1, missed: 0 },
    install: {
      id: 'i1',
      platform_id: 'p1',
      client_id: 'c1',
      deployment_id: 'd1',
      created_at: new Date('2026-12-01T00:00:00Z'),
      proven_at: null,
      approved_at: null,
      disabled_at: null,
      request_ip: 'hashed-address',
      proof_launch: { roles: ['x'] },
    },
  });
  mocks.withdrawInstall.mockResolvedValue({ withdrawn: true, audit: { written: 1, missed: 0 } });
  mocks.unbindCourseLink.mockResolvedValue({ endedSessions: 3, audit: { written: 1, missed: 0 } });
  mocks.setCourseLinkEmbedded.mockResolvedValue({
    changed: true,
    audit: { written: 1, missed: 0 },
  });
  mocks.setCourseLinkGradebookSync.mockResolvedValue({
    changed: true,
    started: true,
    audit: { written: 1, missed: 0 },
  });
  mocks.gradebookSyncLink.mockResolvedValue({ id: 'link-x' });
  mocks.undoPairing.mockResolvedValue({
    keys: 1,
    endedSessions: 1,
    removal: null,
    audit: { written: 1, missed: 0 },
  });
  setPrismaRows({
    ltiCourseLink: {
      findUnique: (args: { where: { id: string } }) => links[args.where.id] ?? null,
    },
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const viewer = (userId: string, overrides: Partial<Viewer> = {}): Viewer => ({
  userId,
  clientId: 'personal-client',
  scopes: new Set(['read', 'write']),
  ...overrides,
});

async function call(v: Viewer, name: string, args: Record<string, unknown>) {
  const server = buildMcpServer(v);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'lti-test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    return { isError: result.isError, json: JSON.parse(result.content[0].text) };
  } finally {
    await client.close();
  }
}

const refusals = () =>
  mocks.auditCreate.mock.calls
    .map(
      ([r]) =>
        r as {
          action?: string;
          role?: string;
          classroom_id?: string;
          data?: { reason?: string; tool?: string };
        }
    )
    .filter(r => r.action === 'ACCESS_DENIED');

const serviceCalls = () =>
  mocks.connectionsForOwner.mock.calls.length +
  mocks.registerInstall.mock.calls.length +
  mocks.withdrawInstall.mock.calls.length +
  mocks.unbindCourseLink.mock.calls.length +
  mocks.setCourseLinkEmbedded.mock.calls.length +
  mocks.setCourseLinkGradebookSync.mock.calls.length +
  mocks.undoPairing.mock.calls.length;

const actor = (tool: string) => ({
  userId: ADMIN_OWNER,
  role: 'OWNER',
  tool,
  impersonatedBy: null,
  clientId: 'personal-client',
  via: 'mcp',
});

describe('the gate', () => {
  it.each(CALLS())('refuses a TEACHER (%s), recorded', async (name, args) => {
    const { isError, json } = await call(viewer('teacher-x'), name, args);
    expect(isError).toBe(true);
    expect(json.error).toBe('forbidden');
    expect(serviceCalls()).toBe(0);
    expect(refusals()).toEqual([
      expect.objectContaining({ role: 'TEACHER', data: expect.objectContaining({ tool: name }) }),
    ]);
  });

  it.each(SETUP_CALLS())(
    'answers an owner LTI is not open to (%s) as not found, recording nothing',
    async (name, args) => {
      const { isError, json } = await call(viewer('plain-owner'), name, args);
      expect(isError).toBe(true);
      expect(json).toMatchObject({ error: 'not_found', code: 'LTI_NOT_AVAILABLE' });
      expect(serviceCalls()).toBe(0);
      expect(mocks.auditCreate).not.toHaveBeenCalled();
      expect(mocks.nonMember).not.toHaveBeenCalled();
    }
  );

  it('refuses every setup tool to an owner whose invite is not accepted, recorded as role', async () => {
    for (const [name, args] of SETUP_CALLS()) {
      const { isError, json } = await call(viewer(PENDING_OWNER), name, args);
      expect(isError).toBe(true);
      expect(json).toMatchObject({ error: 'forbidden', code: 'LTI_NOT_ACCEPTED' });
    }
    expect(serviceCalls()).toBe(0);
    expect(refusals().map(r => [r.data?.tool, r.data?.reason, r.role])).toEqual(
      SETUP_NAMES.map(name => [name, 'role', 'OWNER'])
    );
  });

  it.each([
    ['locked', { status: 'LOCKED' }],
    ['unpublished', { status: 'UNPUBLISHED' }],
    ['archived', { is_archived: true }],
    ['an example', { is_example: true }],
  ])(
    'takes only an unlink in a classroom that is %s, the rest refused and recorded',
    async (_label, over) => {
      classrooms = [classroomRow('class-x', 'x', over)];
      const open = ['lti_connections_list', 'lti_course_unbind'];
      for (const [name, args] of SETUP_CALLS().filter(([name]) => !open.includes(name))) {
        const { isError, json } = await call(viewer(ADMIN_OWNER), name, args);
        expect(isError).toBe(true);
        expect(json).toMatchObject({ error: 'forbidden', code: 'LTI_CLASSROOM_NOT_OPEN' });
      }
      expect(serviceCalls()).toBe(0);
      expect(refusals().map(r => [r.data?.tool, r.data?.reason, r.role])).toEqual(
        SETUP_NAMES.filter(name => !open.includes(name)).map(name => [name, 'feature_off', 'OWNER'])
      );

      const listed = await call(viewer(ADMIN_OWNER), 'lti_connections_list', {
        classroom: 'org/x',
      });
      expect(Object.keys(listed.json).sort()).toEqual(['classroom', 'course_links', 'note']);
      const unlinked = await call(viewer(ADMIN_OWNER), 'lti_course_unbind', {
        classroom: 'org/x',
        course_link_id: 'link-x',
      });
      expect(unlinked.json).toMatchObject({ unbound: true, course_link_id: 'link-x' });
      expect(mocks.unbindCourseLink).toHaveBeenCalledWith(
        expect.objectContaining({ classroomId: 'class-x', actor: actor('lti_course_unbind') })
      );
    }
  );

  it('refuses lti_pairing_undo to an owner whose invite is not accepted, recorded as role', async () => {
    for (const remove of [false, true]) {
      const { isError, json } = await call(viewer(PENDING_OWNER), 'lti_pairing_undo', {
        classroom: 'org/x',
        user_id: STUDENT_ID,
        ...(remove ? { remove: true, confirm: true } : {}),
      });
      expect(isError).toBe(true);
      expect(json).toMatchObject({
        error: 'forbidden',
        code: 'LTI_NOT_ACCEPTED',
        message: 'Accept your invite to this class to undo an LMS link.',
      });
    }
    expect(mocks.undoPairing).not.toHaveBeenCalled();
    expect(refusals().map(r => [r.data?.tool, r.data?.reason, r.role])).toEqual([
      ['lti_pairing_undo', 'role', 'OWNER'],
      ['lti_pairing_undo', 'role', 'OWNER'],
    ]);
  });

  it('lets an OWNER who is not a platform admin undo a link (not setup)', async () => {
    const { isError, json } = await call(viewer('plain-owner'), 'lti_pairing_undo', {
      classroom: 'org/x',
      user_id: STUDENT_ID,
    });
    expect(isError).toBeFalsy();
    expect(json).toMatchObject({ undone: true });
    expect(mocks.undoPairing).toHaveBeenCalledWith(
      expect.objectContaining({ classroomId: 'class-x', userId: STUDENT_ID })
    );
  });

  it.each(CALLS())('refuses %s under View as, recorded', async (name, args) => {
    const { isError, json } = await call(
      viewer(ADMIN_OWNER, { impersonatedBy: 'admin-1' }),
      name,
      args
    );
    expect(isError).toBe(true);
    expect(json.code).toBe('IMPERSONATED');
    expect(serviceCalls()).toBe(0);
    expect(refusals()).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ reason: 'impersonating' }) }),
    ]);
  });

  it.each(CALLS())('never offers or runs %s for Ask Moji', async (name, args) => {
    expect(hiddenFromClient(name, { clientId: ASK_MOJI_CLIENT_ID })).toBe(true);
    // Not registered for the Ask Moji client at all.
    await expect(
      call(viewer(ADMIN_OWNER, { clientId: ASK_MOJI_CLIENT_ID }), name, args)
    ).rejects.toThrow();
    // And refused by the handler itself, should it ever be reached.
    const tool = TOOLS.find(t => t.name === name)!;
    const ctx = {
      viewer: viewer(ADMIN_OWNER, { clientId: ASK_MOJI_CLIENT_ID }),
      classroom: {
        classroomId: 'class-x',
        classroom: classroomRow('class-x', 'x'),
        status: 'ACTIVE',
        role: 'OWNER',
      },
    };
    await expect(tool.handler(args as never, ctx as never)).rejects.toMatchObject({
      kind: 'forbidden',
      code: 'NOT_ALLOWED',
    });
    expect(serviceCalls()).toBe(0);
  });

  it('annotates each tool', () => {
    expect(toolAnnotations(ltiConnectionsListTool as never)).toMatchObject({ readOnlyHint: true });
    expect(toolAnnotations(ltiInstallRegisterTool as never)).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
    });
    expect(toolAnnotations(ltiInstallWithdrawTool as never)).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
    });
    expect(toolAnnotations(ltiCourseUnbindTool as never)).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });
    expect(toolAnnotations(ltiCourseLinkUpdateTool as never)).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: true,
    });
    expect(toolAnnotations(ltiPairingUndoTool as never)).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    });
    for (const tool of TOOLS) {
      expect(Buffer.byteLength(tool.description, 'utf8'), tool.name).toBeLessThan(1500);
    }
  });
});

describe('the tools', () => {
  it('lists the owner’s connections in the resolved classroom, writing no row', async () => {
    const { isError, json } = await call(viewer(ADMIN_OWNER), 'lti_connections_list', {
      classroom: 'org/x',
    });
    expect(isError).toBeFalsy();
    expect(mocks.connectionsForOwner).toHaveBeenCalledWith({
      userId: ADMIN_OWNER,
      classroomId: 'class-x',
    });
    expect(json).toMatchObject({
      platforms: [{ id: 'p1', name: 'Coursera', kind: 'coursera' }],
      other_classrooms_in_organization: 2,
      tool_urls: {
        login_url: 'https://app.example/lti/login',
        jwks_url: 'https://app.example/lti/jwks.json',
        canvas_custom_fields: 'masquerading_user=$Canvas.masqueradingUser.userId',
        canvas_privacy_level: 'Public',
      },
      // The same permissions list the setup screen shows.
      permissions: [
        { scope: 'https://lms.example/scope/score', name: 'Scores', needed: 'always', use: 'u' },
      ],
    });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('marks a Canvas install with no address, as the setup screen does', async () => {
    const install = { id: 'i-none', canvas_host: null, needs_canvas_host: true };
    mocks.connectionsForOwner.mockResolvedValueOnce({
      ...(await mocks.connectionsForOwner()),
      installs: [install],
    });
    const { json } = await call(viewer(ADMIN_OWNER), 'lti_connections_list', {
      classroom: 'org/x',
    });
    expect(json).toMatchObject({ installs: [install] });
    expect(ltiConnectionsListTool.description).toContain('needs_canvas_host');
  });

  it('registers an install for the caller, showing none of its stored launch data', async () => {
    const { isError, json } = await call(viewer(ADMIN_OWNER), 'lti_install_register', {
      classroom: 'org/x',
      platform_id: 'p1',
      client_id: 'c1',
      deployment_id: 'd1',
    });
    expect(isError).toBeFalsy();
    expect(mocks.registerInstall).toHaveBeenCalledWith(
      {
        platformId: 'p1',
        clientId: 'c1',
        deploymentId: 'd1',
        canvasHost: null,
        userId: ADMIN_OWNER,
        ip: null,
      },
      { actor: actor('lti_install_register'), classroomId: 'class-x' }
    );
    expect(json).toMatchObject({
      created: true,
      install: { id: 'i1', state: 'awaiting_first_launch' },
    });
    const text = JSON.stringify(json);
    for (const hidden of ['request_ip', 'hashed-address', 'proof_launch']) {
      expect(text).not.toContain(hidden);
    }
  });

  it('passes a Canvas address to the service, and answers its refusal as invalid_params', async () => {
    await call(viewer(ADMIN_OWNER), 'lti_install_register', {
      classroom: 'org/x',
      platform_id: 'p1',
      client_id: 'c1',
      deployment_id: 'd1',
      canvas_host: 'canvas.school.edu',
    });
    expect(mocks.registerInstall).toHaveBeenLastCalledWith(
      expect.objectContaining({ canvasHost: 'canvas.school.edu' }),
      expect.anything()
    );
    for (const code of ['canvas_host_required', 'canvas_host_invalid'] as const) {
      mocks.registerInstall.mockRejectedValueOnce(new LtiRefusal(code));
      const { isError, json } = await call(viewer(ADMIN_OWNER), 'lti_install_register', {
        classroom: 'org/x',
        platform_id: 'p1',
        client_id: 'c1',
        deployment_id: 'd1',
        canvas_host: 'canvas.school.edu:8443',
      });
      expect(isError).toBe(true);
      expect(json).toMatchObject({ error: 'invalid_params', code: code.toUpperCase() });
    }
    expect(refusals()).toEqual([]);
  });

  it('a repeat registration answers the install as it stands (switched off: disabled)', async () => {
    mocks.registerInstall.mockResolvedValueOnce({
      created: false,
      audit: { written: 0, missed: 0 },
      install: {
        id: 'i1',
        platform_id: 'p1',
        client_id: 'c1',
        deployment_id: 'd1',
        created_at: new Date('2026-12-01T00:00:00Z'),
        proven_at: null,
        approved_at: null,
        disabled_at: new Date('2026-12-02T00:00:00Z'),
      },
    });
    const { json, isError } = await call(viewer(ADMIN_OWNER), 'lti_install_register', {
      classroom: 'org/x',
      platform_id: 'p1',
      client_id: 'c1',
      deployment_id: 'd1',
    });
    expect(isError).toBeFalsy();
    expect(json).toMatchObject({ created: false, install: { id: 'i1', state: 'disabled' } });
  });

  it('answers a service refusal as invalid_params, recording nothing', async () => {
    mocks.registerInstall.mockRejectedValue(new LtiRefusal('pending_cap_owner'));
    const { isError, json } = await call(viewer(ADMIN_OWNER), 'lti_install_register', {
      classroom: 'org/x',
      platform_id: 'p1',
      client_id: 'c1',
      deployment_id: 'd1',
    });
    expect(isError).toBe(true);
    expect(json).toMatchObject({ error: 'invalid_params', code: 'PENDING_CAP_OWNER' });
    expect(refusals()).toEqual([]);
  });

  it('withdraws an install for the caller, in the resolved classroom', async () => {
    const { isError, json } = await call(viewer(ADMIN_OWNER), 'lti_install_withdraw', {
      classroom: 'org/x',
      install_id: 'i1',
    });
    expect(isError).toBeFalsy();
    expect(mocks.withdrawInstall).toHaveBeenCalledWith({
      installId: 'i1',
      userId: ADMIN_OWNER,
      classroomId: 'class-x',
      actor: actor('lti_install_withdraw'),
    });
    expect(json).toEqual({ withdrawn: true, install_id: 'i1' });
  });

  it('answers a withdraw of a launched or switched-off install as invalid_params, and another owner’s as missing', async () => {
    mocks.withdrawInstall.mockRejectedValueOnce(new LtiRefusal('install_proven'));
    const proven = await call(viewer(ADMIN_OWNER), 'lti_install_withdraw', {
      classroom: 'org/x',
      install_id: 'i1',
    });
    expect(proven.json).toMatchObject({ error: 'invalid_params', code: 'INSTALL_PROVEN' });
    mocks.withdrawInstall.mockRejectedValueOnce(new LtiRefusal('not_found'));
    const missing = await call(viewer(ADMIN_OWNER), 'lti_install_withdraw', {
      classroom: 'org/x',
      install_id: 'someone-elses',
    });
    expect(missing.json).toMatchObject({ error: 'not_found' });
    mocks.withdrawInstall.mockRejectedValueOnce(new LtiRefusal('install_disabled'));
    const off = await call(viewer(ADMIN_OWNER), 'lti_install_withdraw', {
      classroom: 'org/x',
      install_id: 'i1',
    });
    expect(off.json).toMatchObject({ error: 'invalid_params', code: 'INSTALL_DISABLED' });
    expect(refusals()).toEqual([]);
  });

  it('lets a second accepted owner withdraw and list, as OWNER', async () => {
    const { isError } = await call(viewer(SECOND_OWNER), 'lti_install_withdraw', {
      classroom: 'org/x',
      install_id: 'i1',
    });
    expect(isError).toBeFalsy();
    expect(mocks.withdrawInstall.mock.calls[0][0]).toMatchObject({
      userId: SECOND_OWNER,
      actor: expect.objectContaining({ userId: SECOND_OWNER, role: 'OWNER' }),
    });
    const listed = await call(viewer(SECOND_OWNER), 'lti_connections_list', {
      classroom: 'org/x',
    });
    expect(listed.isError).toBeFalsy();
    expect(mocks.connectionsForOwner).toHaveBeenCalledWith({
      userId: SECOND_OWNER,
      classroomId: 'class-x',
    });
  });

  it('unbinds a link of the resolved classroom, for the caller', async () => {
    const { isError, json } = await call(viewer(ADMIN_OWNER), 'lti_course_unbind', {
      classroom: 'org/x',
      course_link_id: 'link-x',
    });
    expect(isError).toBeFalsy();
    expect(mocks.unbindCourseLink).toHaveBeenCalledWith({
      linkId: 'link-x',
      classroomId: 'class-x',
      actor: actor('lti_course_unbind'),
    });
    expect(json).toMatchObject({ unbound: true, ended_sessions: 3 });
  });

  it('switches the embedded reader, for the caller', async () => {
    const { isError, json } = await call(viewer(ADMIN_OWNER), 'lti_course_link_update', {
      classroom: 'org/x',
      course_link_id: 'link-x',
      embedded: false,
    });
    expect(isError).toBeFalsy();
    expect(mocks.setCourseLinkEmbedded).toHaveBeenCalledWith({
      linkId: 'link-x',
      classroomId: 'class-x',
      embedded: false,
      actor: actor('lti_course_link_update'),
    });
    expect(json).toEqual({ course_link_id: 'link-x', embedded: false, changed: true });
    expect(mocks.setCourseLinkGradebookSync).not.toHaveBeenCalled();
  });

  it('switches gradebook sync, for the caller; refuses a call that names neither switch', async () => {
    const { isError, json } = await call(viewer(ADMIN_OWNER), 'lti_course_link_update', {
      classroom: 'org/x',
      course_link_id: 'link-x',
      gradebook_sync: true,
    });
    expect(isError).toBeFalsy();
    expect(mocks.setCourseLinkGradebookSync).toHaveBeenCalledWith({
      linkId: 'link-x',
      classroomId: 'class-x',
      on: true,
      actor: actor('lti_course_link_update'),
    });
    expect(mocks.setCourseLinkEmbedded).not.toHaveBeenCalled();
    expect(json).toEqual({
      course_link_id: 'link-x',
      gradebook_sync: true,
      changed: true,
      sync_started: true,
    });

    // A switch that started nothing names why, in the web screen's words.
    mocks.setCourseLinkGradebookSync.mockResolvedValueOnce({
      changed: true,
      started: false,
      notStarted: 'not_set_up',
      syncNote:
        'Gradebook sync on. It syncs once the course link is approved and its platform is turned on.',
      audit: { written: 1, missed: 0 },
    });
    const idle = await call(viewer(ADMIN_OWNER), 'lti_course_link_update', {
      classroom: 'org/x',
      course_link_id: 'link-x',
      gradebook_sync: true,
    });
    expect(idle.json).toMatchObject({
      sync_started: false,
      sync_note:
        'Gradebook sync on. It syncs once the course link is approved and its platform is turned on.',
    });

    const neither = await call(viewer(ADMIN_OWNER), 'lti_course_link_update', {
      classroom: 'org/x',
      course_link_id: 'link-x',
    });
    expect(neither.json).toMatchObject({ error: 'invalid_params', code: 'NOTHING_TO_UPDATE' });
  });

  it('a gradebook switch on a link of another classroom answers as missing, recorded as other_classroom', async () => {
    const { LtiGradebookRefusal } = await import('@classmoji/services/lti-gradebook');
    mocks.setCourseLinkGradebookSync.mockRejectedValueOnce(
      new LtiGradebookRefusal('not_found', { foreign: true })
    );
    const { json } = await call(viewer(ADMIN_OWNER), 'lti_course_link_update', {
      classroom: 'org/y',
      course_link_id: 'link-x',
      gradebook_sync: false,
    });
    expect(json).toMatchObject({ error: 'not_found' });
    expect(refusals().map(r => r.data?.reason)).toEqual(['other_classroom']);
  });

  it('changes nothing when the gradebook switch would be refused, the embedded switch included', async () => {
    const { LtiGradebookRefusal } = await import('@classmoji/services/lti-gradebook');
    mocks.gradebookSyncLink.mockRejectedValueOnce(new LtiGradebookRefusal('not_canvas'));
    const { json } = await call(viewer(ADMIN_OWNER), 'lti_course_link_update', {
      classroom: 'org/x',
      course_link_id: 'link-x',
      embedded: true,
      gradebook_sync: true,
    });
    expect(json).toMatchObject({ error: 'invalid_params', code: 'NOT_CANVAS' });
    expect(mocks.setCourseLinkEmbedded).not.toHaveBeenCalled();
    expect(mocks.setCourseLinkGradebookSync).not.toHaveBeenCalled();
  });

  it('answers the owner of Y about X’s link like a missing one, recorded as other_classroom', async () => {
    mocks.unbindCourseLink.mockRejectedValueOnce(new LtiRefusal('not_found', { foreign: true }));
    const foreign = await call(viewer(ADMIN_OWNER), 'lti_course_unbind', {
      classroom: 'org/y',
      course_link_id: 'link-x',
    });
    mocks.unbindCourseLink.mockRejectedValueOnce(new LtiRefusal('not_found'));
    const missing = await call(viewer(ADMIN_OWNER), 'lti_course_unbind', {
      classroom: 'org/y',
      course_link_id: 'no-such-link',
    });
    expect(foreign).toEqual(missing);
    expect(foreign.json).toMatchObject({ error: 'not_found' });
    expect(mocks.unbindCourseLink.mock.calls[0][0]).toMatchObject({
      linkId: 'link-x',
      classroomId: 'class-y',
    });
    expect(refusals()).toEqual([
      expect.objectContaining({
        classroom_id: 'class-y',
        data: expect.objectContaining({ tool: 'lti_course_unbind', reason: 'other_classroom' }),
      }),
    ]);
  });
});

describe('lti_pairing_undo', () => {
  it("undoes the student's link in the resolved classroom, for the caller", async () => {
    const { isError, json } = await call(viewer(ADMIN_OWNER), 'lti_pairing_undo', {
      classroom: 'org/x',
      user_id: STUDENT_ID,
    });
    expect(isError).toBeFalsy();
    expect(mocks.undoPairing).toHaveBeenCalledWith({
      classroomId: 'class-x',
      userId: STUDENT_ID,
      actor: actor('lti_pairing_undo'),
      remove: false,
    });
    expect(json).toEqual({ undone: true, user_id: STUDENT_ID, keys: 1, ended_sessions: 1 });
  });

  it('undo and remove says whether the removal started', async () => {
    const removeCall = () =>
      call(viewer(ADMIN_OWNER), 'lti_pairing_undo', {
        classroom: 'org/x',
        user_id: STUDENT_ID,
        remove: true,
        confirm: true,
      });
    const answer = (removal: unknown, staff = false) =>
      mocks.undoPairing.mockResolvedValueOnce({
        keys: 1,
        endedSessions: 0,
        removal,
        blocked: true,
        staff,
        audit: { written: 2, missed: 0 },
      });
    answer({ runId: 'run-1' });
    const started = await removeCall();
    expect(mocks.undoPairing.mock.calls[0][0]).toMatchObject({ remove: true });
    expect(started.json).toMatchObject({ removal: 'started' });

    answer({ error: 'not_started' });
    const notStarted = (await removeCall()).json.removal as string;
    expect(notStarted).toMatch(/^not_started/);
    expect(notStarted).toContain('roster_remove_student');
    expect(notStarted).toContain('roster_block_lift');
    expect(notStarted).toContain('the class invite link');

    answer({ error: 'timed_out' });
    const timedOut = (await removeCall()).json.removal as string;
    expect(timedOut).toMatch(/^timed_out/);
    expect(timedOut).toContain('may or may not have started');

    // A member of the teaching team: the answer says their role stays.
    answer({ error: 'not_started' }, true);
    const staff = (await removeCall()).json.removal as string;
    expect(staff).toMatch(/^not_started/);
    expect(staff).toContain(
      'teaching-team role stays, and once it goes they cannot join as a student again until ' +
        'roster_block_lift lets them back in'
    );
    answer({ error: 'timed_out' }, true);
    const staffTimedOut = (await removeCall()).json.removal as string;
    expect(staffTimedOut).toMatch(/^timed_out/);
    expect(staffTimedOut).toContain('once it goes they cannot join as a student again');
    answer({ runId: 'run-2' }, true);
    const staffStarted = (await removeCall()).json.removal as string;
    expect(staffStarted).toMatch(/^started: only their STUDENT membership goes/);
    expect(staffStarted).toContain('teaching-team role stays');
  });

  it('refuses remove without confirm: true before any change', async () => {
    const { isError, json } = await call(viewer(ADMIN_OWNER), 'lti_pairing_undo', {
      classroom: 'org/x',
      user_id: STUDENT_ID,
      remove: true,
    });
    expect(isError).toBe(true);
    expect(json).toMatchObject({ error: 'invalid_params', code: 'CONFIRM_REQUIRED' });
    expect(mocks.undoPairing).not.toHaveBeenCalled();
    expect(refusals()).toEqual([]);
  });

  it('refuses a classroom whose LMS learners do not sign in with Classmoji, recorded', async () => {
    mocks.undoPairing.mockRejectedValueOnce(new LtiPairingRefusal('not_classmoji_mode'));
    const { isError, json } = await call(viewer(ADMIN_OWNER), 'lti_pairing_undo', {
      classroom: 'org/x',
      user_id: STUDENT_ID,
    });
    expect(isError).toBe(true);
    expect(json).toMatchObject({ error: 'forbidden', code: 'LTI_NOT_CLASSMOJI_ACCOUNTS' });
    expect(refusals()).toEqual([
      expect.objectContaining({
        role: 'OWNER',
        data: expect.objectContaining({ tool: 'lti_pairing_undo', reason: 'feature_off' }),
      }),
    ]);
  });

  it('answers a user with no link here as not found, and a launch-only account as invalid', async () => {
    mocks.undoPairing.mockRejectedValueOnce(new LtiPairingRefusal('not_paired'));
    const missing = await call(viewer(ADMIN_OWNER), 'lti_pairing_undo', {
      classroom: 'org/x',
      user_id: STUDENT_ID,
    });
    expect(missing.json).toMatchObject({ error: 'not_found', code: 'NOT_PAIRED' });
    mocks.undoPairing.mockRejectedValueOnce(new LtiPairingRefusal('launch_only'));
    const launchOnly = await call(viewer(ADMIN_OWNER), 'lti_pairing_undo', {
      classroom: 'org/x',
      user_id: STUDENT_ID,
    });
    expect(launchOnly.json).toMatchObject({ error: 'invalid_params', code: 'LAUNCH_ONLY' });
    expect(refusals()).toEqual([]);
  });
});
