import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Ops → LTI (platforms, installs, course links, tool keys). Every loader and
 * action is for platform admins only. Each change hands the service the
 * platform audit row of the change, which saves the two in ONE transaction
 * (ltiAdmin.integration.test.ts shows a row that cannot be written stops the
 * change): the row names the admin and the target by id, with codes and
 * counts, never a launch, a name, a URL or a key. A request that changes
 * nothing writes nothing. The installs and course-link lists name LMS users,
 * so their loads write a VIEW row before the data goes out (none for HEAD).
 * A refusal from the service reaches the admin in its own words.
 */

const mocks = vi.hoisted(() => ({
  requirePlatformAdmin: vi.fn(),
  platformFind: vi.fn(),
  installFind: vi.fn(),
  linkFind: vi.fn(),
  userFindMany: vi.fn(),
  auditCreate: vi.fn(),
  listPlatforms: vi.fn(),
  isPlatformFrozen: vi.fn(),
  createPlatform: vi.fn(),
  updatePlatform: vi.fn(),
  setPlatformDisabled: vi.fn(),
  listInstallsForAdmin: vi.fn(),
  approveInstall: vi.fn(),
  setInstallDisabled: vi.fn(),
  deleteInstall: vi.fn(),
  listCourseLinksForAdmin: vi.fn(),
  approveCourseLink: vi.fn(),
  rejectCourseLink: vi.fn(),
  setCourseLinkDisabled: vi.fn(),
  listToolKeys: vi.fn(),
  createToolKey: vi.fn(),
}));

vi.mock('~/utils/db.server', () => ({
  requirePlatformAdmin: (...a: unknown[]) => mocks.requirePlatformAdmin(...a),
  prisma: {
    ltiPlatform: { findUnique: (...a: unknown[]) => mocks.platformFind(...a) },
    ltiInstall: { findUnique: (...a: unknown[]) => mocks.installFind(...a) },
    ltiCourseLink: { findUnique: (...a: unknown[]) => mocks.linkFind(...a) },
    user: { findMany: (...a: unknown[]) => mocks.userFindMany(...a) },
    platformAuditLog: { create: (...a: unknown[]) => mocks.auditCreate(...a) },
  },
}));

vi.mock('@classmoji/services/lti', async importOriginal => {
  const actual = await importOriginal<typeof import('@classmoji/services/lti')>();
  const pass =
    (name: keyof typeof mocks) =>
    (...a: unknown[]) =>
      mocks[name](...a);
  return {
    // The real refusal class and input rules: what the admin sees is theirs.
    LtiRefusal: actual.LtiRefusal,
    checkPlatformInput: actual.checkPlatformInput,
    boundCourseTitle: actual.boundCourseTitle,
    classTakesLti: actual.classTakesLti,
    courseRequestsSeen: actual.courseRequestsSeen,
    listPlatforms: pass('listPlatforms'),
    isPlatformFrozen: pass('isPlatformFrozen'),
    createPlatform: pass('createPlatform'),
    updatePlatform: pass('updatePlatform'),
    ltiLaunchStop: actual.ltiLaunchStop,
    ltiToolUrls: actual.ltiToolUrls,
    setPlatformDisabled: pass('setPlatformDisabled'),
    listInstallsForAdmin: pass('listInstallsForAdmin'),
    approveInstall: pass('approveInstall'),
    setInstallDisabled: pass('setInstallDisabled'),
    deleteInstall: pass('deleteInstall'),
    listCourseLinksForAdmin: pass('listCourseLinksForAdmin'),
    approveCourseLink: pass('approveCourseLink'),
    rejectCourseLink: pass('rejectCourseLink'),
    setCourseLinkDisabled: pass('setCourseLinkDisabled'),
  };
});

vi.mock('@classmoji/auth/lti-tool-key', () => ({
  TOOL_KEY_CACHE_WAIT_MS: 24 * 60 * 60 * 1000,
  listToolKeys: (...a: unknown[]) => mocks.listToolKeys(...a),
  createToolKey: (...a: unknown[]) => mocks.createToolKey(...a),
}));

const { LtiRefusal } = await import('@classmoji/services/lti');
const layout = await import('../route');
const platforms = await import('../../_shell.ops.lti._index/route.server');
const installs = await import('../../_shell.ops.lti.installs/route.server');
const links = await import('../../_shell.ops.lti.links/route.server');
const keys = await import('../../_shell.ops.lti.keys/route.server');

