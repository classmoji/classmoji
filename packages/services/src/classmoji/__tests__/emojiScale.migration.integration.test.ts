/**
 * The `seed_empty_emoji_scales` migration (E10) against a REAL Postgres.
 *
 * Its SQL runs inside one transaction over fixtures made for this file, is
 * read back in the same transaction, and is rolled back by throwing at the
 * end: the statement reads every classroom, so nothing it writes for other
 * classrooms in the database may survive.
 *
 * Other test files create and delete classrooms while this one runs. A
 * classroom another file deletes after the statement read it fails the
 * statement's foreign key: the whole transaction is then tried again (up to
 * 20 times, pausing a little longer each time; it holds no lock, so it never
 * waits on another file or makes one wait). The second run is judged on this file's classrooms only, row for
 * row (another file may remove a classroom's scale meanwhile).
 *
 *   - a classroom with no rows gets exactly the rows `ensureDefaultScale`
 *     gives a new classroom (SCORE_EMOJI_MAPPINGS);
 *   - a classroom with any row is left exactly as it is;
 *   - running it twice inserts nothing more.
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
const { SCORE_EMOJI_MAPPINGS } = await import('@classmoji/utils');

const MIGRATION = fileURLToPath(
  new URL(
    '../../../../database/migrations/20261021224654_seed_empty_emoji_scales/migration.sql',
    import.meta.url
  )
);

class Rollback extends Error {}

/** The foreign-key failure of a row whose classroom was deleted meanwhile. */
const isForeignKeyFailure = (error: unknown) => {
  const e = error as { code?: string; meta?: { code?: string }; message?: string };
  return (
    e?.code === 'P2003' ||
    e?.meta?.code === '23503' ||
    /\b23503\b|foreign key constraint/.test(e?.message ?? '')
  );
};

/**
 * Tries of the transaction, for that failure only, with a pause that grows
 * (50 ms more each time): the full suite deletes classrooms in bursts, and an
 * immediate retry lands in the same burst.
 */
const TRIES = 20;
const pause = (tries: number) => new Promise(resolve => setTimeout(resolve, 50 * tries));

describe.skipIf(!RUN)('seed_empty_emoji_scales migration (integration)', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = getPrisma();
  let orgId: string;
  let empty: string;
  let scaled: string;

  const makeClassroom = async (tag: string) =>
    (
      await prisma.classroom.create({
        data: {
          slug: `ses-${tag}-${suite}`,
          git_org_id: orgId,
          name: `SES ${tag} ${suite}`,
          content_namespace: `ses-${tag}-${suite}`,
          content_repo: `content-ses-${tag}-${suite}`,
        },
        select: { id: true },
      })
    ).id;

  beforeAll(async () => {
    const org = await prisma.gitOrganization.create({
      data: { provider: 'GITHUB', provider_id: `ses-${suite}`, login: `ses-org-${suite}` },
    });
    orgId = org.id;
    empty = await makeClassroom('empty');
    scaled = await makeClassroom('scaled');
    await prisma.emojiMapping.create({
      data: { classroom_id: scaled, emoji: 'star', grade: 95, description: 'mine' },
    });
  });

  afterAll(async () => {
    if (orgId) await prisma.gitOrganization.delete({ where: { id: orgId } }).catch(() => {});
  });

  it('seeds a classroom with no scale, leaves one with a scale alone, and is idempotent', async () => {
    const sql = readFileSync(MIGRATION, 'utf8');
    const rowsOf = (tx: typeof prisma, classroomId: string) =>
      tx.emojiMapping.findMany({
        where: { classroom_id: classroomId },
        select: { emoji: true, grade: true, extra_tokens: true, description: true },
        orderBy: { grade: 'desc' },
      });

    let checked = false;
    const attempt = () =>
      prisma.$transaction(async tx => {
        await tx.$executeRawUnsafe(sql);
        const seeded = await rowsOf(tx as typeof prisma, empty);
        expect(seeded).toEqual(
          SCORE_EMOJI_MAPPINGS.map(m => ({
            emoji: m.emoji,
            grade: m.grade,
            extra_tokens: m.extra_tokens,
            description: m.description,
          }))
        );
        expect(await rowsOf(tx as typeof prisma, scaled)).toEqual([
          { emoji: 'star', grade: 95, extra_tokens: 0, description: 'mine' },
        ]);

        // Again: nothing more for either classroom, row for row.
        const before = [
          await rowsOf(tx as typeof prisma, empty),
          await rowsOf(tx as typeof prisma, scaled),
        ];
        await tx.$executeRawUnsafe(sql);
        expect([
          await rowsOf(tx as typeof prisma, empty),
          await rowsOf(tx as typeof prisma, scaled),
        ]).toEqual(before);
        expect(await rowsOf(tx as typeof prisma, empty)).toHaveLength(SCORE_EMOJI_MAPPINGS.length);
        checked = true;
        throw new Rollback();
      });
    for (let tries = 1; !checked; tries++) {
      try {
        await attempt();
      } catch (error) {
        if (error instanceof Rollback) break;
        if (!isForeignKeyFailure(error) || tries >= TRIES) throw error;
        await pause(tries);
      }
    }
    expect(checked).toBe(true);
    // Rolled back: the fixture is as it was made.
    expect(await prisma.emojiMapping.count({ where: { classroom_id: empty } })).toBe(0);
  }, 30_000);
});
