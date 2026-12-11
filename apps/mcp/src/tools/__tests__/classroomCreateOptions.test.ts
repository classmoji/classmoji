/**
 * `classroom_create_options`: what the caller can create with, read for the
 * session user only (their Github token, their Gitlab connection, their own
 * import sources and plan), never offered to Ask Moji, refused under View as,
 * and writing nothing.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getToken: vi.fn(),
  clearToken: vi.fn(),
  getAuthenticated: vi.fn(),
  listInstallations: vi.fn(),
  viewerOrgs: vi.fn(),
  gitlabOptions: vi.fn(),
  sources: vi.fn(),
  sourceRepositories: vi.fn(),
  allowance: vi.fn(),
  subscription: vi.fn(),
  auditRecord: vi.fn(),
}));

vi.mock('@classmoji/database', async () =>
  (await import('../../__tests__/prismaSchemaStub.ts')).databaseModuleMock()
);

vi.mock('@classmoji/services/github-org-admin', () => ({
  readViewerOrganizations: mocks.viewerOrgs,
}));

vi.mock('@classmoji/services', async () => ({
  GitHubProvider: {
    getUserOctokit: (token: string) => ({
      token,
      rest: { users: { getAuthenticated: () => mocks.getAuthenticated(token) } },
    }),
  },
  ClassmojiService: {
    githubUserToken: {
      getGitHubTokenForUser: mocks.getToken,
      clearRevokedTokenForUser: mocks.clearToken,
    },
    gitOrganization: { listUserInstallations: mocks.listInstallations },
    classroomCreateOptions: {
      loadGitLabOptions: mocks.gitlabOptions,
      loadImportableClassrooms: mocks.sources,
      importSourceRepositories: mocks.sourceRepositories,
    },
    classroomLifecycle: { allowanceFor: mocks.allowance },
    subscription: {
      getCurrent: mocks.subscription,
      isSubscriptionActive: () => true,
    },
    entitlement: { isQuizRuntimeConfigured: () => true },
    audit: { record: mocks.auditRecord, create: mocks.auditRecord },
    classroomImport: {
      agentText: (
        await import('../../../../../packages/services/src/classmoji/classroomImport.service.ts')
      ).agentText,
    },
  },
}));

const { setPrismaRows, resetPrismaStub } = await import('../../__tests__/prismaSchemaStub.ts');
const { classroomCreateOptionsTool } = await import('../classroomCreate.ts');
const { hiddenFromClient, toolAnnotations } = await import('../../mcp/registry.ts');
const { ASK_MOJI_CLIENT_ID } = await import('@classmoji/auth/mcp-token');

const viewer = (userId: string, extra: Record<string, unknown> = {}) => ({
  viewer: { userId, scopes: new Set(['read']), clientId: 'client-1', ...extra },
});

const call = async (userId: string, args: Record<string, unknown> = {}, extra = {}) =>
  JSON.parse(
    (
      (await classroomCreateOptionsTool.handler(args as never, viewer(userId, extra) as never))
        .content[0] as { text: string }
    ).text
  );

const source = (id: string, login: string, slug: string, extra: Record<string, unknown> = {}) => ({
  id,
  slug,
  name: `Class ${slug}`,
  git_organization: { login },
  quizzes_enabled: true,
  is_owner: true,
  repositories: [{ id: `${id}-r1` }, { id: `${id}-r2` }],
  _count: {
    pages: 3,
    slides: 2,
    modules: 4,
    forms: 1,
    lexicon_terms: 6,
    calendar_events: 5,
    emoji_mappings: 2,
    letter_grade_mappings: 3,
  },
  quizzes_in_no_module: 1,
  placed_quizzes_without_repository: 0,
  ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getToken.mockImplementation(async (userId: string) => ({ token: `token-${userId}` }));
  mocks.getAuthenticated.mockResolvedValue({ data: {} });
  mocks.listInstallations.mockResolvedValue([
    { provider_id: '11', login: 'org-a', github_installation_id: '1', avatar_url: '' },
  ]);
  mocks.viewerOrgs.mockResolvedValue([
    { login: 'org-a', databaseId: 11, viewerCanAdminister: true, avatarUrl: null },
    { login: 'org-b', databaseId: 22, viewerCanAdminister: true, avatarUrl: null },
    { login: 'org-c', databaseId: 33, viewerCanAdminister: false, avatarUrl: null },
  ]);
  mocks.gitlabOptions.mockResolvedValue({
    enabled: true,
    connection: { username: 'gl-user' },
    host: 'https://gitlab.com',
    groups: [{ id: 7, full_path: 'school/dept', name: 'Dept', avatar_url: null }],
    error: null,
  });
  mocks.sources.mockResolvedValue([source('x', 'org-a', 'cs1')]);
  mocks.sourceRepositories.mockResolvedValue([
    { id: 'x-r1', title: 'Lab 1', type: 'INDIVIDUAL', template: 't', assignments: 2, quizzes: 1 },
  ]);
  mocks.allowance.mockResolvedValue({
    limit: 1,
    canCreate: false,
    active: [{ id: 'act-1', name: 'Current', slug: 'cur' }],
  });
  mocks.subscription.mockResolvedValue({ tier: 'FREE' });
  resetPrismaStub();
  setPrismaRows({
    classroom: { findMany: [{ id: 'act-1', slug: 'cur', git_organization: { login: 'org-a' } }] },
  });
});

describe('classroom_create_options', () => {
  it('reads every list for the caller only', async () => {
    await call('user-A');
    await call('user-B');
    for (const fn of [mocks.getToken, mocks.gitlabOptions, mocks.sources, mocks.allowance]) {
      expect(fn).toHaveBeenNthCalledWith(1, 'user-A');
      expect(fn).toHaveBeenNthCalledWith(2, 'user-B');
    }
    // The Github reads ran on each caller's own token.
    expect(mocks.getAuthenticated).toHaveBeenNthCalledWith(1, 'token-user-A');
    expect(mocks.getAuthenticated).toHaveBeenNthCalledWith(2, 'token-user-B');
  });

  it('lists installed organizations and the admin ones without the app', async () => {
    const result = await call('user-A');
    expect(result.github).toMatchObject({
      signed_in: true,
      organizations: [
        { login: 'org-a', app: 'installed', admin: true },
        { login: 'org-b', app: 'not_installed', admin: true },
      ],
    });
    expect(result.github.setup_url).toMatch(/\/create-classroom$/);
  });

  it('lists import sources by reference with their counts, and the plan', async () => {
    const result = await call('user-A');
    expect(result.import_sources).toEqual([
      {
        classroom: 'org-a/cs1',
        name: 'Class cs1',
        is_owner: true,
        quizzes_enabled: true,
        counts: {
          pages: 3,
          slides: 2,
          modules: 4,
          forms: 1,
          lexicon_terms: 6,
          calendar_events: 5,
          grade_mappings: 5,
          quizzes_in_no_module: 1,
          repositories: 2,
        },
      },
    ]);
    expect(result.plan).toEqual({
      pro: false,
      active_class_limit: {
        limit: 1,
        can_create: false,
        active: [{ classroom: 'org-a/cur', name: 'Current' }],
      },
    });
    expect(result.defaults.settings).toEqual({
      grading: true,
      grade_scales: true,
      tokens: true,
      features: true,
      ai_config: true,
      api_keys: false,
      calendar: false,
    });
    expect(result.gitlab.groups).toEqual([{ id: '7', full_path: 'school/dept', name: 'Dept' }]);
  });

  it("adds a source's repositories, read for the caller, when it is one of theirs", async () => {
    const result = await call('user-A', { source: 'org-a/cs1' });
    expect(mocks.sourceRepositories).toHaveBeenCalledWith('user-A', 'x');
    expect(result.import_sources[0].repositories).toEqual([
      { id: 'x-r1', title: 'Lab 1', type: 'INDIVIDUAL', template: 't', assignments: 2, quizzes: 1 },
    ]);
  });

  it('answers a source that is not one of theirs as not found', async () => {
    // Another user's classroom, a pending membership or a student's class is
    // simply absent from loadImportableClassrooms (its own tests pin that).
    await expect(call('user-A', { source: 'org-z/other' })).rejects.toMatchObject({
      kind: 'not_found',
    });
    expect(mocks.sourceRepositories).not.toHaveBeenCalled();
  });

  it('says the app is unknown on admin organizations when the installations list fails', async () => {
    mocks.listInstallations.mockRejectedValue(new Error('Github down'));
    const result = await call('user-A');
    expect(result.github.organizations).toEqual([
      { login: 'org-a', app: null, admin: true },
      { login: 'org-b', app: null, admin: true },
    ]);
    expect(result.github.error).toMatch(/installations/);
  });

  it("bounds the Gitlab text it passes on: a group's names and the connection's error", async () => {
    mocks.gitlabOptions.mockResolvedValue({
      enabled: true,
      connection: { username: 'gl-user' },
      host: 'https://gitlab.example.edu',
      groups: [{ id: 7, full_path: 'a'.repeat(1000), name: 'Dept\u202e', avatar_url: null }],
      error: `<html>${'x'.repeat(5000)}\n</html>`,
    });
    const result = await call('user-A');
    expect(Array.from(result.gitlab.error as string).length).toBeLessThanOrEqual(300);
    expect(result.gitlab.error).not.toContain('\n');
    expect(result.gitlab.groups[0].full_path).toHaveLength(300);
    expect(result.gitlab.groups[0].name).toBe('Dept');
  });

  it('finds the source whatever the case of its organization, the slug exactly', async () => {
    await call('user-A', { source: 'ORG-A/cs1' });
    expect(mocks.sourceRepositories).toHaveBeenCalledWith('user-A', 'x');
    await expect(call('user-A', { source: 'org-a/CS1' })).rejects.toMatchObject({
      kind: 'not_found',
    });
  });

  it('says to sign in when the caller has no Github token', async () => {
    mocks.getToken.mockResolvedValue(null);
    const result = await call('user-A');
    expect(result.github).toMatchObject({ signed_in: false, organizations: [] });
    expect(mocks.getAuthenticated).not.toHaveBeenCalled();
  });

  it('clears a token Github refuses, and says to sign in again', async () => {
    mocks.getAuthenticated.mockRejectedValue(
      Object.assign(new Error('Bad credentials'), { status: 401 })
    );
    const result = await call('user-A');
    expect(mocks.clearToken).toHaveBeenCalledWith('user-A', 'token-user-A');
    expect(result.github.signed_in).toBe(false);
    expect(result.github.message).toMatch(/expired/);
  });

  it('is refused to Ask Moji and under View as, before reading anything', async () => {
    await expect(call('user-A', {}, { clientId: ASK_MOJI_CLIENT_ID })).rejects.toMatchObject({
      kind: 'forbidden',
      code: 'NOT_ALLOWED',
    });
    await expect(call('user-A', {}, { impersonatedBy: 'admin-1' })).rejects.toMatchObject({
      kind: 'forbidden',
      code: 'IMPERSONATED',
    });
    expect(mocks.getToken).not.toHaveBeenCalled();
    expect(hiddenFromClient('classroom_create_options', { clientId: ASK_MOJI_CLIENT_ID })).toBe(
      true
    );
    expect(hiddenFromClient('classroom_create_options', { clientId: 'client-1' })).toBe(false);
  });

  it('writes no audit row, is a read and keeps its description under 1,500 bytes', async () => {
    await call('user-A', { source: 'org-a/cs1' });
    expect(mocks.auditRecord).not.toHaveBeenCalled();
    expect(toolAnnotations(classroomCreateOptionsTool as never)).toEqual({
      readOnlyHint: true,
      openWorldHint: true,
    });
    expect(Buffer.byteLength(classroomCreateOptionsTool.description)).toBeLessThan(1500);
  });
});