type Handler = (args: never) => Promise<unknown>;

const call = (fn: Handler, path: string, fields?: Record<string, string>, method?: string) => {
  let init: RequestInit = { method: method ?? 'GET' };
  if (fields) {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    init = { method: 'POST', body: form };
  }
  const request = new Request(`http://admin.test${path}`, init);
  return fn({ request, url: new URL(request.url), params: {}, context: {} } as never) as Promise<
    Record<string, unknown>
  >;
};

/** The platform row the service was handed for the call `fn` saw (its last argument's `audit`). */
/** The platform row a service call was given (a builder is called with an edit's result). */
const rowFor = (fn: ReturnType<typeof vi.fn>) => {
  const audit = fn.mock.calls[0].at(-1).audit;
  return typeof audit === 'function'
    ? audit({
        changed: ['auth_url'],
        updatedAt: new Date(9),
        unapprovedCount: 1,
        unapprovedInstalls: ['inst-1'],
        movedCount: 0,
        movedInstalls: [],
        endedSessionUsers: 0,
      })
    : audit;
};

const PLATFORM_INPUT = {
  name: 'Test LMS',
  issuer: 'https://lms.example.edu',
  auth_url: 'https://lms.example.edu/auth',
  keys_url: 'https://lms.example.edu/jwks',
  token_url: 'https://lms.example.edu/token',
  api_origin: 'https://lms.example.edu',
  kind: 'canvas',
};

const STORED_PLATFORM = {
  id: 'plat-1',
  ...PLATFORM_INPUT,
  multi_tenant: false,
  disabled_at: null,
  updated_at: new Date(5),
};

const PROOF = { name: 'Ada Lovelace', roles: ['Instructor'], tenant: 'school.example.edu' };

const installRow = {
  id: 'inst-1',
  platform: { id: 'plat-1', name: 'Test LMS', kind: 'canvas', disabled_at: null },
  client_id: 'client-1',
  deployment_id: 'dep-1',
  tenant: null,
  api_origin: null,
  token_url: null,
  registered_by: 'owner-1',
  approved_by: null,
  request_ip: 'hashed-address',
  proof_launch: PROOF,
  proven_at: new Date(),
  approved_at: null,
  disabled_at: null,
  created_at: new Date(),
  _count: { course_links: 0 },
};

const linkRow = {
  id: 'link-1',
  platform: { id: 'plat-1', name: 'Test LMS', kind: 'canvas', disabled_at: null },
  install: {
    id: 'inst-1',
    client_id: 'client-1',
    approved_at: new Date(),
    disabled_at: null,
    proof_launch: PROOF,
  },
  classroom: {
    id: 'class-1',
    slug: 'cs-1',
    name: 'CS 1',
    lti_learner_accounts: null,
    status: 'ACTIVE',
    is_archived: false,
    is_example: false,
  },
  tenant: '',
  course_key: 'course-1',
  learner_accounts: 'lms_only',
  embedded: true,
  bound_by: 'owner-1',
  approved_by: null,
  bind_launch: { name: 'Grace Hopper', roles: ['Instructor'], course_title: 'Compilers' },
  approved_at: null,
  disabled_at: null,
  created_at: new Date(),
  updated_at: new Date(),
};

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.requirePlatformAdmin.mockResolvedValue({ user: { id: 'admin-1' } });
  mocks.platformFind.mockResolvedValue(STORED_PLATFORM);
  mocks.installFind.mockResolvedValue({
    platform_id: 'plat-1',
    disabled_at: null,
  });
  mocks.linkFind.mockResolvedValue({
    classroom_id: 'class-1',
    platform_id: 'plat-1',
    install_id: 'inst-1',
    disabled_at: null,
  });
  mocks.userFindMany.mockResolvedValue([{ id: 'owner-1', name: 'Owner One' }]);
  mocks.auditCreate.mockResolvedValue({});
  mocks.listPlatforms.mockResolvedValue([]);
  mocks.listInstallsForAdmin.mockResolvedValue([installRow]);
  mocks.listCourseLinksForAdmin.mockResolvedValue([linkRow]);
  mocks.listToolKeys.mockResolvedValue([]);
  mocks.updatePlatform.mockResolvedValue({ unapprovedCount: 2, updatedAt: new Date(9) });
  mocks.createToolKey.mockResolvedValue({ signsFrom: new Date() });
});

