import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

/**
 * Ops → LTI against a REAL Postgres: each change and its platform audit row
 * are saved together or not at all. While the row cannot be written (here its
 * actor id names no user, so its foreign key fails; the admin making the
 * change is real), the platform, install, course link or tool key stays as it
 * was, and the admin gets an error; once it can, both are saved. Skipped
 * unless DATABASE_URL names a LOCAL, non-shared database.
 */

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

const gate = vi.hoisted(() => ({ adminId: '', breakRow: false, noSuchUser: '' }));
vi.mock('@classmoji/auth/server', () => ({
  requirePlatformAdmin: async () => ({ user: { id: gate.adminId } }),
}));
// A platform is saved once its keys URL answers a key set: the test's does.
vi.mock('@classmoji/services/lti-fetch', async importOriginal => {
  const actual = await importOriginal<typeof import('@classmoji/services/lti-fetch')>();
  return {
    ...actual,
    ltiFetchJson: async () => ({ keys: [{ kty: 'RSA', n: 'n', e: 'AQAB', kid: 'k1' }] }),
  };
});
// The platform row as the route builds it, made unwritable on demand.
vi.mock('~/utils/audit.server', async importOriginal => {
  const actual = await importOriginal<typeof import('~/utils/audit.server')>();
  return {
    ...actual,
    platformAuditRow: (entry: Parameters<typeof actual.platformAuditRow>[0]) => {
      const row = actual.platformAuditRow(entry);
      return gate.breakRow ? { ...row, actor_id: gate.noSuchUser } : row;
    },
  };
});

