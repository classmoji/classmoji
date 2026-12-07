/**
 * Creating a git-less classroom (`classroomCreate.createNative`) against a REAL
 * Postgres:
 *
 *   - it makes the classroom, its settings, the creator's accepted OWNER
 *     membership and an organization row of its own, of provider NATIVE, with
 *     no installation and no connection, and records CLASSROOM / CREATE;
 *   - no git provider is ever asked for (`getGitProvider` throws if it is);
 *   - two creators naming their class the same get two classrooms, two
 *     organization rows, and the second a suffixed slug;
 *   - a blank name and a name with no slug characters are refused, writing
 *     nothing;
 *   - a repository cannot be made in it (`repository.create`).
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll.
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

vi.mock('@trigger.dev/sdk', () => ({ tasks: { trigger: vi.fn() } }));
vi.mock('../../git/index.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../../git/index.ts')>()),
  getGitProvider: () => {
    throw new Error('a git-less create must not ask for a git provider');
  },
  ensureClassroomTeam: async () => {
    throw new Error('a git-less create must not make git teams');
  },
}));
vi.mock('../page.service.ts', () => ({
  ensureContentRepo: async () => {
    throw new Error('a git-less create must not make a content repository');
  },
}));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('creating a git-less classroom, against the database', () => {
  const suite = randomUUID().slice(0, 8);
  const userIds: string[] = [];
  let prisma: ReturnType<(typeof import('@classmoji/database'))['default']>;
  let classroomCreate: typeof import('../classroomCreate.service.ts');
  let repositoryService: typeof import('../repository.service.ts');

  const TOOLS = { import: 'test:classroom.import', archiveAndContinue: 'test:classroom.swap' };
  const actorFor = (userId: string) => ({
    userId,
    role: 'OWNER' as const,
    tool: 'test:classroom.create',
  });

  const makeUser = async (label: string) => {
    const { id } = await prisma.user.create({
      data: { email: `native-${label}-${suite}@example.test` },
      select: { id: true },
    });
    userIds.push(id);
    return id;
  };

  const create = (userId: string, name: unknown) =>
    classroomCreate.createNative({
      userId,
      name,
      timezone: 'America/New_York',
      actor: actorFor(userId),
      tools: TOOLS,
    });

  beforeAll(async () => {
    vi.stubEnv('TRIGGER_SECRET_KEY', 'tr_dev_integration');
    prisma = (await import('@classmoji/database')).default();
    classroomCreate = await import('../classroomCreate.service.ts');
    repositoryService = await import('../repository.service.ts');
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (!userIds.length) return;
    const classrooms = await prisma.classroom.findMany({
      where: { created_by: { in: userIds } },
      select: { git_org_id: true },
    });
    await prisma.auditLog.deleteMany({ where: { user_id: { in: userIds } } });
    // Deleting each classroom's own organization cascades the classroom.
    await prisma.gitOrganization.deleteMany({
      where: { id: { in: classrooms.map(c => c.git_org_id) }, provider: 'NATIVE' },
    });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  it('makes the classroom with its own NATIVE organization and records the create', async () => {
    const userId = await makeUser('a');
    const outcome = await create(userId, `Biology ${suite}`);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    const classroom = await prisma.classroom.findUniqueOrThrow({
      where: { id: outcome.classroom.id },
      include: { git_organization: true, settings: true, memberships: true },
    });
    expect(classroom.slug).toBe(`biology-${suite}`);
    expect(classroom.git_organization).toMatchObject({
      provider: 'NATIVE',
      provider_id: `native:${classroom.id}`,
      login: classroom.slug,
      github_installation_id: null,
      gitlab_connection_id: null,
      access_token: null,
    });
    expect(classroom.settings?.timezone).toBe('America/New_York');
    expect(classroom.memberships).toEqual([
      expect.objectContaining({ user_id: userId, role: 'OWNER', has_accepted_invite: true }),
    ]);
    expect(classroom.created_by).toBe(userId);
    expect(classroom.plan_owner_id).toBe(userId);

    const row = await prisma.auditLog.findFirst({
      where: { classroom_id: classroom.id, action: 'CREATE', resource_type: 'CLASSROOM' },
    });
    expect(row?.data).toMatchObject({
      tool: 'test:classroom.create',
      provider: 'NATIVE',
      git_organization_id: classroom.git_org_id,
    });
  });

  it('gives a second creator of the same name their own organization and a suffixed slug', async () => {
    const userId = await makeUser('b');
    const outcome = await create(userId, `Biology ${suite}`);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.classroom.slug).toBe(`biology-${suite}-2`);

    const orgs = await prisma.classroom.findMany({
      where: { slug: { startsWith: `biology-${suite}` } },
      select: { git_org_id: true },
    });
    expect(new Set(orgs.map(o => o.git_org_id)).size).toBe(2);
  });

  it('refuses a blank name and a name with no slug characters, writing nothing', async () => {
    const userId = await makeUser('c');
    expect(await create(userId, '   ')).toMatchObject({ ok: false, reason: 'name_required' });
    expect(await create(userId, '!!!')).toMatchObject({ ok: false, reason: 'empty_slug' });
    expect(await prisma.classroom.count({ where: { created_by: userId } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { user_id: userId } })).toBe(0);
  });

  it('refuses a repository in a git-less classroom', async () => {
    const userId = await makeUser('d');
    const outcome = await create(userId, `Chemistry ${suite}`);
    if (!outcome.ok) throw new Error(outcome.message);
    await expect(
      repositoryService.create(
        {
          classroom_id: outcome.classroom.id,
          title: 'Lab 1',
          template: 'lab-1',
          type: 'INDIVIDUAL',
        },
        null
      )
    ).rejects.toMatchObject({ code: 'native_classroom' });
    expect(await prisma.repository.count({ where: { classroom_id: outcome.classroom.id } })).toBe(
      0
    );
  });
});