describe('platform admins only', () => {
  const loaders: [string, Handler, string][] = [
    ['layout', layout.loader as Handler, '/ops/lti'],
    ['platforms', platforms.loadLtiPlatforms as Handler, '/ops/lti'],
    ['installs', installs.loadLtiInstalls as Handler, '/ops/lti/installs'],
    ['course links', links.loadLtiCourseLinks as Handler, '/ops/lti/links'],
    ['tool keys', keys.loadLtiToolKeys as Handler, '/ops/lti/keys'],
  ];
  const actions: [string, Handler, string, Record<string, string>][] = [
    [
      'platforms',
      platforms.ltiPlatformsAction as Handler,
      '/ops/lti',
      { intent: 'create', ...PLATFORM_INPUT },
    ],
    [
      'installs',
      installs.ltiInstallsAction as Handler,
      '/ops/lti/installs',
      { intent: 'approve', installId: 'inst-1' },
    ],
    [
      'course links',
      links.ltiCourseLinksAction as Handler,
      '/ops/lti/links',
      { intent: 'approve', linkId: 'link-1' },
    ],
    ['tool keys', keys.ltiToolKeysAction as Handler, '/ops/lti/keys', { intent: 'create' }],
  ];

  beforeEach(() => {
    mocks.requirePlatformAdmin.mockRejectedValue(new Response('Forbidden', { status: 403 }));
  });

  it.each(loaders)('the %s loader answers 403 and reads nothing', async (_name, fn, path) => {
    const refused = await call(fn, path).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(Response);
    expect((refused as Response).status).toBe(403);
    for (const list of [
      mocks.listPlatforms,
      mocks.listInstallsForAdmin,
      mocks.listCourseLinksForAdmin,
      mocks.listToolKeys,
      mocks.auditCreate,
    ]) {
      expect(list).not.toHaveBeenCalled();
    }
  });

  it.each(actions)('the %s action answers 403 and changes nothing', async (_n, fn, path, form) => {
    const refused = await call(fn, path, form).catch((e: unknown) => e);
    expect((refused as Response).status).toBe(403);
    for (const change of [
      mocks.createPlatform,
      mocks.approveInstall,
      mocks.approveCourseLink,
      mocks.createToolKey,
    ]) {
      expect(change).not.toHaveBeenCalled();
    }
  });
});

