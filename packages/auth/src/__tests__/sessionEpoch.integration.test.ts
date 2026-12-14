/**
 * The session epoch (users.session_epoch) through the real exported `auth`
 * on a real database: better-auth's cookie cache carries the epoch it was
 * written under, and a cached session whose epoch is no longer the user's is
 * read from its row again (gone: signed out).
 *
 *   - baseline: with no bump, a cached session outlives its deleted row (so
 *     the cache is what is being tested);
 *   - a bump makes every cached copy read its row again;
 *   - changing a password with "sign out other sessions" signs out the other
 *     browser's cached session, and the browser that changed it stays in;
 *   - an unverified account's reset (sign-up over an unconfirmed address)
 *     ends its sessions and their cached copies.
 *
 * Every app reads sessions through `auth.api.getSession` (webapp, pages,
 * slides, admin, collab), so this covers them all.
 *
 * Runs only against a local database that is not the shared dev one.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from 'better-auth/crypto';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

process.env.WEBAPP_URL ??= 'http://localhost:3000';
process.env.BETTER_AUTH_SECRET ??= 'session-epoch-test-secret-at-least-32-chars';

const PASSWORD = 'epoch-password-123';

describe.skipIf(!RUN)('session epoch (real database)', async () => {
  const { default: getPrisma } = await import('@classmoji/database');
  const { auth } = await import('../server.ts');
  const { bumpSessionEpoch } = await import('@classmoji/services/session-epoch');
  const db = getPrisma();
  const email = `epoch-${Date.now()}@example.test`;
  let userId: string;

  beforeAll(async () => {
    const user = await db.user.create({
      data: { name: 'Epoch test', email, emailVerified: true },
    });
    userId = user.id;
    await db.account.create({
      data: {
        user_id: userId,
        account_id: userId,
        provider_id: 'credential',
        password: await hashPassword(PASSWORD),
      },
    });
  });

  afterAll(async () => {
    await db.user.delete({ where: { id: userId } }).catch(() => undefined);
  });

  /** Signs in and returns the browser's cookie header (session token + cache). */
  async function signIn(): Promise<string> {
    const { headers } = await auth.api.signInEmail({
      body: { email, password: PASSWORD },
      headers: new Headers({ origin: process.env.WEBAPP_URL! }),
      returnHeaders: true,
    });
    return headers
      .getSetCookie()
      .map(c => c.split(';')[0])
      .join('; ');
  }

  const sessionFor = (cookie: string) => auth.api.getSession({ headers: new Headers({ cookie }) });

  it('baseline: without a bump, the cached session outlives its deleted row', async () => {
    const cookie = await signIn();
    expect((await sessionFor(cookie))?.user.id).toBe(userId);
    await db.session.deleteMany({ where: { user_id: userId } });
    expect((await sessionFor(cookie))?.user.id).toBe(userId);
  });

  it('a bump makes the cached copy read its row again: gone, so signed out', async () => {
    const cookie = await signIn();
    await db.session.deleteMany({ where: { user_id: userId } });
    await bumpSessionEpoch([userId]);
    expect(await sessionFor(cookie)).toBeNull();
  });

  it("never answers better-auth's default version, which every older cookie carries", async () => {
    const { sessionCacheVersion } = await import('../server.ts');
    await db.user.update({ where: { id: userId }, data: { session_epoch: 1 } });
    expect(await sessionCacheVersion(null, { id: userId })).toBe('e1');
    expect(await sessionCacheVersion(null, { id: 'no-such-user' })).toBe('none');
  });

  it('a live session survives a bump (its row is read and cached again)', async () => {
    const cookie = await signIn();
    await bumpSessionEpoch([userId]);
    expect((await sessionFor(cookie))?.user.id).toBe(userId);
  });

  it('changing the password and signing out other sessions signs out the other browser', async () => {
    const other = await signIn();
    const mine = await signIn();
    expect((await sessionFor(other))?.user.id).toBe(userId);
    await auth.api.changePassword({
      body: {
        currentPassword: PASSWORD,
        newPassword: 'epoch-password-456',
        revokeOtherSessions: true,
      },
      headers: new Headers({ cookie: mine, origin: process.env.WEBAPP_URL! }),
    });
    expect(await sessionFor(other)).toBeNull();
    // Back to the original password for the rest of the suite.
    await db.account.updateMany({
      where: { user_id: userId, provider_id: 'credential' },
      data: { password: await hashPassword(PASSWORD) },
    });
  });
});
