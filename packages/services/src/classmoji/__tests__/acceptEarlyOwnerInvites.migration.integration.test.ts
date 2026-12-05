/**
 * The `accept_early_owner_invites` migration against a REAL Postgres.
 *
 * Its statements run inside one transaction over fixtures made for this file,
 * are read back in the same transaction, and are rolled back by throwing at
 * the end: they read every membership and classroom, so nothing they write
 * for other rows in the database may survive.
 *
 *   - a pending OWNER row written before 2026-02-16 is accepted;
 *   - a pending OWNER row written at or after it is left pending;
 *   - TEACHER, ASSISTANT and STUDENT rows are left as they are, on either side;
 *   - an accepted row is left as it is;
 *   - `updated_at` is not moved;
 *   - a classroom with no plan owner in which it accepts an owner gets the
 *     oldest owner accepted afterwards (membership `created_at`, then `id`)
 *     as its plan owner, whether that owner was accepted before or by it; a
 *     classroom with a plan owner, or in which it accepts no owner, keeps
 *     what it has;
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

type Role = 'OWNER' | 'TEACHER' | 'ASSISTANT' | 'STUDENT';
const ROLES: Role[] = ['OWNER', 'TEACHER', 'ASSISTANT', 'STUDENT'];

/** Well before the release, just before it, exactly at it, and after it. */
const WHEN = {
  dec20: new Date('2025-12-20T09:00:00.000Z'),
  jan05: new Date('2026-01-05T09:00:00.000Z'),
  jan10: new Date('2026-01-10T09:00:00.000Z'),
  before: new Date('2026-02-15T23:59:59.999Z'),
  at: new Date('2026-02-16T00:00:00.000Z'),
  after: new Date('2026-03-01T12:00:00.000Z'),
} as const;
type When = keyof typeof WHEN;

/** One fixed `updated_at` for every fixture, to see that it does not move. */
const UPDATED_AT = new Date('2026-04-01T00:00:00.000Z');

/**
 * One membership. `user` names a person (unique across the file); `id`, when
 * given, is the membership id's last part (to order two rows by id).
 */
interface Row {
  user: string;
  role: Role;
  when: When;
  accepted: boolean;
  id?: string;
}

/**
 * Each classroom: its memberships in insertion order, the plan owner it starts
 * with, and what the migration must leave: the plan owner (a `user`, or null)
 * and the rows it accepts (`user:ROLE`).
 */
const CLASSROOMS: Record<
  string,
  { rows: Row[]; planOwner?: string; plan: string | null; accepts: string[] }
