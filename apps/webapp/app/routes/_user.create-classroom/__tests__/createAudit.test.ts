import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A new classroom's first audit row: CLASSROOM / CREATE in that classroom,
 * for its creator as OWNER, under `web:classroom.create`, once the classroom
 * exists (Github: after the creating transaction; Gitlab: once its subgroup
 * is made, since a classroom without one is undone). One row per classroom;
 * a refused create, or a Gitlab create that is undone, writes none.
 */

const mocks = vi.hoisted(() => ({
  getAuthSession: vi.fn(),
  addClassroomAuditLog: vi.fn(),
  findById: vi.fn(),
  findUniqueGitOrg: vi.fn(),
  createGitOrg: vi.fn(),
  classroomCreate: vi.fn(),
  classroomUpdate: vi.fn(),
  prepareClassroomImport: vi.fn(),
  runClassroomImport: vi.fn(),
  gateClassroomCreate: vi.fn(),
  findForUser: vi.fn(),
  listGroups: vi.fn(),
  createSubgroup: vi.fn(),
  deleteById: vi.fn(),
  ensureContentRepo: vi.fn(),
}));

vi.mock('@classmoji/auth/server', () => ({
  getAuthSession: (...a: unknown[]) => mocks.getAuthSession(...a),
}));

// `checkAuth` resolves the session in the app; here it is the identity.
vi.mock('~/utils/helpers', () => ({
  checkAuth: (fn: (args: unknown) => unknown) => fn,
  addClassroomAuditLog: (...a: unknown[]) => mocks.addClassroomAuditLog(...a),
}));

vi.mock('../activeClassGate.server', () => ({
  gateClassroomCreate: (...a: unknown[]) => mocks.gateClassroomCreate(...a),
  finishArchiveAndContinue: vi.fn(async () => null),
  limitPayload: vi.fn(),
}));
vi.mock('../contentNamespace.server', () => ({
  pickContentNamespace: vi.fn(async () => 'web-dev'),
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    user: { findById: (...a: unknown[]) => mocks.findById(...a) },
    classroomLifecycle: {
      assertCanCreateActive: vi.fn(async () => {}),
      isActiveClassroomLimitError: () => false,
    },
    gitlabConnection: {
      findForUser: (...a: unknown[]) => mocks.findForUser(...a),
      getConnectionToken: vi.fn(),
    },
    gitlabInstance: { hostFor: vi.fn(async () => 'https://gitlab.com') },
    classroom: { deleteById: (...a: unknown[]) => mocks.deleteById(...a) },
    page: { ensureContentRepo: (...a: unknown[]) => mocks.ensureContentRepo(...a) },
    classroomImport: {
      prepare: (...a: unknown[]) => mocks.prepareClassroomImport(...a),
      run: (...a: unknown[]) => mocks.runClassroomImport(...a),
    },
  },
  ClassroomSlugUnavailableError: class ClassroomSlugUnavailableError extends Error {},
  GitHubProvider: {
    getUserOctokit: () => ({
      rest: {
        // The content repo does not exist yet — the normal path to creation.
        repos: { get: vi.fn().mockRejectedValue(Object.assign(new Error('nf'), { status: 404 })) },
      },
      graphql: vi.fn().mockResolvedValue({
        organization: { login: 'cs52-org', viewerCanAdminister: true },
      }),
    }),
  },
  GitLabProvider: class {
    listGroups = (...a: unknown[]) => mocks.listGroups(...a);
    createSubgroup = (...a: unknown[]) => mocks.createSubgroup(...a);
  },
  createWithUniqueClassroomSlug: async (
    _opts: unknown,
    build: (slug: string) => Promise<unknown>
  ) => ({ result: await build('web-dev') }),
  getGitProvider: vi.fn(),
  ensureClassroomTeam: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@classmoji/database', () => ({
  default: () => ({
    gitOrganization: {
      findUnique: (...a: unknown[]) => mocks.findUniqueGitOrg(...a),
      create: (...a: unknown[]) => mocks.createGitOrg(...a),
    },
    classroom: {
      findFirst: vi.fn().mockResolvedValue(null),
      update: (...a: unknown[]) => mocks.classroomUpdate(...a),
    },
    $transaction: (fn: (tx: unknown) => unknown) =>
      fn({
        classroom: { create: (...a: unknown[]) => mocks.classroomCreate(...a) },
        classroomSettings: { create: vi.fn().mockResolvedValue({}) },
        classroomMembership: { create: vi.fn().mockResolvedValue({}) },
      }),
  }),
}));