describe('platforms', () => {
  const post = (fields: Record<string, string>) =>
    call(platforms.ltiPlatformsAction as Handler, '/ops/lti', fields);

  it('add: the new id, the kind and multi-tenant; never the name or URLs', async () => {
    mocks.createPlatform.mockResolvedValue({ id: 'plat-new' });
    const coursera = Object.fromEntries(
      Object.entries(PLATFORM_INPUT).map(([k, v]) => [k, v.replace('example.edu', 'coursera.org')])
    );
    await expect(post({ intent: 'create', ...coursera, kind: 'coursera' })).resolves.toEqual({
      ok: true,
      intent: 'create',
    });
    const [input, options] = mocks.createPlatform.mock.calls[0];
    expect(input).toMatchObject({ kind: 'coursera', multi_tenant: false, name: 'Test LMS' });
    const row = options.audit('plat-new');
    expect(row).toEqual({
      actor_id: 'admin-1',
      action: 'lti.platform.create',
      target_type: 'lti_platform',
      target_id: 'plat-new',
      classroom_id: null,
      data: { kind: 'coursera', multi_tenant: false },
    });
    expect(JSON.stringify(row)).not.toMatch(/coursera\.org|Test LMS/);
  });

  it.each(['other', 'moodle', ''])(
    'an edit to a kind Classmoji does not take is refused (%j)',
    async kind => {
      await expect(
        post({ intent: 'update', platformId: 'plat-1', ...PLATFORM_INPUT, kind })
      ).resolves.toEqual({ error: 'Choose Canvas or Coursera.' });
      expect(mocks.updatePlatform).not.toHaveBeenCalled();
    }
  );

  it('a refusal from the service reaches the admin as its message', async () => {
    mocks.createPlatform.mockRejectedValue(new LtiRefusal('issuer_taken'));
    await expect(post({ intent: 'create', ...PLATFORM_INPUT })).resolves.toEqual({
      error: 'Another platform has that issuer.',
    });
  });

  it('any other failure answers a generic line', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.createPlatform.mockRejectedValue(new Error('connection reset'));
    await expect(post({ intent: 'create', ...PLATFORM_INPUT })).resolves.toEqual({
      error: 'Could not save that. Try again.',
    });
  });

  it('edit: which fields changed, by name', async () => {
    await expect(
      post({
        intent: 'update',
        platformId: 'plat-1',
        ...PLATFORM_INPUT,
        auth_url: 'https://lms.example.edu/auth2',
        updatedAt: '5',
      })
    ).resolves.toEqual({ ok: true, intent: 'update', unapproved: 2, updatedAt: 9 });
    expect(mocks.updatePlatform.mock.calls[0][2].seenAt).toBe(5);
    expect(rowFor(mocks.updatePlatform)).toMatchObject({
      action: 'lti.platform.update',
      target_id: 'plat-1',
      data: {
        kind: 'canvas',
        multi_tenant: false,
        changed: ['auth_url'],
        unapproved_count: 1,
        unapproved_installs: ['inst-1'],
        moved_count: 0,
        moved_installs: [],
        ended_session_users: 0,
      },
    });
  });

  it('an edit that changes nothing writes nothing', async () => {
    await post({ intent: 'update', platformId: 'plat-1', ...PLATFORM_INPUT });
    expect(mocks.updatePlatform).not.toHaveBeenCalled();
  });

  it('an edit with a refused URL answers the rule, and writes nothing', async () => {
    await expect(
      post({ intent: 'update', platformId: 'plat-1', ...PLATFORM_INPUT, keys_url: 'http://x.y/z' })
    ).resolves.toEqual({ error: `Keys URL: ${new LtiRefusal('invalid_url').message}` });
    expect(mocks.updatePlatform).not.toHaveBeenCalled();
  });

  it('a host pattern is accepted only on a multi-tenant platform', async () => {
    const pattern = { ...PLATFORM_INPUT, api_origin: 'https://*.example.edu' };
    await expect(post({ intent: 'update', platformId: 'plat-1', ...pattern })).resolves.toEqual({
      error: expect.stringMatching(/^API origin: .*Turn on Multi-tenant/),
    });
    await post({ intent: 'update', platformId: 'plat-1', ...pattern, multi_tenant: 'on' });
    expect(mocks.updatePlatform).toHaveBeenCalledTimes(1);
    // A form that names no version it was opened with is still checked.
    expect(mocks.updatePlatform.mock.calls[0][2].seenAt).toBeNaN();
  });

  it('the list says which platforms are frozen, as the service decides for each', async () => {
    const stored = (id: string, onceProven: boolean) => ({
      ...STORED_PLATFORM,
      id,
      once_proven: onceProven,
      _count: { installs: 0, course_links: 0 },
    });
    mocks.listPlatforms.mockResolvedValue([stored('plat-1', true), stored('plat-2', false)]);
    mocks.isPlatformFrozen.mockImplementation(async (p: { id: string }) => p.id === 'plat-1');
    const { rows } = (await call(platforms.loadLtiPlatforms as Handler, '/ops/lti')) as {
      rows: { id: string; frozen: boolean }[];
    };
    expect(rows.map(r => [r.id, r.frozen])).toEqual([
      ['plat-1', true],
      ['plat-2', false],
    ]);
    expect(mocks.isPlatformFrozen).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'plat-1', once_proven: true })
    );
  });

  it("a frozen platform's form sends its multi-tenant setting as it is: no change, no write", async () => {
    mocks.platformFind.mockResolvedValue({ ...STORED_PLATFORM, multi_tenant: true });
    await expect(
      post({ intent: 'update', platformId: 'plat-1', ...PLATFORM_INPUT, multi_tenant: 'true' })
    ).resolves.toEqual({ ok: true, intent: 'update', unapproved: 0, updatedAt: 5 });
    expect(mocks.updatePlatform).not.toHaveBeenCalled();
  });

  it('a multi-tenant change on a platform with a proven install answers the refusal', async () => {
    mocks.updatePlatform.mockRejectedValue(new LtiRefusal('multi_tenant_frozen'));
    await expect(
      post({ intent: 'update', platformId: 'plat-1', ...PLATFORM_INPUT, multi_tenant: 'on' })
    ).resolves.toEqual({ error: new LtiRefusal('multi_tenant_frozen').message });
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('on and off: which way; a switch already that way writes nothing', async () => {
    await post({ intent: 'disable', platformId: 'plat-1', disabled: 'false' });
    expect(mocks.setPlatformDisabled).not.toHaveBeenCalled();
    await post({ intent: 'disable', platformId: 'plat-1', disabled: 'true' });
    expect(rowFor(mocks.setPlatformDisabled)).toMatchObject({
      action: 'lti.platform.disable',
      data: { disabled: true },
    });
  });

  it('a platform that is not there', async () => {
    mocks.platformFind.mockResolvedValue(null);
    await expect(
      post({ intent: 'disable', platformId: 'gone', disabled: 'true' })
    ).resolves.toEqual({ error: 'Not found.' });
    expect(mocks.setPlatformDisabled).not.toHaveBeenCalled();
  });
});

