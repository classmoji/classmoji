import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

/**
 * The ⌘K search records its reads against a REAL Postgres: at most one
 * `search.view` platform row per admin and UTC minute (its id derived from
 * the two, inserted with ON CONFLICT DO UPDATE), `data: { queries }` counting
 * the searches of that minute (never the text or what it found); none for a
 * query too short to search or a HEAD request. Skipped unless DATABASE_URL
 * names a LOCAL, non-shared database.
 */

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

const gate = vi.hoisted(() => ({ adminId: '' }));
vi.mock('@classmoji/auth/server', () => ({
  requirePlatformAdmin: async () => ({ user: { id: gate.adminId } }),
}));

describe.skipIf(!RUN)('⌘K search platform rows (integration)', async () => {
  const { prisma } = await import('~/utils/db.server');
  const { auditSearch } = await import('~/utils/audit.server');
  const { loader } = await import('../route');
  const suite = randomUUID().slice(0, 8);
  const admins: string[] = [];

  beforeAll(async () => {
    for (const label of ['a', 'b']) {
      const user = await prisma.user.create({
        data: { email: `searchaudit-${label}-${suite}@example.test`, name: `Searcher ${suite}` },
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
      where: { actor_id: actorId, action: 'search.view' },
      orderBy: { created_at: 'asc' },
      select: { action: true, target_type: true, target_id: true, data: true, created_at: true },
    });
  const req = (q: string, method = 'GET') =>
    new Request(`http://admin.test/api/search?q=${encodeURIComponent(q)}`, { method });

  it('one row per admin and minute, however many searches; the next minute another', async () => {
    const [a, b] = admins;
    const minute = new Date('2026-11-29T10:01:05.000Z');
    await auditSearch(req('ad'), a, minute);
    await auditSearch(req('ada'), a, new Date('2026-11-29T10:01:59.000Z'));
    await auditSearch(req('ada l'), a, minute);
    expect(await rowsOf(a)).toEqual([
      {
        action: 'search.view',
        target_type: 'search',
        target_id: null,
        data: { queries: 3 },
        created_at: minute,
      },
    ]);

    await auditSearch(req('ada'), a, new Date('2026-11-29T10:02:00.000Z'));
    expect(await rowsOf(a)).toHaveLength(2);

    // Another admin in the same minute: a row of their own.
    await auditSearch(req('ada'), b, minute);
    expect((await rowsOf(b)).map(r => r.data)).toEqual([{ queries: 1 }]);
    expect((await rowsOf(a)).map(r => r.data)).toEqual([{ queries: 3 }, { queries: 1 }]);
  });

  it('the loader writes it, without the text; none for a short query or HEAD', async () => {
    gate.adminId = admins[1];
    const before = (await rowsOf(admins[1])).length;

    await loader({ request: req('x') } as never);
    await loader({ request: req('secret-person@school.edu', 'HEAD') } as never);
    expect(await rowsOf(admins[1])).toHaveLength(before);

    const res = await loader({ request: req('secret-person@school.edu') } as never);
    expect(res.status).toBe(200);
    const rows = await rowsOf(admins[1]);
    expect(rows).toHaveLength(before + 1);
    expect(JSON.stringify(rows)).not.toContain('secret-person');
  });
});
