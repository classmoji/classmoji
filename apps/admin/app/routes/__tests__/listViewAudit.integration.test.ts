import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

/**
 * A list view loaded while a search is typed, against a REAL Postgres: the
 * loads of one UTC minute with the same view (every filter but the search)
 * share one platform row, inserted with ON CONFLICT DO UPDATE, whose `data`
 * is the last load's (rows, total, query_length) with `loads` counting them.
 * Another page, another minute or another admin is a row of its own; a load
 * without a search is one row each. Skipped unless DATABASE_URL names a
 * LOCAL, non-shared database.
 */

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

const gate = vi.hoisted(() => ({ adminId: '' }));
vi.mock('@classmoji/auth/server', () => ({
  requirePlatformAdmin: async () => ({ user: { id: gate.adminId } }),
}));

describe.skipIf(!RUN)('list view platform rows while searching (integration)', async () => {
  const { prisma } = await import('~/utils/db.server');
  const { auditListView } = await import('~/utils/audit.server');
  const { loadPeople } = await import('../_shell.people/route.server');
  const suite = randomUUID().slice(0, 8);
  const admins: string[] = [];

  beforeAll(async () => {
    for (const label of ['a', 'b']) {
      const user = await prisma.user.create({
        data: { email: `listaudit-${label}-${suite}@example.test`, name: `Lister ${suite}` },
        select: { id: true },
      });
      admins.push(user.id);
    }
  });
  afterAll(async () => {
    await prisma.platformAuditLog.deleteMany({ where: { actor_id: { in: admins } } });
    await prisma.user.deleteMany({ where: { id: { in: admins } } });
  });

  const rowsOf = (actorId: string) =>
    prisma.platformAuditLog.findMany({
      where: { actor_id: actorId, action: 'people.list.view' },
      orderBy: { created_at: 'asc' },
      select: { action: true, target_type: true, target_id: true, data: true, created_at: true },
    });
  const req = (method = 'GET') => new Request('http://admin.test/people', { method });
  const filtersOn = (page: number) =>
    [
      ['page', page],
      ['role', null],
      ['sort', 'seen'],
      ['dir', 'desc'],
    ] as const;
  /** One load of the people list, as the loader records it. */
  const typed = (actorId: string, q: string, at: Date, page = 1, total = 10) =>
    auditListView(
      req(),
      {
        actorId,
        action: 'people.list.view',
        targetType: 'users',
        filters: filtersOn(page),
        results: { rows: Math.min(total, 50), total },
        queryLength: q.length,
      },
      at
    );

  it('typing in one minute: one row, the last load, with the loads counted', async () => {
    const [a] = admins;
    const first = new Date('2026-11-29T10:01:05.000Z');
    // Each keystroke finds fewer people: the row's results are the last load's.
    await typed(a, 'al', first, 1, 40);
    await typed(a, 'ali', new Date('2026-11-29T10:01:20.000Z'), 1, 12);
    await typed(a, 'alice', new Date('2026-11-29T10:01:59.000Z'), 1, 3);

    expect(await rowsOf(a)).toEqual([
      {
        action: 'people.list.view',
        target_type: 'users',
        target_id: null,
        data: {
          rows: 3,
          total: 3,
          page: 1,
          role: null,
          sort: 'seen',
          dir: 'desc',
          query_length: 'alice'.length,
          loads: 3,
        },
        created_at: first,
      },
    ]);
  });

  it('another page, another minute or another admin is a row of its own', async () => {
    const [a, b] = admins;
    const minute = new Date('2026-11-29T10:01:30.000Z');

    await typed(a, 'alice', minute, 2);
    expect(await rowsOf(a)).toHaveLength(2);

    await typed(a, 'alice', new Date('2026-11-29T10:02:00.000Z'));
    expect(await rowsOf(a)).toHaveLength(3);

    await typed(b, 'alice', minute);
    const own = await rowsOf(b);
    expect(own).toHaveLength(1);
    expect(own[0].data).toMatchObject({ loads: 1 });
    expect(await rowsOf(a)).toHaveLength(3);
  });

  it('without a search, one row per load', async () => {
    const [, b] = admins;
    const minute = new Date('2026-11-29T11:00:00.000Z');
    const before = (await rowsOf(b)).length;
    await typed(b, '', minute);
    await typed(b, '', minute);
    const rows = await rowsOf(b);
    expect(rows).toHaveLength(before + 2);
    expect(rows.at(-1)?.data).toEqual({
      rows: 10,
      total: 10,
      page: 1,
      role: null,
      sort: 'seen',
      dir: 'desc',
      query_length: 0,
    });
  });

  it('the loader writes it, without the text; none for HEAD', async () => {
    gate.adminId = admins[1];
    const before = (await rowsOf(admins[1])).length;
    const secret = `secret-person-${suite}@school.edu`;
    const url = `http://admin.test/people?q=${encodeURIComponent(secret)}`;

    await loadPeople({ request: new Request(url, { method: 'HEAD' }) } as never);
    expect(await rowsOf(admins[1])).toHaveLength(before);

    await loadPeople({ request: new Request(url) } as never);
    const rows = await rowsOf(admins[1]);
    expect(rows).toHaveLength(before + 1);
    const written = rows.filter(
      r => (r.data as { query_length?: number }).query_length === secret.length
    );
    expect(written.map(r => r.data)).toEqual([expect.objectContaining({ loads: 1, page: 1 })]);
    expect(JSON.stringify(rows)).not.toContain('secret-person');
  });
});
