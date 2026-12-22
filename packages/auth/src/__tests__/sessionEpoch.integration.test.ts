/**
 * The session epoch (users.session_epoch) through the real exported `auth`
 * on a real database: better-auth's cookie cache carries the epoch it was
 * written under, and a cached session whose epoch is no longer the user's is
 * read from its row again (gone: signed out).
 *
 *   - a cached session is trusted only while its row exists, bump or not,
 *     and a cache written after its row went matches no later read;
 *   - a bump makes every cached copy read its row again;
 *   - changing a password with "sign out other sessions" signs out the other
 *     browser's cached session, and the browser that changed it stays in;
 *   - an unverified account's reset (sign-up over an unconfirmed address)
 *     ends its sessions and their cached copies;
 *   - each revoke endpoint (/revoke-session, /revoke-sessions,
 *     /revoke-other-sessions), a sign-out, a View as stopped, a password
 *     reset and a ban sign out the cached copies they end; a sign-out whose
 *     bump fails still ends its row, and the failure is reported;
 *   - an LTI event (a course link switched off or rejected, a pending link
 *     deleted by another classroom's approval, or a classroom deleted) signs
 *     out the cached copy of a session under it.
 *
 * Every app reads sessions through `auth.api.getSession` (webapp, pages,
 * slides, admin, collab), so this covers them all.
 *
 * Runs only against a local database that is not the shared dev one.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { hashPassword } from 'better-auth/crypto';

// The epoch bump fails while `failing` is set; otherwise it is the real one.
const bump = vi.hoisted(() => ({ failing: false, reported: [] as unknown[] }));
vi.mock('@classmoji/services/session-epoch', async importOriginal => {
  const real = await importOriginal<typeof import('@classmoji/services/session-epoch')>();
  return {
    ...real,
    bumpSessionEpoch: (...args: Parameters<typeof real.bumpSessionEpoch>) =>
      bump.failing
        ? Promise.reject(new Error('epoch write failed'))
        : real.bumpSessionEpoch(...args),
  };
});
vi.mock('@classmoji/utils/error-report', async importOriginal => ({
  ...(await importOriginal<object>()),
  reportError: (...args: unknown[]) => {
    bump.reported.push(args[1]);
  },
}));

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

process.env.WEBAPP_URL ??= 'http://localhost:3000';
process.env.BETTER_AUTH_SECRET ??= 'session-epoch-test-secret-at-least-32-chars';
// A platform admin, for View as (read when the auth module loads).
const ADMIN_ID = `epoch-admin-${Date.now().toString(36)}`;
process.env.PLATFORM_ADMIN_USER_IDS = [process.env.PLATFORM_ADMIN_USER_IDS, ADMIN_ID]
  .filter(Boolean)
  .join(',');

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
    await db.platformAuditLog.deleteMany({ where: { actor_id: ADMIN_ID } });
    await db.user.delete({ where: { id: userId } }).catch(() => undefined);
    await db.user.delete({ where: { id: ADMIN_ID } }).catch(() => undefined);
  });

  /** Signs in and returns the browser's cookie header (session token + cache). */
  async function signIn(as = email): Promise<string> {
    const { headers } = await auth.api.signInEmail({
      body: { email: as, password: PASSWORD },
      headers: new Headers({ origin: process.env.WEBAPP_URL! }),
      returnHeaders: true,
    });
    return headers
      .getSetCookie()
      .map(c => c.split(';')[0])
      .join('; ');
  }

  const sessionFor = (cookie: string) => auth.api.getSession({ headers: new Headers({ cookie }) });

  it('a cached session whose row is gone is not trusted, even with no bump', async () => {
    const cookie = await signIn();
    expect((await sessionFor(cookie))?.user.id).toBe(userId);
    await db.session.deleteMany({ where: { user_id: userId } });
    expect(await sessionFor(cookie)).toBeNull();
  });

  it('a cache written after its row was deleted carries a version no read accepts', async () => {
    const { sessionCacheVersion } = await import('../server.ts');
    const cookie = await signIn();
    const session = await sessionFor(cookie);
    if (!session) throw new Error('signed-in session not found');
    const token = (session.session as { token: string }).token;
    expect(await sessionCacheVersion({ token }, { id: userId, emailVerified: true })).toMatch(
      /^e\d+$/
    );
    await db.session.deleteMany({ where: { token } });
    const written = await sessionCacheVersion({ token }, { id: userId, emailVerified: true });
    const read = await sessionCacheVersion({ token }, { id: userId, emailVerified: true });
    expect(written).toMatch(/^none:/);
    expect(read).not.toBe(written);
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
    expect(await sessionCacheVersion(null, { id: userId, emailVerified: true })).toBe('e1');
    const missing = await sessionCacheVersion(null, { id: 'no-such-user', emailVerified: true });
    expect(missing).toMatch(/^none:/);
    expect(await sessionCacheVersion(null, { id: 'no-such-user', emailVerified: true })).not.toBe(
      missing
    );
  });

  it('never matches for an account whose address is not verified, though its session lives', async () => {
    const { sessionCacheVersion } = await import('../server.ts');
    const cookie = await signIn();
    const token = ((await sessionFor(cookie))!.session as { token: string }).token;
    const unverified = { id: userId, emailVerified: false };
    const written = await sessionCacheVersion({ token }, unverified);
    expect(written).toMatch(/^none:/);
    expect(await sessionCacheVersion({ token }, unverified)).not.toBe(written);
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
  const restorePassword = async () =>
    db.account.updateMany({
      where: { user_id: userId, provider_id: 'credential' },
      data: { password: await hashPassword(PASSWORD) },
    });

  const asBrowser = (cookie: string) => new Headers({ cookie, origin: process.env.WEBAPP_URL! });

  it('/revoke-other-sessions signs out the other browser; the asking one stays in', async () => {
    const other = await signIn();
    const mine = await signIn();
    await auth.api.revokeOtherSessions({ headers: asBrowser(mine) });
    expect(await sessionFor(other)).toBeNull();
    expect((await sessionFor(mine))?.user.id).toBe(userId);
  });

  it('/revoke-sessions signs out every cached copy', async () => {
    const other = await signIn();
    const mine = await signIn();
    await auth.api.revokeSessions({ headers: asBrowser(mine) });
    expect(await sessionFor(other)).toBeNull();
    expect(await sessionFor(mine)).toBeNull();
  });

  it('/revoke-session signs out the one it names', async () => {
    const other = await signIn();
    const mine = await signIn();
    const token = (await sessionFor(other))!.session.token;
    await auth.api.revokeSession({ body: { token }, headers: asBrowser(mine) });
    expect(await sessionFor(other)).toBeNull();
    expect((await sessionFor(mine))?.user.id).toBe(userId);
  });

  it('/sign-out signs out the cached copy the browser held', async () => {
    const cookie = await signIn();
    expect((await sessionFor(cookie))?.user.id).toBe(userId);
    await auth.api.signOut({ headers: asBrowser(cookie) });
    expect(await sessionFor(cookie)).toBeNull();
  });

  it('a sign-out whose epoch bump fails still ends its row, and reports the failure', async () => {
    const cookie = await signIn();
    const before = await db.session.count({ where: { user_id: userId } });
    bump.failing = true;
    bump.reported.length = 0;
    vi.spyOn(console, 'error').mockImplementationOnce(() => {});
    try {
      await auth.api.signOut({ headers: asBrowser(cookie) });
    } finally {
      bump.failing = false;
    }
    expect(await db.session.count({ where: { user_id: userId } })).toBe(before - 1);
    expect(bump.reported).toEqual([{ surface: 'auth.session_epoch_bump' }]);
  });

  it('a View as stopped signs out the cached copy of the viewing session', async () => {
    const adminEmail = `${ADMIN_ID}@example.test`;
    await db.user.create({
      data: { id: ADMIN_ID, name: 'Epoch admin', email: adminEmail, emailVerified: true },
    });
    await db.account.create({
      data: {
        user_id: ADMIN_ID,
        account_id: ADMIN_ID,
        provider_id: 'credential',
        password: await hashPassword(PASSWORD),
      },
    });
    const admin = await signIn(adminEmail);
    const { headers } = await auth.api.impersonateUser({
      body: { userId },
      headers: asBrowser(admin),
      returnHeaders: true,
    });
    const set = new Map(
      headers.getSetCookie().map(c => {
        const pair = c.split(';')[0]!;
        return [pair.slice(0, pair.indexOf('=')), pair] as const;
      })
    );
    const viewing = [
      ...new Map(
        admin
          .split('; ')
          .map(pair => [pair.slice(0, pair.indexOf('=')), pair] as const)
          .concat([...set])
      ).values(),
    ].join('; ');
    const view = await sessionFor(viewing);
    expect(view?.user.id).toBe(userId);
    expect(view?.session.impersonatedBy).toBe(ADMIN_ID);
    await auth.api.stopImpersonating({ headers: asBrowser(viewing) });
    expect(await sessionFor(viewing)).toBeNull();
  });

  it('a password reset signs out every cached copy', async () => {
    const other = await signIn();
    const ctx = await auth.$context;
    const token = `epoch-reset-${Date.now()}`;
    await ctx.internalAdapter.createVerificationValue({
      identifier: `reset-password:${token}`,
      value: userId,
      expiresAt: new Date(Date.now() + 60_000),
    });
    await auth.api.resetPassword({ body: { token, newPassword: 'epoch-password-789' } });
    expect(await sessionFor(other)).toBeNull();
    await restorePassword();
  });

  it('a ban signs out every cached copy once its sessions are deleted', async () => {
    const other = await signIn();
    const ctx = await auth.$context;
    const epochOf = async () =>
      (await db.user.findUniqueOrThrow({ where: { id: userId }, select: { session_epoch: true } }))
        .session_epoch;
    const before = await epochOf();
    await ctx.internalAdapter.updateUser(userId, { banned: true });
    expect(await epochOf()).toBeGreaterThan(before);
    await db.session.deleteMany({ where: { user_id: userId } });
    expect(await sessionFor(other)).toBeNull();
    await db.user.update({ where: { id: userId }, data: { banned: false } });
  });

  describe('LTI events', async () => {
    const lti = await import('@classmoji/services/lti');
    const suite = `epoch${Date.now().toString(36)}`;
    const ids = { org: '', classroom: '', platform: '', install: '' };

    beforeAll(async () => {
      ids.org = (
        await db.gitOrganization.create({
          data: { provider: 'GITHUB', provider_id: suite, login: `org-${suite}` },
        })
      ).id;
      ids.platform = (
        await db.ltiPlatform.create({
          data: {
            name: suite,
            issuer: `https://${suite}.lms.example.com`,
            auth_url: `https://${suite}.lms.example.com/auth`,
            keys_url: `https://${suite}.lms.example.com/jwks`,
            token_url: `https://${suite}.lms.example.com/token`,
            api_origin: `https://${suite}.lms.example.com`,
            kind: 'other',
          },
        })
      ).id;
      ids.install = (
        await db.ltiInstall.create({
          data: {
            platform_id: ids.platform,
            client_id: suite,
            deployment_id: 'dep',
            registered_by: userId,
          },
        })
      ).id;
    });

    afterAll(async () => {
      await db.ltiCourseLink.deleteMany({ where: { platform_id: ids.platform } });
      await db.ltiInstall.deleteMany({ where: { platform_id: ids.platform } });
      await db.ltiPlatform.deleteMany({ where: { id: ids.platform } });
      await db.classroom.deleteMany({ where: { git_org_id: ids.org } });
      await db.gitOrganization.deleteMany({ where: { id: ids.org } });
      await db.platformAuditLog.deleteMany({ where: { actor_id: userId } });
    });

    /** A classroom with a pending course link, and a cached session under it. */
    async function sessionUnderLink(tag: string) {
      const classroom = await db.classroom.create({
        data: {
          slug: `${tag}-${suite}`,
          git_org_id: ids.org,
          name: tag,
          content_namespace: `${tag}-${suite}`,
          content_repo: `content-${tag}-${suite}`,
        },
      });
      const link = await db.ltiCourseLink.create({
        data: {
          install_id: ids.install,
          platform_id: ids.platform,
          course_key: `${tag}-${suite}`,
          classroom_id: classroom.id,
          learner_accounts: 'lms_only',
          bound_by: userId,
        },
      });
      const cookie = await signIn();
      const token = (await sessionFor(cookie))!.session.token;
      await db.session.update({
        where: { token },
        data: { lti_classroom_id: classroom.id, lti_course_link_id: link.id },
      });
      return { cookie, classroom, link };
    }

    it('a course link switched off', async () => {
      const { cookie, link } = await sessionUnderLink('off');
      expect((await sessionFor(cookie))?.user.id).toBe(userId);
      await lti.setCourseLinkDisabled(link.id, true);
      expect(await sessionFor(cookie)).toBeNull();
    });

    it('a course link rejected', async () => {
      const { cookie, link } = await sessionUnderLink('reject');
      await lti.rejectCourseLink(link.id);
      expect(await sessionFor(cookie)).toBeNull();
    });

    it('a pending link deleted by another classroom’s approval of its course', async () => {
      const { cookie, link: sibling } = await sessionUnderLink('sibling');
      const winner = await db.classroom.create({
        data: {
          slug: `winner-${suite}`,
          git_org_id: ids.org,
          name: 'winner',
          content_namespace: `winner-${suite}`,
          content_repo: `content-winner-${suite}`,
        },
      });
      const approving = await db.ltiCourseLink.create({
        data: {
          install_id: ids.install,
          platform_id: ids.platform,
          course_key: sibling.course_key,
          classroom_id: winner.id,
          learner_accounts: 'lms_only',
          bound_by: userId,
        },
      });
      await db.ltiInstall.update({
        where: { id: ids.install },
        data: { proven_at: new Date(), approved_at: new Date() },
      });
      await db.ltiPlatform.update({
        where: { id: ids.platform },
        data: { replay_checked_at: new Date() },
      });
      expect((await sessionFor(cookie))?.user.id).toBe(userId);
      const { removedPending } = await lti.approveCourseLink(approving.id, userId);
      expect(removedPending).toBe(1);
      expect(await db.ltiCourseLink.findUnique({ where: { id: sibling.id } })).toBeNull();
      expect(await sessionFor(cookie)).toBeNull();
      await db.ltiCourseLink.delete({ where: { id: approving.id } });
    });

    it('a classroom deleted', async () => {
      const { cookie, classroom } = await sessionUnderLink('gone');
      const { deleteById } = await import('@classmoji/services/classroom');
      await deleteById(classroom.id, { actorId: userId });
      expect(await sessionFor(cookie)).toBeNull();
    });
  });
});