> = {
  // Every role pending on each side of the date (and at it).
  X: {
    rows: (['before', 'at', 'after'] as const).flatMap(when =>
      ROLES.map(role => ({ user: `x-${when}`, role, when, accepted: false }))
    ),
    plan: 'x-before',
    accepts: ['x-before:OWNER'],
  },
  // An early owner accepted already, a pending one after the date: nothing
  // accepted here, so the plan owner is not set here.
  Y: {
    rows: [
      { user: 'y-acc', role: 'OWNER', when: 'before', accepted: true },
      { user: 'y-after', role: 'OWNER', when: 'after', accepted: false },
    ],
    plan: null,
    accepts: [],
  },
  // Two early pending owners, the newer one written first: the older wins.
  V: {
    rows: [
      { user: 'v-newer', role: 'OWNER', when: 'jan10', accepted: false },
      { user: 'v-older', role: 'OWNER', when: 'jan05', accepted: false },
    ],
    plan: 'v-older',
    accepts: ['v-newer:OWNER', 'v-older:OWNER'],
  },
  // A plan owner already: kept.
  P: {
    rows: [
      { user: 'p-plan', role: 'OWNER', when: 'after', accepted: true },
      { user: 'p-early', role: 'OWNER', when: 'jan05', accepted: false },
    ],
    planOwner: 'p-plan',
    plan: 'p-plan',
    accepts: ['p-early:OWNER'],
  },
  // Only a pending owner after the date: nothing.
  L: {
    rows: [{ user: 'l-after', role: 'OWNER', when: 'after', accepted: false }],
    plan: null,
    accepts: [],
  },
  // An accepted owner older than the pending one wins; an older accepted
  // STUDENT of someone else is never a candidate.
  A: {
    rows: [
      { user: 'a-student', role: 'STUDENT', when: 'dec20', accepted: true },
      { user: 'a-pend', role: 'OWNER', when: 'jan10', accepted: false },
      { user: 'a-acc', role: 'OWNER', when: 'jan05', accepted: true },
    ],
    plan: 'a-acc',
    accepts: ['a-pend:OWNER'],
  },
  // The reverse: the early pending owner is older than the accepted one and
  // wins; an older pending TEACHER of someone else is neither a candidate
  // nor accepted.
  R: {
    rows: [
      { user: 'r-teacher', role: 'TEACHER', when: 'dec20', accepted: false },
      { user: 'r-acc', role: 'OWNER', when: 'jan10', accepted: true },
      { user: 'r-pend', role: 'OWNER', when: 'jan05', accepted: false },
    ],
    plan: 'r-pend',
    accepts: ['r-pend:OWNER'],
  },
  // An owner accepted after the date loses to the early pending one.
  Z: {
    rows: [
      { user: 'z-acc', role: 'OWNER', when: 'after', accepted: true },
      { user: 'z-pend', role: 'OWNER', when: 'before', accepted: false },
    ],
    plan: 'z-pend',
    accepts: ['z-pend:OWNER'],
  },
  // An accepted owner older than everything wins.
  O: {
    rows: [
      { user: 'o-pend', role: 'OWNER', when: 'jan10', accepted: false },
      { user: 'o-acc', role: 'OWNER', when: 'dec20', accepted: true },
    ],
    plan: 'o-acc',
    accepts: ['o-pend:OWNER'],
  },
  // The only early pending row is a TEACHER's: nothing accepted, no plan
  // owner set, though an owner is accepted.
  Q: {
    rows: [
      { user: 'q-acc', role: 'OWNER', when: 'after', accepted: true },
      { user: 'q-teacher', role: 'TEACHER', when: 'jan05', accepted: false },
    ],
    plan: null,
    accepts: [],
  },
  // The only pending owner is written exactly at the date: untouched.
  B: {
    rows: [
      { user: 'b-acc', role: 'OWNER', when: 'after', accepted: true },
      { user: 'b-at', role: 'OWNER', when: 'at', accepted: false },
    ],
    plan: null,
    accepts: [],
  },
  // The only pending owner is written a millisecond before it: accepted.
  E: {
    rows: [{ user: 'e-before', role: 'OWNER', when: 'before', accepted: false }],
    plan: 'e-before',
    accepts: ['e-before:OWNER'],
  },
  // Two owners written at the same moment: the smaller id wins, though it is
  // written second.
  T: {
    rows: [
      { user: 't-first', role: 'OWNER', when: 'jan05', accepted: false, id: 'tie-1' },
      { user: 't-second', role: 'OWNER', when: 'jan05', accepted: false, id: 'tie-0' },
    ],
    plan: 't-second',
    accepts: ['t-first:OWNER', 't-second:OWNER'],
  },
};
const TAGS = Object.keys(CLASSROOMS);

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
  const classroomIds: Record<string, string> = {};
  const userIds: Record<string, string> = {};
  /** Membership id → `tag/user:ROLE`, and whether it was made accepted. */
  const fixtures = new Map<string, { key: string; accepted: boolean }>();
  const userLabel = (id: string | null | undefined) =>
    id ? (Object.entries(userIds).find(([, v]) => v === id)?.[0] ?? id) : null;

  beforeAll(async () => {
    const org = await prisma.gitOrganization.create({
      data: { provider: 'GITHUB', provider_id: `aeo-${suite}`, login: `aeo-org-${suite}` },
    });
    orgId = org.id;
    for (const tag of TAGS) {
      const slug = `aeo-${tag.toLowerCase()}-${suite}`;
      classroomIds[tag] = (
        await prisma.classroom.create({
          data: {
            slug,
            git_org_id: orgId,
            name: `AEO ${tag} ${suite}`,
            content_namespace: slug,
            content_repo: `content-${slug}`,
          },
          select: { id: true },
        })
      ).id;
    }
    for (const [tag, spec] of Object.entries(CLASSROOMS)) {
      for (const row of spec.rows) {
        userIds[row.user] ??= (
          await prisma.user.create({
            data: { email: `aeo-${suite}-${row.user}@example.test`, name: `AEO ${row.user}` },
            select: { id: true },
          })
        ).id;
        const made = await prisma.classroomMembership.create({
          data: {
            ...(row.id ? { id: `aeo-${suite}-${row.id}` } : {}),
            classroom_id: classroomIds[tag],
            user_id: userIds[row.user],
            role: row.role,
            has_accepted_invite: row.accepted,
            created_at: WHEN[row.when],
            updated_at: UPDATED_AT,
          },
          select: { id: true },
        });
        fixtures.set(made.id, { key: `${tag}/${row.user}:${row.role}`, accepted: row.accepted });
      }
      if (spec.planOwner) {
        await prisma.classroom.update({
          where: { id: classroomIds[tag] },
          data: { plan_owner_id: userIds[spec.planOwner] },
        });
      }
    }
  });

  afterAll(async () => {
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
    const ids = Object.values(userIds);
    if (ids.length) await prisma.user.deleteMany({ where: { id: { in: ids } } }).catch(() => {});
  });

  it('accepts only the pending owner rows written before the release, and fills vacant plan owners', async () => {
    const statements = migrationStatements();
    const read = (tx: typeof prisma) =>
      tx.classroomMembership.findMany({
        where: { id: { in: [...fixtures.keys()] } },
        select: { id: true, has_accepted_invite: true, updated_at: true },
        orderBy: { id: 'asc' },
      });
    /** Each classroom's plan owner, by user label. */
    const planOwners = async (tx: typeof prisma) => {
      const rows = await tx.classroom.findMany({
        where: { id: { in: Object.values(classroomIds) } },
        select: { id: true, plan_owner_id: true },
      });
      return Object.fromEntries(
        TAGS.map(tag => [tag, userLabel(rows.find(r => r.id === classroomIds[tag])?.plan_owner_id)])
      );
    };
    /** The rows a run accepted, as `tag/user:ROLE`, sorted. */
    const accepted = (rows: Awaited<ReturnType<typeof read>>) =>
      rows
        .filter(row => row.has_accepted_invite !== fixtures.get(row.id)!.accepted)
        .map(row => fixtures.get(row.id)!.key)
        .sort();

    const expectedPlans = Object.fromEntries(TAGS.map(tag => [tag, CLASSROOMS[tag].plan]));
    const expectedAccepts = TAGS.flatMap(tag =>
      CLASSROOMS[tag].accepts.map(key => `${tag}/${key}`)
    ).sort();

    const before = await read(prisma);
    const plansBefore = await planOwners(prisma);
    expect(plansBefore).toEqual(
      Object.fromEntries(TAGS.map(tag => [tag, CLASSROOMS[tag].planOwner ?? null]))
    );

    let checked = false;
    try {
      await prisma.$transaction(async tx => {
        for (const sql of statements) await tx.$executeRawUnsafe(sql);
        const after = await read(tx as typeof prisma);

        expect(accepted(after), 'rows accepted').toEqual(expectedAccepts);
        expect(await planOwners(tx as typeof prisma), 'plan owners').toEqual(expectedPlans);
        for (const row of after) expect(row.updated_at).toEqual(UPDATED_AT);

        // Again: nothing more changes.
        for (const sql of statements) await tx.$executeRawUnsafe(sql);
        expect(await read(tx as typeof prisma)).toEqual(after);
        expect(await planOwners(tx as typeof prisma)).toEqual(expectedPlans);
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
