/**
 * `classroom_create` and the job tools against a REAL Postgres, through the
 * real registry and the real services, with Github stubbed at the services'
 * git layer (the boundary the other MCP tests stub) and Trigger.dev's
 * `tasks.trigger` stubbed:
 *
 *   - a dry run writes nothing; the committing call then makes the classroom
 *     (its CLASSROOM / CREATE row marked as the MCP's, for the creator as
 *     OWNER) and its import job; the same call again is answered with that
 *     classroom (`already_created`) and makes nothing;
 *   - two committing calls at once make one classroom; another user's call of
 *     the same name makes their own;
 *   - an import source is a classroom where the caller is an accepted OWNER
 *     or TEACHER: a pending membership, a STUDENT or ASSISTANT role, and
 *     another user's classroom are all answered as not found;
 *   - `import_job_get` reads the job of the classroom it names, for its owner
 *     only; `import_job_retry` refuses a running job and resumes a failed one,
 *     its row written for the caller.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the organization cascades its classrooms and their rows; deleting
 * the users cascades theirs). Skipped unless DATABASE_URL names a LOCAL,
 * non-shared database.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';

const stub = vi.hoisted(() => ({ orgLogin: '', providerId: '', trigger: vi.fn() }));

vi.mock('@trigger.dev/sdk', async importOriginal => {
  const actual = await importOriginal<typeof import('@trigger.dev/sdk')>();
  return { ...actual, tasks: { ...actual.tasks, trigger: stub.trigger } };
});
vi.mock('../../../../../packages/services/src/git/index.ts', async importOriginal => {
  const notFound = () => Promise.reject(Object.assign(new Error('Not Found'), { status: 404 }));
  const octokit = {
    rest: {
      users: { getAuthenticated: async () => ({ data: { login: 'someone' } }) },
      repos: { get: notFound },
      apps: { listInstallationsForAuthenticatedUser: 'LIST' },
    },
    paginate: async () => [
      {
        id: 777,
        app_id: 1,
        app_slug: 'classmoji',
        suspended_at: null,
        account: {
          id: Number(stub.providerId),
          login: stub.orgLogin,
          type: 'Organization',
          avatar_url: '',
        },
      },
    ],
    // Every user the test signs in administers the organization.
    graphql: async (_query: string, vars: { login?: string }) => ({
      organization: {
        login: vars.login,
        databaseId: Number(stub.providerId),
        viewerCanAdminister: true,
      },
    }),
  };
  return {
    ...(await importOriginal<typeof import('../../../../../packages/services/src/git/index.ts')>()),
    GitHubProvider: { getUserOctokit: () => octokit },
    getGitProvider: () => ({ getAccessToken: async () => 'installation-token' }),
    ensureClassroomTeam: async () => undefined,
  };
});

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('classroom_create and the job tools (database)', () => {
  const suite = randomUUID().slice(0, 8);
  const userIds: string[] = [];
  let prisma: ReturnType<(typeof import('@classmoji/database'))['default']>;
  let orgId = '';
  let sourceId = '';
  const ids: Record<string, string> = {};

  async function call(userId: string, name: string, args: Record<string, unknown>) {
    const { buildMcpServer } = await import('../../mcp/registry.ts');
    const server = buildMcpServer({
      userId,
      clientId: 'db-test-client',
      tokenKind: 'jwt',
      scopes: new Set(['read', 'write']),
    } as never);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'create-db-test', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const result = (await client.callTool({ name, arguments: args })) as {
        isError?: boolean;
        content: Array<{ text: string }>;
      };
      return { isError: Boolean(result.isError), json: JSON.parse(result.content[0].text) };
    } finally {
      await client.close();
    }
  }

  const makeUser = async (label: string) => {
    const { id } = await prisma.user.create({
      data: { email: `create-${label}-${suite}@example.test`, name: `Create ${label}` },
      select: { id: true },
    });
    userIds.push(id);
    await prisma.account.create({
      data: {
        user_id: id,
        account_id: `gh-${label}-${suite}`,
        provider_id: 'github',
        username: `gh-${label}-${suite}`,
        access_token: `token-${label}`,
        access_token_expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000),
      },
    });
    ids[label] = id;
    return id;
  };

  const makeClassroom = async (slug: string) =>
    (
      await prisma.classroom.create({
        data: {
          slug,
          git_org_id: orgId,
          name: slug,
          content_namespace: slug,
          content_repo: `content-${slug}`,
        },
        select: { id: true },
      })
    ).id;

  const member = (classroomId: string, userId: string, role: string, accepted = true) =>
    prisma.classroomMembership.create({
      data: {
        classroom_id: classroomId,
        user_id: userId,
        role: role as never,
        has_accepted_invite: accepted,
      },
    });

  const createArgs = (name: string, extra: Record<string, unknown> = {}) => ({
    provider: 'github',
    github_organization: stub.orgLogin,
    name,
    dry_run: false,
    ...extra,
  });

  const written = async (userId: string) => ({
    classrooms: await prisma.classroom.count({ where: { created_by: userId } }),
    importJobs: await prisma.importJob.count({ where: { requested_by: userId } }),
    auditRows: await prisma.auditLog.count({ where: { user_id: userId } }),
    organizations: await prisma.gitOrganization.count({ where: { login: stub.orgLogin } }),
  });

  beforeAll(async () => {
    vi.stubEnv('TRIGGER_SECRET_KEY', 'tr_dev_db_test');
    vi.stubEnv('TRIGGER_ACCESS_TOKEN', '');
    vi.stubEnv('GITHUB_APP_ID', '');
    vi.stubEnv('GITHUB_APP_NAME', '');
    stub.trigger.mockResolvedValue({ id: 'run_1' });
    stub.orgLogin = `create-org-${suite}`;
    stub.providerId = String(900_000_000 + Math.floor(Math.random() * 90_000_000));
    prisma = (await import('@classmoji/database')).default();
    const { registerAllTools } = await import('../index.ts');
    registerAllTools();

    orgId = (
      await prisma.gitOrganization.create({
        data: {
          provider: 'GITHUB',
          provider_id: stub.providerId,
          login: stub.orgLogin,
          github_installation_id: '777',
        },
        select: { id: true },
      })
    ).id;
    const a = await makeUser('a');
    const b = await makeUser('b');
    await makeUser('c');
    // X: A owns it (an import source); Y: B owns it.
    sourceId = await makeClassroom(`create-x-${suite}`);
    await member(sourceId, a, 'OWNER');
    const y = await makeClassroom(`create-y-${suite}`);
    await member(y, b, 'OWNER');
    // Classrooms A may NOT import from: a pending owner invite, a student's
    // and an assistant's class.
    await member(await makeClassroom(`create-pending-${suite}`), a, 'OWNER', false);
    await member(await makeClassroom(`create-student-${suite}`), a, 'STUDENT');
    await member(await makeClassroom(`create-assistant-${suite}`), a, 'ASSISTANT');
  }, 60_000);

  beforeEach(async () => {
    const { resetRateLimits } = await import('../../mcp/rateLimit.ts');
    resetRateLimits();
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (!prisma) return;
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  it('a dry run writes nothing; the create then makes the classroom; a retry replays it', async () => {
    const a = ids.a;
    const source = `${stub.orgLogin}/create-x-${suite}`;
    const name = `Intro ${suite}`;
    const before = await written(a);

    const dry = await call(
      a,
      'classroom_create',
      createArgs(name, { dry_run: true, import: { source } })
    );
    expect(dry.isError).toBe(false);
    expect(dry.json).toMatchObject({
      dry_run: true,
      would_create: { organization: stub.orgLogin, name, status: 'ACTIVE' },
      checks: { organization_admin: true, app: 'installed', organization_row: 'exists' },
      import: { source: { classroom: source } },
    });
    expect(await written(a)).toEqual(before);

    const made = await call(a, 'classroom_create', createArgs(name, { import: { source } }));
    expect(made.isError).toBe(false);
    expect(made.json).toMatchObject({
      created: true,
      classroom: { name, slug: dry.json.would_create.slug.likely, status: 'ACTIVE' },
      import: { source, job: { status: 'PENDING' } },
    });
    expect(made.json.audit_incomplete).toBeUndefined();
    const classroomId = made.json.classroom.id;
    ids.made = classroomId;
    ids.madeRef = made.json.classroom.classroom;

    const owner = await prisma.classroomMembership.findFirst({
      where: { classroom_id: classroomId, user_id: a, role: 'OWNER', has_accepted_invite: true },
    });
    expect(owner).not.toBeNull();
    const createRow = await prisma.auditLog.findFirst({
      where: { classroom_id: classroomId, resource_type: 'CLASSROOM', action: 'CREATE' },
    });
    expect(createRow).toMatchObject({ user_id: a, role: 'OWNER' });
    expect(createRow?.data).toMatchObject({
      tool: 'classroom_create',
      via: 'mcp',
      client_id: 'db-test-client',
      import_source_classroom_id: sourceId,
    });
    expect(stub.trigger).toHaveBeenCalledTimes(1);

    // The client gave up and sends the same call again: nothing new is made.
    const again = await call(a, 'classroom_create', createArgs(name, { import: { source } }));
    expect(again.json).toMatchObject({
      created: false,
      already_created: true,
      classroom: { id: classroomId },
      import: { job: { status: 'PENDING' } },
    });
    expect(await prisma.classroom.count({ where: { created_by: a } })).toBe(before.classrooms + 1);
  });

  it('two committing calls at once make one classroom', async () => {
    const c = ids.c;
    const name = `Concurrent ${suite}`;
    const [first, second] = await Promise.all([
      call(c, 'classroom_create', createArgs(name)),
      call(c, 'classroom_create', createArgs(name)),
    ]);
    expect([first.json.created, second.json.created].sort()).toEqual([false, true]);
    expect(first.json.classroom.id).toBe(second.json.classroom.id);
    expect(await prisma.classroom.count({ where: { created_by: c, name } })).toBe(1);
  });

  it("another user's call of the same name makes their own classroom", async () => {
    const b = ids.b;
    const made = await call(b, 'classroom_create', createArgs(`Intro ${suite}`));
    expect(made.json.created).toBe(true);
    expect(made.json.classroom.id).not.toBe(ids.made);
  });

  it.each([
    ['another user’s classroom', 'create-y'],
    ['a pending owner invite', 'create-pending'],
    ['a student’s class', 'create-student'],
    ['an assistant’s class', 'create-assistant'],
  ])('answers %s as no import source', async (_label, slug) => {
    const before = await written(ids.a);
    const refused = await call(
      ids.a,
      'classroom_create',
      createArgs(`Refused ${suite}`, {
        dry_run: true,
        import: { source: `${stub.orgLogin}/${slug}-${suite}` },
      })
    );
    expect(refused.isError).toBe(true);
    expect(refused.json).toMatchObject({ error: 'not_found', code: 'IMPORT_SOURCE_NOT_FOUND' });
    expect(await written(ids.a)).toEqual(before);
  });

  it("lists only the caller's own import sources, and refuses another's by name", async () => {
    const mine = await call(ids.a, 'classroom_create_options', {});
    const listed = (mine.json.import_sources as Array<{ classroom: string }>).map(s => s.classroom);
    expect(listed).toContain(`${stub.orgLogin}/create-x-${suite}`);
    for (const slug of ['create-y', 'create-pending', 'create-student', 'create-assistant']) {
      expect(listed).not.toContain(`${stub.orgLogin}/${slug}-${suite}`);
    }
    const foreign = await call(ids.b, 'classroom_create_options', {
      source: `${stub.orgLogin}/create-x-${suite}`,
    });
    expect(foreign.json).toMatchObject({ error: 'not_found' });
  });

  it('the guard matches only the same user, organization and name, recently, as owner', async () => {
    const { recentSameNameClassroom } = await import('../classroomCreateGuard.ts');
    const otherOrg = (
      await prisma.gitOrganization.create({
        data: { provider: 'GITHUB', provider_id: `guard-${suite}`, login: `guard-org-${suite}` },
        select: { id: true },
      })
    ).id;
    try {
      const name = `Guarded ${suite}`;
      const made = async (slug: string, org: string, by: string, owner: 'accepted' | 'none') => {
        const { id } = await prisma.classroom.create({
          data: {
            slug: `${slug}-${suite}`,
            git_org_id: org,
            // Stored as the Github create stores it: as sent.
            name: `  ${name} `,
            content_namespace: `${slug}-${suite}`,
            content_repo: `content-${slug}-${suite}`,
            created_by: by,
          },
          select: { id: true },
        });
        if (owner === 'accepted') await member(id, by, 'OWNER');
        return id;
      };
      const mine = await made('guard-mine', orgId, ids.c, 'accepted');
      await made('guard-other-org', otherOrg, ids.b, 'accepted');
      await made('guard-not-owner', orgId, ids.b, 'none');

      const find = (userId: string, gitOrgId: string, at = Date.now()) =>
        recentSameNameClassroom({ userId, gitOrgId, name, now: at });
      expect((await find(ids.c, orgId))?.id).toBe(mine);
      // Another organization, another user, no longer an owner, too long ago.
      expect(await find(ids.c, otherOrg)).toBeNull();
      expect(await find(ids.a, orgId)).toBeNull();
      expect(await find(ids.b, orgId)).toBeNull();
      expect(await find(ids.c, orgId, Date.now() + 16 * 60 * 1000)).toBeNull();
    } finally {
      await prisma.gitOrganization.delete({ where: { id: otherOrg } });
    }
  });

  it("reads and retries the job of the owner's classroom, and nobody else's", async () => {
    const ref = ids.madeRef;
    const got = await call(ids.a, 'import_job_get', { classroom: ref });
    expect(got.json).toMatchObject({
      classroom: ref,
      job: { status: 'PENDING', retryable: false },
    });
    expect(JSON.stringify(got.json)).not.toContain('id_maps');

    // B is no member of A's classroom.
    const foreign = await call(ids.b, 'import_job_get', { classroom: ref });
    expect(foreign.isError).toBe(true);
    expect(foreign.json.job).toBeUndefined();

    // A running job is not retried.
    const busy = await call(ids.a, 'import_job_retry', { classroom: ref });
    expect(busy.json).toMatchObject({ error: 'invalid_params', code: 'IMPORT_NOT_RETRYABLE' });

    // A failed one is resumed, and the retry recorded for A.
    await prisma.importJob.update({
      where: { classroom_id: ids.made },
      data: { status: 'FAILED', error: 'boom' },
    });
    const retried = await call(ids.a, 'import_job_retry', { classroom: ref });
    expect(retried.isError).toBe(false);
    expect(retried.json).toMatchObject({ retried: true, job: { status: 'PENDING' } });
    const row = await prisma.auditLog.findFirst({
      where: {
        classroom_id: ids.made,
        resource_type: 'IMPORT_JOB',
        action: 'UPDATE',
        data: { path: ['tool'], equals: 'import_job_retry' },
      },
    });
    expect(row).toMatchObject({ user_id: ids.a, role: 'OWNER' });
    expect(row?.data).toMatchObject({
      tool: 'import_job_retry',
      via: 'mcp',
      client_id: 'db-test-client',
    });
  });
});