describe('installs', () => {
  const post = (fields: Record<string, string>) =>
    call(installs.ltiInstallsAction as Handler, '/ops/lti/installs', fields);

  it('approve: the admin, the install and its platform', async () => {
    await expect(post({ intent: 'approve', installId: 'inst-1' })).resolves.toEqual({
      ok: true,
      intent: 'approve',
    });
    expect(mocks.approveInstall).toHaveBeenCalledWith('inst-1', 'admin-1', expect.any(Object));
    expect(rowFor(mocks.approveInstall)).toEqual({
      actor_id: 'admin-1',
      action: 'lti.install.approve',
      target_type: 'lti_install',
      target_id: 'inst-1',
      classroom_id: null,
      data: { platform_id: 'plat-1' },
    });
  });

  it('says what stops an install', async () => {
    mocks.listInstallsForAdmin.mockResolvedValue([
      installRow,
      {
        ...installRow,
        id: 'inst-2',
        platform: { ...installRow.platform, disabled_at: new Date() },
      },
    ]);
    const { rows } = (await call(installs.loadLtiInstalls as Handler, '/ops/lti/installs')) as {
      rows: { stop: string | null }[];
    };
    expect(rows.map(r => r.stop)).toEqual([null, 'platform_off']);
  });

  it('turn off, and delete', async () => {
    await post({ intent: 'disable', installId: 'inst-1', disabled: 'true' });
    expect(rowFor(mocks.setInstallDisabled)).toMatchObject({
      action: 'lti.install.disable',
      data: { platform_id: 'plat-1', disabled: true },
    });
    await post({ intent: 'delete', installId: 'inst-1' });
    expect(rowFor(mocks.deleteInstall)).toMatchObject({
      action: 'lti.install.delete',
      target_id: 'inst-1',
    });
  });

  it('an install that is not there answers as missing', async () => {
    mocks.installFind.mockResolvedValue(null);
    await expect(post({ intent: 'disable', installId: 'gone', disabled: 'true' })).resolves.toEqual(
      { error: 'Not found.' }
    );
    expect(mocks.setInstallDisabled).not.toHaveBeenCalled();
  });
});

