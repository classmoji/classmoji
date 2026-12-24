/**
 * /unlink-account through the real exported `auth` on a real database: an
 * LMS identity (`lti`) is never removed there, and neither is a user's last
 * sign-in account, though better-auth would allow it whenever another Account
 * (an LMS one) remains. A sign-in account with another left goes.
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
process.env.BETTER_AUTH_SECRET ??= 'unlink-account-test-secret-at-least-32-chars';

const PASSWORD = 'unlink-password-123';

describe.skipIf(!RUN)('/unlink-account (real database)', async () => {
  const { default: getPrisma } = await import('@classmoji/database');
  const { auth, UNLINK_LAST_SIGN_IN_MESSAGE, UNLINK_NOT_HERE_MESSAGE } =
    await import('../server.ts');
  const db = getPrisma();
  const email = `unlink-${Date.now()}@example.test`;
  let userId: string;
  let cookie: string;
  const rows = { credential: '', lti: '' };

  beforeAll(async () => {
    const user = await db.user.create({
      data: { name: 'Unlink test', email, emailVerified: true },
    });
    userId = user.id;
    rows.credential = (
      await db.account.create({
        data: {
          user_id: userId,
          account_id: userId,
          provider_id: 'credential',
          password: await hashPassword(PASSWORD),
        },
      })
    ).id;
    rows.lti = (
      await db.account.create({
        data: { user_id: userId, account_id: `lti-key-${userId}`, provider_id: 'lti' },
      })
    ).id;
    const { headers } = await auth.api.signInEmail({
      body: { email, password: PASSWORD },
      headers: new Headers({ origin: process.env.WEBAPP_URL! }),
      returnHeaders: true,
    });
    cookie = headers
      .getSetCookie()
      .map(c => c.split(';')[0])
      .join('; ');
  });

  afterAll(async () => {
    await db.user.delete({ where: { id: userId } }).catch(() => undefined);
  });

  const unlink = (body: Record<string, string>) =>
    auth.handler(
      new Request(`${process.env.WEBAPP_URL}/api/auth/unlink-account`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json', origin: process.env.WEBAPP_URL! },
        body: JSON.stringify(body),
      })
    );

  const providers = async () =>
    (await db.account.findMany({ where: { user_id: userId } })).map(a => a.provider_id).sort();

  it('never removes an LMS identity', async () => {
    const res = await unlink({ accountId: rows.lti });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ message: UNLINK_NOT_HERE_MESSAGE });
    expect(await providers()).toEqual(['credential', 'lti']);
  });

  it('never removes the last sign-in account, though an LMS account remains', async () => {
    const res = await unlink({ accountId: rows.credential });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ message: UNLINK_LAST_SIGN_IN_MESSAGE });
    expect(await providers()).toEqual(['credential', 'lti']);
  });

  it('removes a sign-in account when another is left', async () => {
    const github = await db.account.create({
      data: { user_id: userId, account_id: `gh-${userId}`, provider_id: 'github' },
    });
    const res = await unlink({ accountId: github.id });
    expect(res.status).toBe(200);
    expect(await providers()).toEqual(['credential', 'lti']);
  });
});
