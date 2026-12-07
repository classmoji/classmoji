/**
 * The student start page saved on General settings is the dashboard or one
 * of THIS classroom's pages, against a REAL Postgres: the route's gate
 * answers classroom X (as it would for X's owner), and the save goes through
 * the real settings service, the one check the MCP tool shares.
 *
 *   - a page of classroom Y is refused with the route's error shape, and
 *     nothing is written (the setting and the audit log are unchanged);
 *   - so is a value that is neither the dashboard nor a page;
 *   - a page of X is stored, and so is the dashboard, each with its one
 *     settings row.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and torn down in afterAll
 * (deleting the git organization cascades classrooms and everything in them).
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const gate = vi.hoisted(() => ({ current: null as null | Record<string, unknown> }));

vi.mock('~/utils/helpers', () => ({
  assertClassroomAccess: async () => gate.current,
  assertClassroomMutationAllowed: () => {},
  addClassroomAuditLog: vi.fn(),
}));
vi.mock('@classmoji/auth/request-impersonator', () => ({
  requestImpersonator: async () => null,
}));
vi.mock('@classmoji/auth/refusal-audit', () => ({
  recordMutationRefusal: async () => {},
  recordRefusal: async () => {},
}));
vi.mock('~/components', () => ({ SettingSection: () => null }));
vi.mock('~/hooks', () => ({ useGlobalFetcher: () => ({ fetcher: null }) }));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('General settings: the start page is one of the class’s own', () => {
  const suite = randomUUID().slice(0, 8);
  let prisma: ReturnType<(typeof import('@classmoji/database'))['default']>;
  let route: typeof import('../route.tsx');
  let orgId: string;
  let owner: string;
  let X: string;
  let Y: string;
  let pageX: string;
  let pageY: string;

  const makeClassroom = async (label: string) => {
    const slug = `startpage-${label}-${suite}`;
    const { id } = await prisma.classroom.create({
      data: {
        slug,
        git_org_id: orgId,
        name: `Start page ${label} ${suite}`,
        content_namespace: slug,
        content_repo: `content-${slug}`,
      },
      select: { id: true },
    });
    await prisma.classroomMembership.create({
      data: { classroom_id: id, user_id: owner, role: 'OWNER', has_accepted_invite: true },
    });
    await prisma.classroomSettings.create({ data: { classroom_id: id } });
    return id;
  };
  const makePage = async (classroomId: string, title: string) =>
    (
      await prisma.page.create({
        data: {
          classroom_id: classroomId,
          title: `${title} ${suite}`,
          slug: `${title.toLowerCase()}-${suite}`,
          content_path: `pages/${title}-${suite}`,
          created_by: owner,
        },
        select: { id: true },
      })
    ).id;

  /** Save as X's owner: the gate answers X, whatever the body names. */
  const save = (value: unknown) =>
    route.action({
      params: { class: `startpage-x-${suite}` },
      request: new Request(
        `http://x/admin/startpage-x-${suite}/settings/general?/saveDefaultPage`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ default_student_page: value }),
        }
      ),
    } as never) as Promise<Record<string, unknown>>;

  const stored = async (classroomId: string) =>
    (
      await prisma.classroomSettings.findUniqueOrThrow({
        where: { classroom_id: classroomId },
        select: { default_student_page: true },
      })
    ).default_student_page;
  const auditRows = () =>
    prisma.auditLog.count({ where: { classroom_id: { in: [X, Y] }, resource_type: 'SETTINGS' } });

  beforeAll(async () => {
    prisma = (await import('@classmoji/database')).default();
    orgId = (
      await prisma.gitOrganization.create({
        data: {
          provider: 'GITHUB',
          provider_id: `startpage-${suite}`,
          login: `sp-${suite}`,
          github_installation_id: `inst-${suite}`,
        },
      })
    ).id;
    owner = (
      await prisma.user.create({
        data: { email: `startpage-${suite}@example.test`, name: 'Start page owner' },
        select: { id: true },
      })
    ).id;
    X = await makeClassroom('x');
    Y = await makeClassroom('y');
    pageX = await makePage(X, 'Welcome');
    pageY = await makePage(Y, 'Elsewhere');
    const classroomX = await prisma.classroom.findUniqueOrThrow({
      where: { id: X },
      include: { settings: true },
    });
    gate.current = {
      userId: owner,
      classroom: classroomX,
      membership: { role: 'OWNER' },
    };
    route = await import('../route.tsx');
  });

  afterAll(async () => {
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    if (owner) await prisma.user.delete({ where: { id: owner } }).catch(() => {});
  });

  it('refuses a page of another classroom, and writes nothing', async () => {
    const rowsBefore = await auditRows();
    const result = await save(`page:${pageY}`);
    expect(result).toEqual({
      error: "The start page must be the dashboard or one of this class's pages.",
    });
    expect(await stored(X)).toBe('dashboard');
    expect(await stored(Y)).toBe('dashboard');
    expect(await auditRows()).toBe(rowsBefore);
  });

  it('refuses a value that is neither the dashboard nor a page', async () => {
    for (const value of ['https://example.test', 'page:', 'page:not-a-page', 42, null]) {
      const result = await save(value);
      expect(result).toHaveProperty('error');
    }
    expect(await stored(X)).toBe('dashboard');
  });

  it('stores a page of this classroom, then the dashboard, each with its settings row', async () => {
    const rowsBefore = await auditRows();
    expect(await save(`page:${pageX}`)).toMatchObject({ success: 'Default page updated' });
    expect(await stored(X)).toBe(`page:${pageX}`);
    expect(await save('dashboard')).toMatchObject({ success: 'Default page updated' });
    expect(await stored(X)).toBe('dashboard');
    expect(await auditRows()).toBe(rowsBefore + 2);
  });
});
