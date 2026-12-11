/**
 * Recording a Gitlab sign-in's profile against a REAL Postgres: the username
 * is released from another account on the same server only when that account
 * holds the same username, in any letter case. An account whose username
 * merely resembles it (another character where it has `_`) keeps its own.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and deleted in afterAll.
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import getPrisma from '@classmoji/database';
import { mapGitLabProfile } from '../providerProfile.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

describe.skipIf(!RUN)('Gitlab sign-in releases only the same username', () => {
  const suite = randomUUID().slice(0, 8);
  const prisma = RUN ? getPrisma() : (undefined as never);
  const userIds: string[] = [];

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  const gitlabAccount = async (accountId: string, username: string) => {
    const user = await prisma.user.create({
      data: {
        accounts: {
          create: {
            provider_id: 'gitlab',
            account_id: accountId,
            gitlab_instance_id: '',
            username,
          },
        },
      },
      select: { id: true },
    });
    userIds.push(user.id);
  };

  const usernameOf = async (accountId: string) =>
    (
      await prisma.account.findUniqueOrThrow({
        where: { provider_id_account_id: { provider_id: 'gitlab', account_id: accountId } },
        select: { username: true },
      })
    ).username;

  it('keeps look-alike usernames and releases a stale one', async () => {
    const id = 770_000 + Math.floor(Math.random() * 100_000);
    const name = `s_n-${suite}`;
    await gitlabAccount(String(id), `old-${suite}`); // the person signing in
    await gitlabAccount(`look-alike-1-${suite}`, `sxn-${suite}`);
    await gitlabAccount(`look-alike-2-${suite}`, `s.n-${suite}`);
    await gitlabAccount(`stale-${suite}`, `S_N-${suite}`);

    await mapGitLabProfile(prisma, { id, username: name });

    expect(await usernameOf(String(id))).toBe(name);
    expect(await usernameOf(`look-alike-1-${suite}`)).toBe(`sxn-${suite}`);
    expect(await usernameOf(`look-alike-2-${suite}`)).toBe(`s.n-${suite}`);
    expect(await usernameOf(`stale-${suite}`)).toBeNull();
  });
});
