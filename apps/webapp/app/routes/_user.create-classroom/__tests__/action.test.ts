import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The create-classroom action's own job: read the session and the body, build
 * ONE actor for the creator (OWNER, `web:classroom.create`, the admin viewing
 * as them from the session), name the tools of the rows the create hands on,
 * pick the provider, and answer with the outcome as the wizard reads it.
 *
 * The create itself is `ClassmojiService.classroomCreate` (packages/services
 * `classroomCreate.service.test.ts`, where the installation guard, the time
 * zone, the CREATE row and the import tests moved).
 */

const mocks = vi.hoisted(() => ({
  getAuthSession: vi.fn(),
  createGithub: vi.fn(),
  createGitlab: vi.fn(),
}));

vi.mock('@classmoji/auth/server', () => ({
  getAuthSession: (...a: unknown[]) => mocks.getAuthSession(...a),
}));

// `checkAuth` resolves the session in the app; here it is the identity.
vi.mock('~/utils/helpers', () => ({
  checkAuth: (fn: (args: unknown) => unknown) => fn,
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    classroomCreate: {
      createGithub: (...a: unknown[]) => mocks.createGithub(...a),
      createGitlab: (...a: unknown[]) => mocks.createGitlab(...a),
      GITHUB_REQUIRED_MESSAGE: 'Creating a classroom currently requires Github.',
    },
  },
}));

vi.mock('~/constants', () => ({ ActionTypes: { CREATE_CLASSROOM: 'CREATE_CLASSROOM' } }));

const { action, createResponse } = await import('../action.ts');

type Outcome = Parameters<typeof createResponse>[0];

const call = (body: unknown) =>
  (action as unknown as (args: { request: Request; params: Record<string, string> }) => unknown)({
    request: new Request('http://localhost/create-classroom', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    params: {},
  });

const CREATED: Outcome = {
  ok: true,
  classroom: { id: 'class-new', slug: 'web-dev' },
  successMessage: 'Classroom created successfully!',
  activationWarning: null,
  importJobId: 'job-1',
  importWarnings: ['repository copy failed'],
  unreachableSourceOrg: 'old-org',
  audit: { written: 1, missed: 0 },
};

const TOOLS = {
  import: 'web:classroom.import',
  archiveAndContinue: 'web:classroom.create_archive_and_continue',
};
const CREATOR = {
  userId: 'user-1',
  role: 'OWNER',
  tool: 'web:classroom.create',
  impersonatedBy: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getAuthSession.mockResolvedValue({ userId: 'user-1', token: 'gh-token' });
  mocks.createGithub.mockResolvedValue(CREATED);
  mocks.createGitlab.mockResolvedValue(CREATED);
});

describe('the answer for each outcome', () => {
  it('a created classroom: the wizard opens it, with the import and swap notes', () => {
    expect(createResponse(CREATED)).toStrictEqual({
      success: 'Classroom created successfully!',
      action: 'CREATE_CLASSROOM',
      classroomSlug: 'web-dev',
      activation_warning: null,
      import_job_id: 'job-1',
      import_warnings: ['repository copy failed'],
      import_github_unavailable: 'old-org',
    });
    // The CREATE row's audit result stays in the service's outcome, out of the JSON.
    expect(Object.keys(createResponse(CREATED)).sort()).toEqual([
      'action',
      'activation_warning',
      'classroomSlug',
      'import_github_unavailable',
      'import_job_id',
      'import_warnings',
      'success',
    ]);
    expect(createResponse({ ...CREATED, audit: { written: 0, missed: 1 } })).toStrictEqual(
      createResponse(CREATED)
    );
    expect(
      createResponse({
        ...CREATED,
        activationWarning: 'still locked',
        importJobId: null,
        unreachableSourceOrg: null,
      })
    ).toMatchObject({ activation_warning: 'still locked', import_job_id: null });
  });

  it('the active-class limit: the classes holding the slot, even when there are none', () => {
    const active = [{ id: 'c1', name: 'CS 1', slug: 'cs-1' }];
    expect(
      createResponse({
        ok: false,
        reason: 'active_class_limit',
        message: 'limit',
        activeClassrooms: active as never,
      })
    ).toStrictEqual({ error: 'limit', activeClassLimit: { activeClassrooms: active } });
    expect(
      createResponse({
        ok: false,
        reason: 'active_class_limit',
        message: 'limit',
        activeClassrooms: [],
      })
    ).toStrictEqual({ error: 'limit', activeClassLimit: { activeClassrooms: [] } });
    expect(
      createResponse({ ok: false, reason: 'active_class_limit', message: 'limit' })
    ).toStrictEqual({ error: 'limit', activeClassLimit: { activeClassrooms: [] } });
  });

  it('"not one of your active classes": the error alone, with no limit', () => {
    expect(
      createResponse({
        ok: false,
        reason: 'not_active_class',
        message: 'That class is not one of your active classes.',
        activeClassrooms: [],
      })
    ).toStrictEqual({ error: 'That class is not one of your active classes.' });
  });

  it('every other refusal: its message as the error', () => {
    const reasons = [
      'name_required',
      'import_refused',
      'empty_slug',
      'slug_taken',
      'no_github_token',
      'user_not_found',
      'git_org_not_found',
      'not_org_admin',
      'org_admin_check_failed',
      'github_app_not_connected',
      'github_org_renamed',
      'github_rate_limited',
      'content_repo_taken',
      'content_repo_exists',
      'content_repo_race',
      'gitlab_group_required',
      'gitlab_not_connected',
      'gitlab_unreachable',
      'not_group_admin',
      'gitlab_subgroup_exists',
      'gitlab_subgroup_failed',
    ] as const;
    for (const reason of reasons) {
      expect(createResponse({ ok: false, reason, message: `m:${reason}` })).toStrictEqual({
        error: `m:${reason}`,
      });
    }
  });
});

