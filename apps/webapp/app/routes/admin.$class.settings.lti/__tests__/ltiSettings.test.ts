/**
 * Settings → LTI (`admin.$class.settings.lti`): its own OWNER gate on the
 * loader and the action, then the LTI rule (`ltiSetupRefusal`, real here):
 *   - LTI not open to the caller (not a platform admin while `LTI_ADMINS_ONLY`): a 404,
 *     with nothing recorded;
 *   - an OWNER whose invite is not accepted: refused and recorded as `role`,
 *     reading and changing nothing;
 *   - a classroom that is not open (locked, unpublished, archived, example):
 *     refused and recorded as `feature_off`;
 *   - View as: the screen read-only, its load recorded as a VIEW row (another
 *     person's setup), and every action refused and recorded as `impersonating`;
 *   - the gate is the shared OWNER gate, applied as every OWNER screen applies it;
 *   - the mutation gate's recorder runs before the gate;
 *   - each intent (register, withdraw, unbind, embedded) calls the LTI
 *     service with the gate's classroom (never one the request names) and the
 *     actor for its tool; the route writes no row;
 *   - a course link of another classroom answers like a missing one and is
 *     recorded as `other_classroom` (the owner of Y never reaches X's link).
 * A TEACHER is refused by the gate itself (`requireClassroomAdmin` admits
 * OWNER only), which records its own refusal.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireClassroomAdmin: vi.fn(),
  assertClassroomMutationAllowed: vi.fn(),
  recordRefusal: vi.fn(),
  recordMutationRefusal: vi.fn(),
  requestImpersonator: vi.fn(),
  connectionsForOwner: vi.fn(),
  registerInstall: vi.fn(),
  withdrawInstall: vi.fn(),
  recordView: vi.fn(),
  unbindCourseLink: vi.fn(),
  setCourseLinkEmbedded: vi.fn(),
  setCourseLinkGradebookSync: vi.fn(),
  linkFindUnique: vi.fn(),
}));

vi.mock('~/utils/routeAuth.server', () => ({
  requireClassroomAdmin: (...a: unknown[]) => mocks.requireClassroomAdmin(...a),
  assertClassroomMutationAllowed: (...a: unknown[]) => mocks.assertClassroomMutationAllowed(...a),
}));

vi.mock('@classmoji/auth/refusal-audit', () => ({
  recordRefusal: (...a: unknown[]) => mocks.recordRefusal(...a),
  recordMutationRefusal: (...a: unknown[]) => mocks.recordMutationRefusal(...a),
}));

vi.mock('~/utils/viewAudit.server', () => ({
  recordView: (...a: unknown[]) => mocks.recordView(...a),
}));

vi.mock('@classmoji/auth/request-impersonator', () => ({
  requestImpersonator: (...a: unknown[]) => mocks.requestImpersonator(...a),
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({
    ltiCourseLink: { findUnique: (...a: unknown[]) => mocks.linkFindUnique(...a) },
  }),
}));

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

vi.mock('@classmoji/services/lti-gradebook', async () => {
  const real = await vi.importActual<typeof import('@classmoji/services/lti-gradebook')>(
    '@classmoji/services/lti-gradebook'
  );
  return {
    ...real,
    setCourseLinkGradebookSync: (...a: unknown[]) => mocks.setCourseLinkGradebookSync(...a),
  };
});

vi.mock('~/components', () => ({ SettingSection: () => null, EmptyState: () => null }));
vi.mock('~/hooks', () => ({ useGlobalFetcher: () => ({ fetcher: null }) }));
vi.mock('~/hooks/useGitWeb', () => ({ useGitWeb: () => ({ terms: {} }) }));

const { LtiRefusal } = await import('@classmoji/services/lti');
const { GRADEBOOK_SYNC_NOT_STARTED, LtiGradebookRefusal } =
  await import('@classmoji/services/lti-gradebook');
const { loader, action, unlinkText } = await import('../route');

const ADMIN = 'admin-owner';
const SECOND_OWNER = 'second-owner';
const OPEN_CLASSROOM = {
  id: 'class-x',
  slug: 'x',
  status: 'ACTIVE',
  is_archived: false,
  is_example: false,
};

const gate = (over: Record<string, unknown> = {}, classroom: Record<string, unknown> = {}) => ({
  userId: ADMIN,
  classroom: { ...OPEN_CLASSROOM, ...classroom },
  membership: { role: 'OWNER', has_accepted_invite: true },
  impersonatedBy: null,
  ...over,
});

const load = (method = 'GET') =>
  loader({
    params: { class: 'x' },
    request: new Request('http://x/admin/x/settings/lti', { method }),
  } as never) as Promise<{ open: boolean; viewingAs: boolean; connections: unknown }>;

type Answer = { success?: string; error?: string; action?: string };
const post = async (intent: string, body: unknown, headers: Record<string, string> = {}) => {
  const result = await action({
    params: { class: 'x' },
    request: new Request(`http://x/admin/x/settings/lti?/${intent}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
  } as never);
  // `data(...)` answers carry their status; plain objects are a 200.
  const shaped = result as { type?: string; data?: Answer; init?: { status?: number } };
  if (shaped && shaped.type === 'DataWithResponseInit') {
    return { status: shaped.init?.status ?? 200, body: shaped.data as Answer };
  }
  return { status: 200, body: result as Answer };
};

const caught = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (thrown) {
    return thrown;
  }
  throw new Error('expected a throw');
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('PLATFORM_ADMIN_USER_IDS', `${ADMIN},${SECOND_OWNER}`);
  mocks.requireClassroomAdmin.mockResolvedValue(gate());
  mocks.requestImpersonator.mockResolvedValue(null);
  mocks.recordRefusal.mockResolvedValue(undefined);
  mocks.recordMutationRefusal.mockResolvedValue(undefined);
  mocks.connectionsForOwner.mockResolvedValue({ platforms: [], installs: [], courseLinks: [] });
  mocks.registerInstall.mockResolvedValue({ install: { id: 'i1' }, created: true });
  mocks.withdrawInstall.mockResolvedValue({ withdrawn: true, audit: { written: 1, missed: 0 } });
  mocks.recordView.mockResolvedValue(undefined);
  mocks.unbindCourseLink.mockResolvedValue({ endedSessions: 0, audit: { written: 1, missed: 0 } });
  mocks.setCourseLinkEmbedded.mockResolvedValue({
    changed: true,
    audit: { written: 1, missed: 0 },
  });
  mocks.setCourseLinkGradebookSync.mockResolvedValue({
    changed: true,
    started: false,
    notStarted: 'start_failed',
    syncNote: GRADEBOOK_SYNC_NOT_STARTED.start_failed,
    audit: { written: 1, missed: 0 },
  });
  mocks.linkFindUnique.mockResolvedValue(null);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const actor = (tool: string, impersonatedBy: string | null = null) => ({
  userId: ADMIN,
  role: 'OWNER',
  tool,
  impersonatedBy,
});

describe('the gate', () => {
  it('runs the OWNER gate on the loader and the action', async () => {
    await load();
    await post('register', { platform_id: 'p1', client_id: 'c', deployment_id: 'd' });
    expect(mocks.requireClassroomAdmin).toHaveBeenCalledTimes(2);
    for (const call of mocks.requireClassroomAdmin.mock.calls) {
      expect(call[1]).toBe('x');
      expect(call[2]).toMatchObject({ resourceType: 'LTI_CONNECTION' });
    }
  });

  it('refuses an owner whose invite is not accepted, on the loader and every action, recorded as role', async () => {
    mocks.requireClassroomAdmin.mockResolvedValue(
      gate({ membership: { role: 'OWNER', has_accepted_invite: false } })
    );
    const thrown = (await caught(load)) as {
      type?: string;
      data?: unknown;
      init?: { status?: number };
    };
    expect(thrown.init?.status).toBe(403);
    // The sentence itself: the root error page renders what it is given.
    expect(thrown.data).toBe('Accept your invite to this class to set up LTI.');
    expect(mocks.connectionsForOwner).not.toHaveBeenCalled();
    expect(mocks.recordRefusal).toHaveBeenLastCalledWith(
      expect.any(Request),
      expect.objectContaining({ userId: ADMIN, role: 'OWNER' }),
      { tool: 'web:settings.lti.view', reason: 'role' }
    );
    for (const [intent, body] of [
      ['register', { platform_id: 'p1', client_id: 'c', deployment_id: 'd' }],
      ['withdraw', { install_id: 'i1' }],
      ['unbind', { course_link_id: 'l1' }],
      ['embedded', { course_link_id: 'l1', embedded: true }],
    ] as const) {
      const answer = await post(intent, body);
      expect(answer.status).toBe(403);
      expect(answer.body.error).toMatch(/Accept your invite/);
      expect(mocks.recordRefusal).toHaveBeenLastCalledWith(
        expect.any(Request),
        expect.objectContaining({ userId: ADMIN, role: 'OWNER' }),
        { tool: 'web:admin.settings.lti', reason: 'role' }
      );
    }
    expect(mocks.registerInstall).not.toHaveBeenCalled();
    expect(mocks.withdrawInstall).not.toHaveBeenCalled();
    expect(mocks.unbindCourseLink).not.toHaveBeenCalled();
    expect(mocks.setCourseLinkEmbedded).not.toHaveBeenCalled();
    // A HEAD load records nothing.
    mocks.recordRefusal.mockClear();
    await caught(() => load('HEAD'));
    expect(mocks.recordRefusal).not.toHaveBeenCalled();
  });

  it('passes on the gate’s refusal of a TEACHER (the gate records it)', async () => {
    const refusal = new Response('Forbidden', { status: 403 });
    mocks.requireClassroomAdmin.mockRejectedValue(refusal);
    expect(await caught(load)).toBe(refusal);
    expect(await caught(() => post('unbind', { course_link_id: 'l1' }))).toBe(refusal);
    expect(mocks.unbindCourseLink).not.toHaveBeenCalled();
    expect(mocks.connectionsForOwner).not.toHaveBeenCalled();
    expect(mocks.recordRefusal).not.toHaveBeenCalled();
  });

  it('answers 404 to an owner LTI is not open to, and records nothing', async () => {
    vi.stubEnv('PLATFORM_ADMIN_USER_IDS', 'someone-else');
    const fromLoader = (await caught(load)) as Response;
    const fromAction = (await caught(() =>
      post('register', { platform_id: 'p1', client_id: 'c', deployment_id: 'd' })
    )) as Response;
    expect(fromLoader.status).toBe(404);
    expect(fromAction.status).toBe(404);
    expect(mocks.recordRefusal).not.toHaveBeenCalled();
    expect(mocks.recordMutationRefusal).not.toHaveBeenCalled();
    expect(mocks.registerInstall).not.toHaveBeenCalled();
    expect(mocks.connectionsForOwner).not.toHaveBeenCalled();
  });

  it.each([
    ['locked', { status: 'LOCKED' }],
    ['unpublished', { status: 'UNPUBLISHED' }],
    ['archived', { is_archived: true }],
    ['an example', { is_example: true }],
  ])(
    'takes only an unlink in a classroom that is %s, and records the rest',
    async (_label, classroom) => {
      mocks.requireClassroomAdmin.mockResolvedValue(gate({}, classroom));

      const page = await load();
      expect(Object.keys(page as object).sort()).toEqual(['courseLinks', 'open', 'viewingAs']);
      expect(page).toMatchObject({ open: false, viewingAs: false });
      expect(mocks.recordRefusal).not.toHaveBeenCalled();

      for (const [intent, body] of [
        ['register', { platform_id: 'p1', client_id: 'c', deployment_id: 'd' }],
        ['withdraw', { install_id: 'i1' }],
        ['setEmbedded', { course_link_id: 'l1', embedded: false }],
        ['setGradebookSync', { course_link_id: 'l1', gradebook_sync: true }],
        // The action that runs is the first one the address names.
        ['register&/unbind', { platform_id: 'p1', client_id: 'c', deployment_id: 'd' }],
      ] as const) {
        expect((await post(intent, body)).status).toBe(403);
      }
      expect(mocks.registerInstall).not.toHaveBeenCalled();
      expect(mocks.withdrawInstall).not.toHaveBeenCalled();
      expect(mocks.setCourseLinkEmbedded).not.toHaveBeenCalled();
      expect(mocks.setCourseLinkGradebookSync).not.toHaveBeenCalled();
      expect(mocks.recordRefusal.mock.calls.map(c => c[2])).toEqual(
        Array(5).fill({ tool: 'web:admin.settings.lti', reason: 'feature_off' })
      );

      expect((await post('unbind', { course_link_id: 'l1' })).body).toMatchObject({
        success: 'Course unlinked',
      });
      expect(mocks.unbindCourseLink).toHaveBeenCalledWith(
        expect.objectContaining({
          linkId: 'l1',
          classroomId: 'class-x',
          actor: actor('web:settings.lti.unbind'),
        })
      );
      expect(mocks.recordRefusal.mock.calls[0][1]).toMatchObject({
        userId: ADMIN,
        role: 'OWNER',
        classroom: { id: 'class-x' },
      });
    }
  );

  it('refuses every action under View as, and records it', async () => {
    mocks.requireClassroomAdmin.mockResolvedValue(gate({ impersonatedBy: 'admin-9' }));
    for (const [intent, body] of [
      ['register', { platform_id: 'p1', client_id: 'c', deployment_id: 'd' }],
      ['withdraw', { install_id: 'i1' }],
      ['unbind', { course_link_id: 'l1' }],
      ['setEmbedded', { course_link_id: 'l1', embedded: true }],
      ['setGradebookSync', { course_link_id: 'l1', gradebook_sync: true }],
    ] as const) {
      const answer = await post(intent, body);
      expect(answer.status).toBe(403);
    }
    expect(mocks.registerInstall).not.toHaveBeenCalled();
    expect(mocks.withdrawInstall).not.toHaveBeenCalled();
    expect(mocks.unbindCourseLink).not.toHaveBeenCalled();
    expect(mocks.setCourseLinkEmbedded).not.toHaveBeenCalled();
    expect(mocks.setCourseLinkGradebookSync).not.toHaveBeenCalled();
    expect(mocks.recordRefusal).toHaveBeenCalledTimes(5);
    for (const call of mocks.recordRefusal.mock.calls) {
      expect(call[1]).toMatchObject({ impersonatedBy: 'admin-9', role: 'OWNER' });
      expect(call[2]).toEqual({ tool: 'web:admin.settings.lti', reason: 'impersonating' });
    }
  });

  it('shows the screen read-only under View as, recording the read as a VIEW row', async () => {
    const viewed = gate({ impersonatedBy: 'admin-9' });
    mocks.requireClassroomAdmin.mockResolvedValue(viewed);
    mocks.connectionsForOwner.mockResolvedValue({
      platforms: [],
      installs: [{ id: 'i1' }, { id: 'i2' }],
      courseLinks: [{ id: 'l1' }],
    });
    expect(await load()).toMatchObject({ open: true, viewingAs: true });
    expect(mocks.recordView).toHaveBeenCalledTimes(1);
    expect(mocks.recordView.mock.calls[0][1]).toBe(viewed);
    expect(mocks.recordView.mock.calls[0][2]).toEqual({
      resourceType: 'LTI_CONNECTION',
      tool: 'web:settings.lti.view',
      data: { installs: 2, course_links: 1 },
    });
  });

  it('records no VIEW row for the owner reading their own setup', async () => {
    await load();
    expect(mocks.recordView).not.toHaveBeenCalled();
  });

  it('lets a second accepted owner read and withdraw, as OWNER', async () => {
    mocks.requireClassroomAdmin.mockResolvedValue(
      gate({ userId: SECOND_OWNER, membership: { role: 'OWNER', has_accepted_invite: true } })
    );
    expect(await load()).toMatchObject({ open: true });
    const answer = await post('withdraw', { install_id: 'i1' });
    expect(answer.body.success).toBe('Install withdrawn');
    expect(mocks.withdrawInstall.mock.calls[0][0]).toMatchObject({
      userId: SECOND_OWNER,
      actor: expect.objectContaining({ role: 'OWNER' }),
    });
  });

  it('runs the mutation gate’s recorder before the gate', async () => {
    const order: string[] = [];
    mocks.recordMutationRefusal.mockImplementation(async () => order.push('record'));
    mocks.assertClassroomMutationAllowed.mockImplementation(() => order.push('gate'));
    await post('unbind', { course_link_id: 'l1' });
    expect(order).toEqual(['record', 'gate']);
    expect(mocks.recordMutationRefusal.mock.calls[0][2]).toBe('web:admin.settings.lti');
  });
});

describe('the screen', () => {
  it('reads the caller’s own connections in the gated classroom', async () => {
    const page = await load();
    expect(mocks.connectionsForOwner).toHaveBeenCalledWith({
      userId: ADMIN,
      classroomId: 'class-x',
    });
    expect(page).toMatchObject({ open: true, viewingAs: false });
    expect(mocks.recordRefusal).not.toHaveBeenCalled();
  });
});

describe('the actions', () => {
  it('registers an install for the owner, with the client address and the actor', async () => {
    const answer = await post(
      'register',
      { platform_id: 'p1', client_id: ' client ', deployment_id: 'dep', classroom_id: 'class-y' },
      { 'fly-client-ip': '203.0.113.7' }
    );
    expect(answer.body).toEqual({
      success: 'Install registered',
      action: 'register-lti-install',
    });
    expect(mocks.registerInstall).toHaveBeenCalledWith(
      {
        platformId: 'p1',
        clientId: ' client ',
        deploymentId: 'dep',
        canvasHost: null,
        userId: ADMIN,
        ip: '203.0.113.7',
      },
      { actor: actor('web:settings.lti.register'), classroomId: 'class-x' }
    );
  });

  it('passes the typed Canvas address to the service, which checks it', async () => {
    await post('register', {
      platform_id: 'p1',
      client_id: 'c',
      deployment_id: 'd',
      canvas_host: ' Canvas.School.edu ',
    });
    expect(mocks.registerInstall).toHaveBeenCalledWith(
      expect.objectContaining({ canvasHost: ' Canvas.School.edu ' }),
      expect.anything()
    );
  });

  it('answers a refused Canvas address with its sentence', async () => {
    mocks.registerInstall.mockRejectedValue(new LtiRefusal('canvas_host_invalid'));
    const answer = await post('register', {
      platform_id: 'p1',
      client_id: 'c',
      deployment_id: 'd',
      canvas_host: 'canvas.school.edu/courses/1',
    });
    expect(answer.status).toBe(400);
    expect(answer.body.error).toBe(new LtiRefusal('canvas_host_invalid').message);
    expect(mocks.recordRefusal).not.toHaveBeenCalled();
  });

  it('says so when the owner registered the install before', async () => {
    mocks.registerInstall.mockResolvedValue({ install: { id: 'i1' }, created: false });
    const answer = await post('register', {
      platform_id: 'p1',
      client_id: 'c',
      deployment_id: 'd',
    });
    expect(answer.body.success).toBe('You already registered this install');
  });

  it('answers a service refusal with its sentence', async () => {
    mocks.registerInstall.mockRejectedValue(new LtiRefusal('pending_cap_owner'));
    const answer = await post('register', {
      platform_id: 'p1',
      client_id: 'c',
      deployment_id: 'd',
    });
    expect(answer.status).toBe(400);
    expect(answer.body.error).toBe(new LtiRefusal('pending_cap_owner').message);
    expect(mocks.recordRefusal).not.toHaveBeenCalled();
  });

  it('refuses a register without its fields, calling nothing', async () => {
    const answer = await post('register', { platform_id: 'p1', client_id: 5 });
    expect(answer.status).toBe(400);
    expect(mocks.registerInstall).not.toHaveBeenCalled();
  });

  it('withdraws an install of the owner, in the gated classroom, for the actor', async () => {
    const answer = await post('withdraw', { install_id: 'i1', classroom_id: 'class-y' });
    expect(answer.body).toEqual({ success: 'Install withdrawn', action: 'withdraw-lti-install' });
    expect(mocks.withdrawInstall).toHaveBeenCalledWith({
      installId: 'i1',
      userId: ADMIN,
      classroomId: 'class-x',
      actor: actor('web:settings.lti.withdraw'),
    });
  });

  it('answers a withdraw of a launched or switched-off install with its sentence, and one without an id with 400', async () => {
    mocks.withdrawInstall.mockRejectedValueOnce(new LtiRefusal('install_proven'));
    const proven = await post('withdraw', { install_id: 'i1' });
    expect(proven.status).toBe(400);
    expect(proven.body.error).toBe(new LtiRefusal('install_proven').message);
    mocks.withdrawInstall.mockRejectedValueOnce(new LtiRefusal('install_disabled'));
    const off = await post('withdraw', { install_id: 'i1' });
    expect(off.status).toBe(400);
    expect(off.body.error).toBe(new LtiRefusal('install_disabled').message);
    const none = await post('withdraw', {});
    expect(none.status).toBe(400);
    expect(mocks.withdrawInstall).toHaveBeenCalledTimes(2);
  });

  it('unbinds a link of the gated classroom, for the actor', async () => {
    const answer = await post('unbind', { course_link_id: 'l1', classroom_id: 'class-y' });
    expect(answer.body).toEqual({ success: 'Course unlinked', action: 'unbind-lti-course' });
    expect(mocks.unbindCourseLink).toHaveBeenCalledWith({
      linkId: 'l1',
      classroomId: 'class-x',
      actor: actor('web:settings.lti.unbind'),
    });
  });

  it('switches the embedded reader, for the actor', async () => {
    const answer = await post('setEmbedded', { course_link_id: 'l1', embedded: false });
    expect(answer.body.success).toBe('Embedded reader off');
    expect(mocks.setCourseLinkEmbedded).toHaveBeenCalledWith({
      linkId: 'l1',
      classroomId: 'class-x',
      embedded: false,
      actor: actor('web:settings.lti.embedded'),
    });
  });

  it('refuses an embedded switch that is not a boolean', async () => {
    const answer = await post('setEmbedded', { course_link_id: 'l1', embedded: 'no' });
    expect(answer.status).toBe(400);
    expect(mocks.setCourseLinkEmbedded).not.toHaveBeenCalled();
  });

  it('switches gradebook sync, in the gated classroom, for the actor', async () => {
    const answer = await post('setGradebookSync', {
      course_link_id: 'l1',
      gradebook_sync: true,
      classroom_id: 'class-y',
    });
    expect(answer.body).toEqual({
      success: 'Gradebook sync on. The first sync could not start now, and will run on its own.',
      action: 'save-lti-gradebook-sync',
    });
    expect(mocks.setCourseLinkGradebookSync).toHaveBeenCalledWith({
      linkId: 'l1',
      classroomId: 'class-x',
      on: true,
      actor: actor('web:settings.lti.gradebook_sync'),
    });
    mocks.setCourseLinkGradebookSync.mockResolvedValueOnce({
      changed: true,
      started: true,
      audit: { written: 1, missed: 0 },
    });
    const started = await post('setGradebookSync', { course_link_id: 'l1', gradebook_sync: true });
    expect(started.body.success).toBe('Gradebook sync on: syncing now');
  });

  it.each([
    ['class_not_open', 'Gradebook sync on. It syncs once the class is active.'],
    [
      'not_set_up',
      'Gradebook sync on. It syncs once the course link is approved and its platform is turned on.',
    ],
    ['not_configured', 'Gradebook sync on. Syncing is not available on this server.'],
    [
      'start_failed',
      'Gradebook sync on. The first sync could not start now, and will run on its own.',
    ],
  ])('names why turning gradebook sync on started nothing: %s', async (notStarted, sentence) => {
    mocks.setCourseLinkGradebookSync.mockResolvedValueOnce({
      changed: true,
      started: false,
      notStarted,
      syncNote: GRADEBOOK_SYNC_NOT_STARTED[notStarted as keyof typeof GRADEBOOK_SYNC_NOT_STARTED],
      audit: { written: 1, missed: 0 },
    });
    const answer = await post('setGradebookSync', { course_link_id: 'l1', gradebook_sync: true });
    expect(answer.body.success).toBe(sentence);
  });

  it('refuses a gradebook sync switch that is not a boolean, and answers a non-Canvas link with its sentence', async () => {
    const bad = await post('setGradebookSync', { course_link_id: 'l1', gradebook_sync: 1 });
    expect(bad.status).toBe(400);
    expect(mocks.setCourseLinkGradebookSync).not.toHaveBeenCalled();

    mocks.setCourseLinkGradebookSync.mockRejectedValueOnce(new LtiGradebookRefusal('not_canvas'));
    const coursera = await post('setGradebookSync', { course_link_id: 'l1', gradebook_sync: true });
    expect(coursera.status).toBe(400);
    expect(coursera.body.error).toBe(new LtiGradebookRefusal('not_canvas').message);
    expect(mocks.recordRefusal).not.toHaveBeenCalled();
  });

  it('answers a gradebook sync switch on X’s link like a missing one, recorded as other_classroom', async () => {
    mocks.requireClassroomAdmin.mockResolvedValue(gate({}, { id: 'class-y', slug: 'y' }));
    mocks.setCourseLinkGradebookSync.mockRejectedValueOnce(
      new LtiGradebookRefusal('not_found', { foreign: true })
    );
    const foreign = await post('setGradebookSync', {
      course_link_id: 'link-of-x',
      gradebook_sync: true,
    });
    mocks.setCourseLinkGradebookSync.mockRejectedValueOnce(new LtiGradebookRefusal('not_found'));
    const missing = await post('setGradebookSync', {
      course_link_id: 'no-such-link',
      gradebook_sync: true,
    });
    expect(foreign).toEqual(missing);
    expect(foreign.status).toBe(404);
    expect(mocks.recordRefusal).toHaveBeenCalledTimes(1);
    expect(mocks.recordRefusal.mock.calls[0][2]).toEqual({
      tool: 'web:admin.settings.lti',
      reason: 'other_classroom',
    });
  });

  it('answers the owner of Y about X’s link like a missing one, recorded as other_classroom', async () => {
    mocks.requireClassroomAdmin.mockResolvedValue(gate({}, { id: 'class-y', slug: 'y' }));
    mocks.unbindCourseLink.mockRejectedValueOnce(new LtiRefusal('not_found', { foreign: true }));
    const foreign = await post('unbind', { course_link_id: 'link-of-x' });

    mocks.unbindCourseLink.mockRejectedValueOnce(new LtiRefusal('not_found'));
    const missing = await post('unbind', { course_link_id: 'no-such-link' });

    expect(foreign).toEqual(missing);
    expect(foreign.status).toBe(404);
    expect(mocks.unbindCourseLink.mock.calls[0][0]).toMatchObject({
      linkId: 'link-of-x',
      classroomId: 'class-y',
    });
    expect(mocks.recordRefusal).toHaveBeenCalledTimes(1);
    expect(mocks.recordRefusal.mock.calls[0][2]).toEqual({
      tool: 'web:admin.settings.lti',
      reason: 'other_classroom',
    });
  });
});

describe('the unlink question', () => {
  const link = (state: string, kind = 'canvas') =>
    ({
      state,
      course_title: 'CS 1',
      course_key: 'c-1',
      platform: { name: 'Canvas', kind },
    }) as never;

  it('says what ends, and for Canvas what a second link can add', () => {
    expect(unlinkText(link('active'))).toMatch(/signed out, and scores stop/);
    expect(unlinkText(link('active'))).toMatch(/second column for an assignment/);
    expect(unlinkText(link('active', 'coursera'))).not.toMatch(/column/);
  });

  it('says only that the request goes while the link waits for approval', () => {
    const text = unlinkText(link('awaiting_approval'));
    expect(text).toMatch(/that request goes away/);
    expect(text).not.toMatch(/signed out|scores|column/);
  });
});
