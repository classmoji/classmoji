import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Who reads the page-view rows back. Home's latest activity leaves out the
 * list, Home, search and LTI registry reads (one per load: Home would list its
 * own loads), and keeps the opened person and classroom pages. The Ops activity log's
 * default tab ("Changes") leaves out every view row, and "Page views" shows
 * exactly those. The action names are written out here, not imported, so a
 * name dropped from the shared list fails this test.
 */

const mocks = vi.hoisted(() => ({ auditFindMany: vi.fn(), auditCount: vi.fn() }));

vi.mock('~/utils/db.server', () => ({
  requirePlatformAdmin: async () => ({ user: { id: 'admin-1' } }),
  prisma: new Proxy(
    {},
    {
      get: (_target, key) => {
        if (key === 'platformAuditLog') {
          return {
            findMany: (...a: unknown[]) => mocks.auditFindMany(...a),
            count: (...a: unknown[]) => mocks.auditCount(...a),
            groupBy: async () => [],
          };
        }
        return { findMany: async () => [], count: async () => 0 };
      },
    }
  ),
}));

const { loadLatestActivity } = await import('~/utils/metrics.server');
const { loadActivity } = await import('../_shell.ops.activity/route.server');

const LIST_AND_SEARCH = [
  'people.list.view',
  'classrooms.list.view',
  'home.view',
  'search.view',
  'lti.installs.view',
  'lti.course_links.view',
];
const EVERY_VIEW = ['user.view', 'classroom.view', ...LIST_AND_SEARCH];

beforeEach(() => {
  mocks.auditFindMany.mockReset().mockResolvedValue([]);
  mocks.auditCount.mockReset().mockResolvedValue(0);
});

const actions = (where: { action?: { in?: string[]; notIn?: string[] } }) => where.action ?? {};

describe("Home's latest activity", () => {
  it('leaves out the list, Home and search reads, and keeps the opened pages', async () => {
    await loadLatestActivity(10);
    expect(mocks.auditFindMany).toHaveBeenCalledTimes(1);
    const { notIn } = actions(mocks.auditFindMany.mock.calls[0][0].where);
    expect([...(notIn ?? [])].sort()).toEqual([...LIST_AND_SEARCH].sort());
  });
});

describe('the Ops activity log', () => {
  const load = (path: string) =>
    loadActivity({ request: new Request(`http://admin.test${path}`) } as never);

  it('"Changes", the default, leaves out every view row', async () => {
    const data = await load('/ops/activity');
    expect(data.kind).toBe('');
    const { notIn } = actions(mocks.auditFindMany.mock.calls[0][0].where);
    expect([...(notIn ?? [])].sort()).toEqual([...EVERY_VIEW].sort());
  });

  it('"Page views" shows exactly the view rows', async () => {
    await load('/ops/activity?kind=views');
    const { in: only } = actions(mocks.auditFindMany.mock.calls[0][0].where);
    expect([...(only ?? [])].sort()).toEqual([...EVERY_VIEW].sort());
  });

  it('an unknown tab, a name every object inherits included, is "Changes"', async () => {
    const data = await load('/ops/activity?kind=constructor');
    expect(data.kind).toBe('');
    expect(actions(mocks.auditFindMany.mock.calls[0][0].where).notIn).toBeDefined();
  });
});
