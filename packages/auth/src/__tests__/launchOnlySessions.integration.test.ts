/**
 * A launch-only account (one an LTI launch made) and its confined session,
 * through the real better-auth instance and a real database:
 *
 *   - better-auth makes no session for a launch-only account on any path
 *     (`session.create.before`): a password sign-in with a right password is
 *     refused, and so is a session the internal adapter would make for an
 *     email code, Github or Gitlab sign-in. A regular account signs in.
 *   - better-auth adds no Account to it (`account.create.before`): a Github
 *     or Gitlab connection is refused; a regular account takes one.
 *   - the confined session keeps the expiry the launch gave it however often
 *     it is read; a read without its `dont_remember` cookie ends it (row
 *     deleted, signed out); and another session's cookie cache beside its
 *     token cookie never stands in for it.
 *
 * Runs only against a local database that is not the shared dev one:
 *   DATABASE_URL=postgresql://…@localhost:5432/<scratch> npx vitest run src/__tests__/launchOnlySessions.integration.test.ts
 */

import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Jar, makeHarness, RUN, WEBAPP, type FakeInstall } from './ltiHarness.ts';

const keysByUrl = vi.hoisted(() => new Map<string, unknown>());
vi.mock('@classmoji/services/lti-fetch', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/services/lti-fetch')>()),
  ltiFetchJson: vi.fn(async (url: string) => {
    const keys = keysByUrl.get(url);
    if (!keys) throw new Error('unreachable');
    return keys;
  }),
}));

