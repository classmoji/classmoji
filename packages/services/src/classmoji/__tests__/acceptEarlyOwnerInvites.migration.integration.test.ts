/**
 * The `accept_early_owner_invites` migration against a REAL Postgres.
 *
 * Its UPDATE runs inside one transaction over fixtures made for this file, is
 * read back in the same transaction, and is rolled back by throwing at the
 * end: the statement reads every membership, so nothing it writes for other
 * rows in the database may survive.
 *
 *   - a pending OWNER row written before 2026-02-16 is accepted;
 *   - a pending OWNER row written at or after it is left pending;
 *   - TEACHER, ASSISTANT and STUDENT rows are left as they are, on either side;
 *   - an accepted row is left as it is;
 *   - `updated_at` is not moved;
 *   - running it twice changes nothing more.
 *
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

const getPrisma = (await import('@classmoji/database')).default;

const MIGRATION = fileURLToPath(
  new URL(
    '../../../../database/migrations/20261205120000_accept_early_owner_invites/migration.sql',
    import.meta.url
  )
);

/**
 * The statements between the file's own BEGIN and COMMIT. Run inside this
 * test's transaction, its COMMIT would commit that instead, and the rollback
 * below would undo nothing. The file holds no quoted semicolons or dollar
 * quotes, so cutting on `;` once comments are gone is enough.
 */
const migrationStatements = () => {
  const statements = readFileSync(MIGRATION, 'utf8')
    .split('\n')
    .map(line => line.replace(/--.*$/, ''))
    .join('\n')
    .split(';')
    .map(s => s.trim())
    .filter(Boolean);
  if (!/^BEGIN$/i.test(statements[0] ?? '') || !/^COMMIT$/i.test(statements.at(-1) ?? '')) {
    throw new Error('the migration no longer starts with BEGIN; and ends with COMMIT;');
  }
  return statements.slice(1, -1);
};

class Rollback extends Error {}

const ROLES = ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'] as const;
type Role = (typeof ROLES)[number];

/** Written before the release, exactly at it, and after it. */
const WHEN = {
  before: new Date('2026-02-15T23:59:59.999Z'),
  at: new Date('2026-02-16T00:00:00.000Z'),
  after: new Date('2026-03-01T12:00:00.000Z'),
} as const;
type When = keyof typeof WHEN;

/** One fixed `updated_at` for every fixture, to see that it does not move. */
const UPDATED_AT = new Date('2026-04-01T00:00:00.000Z');

describe('accept_early_owner_invites migration: the statements', () => {
  it('is the one UPDATE between BEGIN and COMMIT', () => {
    const statements = migrationStatements();
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(/^UPDATE "classroom_memberships"/);
  });
});

describe.skipIf(!RUN)('accept_early_owner_invites migration (integration)', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  let orgId: string;
  const userIds: string[] = [];
  /** Membership id → what it was made as. */
  const fixtures = new Map<
    string,
    { classroom: 'X' | 'Y'; role: Role; when: When; accepted: boolean }
  >();

  beforeAll(async () => {
    const org = await prisma.gitOrganization.create({
      data: { provider: 'GITHUB', provider_id: `aeo-${suite}`, login: `aeo-org-${suite}` },
    });
    orgId = org.id;
    const classroomIn = async (tag: 'X' | 'Y') =>
      (
        await prisma.classroom.create({
          data: {
            slug: `aeo-${tag.toLowerCase()}-${suite}`,
            git_org_id: orgId,
            name: `AEO ${tag} ${suite}`,
            content_namespace: `aeo-${tag.toLowerCase()}-${suite}`,
            content_repo: `content-aeo-${tag.toLowerCase()}-${suite}`,
          },
          select: { id: true },
        })
      ).id;
    const classrooms = { X: await classroomIn('X'), Y: await classroomIn('Y') };

    const makeUser = async (label: string) => {
      const user = await prisma.user.create({
        data: { email: `aeo-${suite}-${label}@example.test`, name: `AEO ${label}` },
        select: { id: true },
      });
      userIds.push(user.id);
      return user.id;
    };

    const add = async (
      classroom: 'X' | 'Y',
      userId: string,
      role: Role,
      when: When,
      accepted: boolean
    ) => {
      const row = await prisma.classroomMembership.create({
        data: {
          classroom_id: classrooms[classroom],
          user_id: userId,
          role,
          has_accepted_invite: accepted,
          created_at: WHEN[when],
          updated_at: UPDATED_AT,
        },
        select: { id: true },
      });
      fixtures.set(row.id, { classroom, role, when, accepted });
    };

    // Class X: user A holds every role pending, on each side of the date.
    for (const when of Object.keys(WHEN) as When[]) {
      const userA = await makeUser(`a-${when}`);
      for (const role of ROLES) await add('X', userA, role, when, false);
    }
    // Class Y: user B, an owner already accepted before the date, and a
    // pending owner after it.
    await add('Y', await makeUser('b-before'), 'OWNER', 'before', true);
    await add('Y', await makeUser('b-after'), 'OWNER', 'after', false);
  });

  afterAll(async () => {
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    if (userIds.length)
      await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {});
  });

  it('accepts only the pending owner rows written before the release', async () => {
    const statements = migrationStatements();
    const read = (tx: typeof prisma) =>
      tx.classroomMembership.findMany({
        where: { id: { in: [...fixtures.keys()] } },
        select: { id: true, has_accepted_invite: true, updated_at: true },
        orderBy: { id: 'asc' },
      });

    const before = await read(prisma);
    let checked = false;
    try {
      await prisma.$transaction(async tx => {
        for (const sql of statements) await tx.$executeRawUnsafe(sql);
        const after = await read(tx as typeof prisma);

        const changed = after
          .filter(row => row.has_accepted_invite !== fixtures.get(row.id)!.accepted)
          .map(row => fixtures.get(row.id));
        expect(changed).toEqual([
          { classroom: 'X', role: 'OWNER', when: 'before', accepted: false },
        ]);
        for (const row of after) expect(row.updated_at).toEqual(UPDATED_AT);

        // Again: nothing more changes.
        for (const sql of statements) await tx.$executeRawUnsafe(sql);
        expect(await read(tx as typeof prisma)).toEqual(after);
        checked = true;
        throw new Rollback();
      });
    } catch (error) {
      if (!(error instanceof Rollback)) throw error;
    }
    expect(checked).toBe(true);
    // Rolled back: the fixtures are as they were made.
    expect(await read(prisma)).toEqual(before);
  });
});
