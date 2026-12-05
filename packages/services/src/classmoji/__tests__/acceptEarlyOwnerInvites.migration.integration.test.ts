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
 *   - a classroom with no plan owner in which it accepts an owner gets the
 *     oldest owner accepted afterwards as its plan owner; a classroom with a
 *     plan owner, or in which it accepts no owner, keeps what it has;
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

/** Written well before the release, just before it, exactly at it, and after it. */
const WHEN = {
  jan05: new Date('2026-01-05T09:00:00.000Z'),
  jan10: new Date('2026-01-10T09:00:00.000Z'),
  before: new Date('2026-02-15T23:59:59.999Z'),
  at: new Date('2026-02-16T00:00:00.000Z'),
  after: new Date('2026-03-01T12:00:00.000Z'),
} as const;
type When = keyof typeof WHEN;

/**
 * X: every role pending on each side of the date, no plan owner.
 * Y: an owner accepted before the date and one pending after it, no plan owner.
 * V: two pending owners from before the date, no plan owner.
 * P: a pending owner from before the date, and a plan owner already.
 * L: only a pending owner from after the date, no plan owner.
 */
const CLASSROOMS = ['X', 'Y', 'V', 'P', 'L'] as const;
type Tag = (typeof CLASSROOMS)[number];

/** One fixed `updated_at` for every fixture, to see that it does not move. */
const UPDATED_AT = new Date('2026-04-01T00:00:00.000Z');

describe('accept_early_owner_invites migration: the statements', () => {
  it('sets plan owners, then accepts, between BEGIN and COMMIT', () => {
    const statements = migrationStatements();
    expect(statements).toHaveLength(2);
    expect(statements[0]).toMatch(/^UPDATE "classrooms"/);
    expect(statements[1]).toMatch(/^UPDATE "classroom_memberships"/);
  });
});

describe.skipIf(!RUN)('accept_early_owner_invites migration (integration)', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  let orgId: string;
  const userIds: string[] = [];
  /** Membership id → what it was made as. */
  const fixtures = new Map<string, { classroom: Tag; role: Role; when: When; accepted: boolean }>();
  const classrooms = {} as Record<Tag, string>;
  /** Users by label, to name the plan owners expected. */
  const users: Record<string, string> = {};

  beforeAll(async () => {
    const org = await prisma.gitOrganization.create({
      data: { provider: 'GITHUB', provider_id: `aeo-${suite}`, login: `aeo-org-${suite}` },
    });
    orgId = org.id;
    const classroomIn = async (tag: Tag) =>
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
    for (const tag of CLASSROOMS) classrooms[tag] = await classroomIn(tag);

    const makeUser = async (label: string) => {
      const user = await prisma.user.create({
        data: { email: `aeo-${suite}-${label}@example.test`, name: `AEO ${label}` },
        select: { id: true },
      });
      userIds.push(user.id);
      users[label] = user.id;
      return user.id;
    };

    const add = async (
      classroom: Tag,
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
    for (const when of ['before', 'at', 'after'] as const) {
      const userA = await makeUser(`a-${when}`);
      for (const role of ROLES) await add('X', userA, role, when, false);
    }
    // Class Y: user B, an owner already accepted before the date, and a
    // pending owner after it.
    await add('Y', await makeUser('b-before'), 'OWNER', 'before', true);
    await add('Y', await makeUser('b-after'), 'OWNER', 'after', false);
    // Class V: the newer owner is written first, so the order is the dates'.
    await add('V', await makeUser('v-newer'), 'OWNER', 'jan10', false);
    await add('V', await makeUser('v-older'), 'OWNER', 'jan05', false);
    // Class P: a plan owner already, and an older pending owner.
    await add('P', await makeUser('p-plan'), 'OWNER', 'after', true);
    await add('P', await makeUser('p-early'), 'OWNER', 'jan05', false);
    await prisma.classroom.update({
      where: { id: classrooms.P },
      data: { plan_owner_id: users['p-plan'] },
    });
    // Class L: only a pending owner from after the date.
    await add('L', await makeUser('l-after'), 'OWNER', 'after', false);
  });

  afterAll(async () => {
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    if (userIds.length)
      await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {});
  });

  it('accepts only the pending owner rows written before the release, and fills vacant plan owners', async () => {
    const statements = migrationStatements();
    const read = (tx: typeof prisma) =>
      tx.classroomMembership.findMany({
        where: { id: { in: [...fixtures.keys()] } },
        select: { id: true, has_accepted_invite: true, updated_at: true },
        orderBy: { id: 'asc' },
      });
    const planOwners = async (tx: typeof prisma) => {
      const rows = await tx.classroom.findMany({
        where: { id: { in: Object.values(classrooms) } },
        select: { id: true, plan_owner_id: true },
      });
      return Object.fromEntries(
        CLASSROOMS.map(tag => [tag, rows.find(r => r.id === classrooms[tag])?.plan_owner_id])
      );
    };

    const before = await read(prisma);
    const plansBefore = await planOwners(prisma);
    expect(plansBefore).toEqual({ X: null, Y: null, V: null, P: users['p-plan'], L: null });
    let checked = false;
    try {
      await prisma.$transaction(async tx => {
        for (const sql of statements) await tx.$executeRawUnsafe(sql);
        const after = await read(tx as typeof prisma);

        const changed = after
          .filter(row => row.has_accepted_invite !== fixtures.get(row.id)!.accepted)
          .map(row => fixtures.get(row.id));
        expect(changed).toHaveLength(4);
        expect(changed).toEqual(
          expect.arrayContaining([
            { classroom: 'X', role: 'OWNER', when: 'before', accepted: false },
            { classroom: 'V', role: 'OWNER', when: 'jan10', accepted: false },
            { classroom: 'V', role: 'OWNER', when: 'jan05', accepted: false },
            { classroom: 'P', role: 'OWNER', when: 'jan05', accepted: false },
          ])
        );
        for (const row of after) expect(row.updated_at).toEqual(UPDATED_AT);

        const plans = await planOwners(tx as typeof prisma);
        expect(plans).toEqual({
          // Its one owner accepted here.
          X: users['a-before'],
          // No owner accepted here: left for the code's fallback, as before.
          Y: null,
          // The older of the two.
          V: users['v-older'],
          // Had one already.
          P: users['p-plan'],
          // Nothing accepted here.
          L: null,
        });

        // Again: nothing more changes.
        for (const sql of statements) await tx.$executeRawUnsafe(sql);
        expect(await read(tx as typeof prisma)).toEqual(after);
        expect(await planOwners(tx as typeof prisma)).toEqual(plans);
        checked = true;
        throw new Rollback();
      });
    } catch (error) {
      if (!(error instanceof Rollback)) throw error;
    }
    expect(checked).toBe(true);
    // Rolled back: the fixtures are as they were made.
    expect(await read(prisma)).toEqual(before);
    expect(await planOwners(prisma)).toEqual(plansBefore);
  });
});
