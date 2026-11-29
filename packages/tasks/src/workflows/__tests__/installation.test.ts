/**
 * Unit tests for the four GitHub App installation webhooks.
 *
 * Both tasks write the column that decides whether a classroom can talk to
 * GitHub at all, and both are fed by deliveries that GitHub retries, delays and
 * replays. So the thing under test is not the happy path — it is what happens
 * when the delivery is a lie:
 *
 *  - `created` for an installation that has since been removed (404) must write
 *    nothing, or the org ends up pointing at an id that mints no token;
 *  - `created` whose live account does not match the payload's must write
 *    nothing, or one customer's org gets another's installation;
 *  - `deleted` must only clear the installation it names, or a replayed
 *    uninstall silently disconnects an org that has since reinstalled;
 *  - `suspend` is an uninstall for our purposes — a suspended installation
 *    mints no tokens — and has to be scoped the same way;
 *  - `unsuspend` puts the id back, but only after re-reading live state, so a
 *    replayed unsuspend for an installation since removed writes nothing.
 *
 * The GitHub call is stubbed at `GitHubProvider.getAppOctokit`; the identity
 * validation and the conditional clear are the REAL implementations from
 * `@classmoji/services`, running against a mocked Prisma client.
 */

import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  upsert: vi.fn(),
  updateMany: vi.fn(),
  getInstallation: vi.fn(),
  findClassrooms: vi.fn(),
  auditCreate: vi.fn(),
}));

// `task()` normally returns a trigger handle; return the config so the test can
// call `run` directly.
vi.mock('@trigger.dev/sdk', () => ({
  task: (config: unknown) => config,
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@classmoji/database', async () => ({
  ...(await vi.importActual<typeof import('@classmoji/database/gitIdentity')>(
    '@classmoji/database/gitIdentity'
  )),

  default: () => ({
    gitOrganization: {
      upsert: (...a: unknown[]) => mocks.upsert(...a),
      updateMany: (...a: unknown[]) => mocks.updateMany(...a),
    },
    // The system rows: the org's classrooms, and the rows themselves.
    classroom: { findMany: (...a: unknown[]) => mocks.findClassrooms(...a) },
    auditLog: { create: (...a: unknown[]) => mocks.auditCreate(...a) },
  }),
}));

const { GitHubProvider } = await import('@classmoji/services');
const {
  newInstallationHandlerTask,
  appUninstalledHandlerTask,
  appSuspendedHandlerTask,
  appUnsuspendedHandlerTask,
} = await import('../installation.ts');

const APP_ID = '424242';
const APP_SLUG = 'classmoji-test';
const ACCOUNT_ID = 9001;
const INSTALLATION_ID = 55501;

/** A live installation as `GET /app/installations/{id}` would return it. */
const liveInstallation = (overrides: Record<string, unknown> = {}) => ({
  id: INSTALLATION_ID,
  app_id: Number(APP_ID),
  app_slug: APP_SLUG,
  suspended_at: null,
  account: {
    id: ACCOUNT_ID,
    login: 'dartmouth-cs',
    type: 'Organization',
    avatar_url: 'https://avatars.example/1',
  },
  ...overrides,
});

const payload = () => ({
  installation: {
    id: INSTALLATION_ID,
    account: { id: ACCOUNT_ID, login: 'dartmouth-cs' },
  },
});

const runCreated = (p = payload()) =>
  (
    newInstallationHandlerTask as unknown as {
      run: (payload: unknown) => Promise<{ success: boolean; skipped?: string }>;
    }
  ).run(p);

const runDeleted = (p: ReturnType<typeof payload> & { sender?: unknown } = payload()) =>
  (
    appUninstalledHandlerTask as unknown as {
      run: (payload: unknown) => Promise<{ success: boolean; cleared: number }>;
    }
  ).run(p);

const runSuspended = (p = payload()) =>
  (
    appSuspendedHandlerTask as unknown as {
      run: (payload: unknown) => Promise<{ success: boolean; cleared: number }>;
    }
  ).run(p);