describe('course links', () => {
  const post = (fields: Record<string, string>) =>
    call(links.ltiCourseLinksAction as Handler, '/ops/lti/links', fields);

  it('approve: the mode and the pending links removed, in the classroom', async () => {
    mocks.approveCourseLink.mockImplementation(
      async (_id: string, _admin: string, { audit }: { audit: (r: unknown) => unknown }) => {
        const result = {
          mode: 'lms_only',
          removedPending: 2,
          removedLinks: [
            { id: 'link-8', classroom_id: 'class-8' },
            { id: 'link-9', classroom_id: 'class-8' },
          ],
        };
        mocks.auditCreate({ data: audit(result) });
        return { link: {}, ...result };
      }
    );
    await expect(
      post({ intent: 'approve', linkId: 'link-1', seen: 'link-1@5,link-8@6' })
    ).resolves.toEqual({ ok: true, intent: 'approve' });
    expect(mocks.approveCourseLink).toHaveBeenCalledWith(
      'link-1',
      'admin-1',
      expect.objectContaining({ seen: 'link-1@5,link-8@6' })
    );
    expect(mocks.auditCreate.mock.calls[0][0].data).toEqual({
      actor_id: 'admin-1',
      action: 'lti.course_link.approve',
      target_type: 'lti_course_link',
      target_id: 'link-1',
      classroom_id: 'class-1',
      data: {
        platform_id: 'plat-1',
        install_id: 'inst-1',
        mode: 'lms_only',
        removed_pending: 2,
        removed_links: ['link-8', 'link-9'],
        removed_link_classrooms: ['class-8'],
      },
    });
  });

  it("an approval the service refuses: the service's words", async () => {
    mocks.approveCourseLink.mockRejectedValue(new LtiRefusal('mode_conflict'));
    await expect(post({ intent: 'approve', linkId: 'link-1' })).resolves.toEqual({
      error: 'Another link of this class requests the other learner-account mode.',
    });
    // A form that names no requests seen is still checked.
    expect(mocks.approveCourseLink.mock.calls[0][2].seen).toBe('');
  });

  it('reject, and turn off', async () => {
    await post({ intent: 'reject', linkId: 'link-1' });
    expect(rowFor(mocks.rejectCourseLink)).toMatchObject({
      action: 'lti.course_link.reject',
      classroom_id: 'class-1',
    });
    await post({ intent: 'disable', linkId: 'link-1', disabled: 'true' });
    expect(mocks.setCourseLinkDisabled).toHaveBeenCalledWith('link-1', true, expect.any(Object));
    expect(rowFor(mocks.setCourseLinkDisabled)).toMatchObject({
      action: 'lti.course_link.disable',
      data: { disabled: true },
    });
  });
});

describe('tool keys', () => {
  const post = () => call(keys.ltiToolKeysAction as Handler, '/ops/lti/keys', { intent: 'create' });

  it('generate: the first key, recorded as no rotation', async () => {
    await expect(post()).resolves.toMatchObject({ ok: true, rotation: false });
    expect(mocks.createToolKey.mock.calls[0][0].audit).toEqual({
      actor_id: 'admin-1',
      action: 'lti.key.create',
      target_type: 'lti_tool_key',
      target_id: null,
      classroom_id: null,
      data: { rotation: false },
    });
  });

  it('rotate: while a key can sign', async () => {
    mocks.listToolKeys.mockResolvedValue([{ canSign: true, retiredAt: null }]);
    await expect(post()).resolves.toMatchObject({ ok: true, rotation: true });
    expect(mocks.createToolKey.mock.calls[0][0].audit.data).toEqual({ rotation: true });
  });
});