describe.skipIf(!RUN)(
  'a launch-only account and its confined session (real database)',
  async () => {
    const h = makeHarness(keysByUrl);
    const { db, server } = await h.m();
    const { LAUNCH_ONLY_REFUSED_MESSAGE } = await import('@classmoji/services/launch-only');
    const PASSWORD = 'a-right-password-1';

    let owner: { id: string };
    let install: FakeInstall;
    let learnerKey = '';
    beforeAll(async () => {
      owner = await h.createUser('Hooks owner');
      const p = await h.createPlatform();
      learnerKey = await h.userKey(p, 'learner-1');
      install = await h.createInstall(p, { registeredBy: owner.id, prerollout: [learnerKey] });
      const classroom = await h.createClassroom(owner.id);
      await h.createLink(install, classroom.id, { courseKey: 'course-1', boundBy: owner.id });
    });
    afterAll(() => h.cleanup());

    /** A learner launch in a new browser; answers the browser and the launch-only user. */
    async function launched() {
      const jar = new Jar();
      const done = await h.launch(jar, install, { sub: 'learner-1' });
      expect(done.status).toBe(302);
      const userId = (await h.userOfKey(learnerKey))!;
      expect(userId).toBeTruthy();
      return { jar, userId };
    }

    /**
     * Gives `userId` a verified address and a password Account, written through
     * Prisma as no hook sees, so that only the session hook stands between a
     * right password and a session.
     */
    async function withPassword(userId: string) {
      const email = `lti-hooks-${randomBytes(4).toString('hex')}@example.test`;
      await db.user.update({ where: { id: userId }, data: { email, emailVerified: true } });
      const ctx = await server.auth.$context;
      await db.account.create({
        data: {
          user_id: userId,
          provider_id: 'credential',
          account_id: userId,
          password: await ctx.password.hash(PASSWORD),
        },
      });
      return email;
    }

    const signInWithPassword = (email: string) =>
      server.auth.handler(
        new Request(`${WEBAPP}/api/auth/sign-in/email`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: WEBAPP },
          body: JSON.stringify({ email, password: PASSWORD }),
        })
      );

    const sessionsOf = (userId: string) =>
      db.session.findMany({
        where: { user_id: userId },
        select: { id: true, lti_classroom_id: true },
      });

    describe('better-auth makes no session for it', () => {
      it('refuses a password sign-in with the right password; a regular account signs in', async () => {
        const { userId } = await launched();
        const before = await sessionsOf(userId);
        const email = await withPassword(userId);

        const refused = await signInWithPassword(email);
        expect(refused.status).toBe(403);
        expect(((await refused.json()) as { message?: string }).message).toBe(
          LAUNCH_ONLY_REFUSED_MESSAGE
        );
        expect(refused.headers.getSetCookie().some(c => /session_token=[^;]+/.test(c))).toBe(false);
        expect(await sessionsOf(userId)).toEqual(before);

        // The same sign-in for a regular account makes its session.
        const regular = await h.createUser('Regular');
        const regularEmail = await withPassword(regular.id);
        const ok = await signInWithPassword(regularEmail);
        expect(ok.status).toBe(200);
        expect(await sessionsOf(regular.id)).toHaveLength(1);
      });

      // Every sign-in (email code, Github, Gitlab, a self-managed Gitlab) makes
      // its session through the internal adapter, which runs the hook.
      it('refuses the session the internal adapter makes for any other sign-in', async () => {
        const { userId } = await launched();
        const before = await sessionsOf(userId);
        const ctx = await server.auth.$context;
        await expect(ctx.internalAdapter.createSession(userId)).rejects.toThrow(
          LAUNCH_ONLY_REFUSED_MESSAGE
        );
        expect(await sessionsOf(userId)).toEqual(before);

        const regular = await h.createUser('Regular adapter');
        await expect(ctx.internalAdapter.createSession(regular.id)).resolves.toMatchObject({
          userId: regular.id,
        });
      });
    });

    describe('better-auth adds no Account to it', () => {
      it('refuses a Github or Gitlab connection; a regular account takes one', async () => {
        const { userId } = await launched();
        const ctx = await server.auth.$context;
        for (const providerId of ['github', 'gitlab']) {
          await expect(
            ctx.internalAdapter.linkAccount({
              userId,
              providerId,
              accountId: `${providerId}-${randomBytes(4).toString('hex')}`,
            })
          ).rejects.toThrow(LAUNCH_ONLY_REFUSED_MESSAGE);
        }
        expect(
          await db.account.count({
            where: { user_id: userId, provider_id: { in: ['github', 'gitlab'] } },
          })
        ).toBe(0);

        const regular = await h.createUser('Regular link');
        await expect(
          ctx.internalAdapter.linkAccount({
            userId: regular.id,
            providerId: 'github',
            accountId: `github-${randomBytes(4).toString('hex')}`,
          })
        ).resolves.toMatchObject({ userId: regular.id });
      });
    });

    describe('the confined session', () => {
      const read = (cookie: string) =>
        server.getAuthSession(new Request(`${WEBAPP}/student/x`, { headers: { cookie } }), {
          allowConfined: true,
        });

      /** The jar's cookies without the ones `drop` names, as one Cookie header. */
      const without = (jar: Jar, drop: RegExp) =>
        jar
          .header()
          .split('; ')
          .filter(pair => !drop.test(pair.slice(0, pair.indexOf('='))))
          .join('; ');

      it('keeps the expiry the launch gave it, however often it is read', async () => {
        const { jar, userId } = await launched();
        const row = await db.session.findUniqueOrThrow({ where: { token: jar.sessionToken()! } });
        // Its expiry is the confined one, well inside the point where a read is
        // due a refresh (session.expiresIn less session.updateAge from now).
        expect(row.expires_at.getTime()).toBeLessThan(Date.now() + 7 * 24 * 3600_000 - 3600_000);
        for (let i = 0; i < 3; i++) {
          const got = await read(jar.header());
          expect(got?.userId).toBe(userId);
          expect(got?.confined).toBeTruthy();
        }
        const after = await db.session.findUniqueOrThrow({ where: { id: row.id } });
        expect(after.expires_at.getTime()).toBe(row.expires_at.getTime());
      });

      it('ends on a read without its dont_remember cookie: row deleted, signed out', async () => {
        const { jar } = await launched();
        const token = jar.sessionToken()!;
        expect(jar.header()).toMatch(/classmoji\.dont_remember=/);
        expect(await read(without(jar, /dont_remember$/))).toBeNull();
        expect(await db.session.findUnique({ where: { token } })).toBeNull();
        // The whole jar reads nothing afterwards either.
        expect(await read(jar.header())).toBeNull();
      });

      it("never reads another session's cookie cache beside its token cookie", async () => {
        // A full session's cookie cache, as get-session hands it out.
        const other = await h.createUser('Cache owner');
        const full = new Jar();
        await h.signIn(full, other.id);
        await h.follow(full, '/api/auth/get-session');
        const cache = full.get('classmoji.session_data');
        expect(cache, 'the full session got a cookie cache').toBeTruthy();

        const { jar, userId } = await launched();
        jar.set('classmoji.session_data', cache!);
        const confined = await read(jar.header());
        expect(confined?.userId).toBe(userId);
        expect(confined?.confined).toBeTruthy();
        // A caller that allows no confined session sees no session at all, not
        // the cache's.
        const plain = await server.getAuthSession(
          new Request(`${WEBAPP}/student/x`, { headers: { cookie: jar.header() } })
        );
        expect(plain).toBeNull();
      });
    });
  }
);