const runUnsuspended = (p = payload()) =>
  (
    appUnsuspendedHandlerTask as unknown as {
      run: (payload: unknown) => Promise<{ success: boolean; skipped?: string }>;
    }
  ).run(p);

beforeEach(() => {
  mocks.upsert.mockReset().mockResolvedValue({});
  mocks.updateMany.mockReset().mockResolvedValue({ count: 0 });
  mocks.getInstallation.mockReset();
  mocks.findClassrooms.mockReset().mockResolvedValue([]);
  mocks.auditCreate.mockReset().mockResolvedValue({ id: 'row' });
  process.env.GITHUB_APP_ID = APP_ID;
  process.env.GITHUB_APP_NAME = APP_SLUG;
  vi.spyOn(GitHubProvider, 'getAppOctokit').mockReturnValue({
    rest: { apps: { getInstallation: mocks.getInstallation } },
  } as never);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('newInstallationHandlerTask', () => {
  it('writes the installation id when GitHub confirms it is live for this account', async () => {
    mocks.getInstallation.mockResolvedValue({ data: liveInstallation() });

    const result = await runCreated();

    expect(result).toEqual({ success: true });
    expect(mocks.getInstallation).toHaveBeenCalledWith({ installation_id: INSTALLATION_ID });
    expect(mocks.upsert).toHaveBeenCalledTimes(1);
    expect(mocks.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          provider_provider_id: { provider: 'GITHUB', provider_id: String(ACCOUNT_ID) },
        },
        update: {
          github_installation_id: String(INSTALLATION_ID),
          login: 'dartmouth-cs',
        },
        create: {
          provider: 'GITHUB',
          provider_id: String(ACCOUNT_ID),
          login: 'dartmouth-cs',
          github_installation_id: String(INSTALLATION_ID),
        },
      })
    );
  });

  it('records the login GitHub reports now, not the one in the stale payload', async () => {
    mocks.getInstallation.mockResolvedValue({
      data: liveInstallation({
        account: {
          id: ACCOUNT_ID,
          login: 'dartmouth-cs-renamed',
          type: 'Organization',
          avatar_url: '',
        },
      }),
    });

    await runCreated();

    expect(mocks.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ login: 'dartmouth-cs-renamed' }),
      })
    );
  });

  it('skips a stale delivery whose installation no longer exists (404)', async () => {
    mocks.getInstallation.mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 }));

    const result = await runCreated();

    expect(result).toEqual({ success: true, skipped: 'stale' });
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it('skips when the live installation belongs to a different account', async () => {
    mocks.getInstallation.mockResolvedValue({
      data: liveInstallation({
        account: { id: 7777, login: 'someone-else', type: 'Organization', avatar_url: '' },
      }),
    });

    const result = await runCreated();

    expect(result).toEqual({ success: true, skipped: 'account-mismatch' });
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it('skips a suspended installation', async () => {
    mocks.getInstallation.mockResolvedValue({
      data: liveInstallation({ suspended_at: '2026-09-01T00:00:00Z' }),
    });

    const result = await runCreated();

    expect(result).toEqual({ success: true, skipped: 'suspended' });
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it('skips a personal-account installation', async () => {
    mocks.getInstallation.mockResolvedValue({
      data: liveInstallation({
        account: { id: ACCOUNT_ID, login: 'someuser', type: 'User', avatar_url: '' },
      }),
    });

    const result = await runCreated();

    expect(result).toEqual({ success: true, skipped: 'not-organization' });
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it('skips an installation of a different GitHub App', async () => {
    mocks.getInstallation.mockResolvedValue({ data: liveInstallation({ app_id: 999999 }) });

    const result = await runCreated();

    expect(result).toEqual({ success: true, skipped: 'wrong-app' });
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it('skips an installation whose app slug is not ours', async () => {
    mocks.getInstallation.mockResolvedValue({ data: liveInstallation({ app_slug: 'other-app' }) });

    const result = await runCreated();

    expect(result).toEqual({ success: true, skipped: 'wrong-app' });
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it('rethrows a non-404 GitHub failure so Trigger retries it', async () => {
    mocks.getInstallation.mockRejectedValue(Object.assign(new Error('boom'), { status: 500 }));

    await expect(runCreated()).rejects.toThrow('boom');
    expect(mocks.upsert).not.toHaveBeenCalled();
  });
});

describe('appUninstalledHandlerTask', () => {
  it('clears only the row still holding THIS installation id', async () => {
    mocks.updateMany.mockResolvedValue({ count: 1 });

    const result = await runDeleted();

    expect(result).toEqual({ success: true, cleared: 1 });
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: {
        provider: 'GITHUB',
        provider_id: String(ACCOUNT_ID),
        github_installation_id: String(INSTALLATION_ID),
      },
      data: { github_installation_id: null },
    });
  });

  it('clears nothing when the org has since reinstalled under a new id', async () => {
    // The WHERE no longer matches, so Prisma reports zero rows — the stale
    // delivery is a no-op instead of disconnecting a working org.
    mocks.updateMany.mockResolvedValue({ count: 0 });

    const result = await runDeleted();

    expect(result).toEqual({ success: true, cleared: 0 });
  });
});

describe('appSuspendedHandlerTask', () => {
  it('clears the id, scoped to the installation that was suspended', async () => {
    // A suspended installation still exists but mints no tokens, so leaving the
    // id in place would show the org as connected while every call fails.
    mocks.updateMany.mockResolvedValue({ count: 1 });

    const result = await runSuspended();

    expect(result).toEqual({ success: true, cleared: 1 });
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: {
        provider: 'GITHUB',
        provider_id: String(ACCOUNT_ID),
        github_installation_id: String(INSTALLATION_ID),
      },
      data: { github_installation_id: null },
    });
  });

  it('clears nothing when the stored id has already moved on', async () => {
    mocks.updateMany.mockResolvedValue({ count: 0 });

    await expect(runSuspended()).resolves.toEqual({ success: true, cleared: 0 });
  });

  it('never touches the org row directly', async () => {
    mocks.updateMany.mockResolvedValue({ count: 1 });

    await runSuspended();

    expect(mocks.upsert).not.toHaveBeenCalled();
  });
});

describe('appUnsuspendedHandlerTask', () => {
  it('writes the id back once GitHub confirms the installation is live again', async () => {
    mocks.getInstallation.mockResolvedValue({ data: liveInstallation() });

    const result = await runUnsuspended();

    expect(result).toEqual({ success: true });
    expect(mocks.getInstallation).toHaveBeenCalledWith({ installation_id: INSTALLATION_ID });
    expect(mocks.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          provider_provider_id: { provider: 'GITHUB', provider_id: String(ACCOUNT_ID) },
        },
        update: {
          github_installation_id: String(INSTALLATION_ID),
          login: 'dartmouth-cs',
        },
      })
    );
  });

  it('writes nothing when the installation is still suspended', async () => {
    // A replayed `unsuspend` for an installation that has since been suspended
    // again would otherwise re-connect an org to an id that mints no token.
    mocks.getInstallation.mockResolvedValue({
      data: liveInstallation({ suspended_at: '2026-09-01T00:00:00Z' }),
    });

    const result = await runUnsuspended();

    expect(result).toEqual({ success: true, skipped: 'suspended' });
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it('skips a stale delivery whose installation no longer exists (404)', async () => {
    mocks.getInstallation.mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 }));

    const result = await runUnsuspended();

    expect(result).toEqual({ success: true, skipped: 'stale' });
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it('skips when the live installation belongs to a different account', async () => {
    mocks.getInstallation.mockResolvedValue({
      data: liveInstallation({
        account: { id: 7777, login: 'someone-else', type: 'Organization', avatar_url: '' },
      }),
    });

    const result = await runUnsuspended();

    expect(result).toEqual({ success: true, skipped: 'account-mismatch' });
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it('rethrows a non-404 GitHub failure so Trigger retries it', async () => {
    mocks.getInstallation.mockRejectedValue(Object.assign(new Error('boom'), { status: 500 }));

    await expect(runUnsuspended()).rejects.toThrow('boom');
    expect(mocks.upsert).not.toHaveBeenCalled();
  });
});

describe('system rows of installation changes', () => {
  const CLASSROOMS = [
    { id: 'class-a', git_org_id: 'org-1' },
    { id: 'class-b', git_org_id: 'org-1' },
  ];
  const rows = () =>
    mocks.auditCreate.mock.calls.map(
      ([arg]) =>
        (arg as { data: { classroom_id: string; resource_id: string; data: unknown } }).data
    );

  beforeEach(() => {
    mocks.findClassrooms.mockResolvedValue(CLASSROOMS);
  });

  it('an uninstall that cleared the id records one row in each classroom of the org', async () => {
    mocks.updateMany.mockResolvedValue({ count: 1 });

    expect(await runDeleted({ ...payload(), sender: { login: 'org-owner' } })).toEqual({
      success: true,
      cleared: 1,
    });

    // The org's classrooms, found by its Github account id, never another's.
    expect(mocks.findClassrooms).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { git_organization: { provider: 'GITHUB', provider_id: String(ACCOUNT_ID) } },
      })
    );
    expect(rows()).toEqual([
      expect.objectContaining({
        classroom_id: 'class-a',
        user_id: null,
        role: null,
        action: 'UPDATE',
        resource_type: 'GIT_ORGANIZATION',
        resource_id: 'org-1',
        data: {
          event: 'installation_deleted',
          installation_id: String(INSTALLATION_ID),
          sender: 'org-owner',
          actor: 'system',
          tool: 'webhook-app_uninstalled_handler',
        },
      }),
      expect.objectContaining({ classroom_id: 'class-b' }),
    ]);
  });

  it('a stale or redelivered uninstall that cleared nothing records nothing', async () => {
    mocks.updateMany.mockResolvedValue({ count: 0 });
    await runDeleted();
    await runSuspended();
    expect(mocks.findClassrooms).not.toHaveBeenCalled();
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('a suspension that cleared the id is recorded under its own task', async () => {
    mocks.updateMany.mockResolvedValue({ count: 1 });
    await runSuspended();
    expect(rows()[0]).toMatchObject({
      data: { event: 'installation_suspended', tool: 'webhook-app_suspended_handler' },
    });
    expect(rows()[0].data).not.toHaveProperty('sender');
  });

  it('an adoption that changed the id records it, then upserts as before', async () => {
    mocks.getInstallation.mockResolvedValue({ data: liveInstallation() });
    mocks.updateMany.mockResolvedValue({ count: 1 });

    await runUnsuspended();

    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: {
        provider: 'GITHUB',
        provider_id: String(ACCOUNT_ID),
        OR: [
          { github_installation_id: null },
          { github_installation_id: { not: String(INSTALLATION_ID) } },
        ],
      },
      data: { github_installation_id: String(INSTALLATION_ID) },
    });
    expect(mocks.upsert).toHaveBeenCalledTimes(1);
    expect(rows()).toHaveLength(2);
    expect(rows()[0]).toMatchObject({
      data: { event: 'installation_unsuspended', tool: 'webhook-app_unsuspended_handler' },
    });
  });

  it('a redelivered adoption (the id already held) records nothing and still upserts', async () => {
    mocks.getInstallation.mockResolvedValue({ data: liveInstallation() });
    mocks.updateMany.mockResolvedValue({ count: 0 });

    expect(await runCreated()).toEqual({ success: true });
    expect(mocks.upsert).toHaveBeenCalledTimes(1);
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it('a failed audit write leaves the webhook result as it was', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.auditCreate.mockRejectedValue(new Error('database down'));
    expect(await runDeleted()).toEqual({ success: true, cleared: 1 });

    mocks.findClassrooms.mockRejectedValue(new Error('database down'));
    expect(await runSuspended()).toEqual({ success: true, cleared: 1 });
  });
});