describe('the course links list', () => {
  type Row = {
    id: string;
    stop: string | null;
    alsoAsked: string[];
    requestsSeen: string;
    classroom: { closed: string | null };
  };
  const load = async (rows: unknown[]) => {
    mocks.listCourseLinksForAdmin.mockResolvedValue(rows);
    const data = (await call(links.loadLtiCourseLinks as Handler, '/ops/lti/links')) as {
      rows: Row[];
    };
    return data.rows;
  };
  const other = (id: string, name: string, over: object = {}) => ({
    ...linkRow,
    id,
    classroom: { ...linkRow.classroom, id: `class-${id}`, name },
    ...over,
  });

  it('names, on each waiting request, the other classes waiting for the same course', async () => {
    const rows = await load([
      linkRow,
      other('link-2', 'CS 2'),
      other('link-3', 'CS 3', { course_key: 'course-9' }),
      other('link-4', 'CS 4', { tenant: 'elsewhere' }),
      other('link-5', 'CS 5', { approved_at: new Date() }),
    ]);
    expect(rows.map(r => [r.id, r.alsoAsked])).toEqual([
      ['link-1', ['CS 2']],
      ['link-2', ['CS 1']],
      ['link-3', []],
      ['link-4', []],
      ['link-5', []],
    ]);
  });

  it('carries what it shows of the requests for a course, the same for each of them', async () => {
    const at = (ms: number) => ({ updated_at: new Date(ms) });
    const rows = await load([
      { ...linkRow, ...at(5) },
      other('link-2', 'CS 2', at(7)),
      other('link-5', 'CS 5', { approved_at: new Date(), ...at(9) }),
    ]);
    expect(rows.map(r => r.requestsSeen)).toEqual(['link-1@5,link-2@7', 'link-1@5,link-2@7', '']);
  });

  it('says why an approved link cannot launch, the platform before the install', async () => {
    const off = { disabled_at: new Date() };
    const approved = { approved_at: new Date() };
    const rows = await load([
      other('on', 'On', approved),
      other('install', 'Install', { ...approved, install: { ...linkRow.install, ...off } }),
      other('both', 'Both', {
        ...approved,
        install: { ...linkRow.install, ...off },
        platform: { ...linkRow.platform, ...off },
      }),
      other('again', 'Again', {
        ...approved,
        install: { ...linkRow.install, approved_at: null },
      }),
    ]);
    expect(rows.map(r => r.stop)).toEqual([
      null,
      'install_off',
      'platform_off',
      'install_not_approved',
    ]);
  });

  it('says why a class takes no course link, so it is not approved to be refused', async () => {
    const room = (over: object) => ({ classroom: { ...linkRow.classroom, ...over } });
    const rows = await load([
      linkRow,
      { ...linkRow, id: 'link-2', ...room({ is_archived: true }) },
      { ...linkRow, id: 'link-3', ...room({ is_example: true }) },
      { ...linkRow, id: 'link-4', ...room({ status: 'LOCKED' }) },
    ]);
    expect(rows.map(r => r.classroom.closed)).toEqual([
      null,
      'archived',
      'example class',
      'not active',
    ]);
  });

  it('names the LMS course by its title beside its id, and by its id alone without one', async () => {
    mocks.listCourseLinksForAdmin.mockResolvedValue([
      linkRow,
      { ...linkRow, id: 'link-2', bind_launch: { name: 'Grace Hopper' } },
    ]);
    const { rows } = (await call(links.loadLtiCourseLinks as Handler, '/ops/lti/links')) as {
      rows: { courseKey: string; courseTitle: string | null }[];
    };
    expect(rows.map(r => [r.courseKey, r.courseTitle])).toEqual([
      ['course-1', 'Compilers'],
      ['course-1', null],
    ]);
  });
});

describe('the lists that name LMS users write their VIEW row first', () => {
  const lists: [string, Handler, string, string, string][] = [
    [
      'installs',
      installs.loadLtiInstalls as Handler,
      '/ops/lti/installs',
      'lti.installs.view',
      'lti_installs',
    ],
    [
      'course links',
      links.loadLtiCourseLinks as Handler,
      '/ops/lti/links',
      'lti.course_links.view',
      'lti_course_links',
    ],
  ];

  it.each(lists)('%s: one row with counts, no launch', async (_n, fn, path, action, target) => {
    const data = await call(fn, path);
    expect(mocks.auditCreate).toHaveBeenCalledTimes(1);
    const row = mocks.auditCreate.mock.calls[0][0].data;
    expect(row).toEqual({
      actor_id: 'admin-1',
      action,
      target_type: target,
      target_id: null,
      classroom_id: null,
      data: { rows: 1, total: 1 },
    });
    expect(JSON.stringify(data)).toMatch(/Ada Lovelace/);
    expect(JSON.stringify(row)).not.toMatch(/Lovelace|Hopper|Owner One/);
  });

  it.each(lists)('%s: a row that cannot be written fails the load', async (_n, fn, path) => {
    mocks.auditCreate.mockRejectedValue(new Error('audit table unavailable'));
    await expect(call(fn, path)).rejects.toThrow('audit table unavailable');
  });

  it.each(lists)('%s: a HEAD request writes none', async (_n, fn, path) => {
    await call(fn, path, undefined, 'HEAD');
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('the installs list never ships the stored request address', async () => {
    const data = await call(installs.loadLtiInstalls as Handler, '/ops/lti/installs');
    expect(JSON.stringify(data)).not.toContain('hashed-address');
  });

  it('platforms and keys name no LMS user and write no row', async () => {
    await call(platforms.loadLtiPlatforms as Handler, '/ops/lti');
    await call(keys.loadLtiToolKeys as Handler, '/ops/lti/keys');
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });
});