describe('the action', () => {
  it('creates on Github with the body, one actor for the creator, and both tool names', async () => {
    const body = {
      git_org_id: 'org-1',
      name: 'Web Dev',
      slug: 'web-dev',
      content_repo: 'content-web',
      timezone: 'America/New_York',
      importConfig: { sourceClassroomId: 'src' },
      archiveClassroomId: 'old',
    };

    await expect(call(body)).resolves.toStrictEqual(createResponse(CREATED));

    expect(mocks.createGitlab).not.toHaveBeenCalled();
    expect(mocks.createGithub).toHaveBeenCalledExactlyOnceWith({
      userId: 'user-1',
      githubToken: 'gh-token',
      gitOrgId: 'org-1',
      name: 'Web Dev',
      slug: 'web-dev',
      contentRepo: 'content-web',
      timezone: 'America/New_York',
      importConfig: { sourceClassroomId: 'src' },
      archiveClassroomId: 'old',
      studentsUseGit: true,
      actor: CREATOR,
      tools: TOOLS,
    });
  });

  it('creates on Gitlab for the create-gitlab intent, with the same actor and tools', async () => {
    const body = {
      intent: 'create-gitlab',
      group_id: 7,
      name: 'Web Dev',
      slug: 'web-dev',
      timezone: 'Europe/Paris',
      importConfig: null,
      archiveClassroomId: 'old',
    };

    await expect(call(body)).resolves.toStrictEqual(createResponse(CREATED));

    expect(mocks.createGithub).not.toHaveBeenCalled();
    expect(mocks.createGitlab).toHaveBeenCalledExactlyOnceWith({
      userId: 'user-1',
      groupId: 7,
      name: 'Web Dev',
      slug: 'web-dev',
      timezone: 'Europe/Paris',
      importConfig: null,
      archiveClassroomId: 'old',
      studentsUseGit: true,
      actor: CREATOR,
      tools: TOOLS,
    });
  });

  it("under View as, the actor carries the viewing admin from the request's session", async () => {
    mocks.getAuthSession.mockResolvedValue({
      userId: 'user-1',
      token: 'gh-token',
      session: { session: { impersonatedBy: 'admin-1' } },
    });
    await call({ intent: 'create-gitlab', group_id: '7', name: 'Web Dev' });
    expect(mocks.createGitlab.mock.calls[0][0].actor).toEqual({
      ...CREATOR,
      impersonatedBy: 'admin-1',
    });
  });

  it('hands the Github create no token when the session has none (it refuses)', async () => {
    mocks.getAuthSession.mockResolvedValue({ userId: 'user-1', token: null });
    mocks.createGithub.mockResolvedValue({
      ok: false,
      reason: 'no_github_token',
      message: 'Creating a classroom currently requires Github.',
    });
    await expect(call({ git_org_id: 'org-1', name: 'Web Dev' })).resolves.toStrictEqual({
      error: 'Creating a classroom currently requires Github.',
    });
    expect(mocks.createGithub.mock.calls[0][0].githubToken).toBeNull();
  });

  it('answers a request with no session as before, and creates nothing', async () => {
    mocks.getAuthSession.mockResolvedValue(null);
    await expect(
      call({ intent: 'create-gitlab', group_id: '7', name: 'x' })
    ).resolves.toStrictEqual({ error: 'Creating a classroom currently requires Github.' });
    expect(mocks.createGithub).not.toHaveBeenCalled();
    expect(mocks.createGitlab).not.toHaveBeenCalled();
  });

  it('answers with the limit shape for a limit refusal from either provider', async () => {
    mocks.createGitlab.mockResolvedValue({
      ok: false,
      reason: 'active_class_limit',
      message: 'limit',
      activeClassrooms: [],
    });
    await expect(
      call({ intent: 'create-gitlab', group_id: '7', name: 'x' })
    ).resolves.toStrictEqual({ error: 'limit', activeClassLimit: { activeClassrooms: [] } });
  });
});
