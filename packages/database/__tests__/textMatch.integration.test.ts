/**
 * Exact, case-insensitive matching on a real database: `equalsIgnoringCase`
 * and `whereGitUsername`, which Prisma runs as an ILIKE on Postgres. `_`, `%`
 * and `\` in the value match only themselves; letter case still does not
 * matter.
 *
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database, like
 * pgClient.integration.test.ts. Every row it writes is removed.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPrisma } from '../index.ts';
import { whereGitUsername } from '../gitIdentity.ts';
import { equalsIgnoringCase } from '../textMatch.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('exact case-insensitive matching on a real database', () => {
  const prisma = RUN ? getPrisma() : (undefined as never);
  const suite = randomUUID().slice(0, 8);
  // A Gitlab server of this suite's own, so the lookups see only its rows.
  const scope = { provider: 'GITLAB', gitlab_instance_id: `text-match-${suite}` };
  const ids = new Map<string, string>();

  const usernames = ['a_b', 'axb', 'a%b', 'aqqqb', 'ab', 'Alice'];

  beforeAll(async () => {
    for (const [i, username] of usernames.entries()) {
      const user = await prisma.user.create({
        data: {
          email: `${username}-${suite}@text-match.test`,
          accounts: {
            create: {
              provider_id: 'gitlab',
              account_id: `text-match-${suite}-${i}`,
              gitlab_instance_id: scope.gitlab_instance_id,
              username: `${username}-${suite}`,
            },
          },
        },
        select: { id: true },
      });
      ids.set(username, user.id);
    }
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: [...ids.values()] } } });
    await prisma.$disconnect();
  });

  const usersNamed = async (username: string) =>
    (
      await prisma.user.findMany({
        where: whereGitUsername(username, scope),
        select: { id: true },
      })
    )
      .map(user => user.id)
      .sort();

  it('finds a username with an underscore and no one it resembles', async () => {
    expect(await usersNamed(`a_b-${suite}`)).toEqual([ids.get('a_b')]);
  });

  it('reads % in a username literally', async () => {
    expect(await usersNamed(`a%b-${suite}`)).toEqual([ids.get('a%b')]);
    expect(await usersNamed(`%-${suite}`)).toEqual([]);
  });

  it('finds a username in any letter case', async () => {
    expect(await usersNamed(`alice-${suite}`)).toEqual([ids.get('Alice')]);
    expect(await usersNamed(`AXB-${suite}`)).toEqual([ids.get('axb')]);
  });

  it('finds an email with a backslash, and only that one', async () => {
    const lookup = () =>
      prisma.user.findMany({
        where: { email: equalsIgnoringCase(`A\\B-${suite}@TEXT-MATCH.test`) },
        select: { id: true },
      });
    // `ab-…@text-match.test` exists; it is not `a\b-…`.
    expect(await lookup()).toEqual([]);
    const { id } = await prisma.user.create({
      data: { email: `a\\b-${suite}@text-match.test` },
      select: { id: true },
    });
    ids.set('backslash', id);
    expect(await lookup()).toEqual([{ id }]);
  });

  it('answers a username ending in a backslash with no match', async () => {
    // Every username here starts with `a`, so the database compares past it.
    expect(await usersNamed('a\\')).toEqual([]);
  });
});