vi.mock('~/constants', () => ({ ActionTypes: { CREATE_CLASSROOM: 'CREATE_CLASSROOM' } }));

const { action } = await import('../action.ts');
const { createGitLabClassroom } = await import('../createGitLabClassroom.server.ts');

const NO_IMPORT = {
  sourceClassroomId: undefined,
  configSelections: {},
  contentSelections: {},
  anyConfigSelected: false,
  requestedRepos: [],
  importRequested: false,
  importWarnings: [],
  unreachableSourceOrg: null,
  githubUnavailableNote: null,
};

const request = (body: Record<string, unknown>) =>
  new Request('http://localhost/create-classroom', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

const callAction = (body: Record<string, unknown>) =>
  (
    action as unknown as (args: { request: Request; params: Record<string, string> }) => Promise<{
      error?: string;
      classroomSlug?: string;
    }>
  )({ request: request(body), params: {} });

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.getAuthSession.mockResolvedValue({ userId: 'user-1', token: 'gh-token' });
  mocks.findById.mockResolvedValue({ id: 'user-1' });
  // The Github org by id; no Gitlab group has an org row yet.
  mocks.findUniqueGitOrg.mockImplementation(async ({ where }: { where: { id?: string } }) =>
    where.id === 'org-1'
      ? { id: 'org-1', provider: 'GITHUB', login: 'cs52-org', github_installation_id: '99' }
      : null
  );
  mocks.classroomCreate.mockResolvedValue({ id: 'class-new', slug: 'web-dev', status: 'ACTIVE' });
  mocks.prepareClassroomImport.mockResolvedValue({ state: NO_IMPORT });
  mocks.runClassroomImport.mockResolvedValue({
    successMessage: 'Classroom created',
    importJobId: null,
    importWarnings: [],
    unreachableSourceOrg: null,
  });
  mocks.gateClassroomCreate.mockResolvedValue({
    ok: true,
    status: 'ACTIVE',
    archiveClassroomId: null,
  });
  mocks.findForUser.mockResolvedValue({ id: 'conn-1', gitlab_instance_id: null });
  mocks.listGroups.mockResolvedValue([{ id: 7, full_path: 'school/cs' }]);
  mocks.createSubgroup.mockResolvedValue({ full_path: 'school/cs/web-dev' });
  mocks.createGitOrg.mockResolvedValue({ id: 'gl-org-1', login: 'school/cs' });
  mocks.classroomUpdate.mockResolvedValue({});
  mocks.ensureContentRepo.mockResolvedValue({ repoName: 'content-web-dev' });
});