describe.skipIf(!RUN)('Ops → LTI: change and platform row together (integration)', async () => {
  const { prisma } = await import('~/utils/db.server');
  const lti = await import('@classmoji/services/lti');
  const platforms = await import('../../_shell.ops.lti._index/route.server');
  const installs = await import('../../_shell.ops.lti.installs/route.server');
  const links = await import('../../_shell.ops.lti.links/route.server');
  const keys = await import('../../_shell.ops.lti.keys/route.server');
  const suite = `ltiadm${randomUUID().slice(0, 8)}`;
  gate.noSuchUser = randomUUID();
  const ids = { admin: '', org: '', classroom: '', platform: '', install: '', link: '' };

  const post = (fn: (args: never) => Promise<unknown>, fields: Record<string, string>) => {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    const request = new Request('http://admin.test/ops/lti', { method: 'POST', body: form });
    return fn({ request, url: new URL(request.url), params: {}, context: {} } as never) as Promise<
      Record<string, unknown>
    >;
  };
  const platformFields = {
    name: `Test LMS ${suite}`,
    issuer: `https://${suite}.lms.example.com`,
    auth_url: `https://${suite}.lms.example.com/auth`,
    keys_url: `https://${suite}.lms.example.com/jwks`,
    token_url: `https://${suite}.lms.example.com/token`,
    api_origin: `https://${suite}.lms.example.com`,
    kind: 'canvas',
  };
  const rowsFor = (targetId: string) =>
    prisma.platformAuditLog.findMany({ where: { target_id: targetId } });

  beforeAll(async () => {
    // The refused writes log their failure; the assertions read the answers.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    ids.admin = (
      await prisma.user.create({
        data: { name: `LTI admin ${suite}`, email: `${suite}@example.test` },
      })
    ).id;
    gate.adminId = ids.admin;
    ids.org = (
      await prisma.gitOrganization.create({
        data: { provider: 'GITHUB', provider_id: suite, login: `org-${suite}` },
      })
    ).id;
    ids.classroom = (
      await prisma.classroom.create({
        data: {
          slug: `c-${suite}`,
          git_org_id: ids.org,
          name: `c-${suite}`,
          content_namespace: `c-${suite}`,
          content_repo: `content-${suite}`,
        },
      })
    ).id;
  });

  afterAll(async () => {
    await prisma.ltiCourseLink.deleteMany({ where: { classroom_id: ids.classroom } });
    await prisma.ltiInstall.deleteMany({ where: { platform_id: ids.platform } });
    await prisma.ltiPlatform.deleteMany({ where: { issuer: platformFields.issuer } });
    await prisma.classroom.deleteMany({ where: { id: ids.classroom } });
    await prisma.gitOrganization.deleteMany({ where: { id: ids.org } });
    await prisma.platformAuditLog.deleteMany({ where: { actor_id: ids.admin } });
    await prisma.user.deleteMany({ where: { id: ids.admin } });
  });

  it('add a platform: nothing without its row; both with it', async () => {
    gate.breakRow = true;
    const refused = await post(platforms.ltiPlatformsAction, {
      intent: 'create',
      ...platformFields,
    });
    expect(refused.error).toBeTruthy();
    expect(await prisma.ltiPlatform.count({ where: { issuer: platformFields.issuer } })).toBe(0);

    gate.breakRow = false;
    await expect(
      post(platforms.ltiPlatformsAction, { intent: 'create', ...platformFields })
    ).resolves.toEqual({ ok: true, intent: 'create' });
    const platform = await prisma.ltiPlatform.findUniqueOrThrow({
      where: { issuer: platformFields.issuer },
    });
    ids.platform = platform.id;
    const rows = await rowsFor(platform.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actor_id: ids.admin,
      action: 'lti.platform.create',
      data: { kind: 'canvas', multi_tenant: false },
    });
  });

  it('edit and turn off a platform: unchanged without the row', async () => {
    gate.breakRow = true;
    const edited = { ...platformFields, auth_url: `https://${suite}.lms.example.com/auth2` };
    expect(
      (
        await post(platforms.ltiPlatformsAction, {
          intent: 'update',
          platformId: ids.platform,
          updatedAt: String(
            (
              await prisma.ltiPlatform.findUniqueOrThrow({ where: { id: ids.platform } })
            ).updated_at.getTime()
          ),
          ...edited,
        })
      ).error
    ).toBe('Could not save that. Try again.');
    expect(
      (
        await post(platforms.ltiPlatformsAction, {
          intent: 'disable',
          platformId: ids.platform,
          disabled: 'true',
        })
      ).error
    ).toBeTruthy();
    const after = await prisma.ltiPlatform.findUniqueOrThrow({ where: { id: ids.platform } });
    expect(after.auth_url).toBe(platformFields.auth_url);
    expect(after.disabled_at).toBeNull();
    expect(await rowsFor(ids.platform)).toHaveLength(1);
  });

  it('an install: turned off and delete unchanged without the row', async () => {
    ids.install = (
      await prisma.ltiInstall.create({
        data: {
          platform_id: ids.platform,
          client_id: `client-${suite}`,
          deployment_id: 'dep-1',
          registered_by: ids.admin,
          proven_at: new Date(),
        },
      })
    ).id;
    gate.breakRow = true;
    const installChanges: Record<string, string>[] = [
      { intent: 'disable', disabled: 'true' },
      { intent: 'delete' },
    ];
    for (const fields of installChanges) {
      const answer = await post(installs.ltiInstallsAction, { installId: ids.install, ...fields });
      expect(answer.error).toBeTruthy();
    }
    const after = await prisma.ltiInstall.findUniqueOrThrow({ where: { id: ids.install } });
    expect(after.disabled_at).toBeNull();

    gate.breakRow = false;
    await expect(
      post(installs.ltiInstallsAction, {
        installId: ids.install,
        intent: 'disable',
        disabled: 'true',
      })
    ).resolves.toEqual({ ok: true, intent: 'disable' });
    const rows = await rowsFor(ids.install);
    expect(rows).toHaveLength(1);
    expect(rows[0].data).toEqual({ platform_id: ids.platform, disabled: true });
    await expect(
      post(installs.ltiInstallsAction, {
        installId: ids.install,
        intent: 'disable',
        disabled: 'false',
      })
    ).resolves.toEqual({ ok: true, intent: 'disable' });
  });

  it('a course link: reject and turn off unchanged without the row', async () => {
    ids.link = (
      await prisma.ltiCourseLink.create({
        data: {
          install_id: ids.install,
          platform_id: ids.platform,
          course_key: `course-${suite}`,
          classroom_id: ids.classroom,
          learner_accounts: 'lms_only',
          bound_by: ids.admin,
        },
      })
    ).id;
    gate.breakRow = true;
    const linkChanges: Record<string, string>[] = [
      { intent: 'disable', disabled: 'true' },
      { intent: 'reject' },
    ];
    for (const fields of linkChanges) {
      const answer = await post(links.ltiCourseLinksAction, { linkId: ids.link, ...fields });
      expect(answer.error).toBeTruthy();
    }
    const after = await prisma.ltiCourseLink.findUnique({ where: { id: ids.link } });
    expect(after).not.toBeNull();
    expect(after?.disabled_at).toBeNull();
    expect(await rowsFor(ids.link)).toHaveLength(0);

    gate.breakRow = false;
    await expect(
      post(links.ltiCourseLinksAction, { linkId: ids.link, intent: 'reject' })
    ).resolves.toEqual({ ok: true, intent: 'reject' });
    expect(await prisma.ltiCourseLink.findUnique({ where: { id: ids.link } })).toBeNull();
    const rows = await rowsFor(ids.link);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: 'lti.course_link.reject',
      classroom_id: ids.classroom,
    });
  });

  it('an install approval: unchanged without the row', async () => {
    gate.breakRow = true;
    const approve = { intent: 'approve', installId: ids.install };
    expect((await post(installs.ltiInstallsAction, approve)).error).toBeTruthy();
    expect(
      (await prisma.ltiInstall.findUniqueOrThrow({ where: { id: ids.install } })).approved_at
    ).toBeNull();
    gate.breakRow = false;
    await expect(post(installs.ltiInstallsAction, approve)).resolves.toEqual({
      ok: true,
      intent: 'approve',
    });
    expect((await rowsFor(ids.install)).map(r => r.action)).toContain('lti.install.approve');
  });

  it("a course-link approval: the class's mode and the course's other links unchanged without the row", async () => {
    const pending = (tag: string) =>
      prisma.ltiCourseLink.create({
        data: {
          install_id: ids.install,
          platform_id: ids.platform,
          course_key: `approve-${suite}`,
          classroom_id: ids.classroom,
          learner_accounts: 'lms_only',
          bound_by: ids.admin,
          bind_launch: { name: tag },
        },
      });
    const link = await pending('first');
    // The page loaded before the second class asked.
    const early = lti.courseRequestsSeen([link]);
    const sibling = await pending('second');
    const approve = {
      intent: 'approve',
      linkId: link.id,
      seen: lti.courseRequestsSeen([link, sibling]),
    };

    gate.breakRow = true;
    expect((await post(links.ltiCourseLinksAction, approve)).error).toBeTruthy();
    const classroom = await prisma.classroom.findUniqueOrThrow({ where: { id: ids.classroom } });
    expect(classroom.lti_learner_accounts).toBeNull();
    const unapproved = await prisma.ltiCourseLink.findUniqueOrThrow({ where: { id: link.id } });
    expect(unapproved.approved_at).toBeNull();
    expect(await prisma.ltiCourseLink.findUnique({ where: { id: sibling.id } })).not.toBeNull();

    gate.breakRow = false;
    await expect(post(links.ltiCourseLinksAction, { ...approve, seen: early })).resolves.toEqual({
      error: expect.stringContaining('changed after this page loaded'),
    });
    expect(await prisma.ltiCourseLink.findUnique({ where: { id: sibling.id } })).not.toBeNull();
    expect(await rowsFor(link.id)).toHaveLength(0);
    await expect(post(links.ltiCourseLinksAction, approve)).resolves.toEqual({
      ok: true,
      intent: 'approve',
    });
    expect(await prisma.ltiCourseLink.findUnique({ where: { id: sibling.id } })).toBeNull();
    const rows = await rowsFor(link.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: 'lti.course_link.approve',
      classroom_id: ids.classroom,
      data: { mode: 'lms_only', removed_pending: 1, removed_links: [sibling.id] },
    });
  });

  it('a tool key: none made without the row', async () => {
    gate.breakRow = true;
    const before = await prisma.ltiToolKey.count();
    const answer = await post(keys.ltiToolKeysAction, { intent: 'create' });
    expect(answer.error).toBe('Could not make a key. Try again.');
    expect(await prisma.ltiToolKey.count()).toBe(before);
  });
});
