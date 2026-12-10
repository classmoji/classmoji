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
 *     its row written for the caller;
 *   - "Archive X and continue" on the Free plan (its one-active-class rule
 *     switched on here, as the services' tests do): the dry run's status is
 *     the commit's, the swap's rows carry the MCP's marks, and the same call
 *     again is answered with the classroom made;
 *   - a non-empty source: the dry run's counts and warnings are what the
 *     commit copies and says;
 *   - a repository with a Github Project template, copied from another
 *     organization: the dry run, the commit and `import_job_get` each say so,
 *     naming it; copied within the organization, none does.
 *
 * Every case makes its own users and classrooms, so each runs alone.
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

// The Free plan's one-active-class rule, switched on (the shipped limit is
// none), so "Archive X and continue" has something to do.
vi.mock('../../../../../packages/services/src/classmoji/planLimits.ts', async importOriginal => ({
  ...(await importOriginal<
    typeof import('../../../../../packages/services/src/classmoji/planLimits.ts')
  >()),
  PLAN_ACTIVE_CLASSROOM_LIMITS: { FREE: 1, PRO: null },
}));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('classroom_create and the job tools (database)', () => {
  const suite = randomUUID().slice(0, 8);
  const userIds: string[] = [];
  let prisma: ReturnType<(typeof import('@classmoji/database'))['default']>;
  let orgId = '';
  /** A second Github organization, for sources outside the test one. */
  let otherOrgId = '';
  let serial = 0;
  const unique = (label: string) => `${label}-${suite}-${serial++}`;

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

  /** A signed-in user with a Github account and token. */
  const makeUser = async (label: string) => {
    const name = unique(label);
    const { id } = await prisma.user.create({
      data: { email: `create-${name}@example.test`, name: `Create ${label}` },
      select: { id: true },
    });
    userIds.push(id);
    await prisma.account.create({
      data: {
        user_id: id,
        account_id: `gh-${name}`,
        provider_id: 'github',
        username: `gh-${name}`,
        access_token: `token-${name}`,
        access_token_expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000),
      },
    });
    return id;
  };

  /** A classroom in the test organization; its slug. */
  const makeClassroom = async (label: string, extra: Record<string, unknown> = {}) => {
    const slug = `create-${unique(label)}`;
    const { id } = await prisma.classroom.create({
      data: {
        slug,
        git_org_id: orgId,
        name: slug,
        content_namespace: slug,
        content_repo: `content-${slug}`,
        ...extra,
      },
      select: { id: true },
    });
    return { id, slug, ref: `${stub.orgLogin}/${slug}` };
  };

  const member = (classroomId: string, userId: string, role: string, accepted = true) =>
    prisma.classroomMembership.create({
      data: {
        classroom_id: classroomId,
        user_id: userId,
        role: role as never,
        has_accepted_invite: accepted,
      },
    });

  /**
   * A classroom `userId` owns (an import source), with a settings row, as
   * every classroom made through the create has; `{ settings: false }` for one
   * without (a classroom can lack it).
   */
  const ownedSource = async (userId: string, label = 'source', { settings = true } = {}) => {
    const source = await makeClassroom(label);
    await member(source.id, userId, 'OWNER');
    if (settings) await prisma.classroomSettings.create({ data: { classroom_id: source.id } });
    return source;
  };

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
  }, 60_000);

  beforeEach(async () => {
    const { resetRateLimits } = await import('../../mcp/rateLimit.ts');
    resetRateLimits();
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (!prisma) return;
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    if (otherOrgId) {
      await prisma.gitOrganization.delete({ where: { id: otherOrgId } }).catch(() => {});
    }
    if (userIds.length) await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  it('a dry run writes nothing; the create then makes the classroom; a retry replays it', async () => {
    const a = await makeUser('a');
    const source = await ownedSource(a);
    const name = `Intro ${unique('n')}`;
    const before = await written(a);

    const dry = await call(
      a,
      'classroom_create',
      createArgs(name, { dry_run: true, import: { source: source.ref } })
    );
    expect(dry.isError).toBe(false);
    expect(dry.json).toMatchObject({
      dry_run: true,
      would_create: { organization: stub.orgLogin, name, status: 'ACTIVE' },
      checks: { organization_admin: true, app: 'installed', organization_row: 'exists' },
      import: { source: { classroom: source.ref } },
    });
    expect(await written(a)).toEqual(before);

    const made = await call(
      a,
      'classroom_create',
      createArgs(name, { import: { source: source.ref } })
    );
    expect(made.isError).toBe(false);
    expect(made.json).toMatchObject({
      created: true,
      classroom: { name, slug: dry.json.would_create.slug.likely, status: 'ACTIVE' },
      import: { source: source.ref, job: { status: 'PENDING' } },
    });
    expect(made.json.audit_incomplete).toBeUndefined();
    const classroomId = made.json.classroom.id;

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
      import_source_classroom_id: source.id,
    });

    // The client gave up and sends the same call again: nothing new is made.
    const again = await call(
      a,
      'classroom_create',
      createArgs(name, { import: { source: source.ref } })
    );
    expect(again.json).toMatchObject({
      created: false,
      already_created: true,
      classroom: { id: classroomId },
      import: { job: { status: 'PENDING' } },
    });
    expect(await prisma.classroom.count({ where: { created_by: a } })).toBe(before.classrooms + 1);
  });

  it('two committing calls at once make one classroom', async () => {
    const c = await makeUser('c');
    const name = `Concurrent ${unique('n')}`;
    const [first, second] = await Promise.all([
      call(c, 'classroom_create', createArgs(name)),
      call(c, 'classroom_create', createArgs(name)),
    ]);
    expect([first.json.created, second.json.created].sort()).toEqual([false, true]);
    expect(first.json.classroom.id).toBe(second.json.classroom.id);
    expect(await prisma.classroom.count({ where: { created_by: c, name } })).toBe(1);
  });

  it("another user's call of the same name makes their own classroom", async () => {
    const p = await makeUser('p');
    const q = await makeUser('q');
    const name = `Same ${unique('n')}`;
    const first = await call(p, 'classroom_create', createArgs(name));
    const second = await call(q, 'classroom_create', createArgs(name));
    expect(first.json.created).toBe(true);
    expect(second.json.created).toBe(true);
    expect(second.json.classroom.id).not.toBe(first.json.classroom.id);
  });

  it('answers a source the caller may not import from as not found', async () => {
    const a = await makeUser('a');
    const b = await makeUser('b');
    const others = await ownedSource(b, 'others');
    const pending = await makeClassroom('pending');
    await member(pending.id, a, 'OWNER', false);
    const student = await makeClassroom('student');
    await member(student.id, a, 'STUDENT');
    const assistant = await makeClassroom('assistant');
    await member(assistant.id, a, 'ASSISTANT');

    for (const source of [others, pending, student, assistant]) {
      const before = await written(a);
      const refused = await call(
        a,
        'classroom_create',
        createArgs(`Refused ${unique('n')}`, { dry_run: true, import: { source: source.ref } })
      );
      expect(refused.isError).toBe(true);
      expect(refused.json).toMatchObject({ error: 'not_found', code: 'IMPORT_SOURCE_NOT_FOUND' });
      expect(await written(a)).toEqual(before);
    }
  });

  it("lists only the caller's own import sources, and refuses another's by name", async () => {
    const a = await makeUser('a');
    const b = await makeUser('b');
    const mine = await ownedSource(a, 'mine');
    const theirs = await ownedSource(b, 'theirs');
    const pending = await makeClassroom('pending');
    await member(pending.id, a, 'OWNER', false);
    const student = await makeClassroom('student');
    await member(student.id, a, 'STUDENT');

    const options = await call(a, 'classroom_create_options', {});
    const listed = (options.json.import_sources as Array<{ classroom: string }>).map(
      s => s.classroom
    );
    expect(listed).toContain(mine.ref);
    for (const other of [theirs, pending, student]) expect(listed).not.toContain(other.ref);

    const foreign = await call(b, 'classroom_create_options', { source: mine.ref });
    expect(foreign.json).toMatchObject({ error: 'not_found' });
  });

  it("a classroom's created_at comes from this process's clock, the one the guard compares", async () => {
    // `classroomMadeSince` compares `created_at` with a time read in this
    // process: that holds because the Prisma client fills the default here.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2001-01-01T00:00:00Z'));
    try {
      const slug = `create-${unique('clock')}`;
      const { created_at } = await prisma.classroom.create({
        data: {
          slug,
          git_org_id: orgId,
          name: slug,
          content_namespace: slug,
          content_repo: `content-${slug}`,
        },
        select: { created_at: true },
      });
      expect(created_at.toISOString()).toBe('2001-01-01T00:00:00.000Z');
    } finally {
      vi.useRealTimers();
    }
  });

  it('the guard matches only the same user, organization and name, recently, as owner', async () => {
    const { recentSameNameClassroom } = await import('../classroomCreateGuard.ts');
    const c = await makeUser('c');
    const b = await makeUser('b');
    const otherOrg = (
      await prisma.gitOrganization.create({
        data: {
          provider: 'GITHUB',
          provider_id: `guard-${unique('o')}`,
          login: unique('guard-org'),
        },
        select: { id: true },
      })
    ).id;
    try {
      const name = `Guarded ${unique('n')}`;
      const made = async (label: string, org: string, by: string, owner: boolean) => {
        const slug = `create-${unique(label)}`;
        const { id } = await prisma.classroom.create({
          data: {
            slug,
            git_org_id: org,
            // Stored as the Github create stores it: as sent.
            name: `  ${name} `,
            content_namespace: slug,
            content_repo: `content-${slug}`,
            created_by: by,
          },
          select: { id: true },
        });
        if (owner) await member(id, by, 'OWNER');
        return id;
      };
      const mine = await made('guard-mine', orgId, c, true);
      await made('guard-other-org', otherOrg, b, true);
      await made('guard-not-owner', orgId, b, false);

      const find = (userId: string, gitOrgId: string, at = Date.now()) =>
        recentSameNameClassroom({ userId, gitOrgId, name, now: at });
      expect((await find(c, orgId))?.id).toBe(mine);
      // Another organization, another user, no longer an owner, too long ago.
      expect(await find(c, otherOrg)).toBeNull();
      expect(await find(b, otherOrg)).not.toBeNull();
      expect(await find(b, orgId)).toBeNull();
      expect(await find(c, orgId, Date.now() + 16 * 60 * 1000)).toBeNull();
    } finally {
      await prisma.gitOrganization.delete({ where: { id: otherOrg } });
    }
  });

  it("reads and retries the job of the owner's classroom, and nobody else's", async () => {
    const a = await makeUser('a');
    const b = await makeUser('b');
    const source = await ownedSource(a);
    const made = await call(
      a,
      'classroom_create',
      createArgs(`Jobs ${unique('n')}`, { import: { source: source.ref } })
    );
    const ref = made.json.classroom.classroom;
    const classroomId = made.json.classroom.id;

    const got = await call(a, 'import_job_get', { classroom: ref });
    expect(got.json).toMatchObject({
      classroom: ref,
      job: { status: 'PENDING', retryable: false },
    });
    expect(JSON.stringify(got.json)).not.toContain('id_maps');

    // B is no member of A's classroom.
    const foreign = await call(b, 'import_job_get', { classroom: ref });
    expect(foreign.isError).toBe(true);
    expect(foreign.json.job).toBeUndefined();

    // A running job is not retried.
    const busy = await call(a, 'import_job_retry', { classroom: ref });
    expect(busy.json).toMatchObject({ error: 'invalid_params', code: 'IMPORT_NOT_RETRYABLE' });

    // A failed one is resumed, and the retry recorded for A.
    await prisma.importJob.update({
      where: { classroom_id: classroomId },
      data: { status: 'FAILED', error: 'boom' },
    });
    const retried = await call(a, 'import_job_retry', { classroom: ref });
    expect(retried.isError).toBe(false);
    expect(retried.json).toMatchObject({ retried: true, job: { status: 'PENDING' } });
    const row = await prisma.auditLog.findFirst({
      where: {
        classroom_id: classroomId,
        resource_type: 'IMPORT_JOB',
        action: 'UPDATE',
        data: { path: ['tool'], equals: 'import_job_retry' },
      },
    });
    expect(row).toMatchObject({ user_id: a, role: 'OWNER' });
    expect(row?.data).toMatchObject({ via: 'mcp', client_id: 'db-test-client' });
  });

  it('archive and continue: the dry run says what the commit makes, and a retry replays it', async () => {
    const d = await makeUser('d');
    // D's one active class on the Free plan, holding the slot.
    const old = await makeClassroom('old', { status: 'ACTIVE', plan_owner_id: d, created_by: d });
    await member(old.id, d, 'OWNER');
    const name = `Swap ${unique('n')}`;
    const args = createArgs(name, { archive_classroom: old.ref });

    // Without naming a class to archive, the plan's limit refuses.
    const limited = await call(d, 'classroom_create', createArgs(name, { dry_run: true }));
    expect(limited.json).toMatchObject({
      code: 'ACTIVE_CLASS_LIMIT',
      active_classrooms: [{ classroom: old.ref }],
    });

    const dry = await call(d, 'classroom_create', { ...args, dry_run: true });
    expect(dry.json.would_create).toMatchObject({ status: 'ACTIVE', archive_classroom: old.ref });

    const made = await call(d, 'classroom_create', args);
    expect(made.json).toMatchObject({ created: true, activation_warning: null });
    expect(made.json.classroom.status).toBe(dry.json.would_create.status);
    expect(made.json.audit_incomplete).toBeUndefined();
    expect(await prisma.classroom.findUnique({ where: { id: old.id } })).toMatchObject({
      status: 'LOCKED',
      is_archived: true,
    });
    // The swap's rows, in each classroom, carry the MCP's marks.
    for (const classroomId of [old.id, made.json.classroom.id]) {
      const swapRow = await prisma.auditLog.findFirst({
        where: {
          classroom_id: classroomId,
          resource_type: 'CLASSROOM',
          action: 'UPDATE',
          user_id: d,
        },
      });
      expect(swapRow?.data).toMatchObject({
        tool: 'classroom_create',
        via: 'mcp',
        client_id: 'db-test-client',
      });
    }

    // The same call again: the class it archived is no longer an active one,
    // and the answer is the classroom made, not a refusal.
    const again = await call(d, 'classroom_create', args);
    expect(again.json).toMatchObject({
      created: false,
      already_created: true,
      classroom: { id: made.json.classroom.id },
    });
  });

  it("a non-empty source: the dry run's counts and warnings are what the commit copies", async () => {
    const e = await makeUser('e');
    const source = await ownedSource(e, 'full');
    const moduleId = (
      await prisma.module.create({
        data: { classroom_id: source.id, title: 'Week 1', slug: unique('week') },
        select: { id: true },
      })
    ).id;
    const repositoryId = (
      await prisma.repository.create({
        data: {
          classroom_id: source.id,
          title: unique('hw'),
          slug: unique('hw'),
          template: 'org/t',
          type: 'INDIVIDUAL',
        },
        select: { id: true },
      })
    ).id;
    await prisma.assignment.create({
      data: { module_id: moduleId, repository_id: repositoryId, type: 'REPO', title: 'HW 1' },
    });
    await prisma.quiz.create({
      data: {
        classroom_id: source.id,
        repository_id: repositoryId,
        name: 'Quiz 1',
        rubric_prompt: 'Grade it.',
        status: 'PUBLISHED',
      },
    });
    await prisma.form.create({
      data: { classroom_id: source.id, title: 'Form 1', slug: unique('form'), created_by: e },
    });
    const start = new Date(Date.UTC(2027, 0, 5, 15));
    await prisma.calendarEvent.create({
      data: {
        classroom_id: source.id,
        title: 'Event 1',
        start_time: start,
        end_time: new Date(start.getTime() + 3_600_000),
        created_by: e,
      },
    });

    const request = {
      source: source.ref,
      repositories: [{ id: repositoryId, include_quizzes: true }],
      settings: { calendar: true },
      content: {
        pages: false,
        slides: false,
        modules: false,
        duplicate_templates: false,
        lexicon: false,
      },
    };
    const name = `Full ${unique('n')}`;
    const dry = await call(
      e,
      'classroom_create',
      createArgs(name, { dry_run: true, import: request })
    );
    expect(dry.isError).toBe(false);
    const counts = dry.json.import.counts;
    expect(counts).toMatchObject({
      repositories: 1,
      repository_assignments: 1,
      quizzes: 1,
      forms: 1,
      calendar_events: 1,
      modules: 1,
    });

    const made = await call(e, 'classroom_create', createArgs(name, { import: request }));
    expect(made.json.created).toBe(true);
    const target = made.json.classroom.id;
    const inTarget = { classroom_id: target };
    expect({
      repositories: await prisma.repository.count({ where: inTarget }),
      repository_assignments: await prisma.assignment.count({
        where: { type: 'REPO', repository: { classroom_id: target } },
      }),
      quizzes: await prisma.quiz.count({ where: inTarget }),
      forms: await prisma.form.count({ where: inTarget }),
      calendar_events: await prisma.calendarEvent.count({ where: inTarget }),
      modules: await prisma.module.count({ where: inTarget }),
    }).toEqual({
      repositories: counts.repositories,
      repository_assignments: counts.repository_assignments,
      quizzes: counts.quizzes,
      forms: counts.forms,
      calendar_events: counts.calendar_events,
      modules: counts.modules,
    });
    // A Free plan creator: the note the commit's warnings carry, the dry run said.
    expect(dry.json.import.warnings[0]).toMatch(/Free plan/);
    expect(made.json.import.warnings).toEqual(dry.json.import.warnings);
  });

  it('a source with no settings row: grade scales and events are copied, as the dry run said', async () => {
    const f = await makeUser('f');
    const source = await ownedSource(f, 'bare', { settings: false });
    for (const [emoji, grade] of [
      ['🎉', 95],
      ['👍', 80],
    ] as const) {
      await prisma.emojiMapping.create({ data: { classroom_id: source.id, emoji, grade } });
    }
    await prisma.letterGradeMapping.create({
      data: { classroom_id: source.id, letter_grade: 'A', min_grade: 90 },
    });
    const start = new Date(Date.UTC(2027, 1, 2, 15));
    await prisma.calendarEvent.create({
      data: {
        classroom_id: source.id,
        title: 'Office hours',
        start_time: start,
        end_time: new Date(start.getTime() + 3_600_000),
        created_by: f,
      },
    });

    // Settings groups asked for (the default) beside the scales and calendar.
    const request = {
      source: source.ref,
      settings: { calendar: true },
      content: {
        pages: false,
        slides: false,
        modules: false,
        forms: false,
        duplicate_templates: false,
        lexicon: false,
      },
    };
    const name = `Bare ${unique('n')}`;
    const dry = await call(
      f,
      'classroom_create',
      createArgs(name, { dry_run: true, import: request })
    );
    expect(dry.isError).toBe(false);
    expect(dry.json.import.counts).toMatchObject({ grade_mappings: 3, calendar_events: 1 });
    expect(dry.json.import.warnings).toContain(
      'The source classroom has no settings saved, so no settings were copied.'
    );

    const made = await call(f, 'classroom_create', createArgs(name, { import: request }));
    expect(made.json.created).toBe(true);
    const target = made.json.classroom.id;
    const inTarget = { classroom_id: target };
    const mappings =
      (await prisma.emojiMapping.count({ where: inTarget })) +
      (await prisma.letterGradeMapping.count({ where: inTarget }));
    expect({
      grade_mappings: mappings,
      calendar_events: await prisma.calendarEvent.count({ where: inTarget }),
    }).toEqual({
      grade_mappings: dry.json.import.counts.grade_mappings,
      calendar_events: dry.json.import.counts.calendar_events,
    });
    expect(made.json.import.warnings).toEqual(dry.json.import.warnings);
    expect(made.json.import.warnings).not.toContain('settings copy failed');
  });
  it('a Github Project template copied from another organization: every surface names the team repository', async () => {
    // Two creators: the Free plan's one-active-class rule is on in this file.
    const g = await makeUser('g');
    const h = await makeUser('h');
    const otherLogin = `other-org-${suite}`;
    otherOrgId ||= (
      await prisma.gitOrganization.create({
        data: {
          provider: 'GITHUB',
          provider_id: `other-${suite}`,
          login: otherLogin,
          github_installation_id: '778',
        },
        select: { id: true },
      })
    ).id;
    /**
     * A source `ownerId` owns in `organizationId`, with a team repository and
     * an individual one, both set up with a template (only teams get boards).
     */
    const sourceWithTemplate = async (ownerId: string, organizationId: string, login: string) => {
      const slug = `create-${unique('tpl')}`;
      const { id } = await prisma.classroom.create({
        data: {
          slug,
          git_org_id: organizationId,
          name: slug,
          content_namespace: slug,
          content_repo: `content-${slug}`,
        },
        select: { id: true },
      });
      await member(id, ownerId, 'OWNER');
      await prisma.classroomSettings.create({ data: { classroom_id: id } });
      const title = unique('Team Project');
      const repositoryId = (
        await prisma.repository.create({
          data: {
            classroom_id: id,
            title,
            slug: unique('team'),
            template: 'org/t',
            type: 'GROUP',
            project_template_id: 'PVT_source_board',
            project_template_title: 'Source board',
          },
          select: { id: true },
        })
      ).id;
      const soloId = (
        await prisma.repository.create({
          data: {
            classroom_id: id,
            title: unique('Solo'),
            slug: unique('solo'),
            template: 'org/t',
            type: 'INDIVIDUAL',
            project_template_id: 'PVT_source_board',
            project_template_title: 'Source board',
          },
          select: { id: true },
        })
      ).id;
      return { ref: `${login}/${slug}`, repositoryId, soloId, title };
    };
    const { isProjectTemplateNote, projectTemplateNote, titleToIdentifier } =
      await import('@classmoji/utils');
    const templateNotes = (warnings: unknown[]) => warnings.filter(isProjectTemplateNote);

    // From another organization: the pages switch on, so the import has a job.
    const foreign = await sourceWithTemplate(g, otherOrgId, otherLogin);
    const request = {
      source: foreign.ref,
      repositories: [{ id: foreign.repositoryId }, { id: foreign.soloId }],
      content: {
        pages: true,
        slides: false,
        modules: false,
        duplicate_templates: false,
        lexicon: false,
      },
    };
    // One note, naming the team repository only.
    const note = projectTemplateNote([titleToIdentifier(foreign.title)]);
    const name = `Template ${unique('n')}`;
    const dry = await call(
      g,
      'classroom_create',
      createArgs(name, { dry_run: true, import: request })
    );
    expect(dry.isError).toBe(false);
    expect(templateNotes(dry.json.import.warnings)).toEqual([note]);

    const made = await call(g, 'classroom_create', createArgs(name, { import: request }));
    expect(made.json.created).toBe(true);
    expect(made.json.import.warnings).toEqual(dry.json.import.warnings);
    // Said outright, not counted as a skipped item.
    expect(made.json.message).toContain(note);
    expect(made.json.message).not.toMatch(/skipped/);
    // The copy keeps the template, as decided: only the note is new.
    expect(
      await prisma.repository.findFirst({
        where: { classroom_id: made.json.classroom.id, type: 'GROUP' },
        select: { project_template_id: true, project_template_title: true },
      })
    ).toEqual({
      project_template_id: 'PVT_source_board',
      project_template_title: 'Source board',
    });
    const got = await call(g, 'import_job_get', {
      classroom: made.json.classroom.classroom,
    });
    expect(templateNotes(got.json.job.warnings)).toEqual([note]);

    // Within the test organization: no note anywhere.
    const local = await sourceWithTemplate(h, orgId, stub.orgLogin);
    const localRequest = {
      ...request,
      source: local.ref,
      repositories: [{ id: local.repositoryId }, { id: local.soloId }],
    };
    const localName = `Template ${unique('n')}`;
    const localDry = await call(
      h,
      'classroom_create',
      createArgs(localName, { dry_run: true, import: localRequest })
    );
    expect(localDry.isError).toBe(false);
    expect(JSON.stringify(localDry.json.import.warnings)).not.toContain('Github Project template');
    const localMade = await call(
      h,
      'classroom_create',
      createArgs(localName, { import: localRequest })
    );
    expect(localMade.json.created).toBe(true);
    expect(JSON.stringify(localMade.json.import.warnings)).not.toContain('Github Project template');
  });

  it("repositories 'all' leaves their quizzes behind: the dry run, the commit and the job say how many", async () => {
    const q = await makeUser('q');
    const source = await ownedSource(q, 'quizzes');
    const moduleId = (
      await prisma.module.create({
        data: { classroom_id: source.id, title: unique('Week'), slug: unique('week') },
        select: { id: true },
      })
    ).id;
    // On each of two repositories a quiz placed in the module and one in
    // none; on no repository, one in no module. Five in all.
    for (const label of ['r1', 'r2', null] as const) {
      const repositoryId = label
        ? (
            await prisma.repository.create({
              data: {
                classroom_id: source.id,
                title: unique(label),
                slug: unique(label),
                template: 'org/t',
                type: 'INDIVIDUAL',
              },
              select: { id: true },
            })
          ).id
        : null;
      for (const placed of label ? [true, false] : [false]) {
        const quiz = await prisma.quiz.create({
          data: {
            classroom_id: source.id,
            repository_id: repositoryId,
            name: unique('Quiz'),
            rubric_prompt: 'Grade it.',
            status: 'PUBLISHED',
          },
          select: { id: true, name: true },
        });
        if (placed) {
          await prisma.assignment.create({
            data: { module_id: moduleId, type: 'QUIZ', quiz_id: quiz.id, title: quiz.name },
          });
        }
      }
    }

    const request = {
      source: source.ref,
      repositories: 'all',
      content: {
        pages: false,
        slides: false,
        duplicate_templates: false,
        modules: true,
        lexicon: false,
      },
    };
    const note =
      "Quizzes not copied: 4 of the source's 5: 4 on repositories picked without their " +
      'quizzes (include their quizzes).';
    const name = `Quizzes ${unique('n')}`;
    const dry = await call(
      q,
      'classroom_create',
      createArgs(name, { dry_run: true, import: request })
    );
    expect(dry.isError).toBe(false);
    // Only the quiz on no repository comes.
    expect(dry.json.import.counts.quizzes).toBe(1);
    expect(dry.json.import.warnings).toContain(note);

    const made = await call(q, 'classroom_create', createArgs(name, { import: request }));
    expect(made.json.created).toBe(true);
    expect(made.json.import.warnings).toEqual(dry.json.import.warnings);
    // Said outright, not counted as a skipped item.
    expect(made.json.message).toContain(note);
    expect(made.json.message).not.toMatch(/skipped/);
    const got = await call(q, 'import_job_get', { classroom: made.json.classroom.classroom });
    expect(got.json.job.warnings).toContain(note);

    // Each repository with its quizzes: all five come, and nothing is said.
    // (Another creator, a teacher of the source: one active class each here.)
    const r = await makeUser('r');
    await member(source.id, r, 'TEACHER');
    const ids = await prisma.repository.findMany({
      where: { classroom_id: source.id },
      select: { id: true },
    });
    const withQuizzes = await call(
      r,
      'classroom_create',
      createArgs(`Quizzes ${unique('n')}`, {
        dry_run: true,
        import: {
          ...request,
          repositories: ids.map(row => ({ id: row.id, include_quizzes: true })),
        },
      })
    );
    expect(withQuizzes.isError).toBe(false);
    expect(withQuizzes.json.import.counts.quizzes).toBe(5);
    expect(JSON.stringify(withQuizzes.json.import.warnings)).not.toContain('Quizzes not copied');
  });

  it('template copies: the dry run names a template no copy can read, and says once what only the copy finds', async () => {
    const t = await makeUser('t');
    const source = await ownedSource(t, 'templates');
    const repository = (template: string) =>
      prisma.repository
        .create({
          data: {
            classroom_id: source.id,
            title: unique('hw'),
            slug: unique('hw'),
            template,
            type: 'INDIVIDUAL',
          },
          select: { id: true },
        })
        .then(row => row.id);
    // One from an organization neither class is in; one of the source's own.
    const elsewhere = await repository('elsewhere-org/starter');
    const own = await repository(`${stub.orgLogin}/starter`);
    const { TEMPLATE_COPY_PLAN_NOTE } = await import('@classmoji/utils/import-templates');
    const dryRun = (ids: string[], templates: boolean) =>
      call(
        t,
        'classroom_create',
        createArgs(`Templates ${unique('n')}`, {
          dry_run: true,
          import: {
            source: source.ref,
            repositories: ids.map(id => ({ id })),
            content: {
              pages: false,
              slides: false,
              modules: false,
              duplicate_templates: templates,
              lexicon: false,
            },
          },
        })
      );
    const unreadable = `template elsewhere-org/starter: not readable from ${stub.orgLogin} — keeping the original link`;

    const both = await dryRun([elsewhere, own], true);
    expect(both.isError).toBe(false);
    // The plan's own line first, then the template no installation reads.
    expect(both.json.import.warnings).toEqual([TEMPLATE_COPY_PLAN_NOTE, unreadable]);
    // Only the unreadable one: nothing is read through an installation, so no such line.
    expect((await dryRun([elsewhere], true)).json.import.warnings).toEqual([unreadable]);
    // Without the template copies, nothing about templates.
    expect((await dryRun([elsewhere, own], false)).json.import.warnings).toEqual([]);
  });
});