describe('creating a Github classroom', () => {
  it('writes one CLASSROOM / CREATE row in the new classroom, for its OWNER', async () => {
    const order: string[] = [];
    mocks.classroomCreate.mockImplementation(async () => {
      order.push('create');
      return { id: 'class-new', slug: 'web-dev', status: 'ACTIVE' };
    });
    mocks.addClassroomAuditLog.mockImplementation(async () => {
      order.push('audit');
    });
    mocks.runClassroomImport.mockImplementation(async () => {
      order.push('import');
      return { successMessage: 'ok', importJobId: null, importWarnings: [] };
    });

    const result = await callAction({ git_org_id: 'org-1', name: 'Web Dev' });

    expect(result.classroomSlug).toBe('web-dev');
    expect(order).toEqual(['create', 'audit', 'import']);
    expect(mocks.addClassroomAuditLog).toHaveBeenCalledTimes(1);
    expect(mocks.addClassroomAuditLog.mock.calls[0][0]).toEqual({
      request: expect.any(Request),
      classroomId: 'class-new',
      userId: 'user-1',
      role: 'OWNER',
      action: 'CREATE',
      resourceType: 'CLASSROOM',
      resourceId: 'class-new',
      metadata: {
        tool: 'web:classroom.create',
        provider: 'GITHUB',
        git_organization_id: 'org-1',
        status: 'ACTIVE',
      },
    });
  });

  it('names the source classroom of an import', async () => {
    mocks.prepareClassroomImport.mockResolvedValue({
      state: { ...NO_IMPORT, sourceClassroomId: 'class-src', importRequested: true },
    });
    await callAction({ git_org_id: 'org-1', name: 'Web Dev' });
    expect(mocks.addClassroomAuditLog.mock.calls[0][0].metadata).toMatchObject({
      import_source_classroom_id: 'class-src',
    });
  });

  it('a refused create writes no row', async () => {
    mocks.gateClassroomCreate.mockResolvedValue({ ok: false, response: { error: 'limit' } });
    await expect(callAction({ git_org_id: 'org-1', name: 'Web Dev' })).resolves.toEqual({
      error: 'limit',
    });
    expect(mocks.classroomCreate).not.toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('hands a Gitlab create the request its row is written for', async () => {
    mocks.findById.mockResolvedValue({ id: 'user-1' });
    await callAction({ intent: 'create-gitlab', group_id: '7', name: 'Web Dev' });
    expect(mocks.addClassroomAuditLog).toHaveBeenCalledTimes(1);
    expect(mocks.addClassroomAuditLog.mock.calls[0][0]).toMatchObject({
      request: expect.any(Request),
      classroomId: 'class-new',
      metadata: { tool: 'web:classroom.create', provider: 'GITLAB' },
    });
  });
});

describe('creating a Gitlab classroom', () => {
  const create = () =>
    createGitLabClassroom(
      'user-1',
      { group_id: '7', name: 'Web Dev' },
      { request: request({}), impersonatedBy: null }
    );

  it('writes one CLASSROOM / CREATE row once the class subgroup exists', async () => {
    const order: string[] = [];
    mocks.classroomUpdate.mockImplementation(async () => {
      order.push('subgroup');
      return {};
    });
    mocks.addClassroomAuditLog.mockImplementation(async () => {
      order.push('audit');
    });

    const result = (await create()) as { classroomSlug?: string };

    expect(result.classroomSlug).toBe('web-dev');
    expect(order).toEqual(['subgroup', 'audit']);
    expect(mocks.addClassroomAuditLog.mock.calls[0][0]).toEqual({
      request: expect.any(Request),
      classroomId: 'class-new',
      userId: 'user-1',
      role: 'OWNER',
      action: 'CREATE',
      resourceType: 'CLASSROOM',
      resourceId: 'class-new',
      metadata: {
        tool: 'web:classroom.create',
        provider: 'GITLAB',
        git_organization_id: 'gl-org-1',
        status: 'ACTIVE',
      },
    });
  });

  it('a create undone for want of its subgroup writes no CREATE row', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.createSubgroup.mockRejectedValue(Object.assign(new Error('taken'), { status: 422 }));
    mocks.deleteById.mockResolvedValue(undefined);

    const result = (await create()) as { error?: string };

    expect(result.error).toMatch(/already exists/);
    expect(mocks.deleteById).toHaveBeenCalledWith('class-new', {
      actorId: 'user-1',
      reason: 'create_rollback',
    });
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });

  it('a group the connection cannot administer writes no row', async () => {
    mocks.listGroups.mockResolvedValue([]);
    await create();
    expect(mocks.classroomCreate).not.toHaveBeenCalled();
    expect(mocks.addClassroomAuditLog).not.toHaveBeenCalled();
  });
});

/**
 * The import's rows (how a background import ended, written by the run or by
 * `classroomImport.run`) are for the creator as OWNER of the new classroom,
 * under `web:classroom.import`, with the admin viewing as them when there is
 * one: both create paths build that actor from the request's session.
 */
describe("the import's actor", () => {
  const CREATOR = { userId: 'user-1', role: 'OWNER', tool: 'web:classroom.import' };
  const runActor = () => (mocks.runClassroomImport.mock.calls[0][0] as { actor: unknown }).actor;

  it('a Github create hands the import its creator', async () => {
    await callAction({ git_org_id: 'org-1', name: 'Web Dev' });
    expect(runActor()).toEqual({ ...CREATOR, impersonatedBy: null });
  });

  it('a Gitlab create hands the import its creator', async () => {
    await createGitLabClassroom(
      'user-1',
      { group_id: '7', name: 'Web Dev' },
      { request: request({}), impersonatedBy: null }
    );
    expect(runActor()).toEqual({ ...CREATOR, impersonatedBy: null });
  });

  it('under View as, the actor carries the viewing admin from the session', async () => {
    mocks.getAuthSession.mockResolvedValue({
      userId: 'user-1',
      token: 'gh-token',
      session: { session: { impersonatedBy: 'admin-1' } },
    });
    await callAction({ git_org_id: 'org-1', name: 'Web Dev' });
    expect(runActor()).toEqual({ ...CREATOR, impersonatedBy: 'admin-1' });
  });
});
