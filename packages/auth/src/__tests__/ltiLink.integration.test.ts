/**
 * The LTI link screen (a Classmoji-accounts classroom on a `canvas`
 * platform), on a real database against a fake platform, through the real
 * handlers and the real exported `auth`:
 *  - a learner launch with no pairing leads to the link screen (its state and
 *    nonce cookie); out of mode (another platform kind, an LMS-only class) it
 *    never does;
 *  - each link endpoint refuses no session, another user's full session, a
 *    confined session, a stale or foreign cookie, View as;
 *  - a password sign-in naming the link screen makes a stamped link session
 *    (its nonce mark, the state's expiry, no Max-Age, `dont_remember`) that
 *    every other reader refuses; one naming a state the cookie doesn't hold,
 *    and a sign-up there, are refused; their answers name no account;
 *  - the code goes only to the signed-in account's verified address, and
 *    only that user's code, under that state, verifies; the confirm pairs,
 *    enrols, ends the link session and state, and sends the notices;
 *  - every step runs the launch's branches again (a link switched off, the
 *    platform's kind changed);
 *  - the Join screen: join, don't join, "This isn't my account";
 *  - a linked staff user gets no launch session.
 *
 *   DATABASE_URL=postgresql://…@localhost:5432/<scratch> npx vitest run src/__tests__/ltiLink.integration.test.ts
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { hashPassword } from 'better-auth/crypto';
import {
  Jar,
  makeHarness,
  RUN,
  UNEXPANDED,
  WEBAPP,
  type FakeInstall,
  type FakePlatform,
} from './ltiHarness.ts';

const keysByUrl = vi.hoisted(() => new Map<string, unknown>());
vi.mock('@classmoji/services/lti-fetch', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/services/lti-fetch')>()),
  ltiFetchJson: vi.fn(async (url: string) => {
    const keys = keysByUrl.get(url);
    if (!keys) throw new Error('unreachable');
    return keys;
  }),
}));

// Codes and notices go out through Trigger's `send_email`: stand in for the client.
const trigger = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({ id: 'run_1' })));
vi.mock('@trigger.dev/sdk', async importOriginal => {
  const real = await importOriginal<typeof import('@trigger.dev/sdk')>();
  return { ...real, tasks: { ...real.tasks, trigger } };
});

// The per-install ceiling alerts through the error report: watch it.
const reported = vi.hoisted(() => vi.fn());
vi.mock('@classmoji/utils/error-report', async importOriginal => {
  const real = await importOriginal<typeof import('@classmoji/utils/error-report')>();
  return {
    ...real,
    reportError: (...args: Parameters<typeof real.reportError>) => {
      reported(...args);
      return real.reportError(...args);
    },
  };
});

const PASSWORD = 'correct horse battery staple 42';

describe.skipIf(!RUN)('LTI link screen (real database)', async () => {
  const harness = makeHarness(keysByUrl);
  // Whose LMS login is linked is ltiLinkName.integration.test.ts's; here it is always answered.
  const h = { ...harness, postJson: harness.postJsonAnswering };
  const { db, launch: ltiLaunch, server } = await h.m();
  const ltiLink = await import('@classmoji/services/lti-link');
  const { ADDRESS_CODE_LIMITS } = await import('@classmoji/services/address-code');
  const passwordHash = await hashPassword(PASSWORD);

  let owner: { id: string };
  let install: FakeInstall;
  let classroom: { id: string; slug: string; name: string };
  let courseKey: string;
  let link: { id: string };

  afterAll(() => h.cleanup());
  afterEach(() => trigger.mockClear());

  /** A fresh learner `sub`. */
  const learner = () => `learner-${randomBytes(4).toString('hex')}`;

  /** A set-up Classmoji account with a password (address verified). */
  async function account(options: { verified?: boolean; login?: string } = {}) {
    const user = await h.createUser('Linker');
    await db.user.update({
      where: { id: user.id },
      data: { emailVerified: options.verified ?? true },
    });
    await db.account.create({
      data: {
        user_id: user.id,
        provider_id: 'credential',
        account_id: user.id,
        password: passwordHash,
      },
    });
    if (options.login) {
      await db.account.create({
        data: {
          user_id: user.id,
          provider_id: 'github',
          account_id: `gh-${randomUUID()}`,
          username: options.login,
        },
      });
    }
    return db.user.findUniqueOrThrow({ where: { id: user.id } });
  }

  const where = (response: Response) => response.headers.get('location') ?? '';
  const stateOf = (location: string) => new URL(location, WEBAPP).searchParams.get('state')!;
  /** Makes the launch claims a stored state carries older than they may be. */
  async function ageStateClaims(kind: string, stateId: string) {
    const { LAUNCH_CLAIMS_MAX_AGE_MS } = await import('@classmoji/services/lti-claims');
    const identifier = `lti:${kind}:${ltiLaunch.ltiHmac(kind, stateId)}`;
    const row = await db.verification.findFirstOrThrow({ where: { identifier } });
    type Aged = { verifiedAt: number };
    const value = JSON.parse(row.value) as {
      data: { claims?: Aged; linked?: { claims: Aged } };
    };
    // A staff landing carries them as `linked.claims`, every other state as `claims`.
    const claims = value.data.claims ?? value.data.linked!.claims;
    claims.verifiedAt = Date.now() - LAUNCH_CLAIMS_MAX_AGE_MS - 1000;
    await db.verification.update({ where: { id: row.id }, data: { value: JSON.stringify(value) } });
  }
  const linkCookie = (jar: Jar) => decodeURIComponent(jar.get('classmoji.lti_link') ?? '');

  /** A launch to the link screen: the jar, its state id and nonce. */
  async function toLinkScreen(sub: string, jar = new Jar()) {
    const response = await h.launch(jar, install, { sub, email: `${sub}@lms.example` });
    expect(where(response)).toMatch(/^\/lti\/link\?state=/);
    const stateId = stateOf(where(response));
    const cookie = ltiLink.parseLinkCookie(linkCookie(jar));
    expect(cookie?.stateId).toBe(stateId);
    return { jar, stateId, nonce: cookie!.nonce };
  }

  /** better-auth's password sign-in from the link screen. */
  async function signInFromLink(jar: Jar, email: string, stateId: string, password = PASSWORD) {
    return h.postJson(jar, '/sign-in/email', {
      email,
      password,
      callbackURL: `/lti/link?state=${stateId}`,
    });
  }

  /** The 8-digit code of the last `send_email` to `to`. */
  function lastCodeTo(to: string) {
    const call = trigger.mock.calls
      .filter(c => c[0] === 'send_email' && (c[1] as { to: string }).to === to)
      .at(-1);
    const html = (call?.[1] as { html?: string } | undefined)?.html ?? '';
    return /letter-spacing:6px;">(\d{8})</.exec(html)?.[1] ?? null;
  }

  /** The create path's code to `to`, once its send (not awaited) has gone out. */
  function codeSentTo(to: string) {
    return vi.waitFor(() => {
      const code = lastCodeTo(to);
      if (!code) throw new Error(`no code to ${to} yet`);
      return code;
    });
  }

  async function json(response: Response) {
    return (await response.json()) as Record<string, unknown>;
  }

  let lmsOnly: { contextId: string } | null = null;
  /** An LMS-only course on the same install, made once: its launches open launch-only accounts. */
  async function lmsOnlyCourse() {
    if (lmsOnly) return lmsOnly;
    const room = await h.createClassroom(owner.id, { mode: 'lms_only' });
    const contextId = `lms-only-${randomBytes(3).toString('hex')}`;
    await h.createLink(install, room.id, {
      courseKey: (await h.claimsFor(install, { contextId })).courseKey,
      boundBy: owner.id,
      mode: 'lms_only',
    });
    lmsOnly = { contextId };
    return lmsOnly;
  }

  /** A learner's launch session from the LMS-only course, in `jar`: its token and user. */
  async function launchSession(jar: Jar) {
    const { contextId } = await lmsOnlyCourse();
    const sub = learner();
    expect(where(await h.launch(jar, install, { sub, contextId }))).toMatch(/^\/student\//);
    const token = jar.sessionToken()!;
    const userId = (await h.userOfKey(await h.userKey(install.platform, sub)))!;
    expect((await db.session.findUniqueOrThrow({ where: { token } })).user_id).toBe(userId);
    return { sub, token, userId, contextId };
  }

  beforeAll(async () => {
    owner = await h.createUser('Link owner');
    const platform = await h.createPlatform({ kind: 'canvas' });
    install = await h.createInstall(platform, { registeredBy: owner.id });
    classroom = await h.createClassroom(owner.id, { mode: 'classmoji', name: 'Linking 101' });
    courseKey = (await h.claimsFor(install)).courseKey;
    link = await h.createLink(install, classroom.id, {
      courseKey,
      boundBy: owner.id,
      mode: 'classmoji',
    });
  });

  describe('where a launch leads', () => {
    it('a learner with no pairing gets the link screen, with a state and a nonce cookie', async () => {
      const sub = learner();
      const { jar, stateId, nonce } = await toLinkScreen(sub);
      const state = await ltiLink.readLink(stateId, nonce);
      expect(state?.classroomId).toBe(classroom.id);
      expect(state?.linkId).toBe(link.id);
      // Bound to the nonce: another browser's cookie reads nothing.
      expect(await ltiLink.readLink(stateId, randomBytes(32).toString('base64url'))).toBeNull();
      expect(jar.sessionToken()).toBeNull();
    });

    it('a Classmoji-accounts class on another platform kind never links', async () => {
      const platform = await h.createPlatform({ kind: 'coursera' });
      const other = await h.createInstall(platform, { registeredBy: owner.id });
      const room = await h.createClassroom(owner.id, { mode: 'classmoji' });
      await h.createLink(other, room.id, {
        courseKey: (await h.claimsFor(other)).courseKey,
        boundBy: owner.id,
        mode: 'classmoji',
      });
      const sub = `x-${randomBytes(3).toString('hex')}`;
      const response = await h.launch(new Jar(), other, { sub });
      expect(where(response)).toBe('/lti/notice?reason=not_set_up');
    });
  });

  describe('the link session', () => {
    it('a password sign-in naming the link screen is stamped and reaches nothing else', async () => {
      const sub = learner();
      const user = await account();
      const { jar, stateId, nonce } = await toLinkScreen(sub);
      const response = await signInFromLink(jar, user.email!, stateId);
      expect(response.status).toBe(200);
      const token = jar.sessionToken()!;
      const row = await db.session.findUniqueOrThrow({ where: { token } });
      expect(row.lti_link_nonce).toBe(ltiLink.linkSessionMark(nonce));
      expect(row.lti_classroom_id).toBe(classroom.id);
      expect(row.lti_course_link_id).toBe(link.id);
      expect(row.expires_at.getTime()).toBeLessThanOrEqual(Date.now() + ltiLink.LINK_STATE_TTL_MS);
      // No lasting cookie, no cookie cache, and `dont_remember`.
      const cookies = response.headers.getSetCookie();
      const tokenCookie = cookies.filter(c => c.startsWith('classmoji.session_token=')).at(-1)!;
      expect(tokenCookie).not.toMatch(/max-age/i);
      expect(cookies.some(c => /^classmoji\.dont_remember=[^;]+/.test(c))).toBe(true);
      expect(
        cookies.some(c => c.startsWith('classmoji.session_data=') && !/max-age=0/i.test(c))
      ).toBe(false);

      // /get-session answers no session; other better-auth paths refuse it.
      const got = await h.follow(jar, '/api/auth/get-session');
      expect(await got.json()).toBeNull();
      const renamed = await h.postJson(jar, '/update-user', { name: 'Renamed' });
      expect(renamed.status).toBe(403);
      expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).name).not.toBe(
        'Renamed'
      );
      // The app's session reader sees no one, and leaves the row for the flow.
      const request = new Request(`${WEBAPP}/`, { headers: { cookie: jar.header() } });
      expect(await server.getAuthSession(request, { allowConfined: true })).toBeNull();
      expect(await server.getAuthSession(request)).toBeNull();
      expect(await ltiLaunch.liveConfinedSession(row.id)).toBeNull();
      expect(await db.session.findUnique({ where: { id: row.id } })).not.toBeNull();
      // No MCP or Ask Moji token, and no app connection, comes from it.
      const { mintMcpAccessToken } = await import('../mcpToken.ts');
      await expect(mintMcpAccessToken(user.id, { confinedSessionId: row.id })).rejects.toThrow();
      const consent = await h.postJson(jar, '/oauth2/consent', { accept: true });
      expect(consent.status).toBe(403);
    });

    it('a sign-in naming a state the cookie does not hold is refused, and makes no session', async () => {
      const sub = learner();
      const user = await account();
      const { stateId } = await toLinkScreen(sub);
      const stranger = new Jar();
      const response = await signInFromLink(stranger, user.email!, stateId);
      expect(response.status).toBe(403);
      expect(stranger.sessionToken()).toBeNull();
      expect(await db.session.count({ where: { user_id: user.id } })).toBe(0);
    });

    it('a sign-up naming a state the cookie does not hold is refused', async () => {
      const sub = learner();
      const { stateId } = await toLinkScreen(sub);
      const email = `new-${randomUUID()}@example.test`;
      const response = await h.postJson(new Jar(), '/sign-up/email', {
        email,
        password: PASSWORD,
        name: 'New',
        callbackURL: `/lti/link?state=${stateId}`,
      });
      expect(response.status).toBe(403);
      expect(await db.user.count({ where: { email } })).toBe(0);
    });
  });

  /** better-auth's email sign-up from the link screen (the create path). */
  const signUp = (jar: Jar, stateId: string, email: string) =>
    h.postJson(jar, '/sign-up/email', {
      email,
      password: PASSWORD,
      name: 'New Learner',
      callbackURL: `/lti/link?state=${stateId}`,
    });

  describe('the create path', () => {
    it('an email sign-up, then one code: verifies, finishes the account and links it', async () => {
      const sub = learner();
      const { jar, stateId, nonce } = await toLinkScreen(sub);
      const email = `new-${randomUUID()}@example.test`;
      expect((await signUp(jar, stateId, email)).status).toBe(200);
      const made = await db.user.findFirstOrThrow({ where: { email } });
      h.track('users', made.id);
      expect(made.emailVerified).toBe(false);
      expect(jar.sessionToken()).toBeNull();

      const sent = await json(await h.postJson(jar, '/lti/link/code/send', { state: stateId }));
      expect(sent).toEqual({ sent: true, maskedAddress: `ne…@example.test` });
      // The create path's send is not awaited (its timing tells nothing).
      const code = await codeSentTo(email);
      expect(code).toMatch(/^\d{8}$/);
      const opened = await json(
        await h.postJson(jar, '/lti/link/code/verify', { state: stateId, code })
      );
      expect(String(opened.redirect)).toMatch(/^\/student\//);
      const finished = await db.user.findUniqueOrThrow({ where: { id: made.id } });
      expect(finished.emailVerified).toBe(true);
      expect(await db.subscription.count({ where: { user_id: made.id, tier: 'FREE' } })).toBe(1);
      const key = await h.userKey(install.platform, sub);
      expect(
        await db.ltiClassroomIdentity.findFirst({
          where: { classroom_id: classroom.id, user_key: key, user_id: made.id },
        })
      ).not.toBeNull();
      const confined = await db.session.findUniqueOrThrow({
        where: { token: jar.sessionToken()! },
      });
      expect(confined.lti_classroom_id).toBe(classroom.id);
      expect(await ltiLink.readLink(stateId, nonce)).toBeNull();
    });

    it('answers the code step byte for byte the same whether or not an account holds the address', async () => {
      const taken = await account();
      const answers: string[][] = [];
      for (const email of [taken.email!, `free-${randomUUID()}@example.test`]) {
        const sub = learner();
        const { jar, stateId } = await toLinkScreen(sub);
        await signUp(jar, stateId, email);
        const sent = await h.postJson(jar, '/lti/link/code/send', { state: stateId });
        const wrong = await h.postJson(jar, '/lti/link/code/verify', {
          state: stateId,
          code: '00000000',
        });
        // Same masked shape for both addresses: compare with the address part replaced.
        answers.push([
          String(sent.status),
          (await sent.text()).replace(/"maskedAddress":"[^"]*"/, '"maskedAddress":"X"'),
          String(wrong.status),
          await wrong.text(),
        ]);
      }
      expect(answers[0]).toEqual(answers[1]);
      // Nothing went to the address of the account that holds it.
      expect(lastCodeTo(taken.email!)).toBeNull();
      // And it is never linked.
      expect(await db.ltiClassroomIdentity.count({ where: { user_id: taken.id } })).toBe(0);
    });

    it('never sends to or finishes an unverified account with no sign-in method it did not strip', async () => {
      const bare = await h.createUser('No sign-in');
      const row = await db.user.update({
        where: { id: bare.id },
        data: { emailVerified: false },
      });
      const { jar, stateId } = await toLinkScreen(learner());
      expect((await signUp(jar, stateId, row.email!)).status).toBe(200);
      const sent = await json(await h.postJson(jar, '/lti/link/code/send', { state: stateId }));
      expect(sent.sent).toBe(true);
      // The send is not awaited: give one the time it would take.
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(lastCodeTo(row.email!)).toBeNull();
      const wrong = await json(
        await h.postJson(jar, '/lti/link/code/verify', { state: stateId, code: '00000000' })
      );
      expect(wrong.redirect).toBeUndefined();
      expect((await db.user.findUniqueOrThrow({ where: { id: bare.id } })).emailVerified).toBe(
        false
      );
      expect(await db.ltiClassroomIdentity.count({ where: { user_id: bare.id } })).toBe(0);
    });

    it.each([
      { way: 'a Github account in a class', git: true, inClass: true, outcome: 'moved' },
      { way: 'a Github account in no class', git: true, inClass: false, outcome: 'released' },
      { way: 'an LMS login', git: false, inClass: false, outcome: 'moved' },
    ])(
      'an address held unconfirmed on $way goes to a new account, which is linked, once the code proves it',
      async ({ git, inClass, outcome }) => {
        const holder = await h.createUser('Elsewhere');
        const { email } = await db.user.update({
          where: { id: holder.id },
          data: { emailVerified: false },
        });
        const wayIn = await db.account.create({
          data: git
            ? {
                user_id: holder.id,
                provider_id: 'github',
                account_id: `gh-${randomUUID()}`,
                username: `gh-${randomBytes(3).toString('hex')}`,
              }
            : { user_id: holder.id, provider_id: 'lti-linked', account_id: `k-${randomUUID()}` },
        });
        if (inClass) {
          const other = await h.createClassroom(owner.id);
          await db.classroomMembership.create({
            data: { classroom_id: other.id, user_id: holder.id, role: 'ASSISTANT' },
          });
        }
        const { jar, stateId } = await toLinkScreen(learner());
        expect((await signUp(jar, stateId, email!)).status).toBe(200);
        await h.postJson(jar, '/lti/link/code/send', { state: stateId });
        const code = await codeSentTo(email!);
        // Nothing moves before the right code.
        const wrong = await json(
          await h.postJson(jar, '/lti/link/code/verify', { state: stateId, code: '00000000' })
        );
        expect(wrong).toMatchObject({ refused: 'wrong_code', final: false });
        expect((await db.user.findUniqueOrThrow({ where: { id: holder.id } })).email).toBe(email);

        const opened = await json(
          await h.postJson(jar, '/lti/link/code/verify', { state: stateId, code })
        );
        expect(String(opened.redirect)).toMatch(/^\/student\//);
        // Said only of an account whose classes Github still opens.
        expect(opened.classesWith).toBe(inClass ? 'github' : undefined);
        const finished = await db.user.findUniqueOrThrow({ where: { email: email! } });
        h.track('users', finished.id);
        expect(finished).toMatchObject({ emailVerified: true, name: 'New Learner' });
        expect(finished.id).not.toBe(holder.id);
        expect(await db.ltiClassroomIdentity.count({ where: { user_id: finished.id } })).toBe(1);

        // The account it was on: no address, never linked here, its class and way in kept.
        expect(await db.user.findUniqueOrThrow({ where: { id: holder.id } })).toMatchObject({
          email: null,
          emailVerified: false,
        });
        expect(await db.ltiClassroomIdentity.count({ where: { user_id: holder.id } })).toBe(0);
        expect(await db.classroomMembership.count({ where: { user_id: holder.id } })).toBe(
          inClass ? 1 : 0
        );
        expect(await db.account.count({ where: { id: wayIn.id } })).toBe(
          outcome === 'moved' ? 1 : 0
        );
        const rows = await db.platformAuditLog.findMany({ where: { target_id: holder.id } });
        expect(rows.map(row => [row.action, (row.data as { outcome?: string }).outcome])).toEqual([
          ['address.proven', outcome],
        ]);
        expect(await db.platformAuditLog.count({ where: { target_id: finished.id } })).toBe(0);
      }
    );

    it('a finish that fails after the address moved is tried again with a new code', async () => {
      const holder = await h.createUser('Elsewhere');
      const { email } = await db.user.update({
        where: { id: holder.id },
        data: { emailVerified: false },
      });
      await db.account.create({
        data: {
          user_id: holder.id,
          provider_id: 'gitlab',
          account_id: `gl-${randomUUID()}`,
          username: `gl-${randomBytes(3).toString('hex')}`,
        },
      });
      await db.classroomMembership.create({
        data: { classroom_id: classroom.id, user_id: holder.id, role: 'STUDENT' },
      });
      const { jar, stateId, nonce } = await toLinkScreen(learner());
      expect((await signUp(jar, stateId, email!)).status).toBe(200);
      await h.postJson(jar, '/lti/link/code/send', { state: stateId });
      const first = (await codeSentTo(email!))!;

      const { applyProvenAddress } = await import('../addressProof.ts');
      const addressProof = {
        moves: async () => true,
        settle: async (address: string, store: Parameters<typeof applyProvenAddress>[3]) =>
          (await applyProvenAddress(db, address, 'user', store))?.changes.newUserId ?? null,
      };
      // The finish's own transaction fails; the move's does not go through this client.
      const failing = new Proxy(db, {
        get: (target, prop) => {
          if (prop === '$transaction') return () => Promise.reject(new Error('finish failed'));
          const value = Reflect.get(target, prop) as unknown;
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as typeof db;
      const state = (await ltiLink.readLink(stateId, nonce))!;
      const step = { stateId, nonce, state, ip: null, token: 'unused', userAgent: null };
      await expect(
        ltiLink.verifyCreateCode({ ...step, code: first, addressProof }, failing)
      ).rejects.toThrow('finish failed');
      const made = await db.user.findUniqueOrThrow({ where: { email: email! } });
      h.track('users', made.id);
      expect(made).toMatchObject({ emailVerified: false });
      expect(made.id).not.toBe(holder.id);

      await h.postJson(jar, '/lti/link/code/send', { state: stateId });
      const second = await vi.waitFor(() => {
        const code = lastCodeTo(email!);
        if (!code || code === first) throw new Error('no new code yet');
        return code;
      });
      const opened = await json(
        await h.postJson(jar, '/lti/link/code/verify', { state: stateId, code: second })
      );
      expect(String(opened.redirect)).toMatch(/^\/student\//);
      expect(opened.classesWith).toBe('gitlab');
      expect(await db.ltiClassroomIdentity.count({ where: { user_id: made.id } })).toBe(1);
    });

    it('moves nothing when what is stored with the move fails', async () => {
      const holder = await h.createUser('Elsewhere');
      const { email } = await db.user.update({
        where: { id: holder.id },
        data: { emailVerified: false },
      });
      await db.account.create({
        data: { user_id: holder.id, provider_id: 'lti-linked', account_id: `k-${randomUUID()}` },
      });
      const { applyProvenAddress } = await import('../addressProof.ts');
      await expect(
        applyProvenAddress(db, email!, 'user', async () => {
          throw new Error('ended');
        })
      ).rejects.toThrow('ended');
      expect(await db.user.findUniqueOrThrow({ where: { email: email! } })).toMatchObject({
        id: holder.id,
      });
    });

    it('finishes a password-only account found at the address once its password is gone', async () => {
      // Made elsewhere (an earlier attempt, or by someone who knows the
      // address): the sign-up removes its password, so no one keeps a way in.
      const elsewhere = await account({ verified: false });
      const sub = learner();
      const { jar, stateId } = await toLinkScreen(sub);
      expect((await signUp(jar, stateId, elsewhere.email!)).status).toBe(200);
      expect(await db.account.count({ where: { user_id: elsewhere.id } })).toBe(0);
      await h.postJson(jar, '/lti/link/code/send', { state: stateId });
      const code = await codeSentTo(elsewhere.email!);
      const opened = await json(
        await h.postJson(jar, '/lti/link/code/verify', { state: stateId, code })
      );
      expect(String(opened.redirect)).toMatch(/^\/student\//);
      const after = await db.user.findUniqueOrThrow({ where: { id: elsewhere.id } });
      expect(after.emailVerified).toBe(true);
      // Its only Account now is the LMS link: no password survived.
      const accounts = await db.account.findMany({ where: { user_id: elsewhere.id } });
      expect(accounts.map(a => a.provider_id)).toEqual(['lti-linked']);
    });

    it('never finishes a stripped account that has a sign-in method again (a reset that failed, or one added since)', async () => {
      const elsewhere = await account({ verified: false });
      const sub = learner();
      const { jar, stateId } = await toLinkScreen(sub);
      expect((await signUp(jar, stateId, elsewhere.email!)).status).toBe(200);
      await db.account.create({
        data: {
          user_id: elsewhere.id,
          provider_id: 'credential',
          account_id: elsewhere.id,
          password: passwordHash,
        },
      });
      await h.postJson(jar, '/lti/link/code/send', { state: stateId });
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(lastCodeTo(elsewhere.email!)).toBeNull();
      const after = await db.user.findUniqueOrThrow({ where: { id: elsewhere.id } });
      expect(after.emailVerified).toBe(false);
    });

    it('a sign-up begun under one launch finishes under the next', async () => {
      const sub = learner();
      const first = await toLinkScreen(sub);
      const email = `relaunch-${randomUUID()}@example.test`;
      expect((await signUp(first.jar, first.stateId, email)).status).toBe(200);
      const made = await db.user.findFirstOrThrow({ where: { email } });
      h.track('users', made.id);
      // The learner opens the class from Canvas again: a new state.
      const second = await toLinkScreen(sub, first.jar);
      expect(second.stateId).not.toBe(first.stateId);
      expect((await signUp(second.jar, second.stateId, email)).status).toBe(200);
      await h.postJson(second.jar, '/lti/link/code/send', { state: second.stateId });
      const code = await codeSentTo(email);
      const opened = await json(
        await h.postJson(second.jar, '/lti/link/code/verify', { state: second.stateId, code })
      );
      expect(String(opened.redirect)).toMatch(/^\/student\//);
      expect((await db.user.findUniqueOrThrow({ where: { id: made.id } })).emailVerified).toBe(
        true
      );
    });

    it('a second sign-up for the same address in the same state still finishes that account', async () => {
      const sub = learner();
      const { jar, stateId } = await toLinkScreen(sub);
      const email = `again-${randomUUID()}@example.test`;
      expect((await signUp(jar, stateId, email)).status).toBe(200);
      const made = await db.user.findFirstOrThrow({ where: { email } });
      h.track('users', made.id);
      // The second one makes no account: it resets the first one's password.
      expect((await signUp(jar, stateId, email)).status).toBe(200);
      expect(await db.user.count({ where: { email } })).toBe(1);
      expect(await db.account.count({ where: { user_id: made.id } })).toBe(0);
      await h.postJson(jar, '/lti/link/code/send', { state: stateId });
      const code = await codeSentTo(email);
      const opened = await json(
        await h.postJson(jar, '/lti/link/code/verify', { state: stateId, code })
      );
      expect(String(opened.redirect)).toMatch(/^\/student\//);
      expect((await db.user.findUniqueOrThrow({ where: { id: made.id } })).emailVerified).toBe(
        true
      );
    });

    it('answers every wrong code on one screen the same, up to the key’s limit, whether or not an account holds the address', async () => {
      const taken = await account();
      const { max } = ltiLaunch.LTI_LIMITS.link_create_verify;
      const answers: string[][] = [];
      for (const email of [taken.email!, `tries-${randomUUID()}@example.test`]) {
        const sub = learner();
        const { jar, stateId, nonce } = await toLinkScreen(sub);
        await signUp(jar, stateId, email);
        const made = await db.user.findFirst({ where: { email, NOT: { id: taken.id } } });
        if (made) h.track('users', made.id);
        await h.postJson(jar, '/lti/link/code/send', { state: stateId });
        // A wrong code leaves the screen asking again; the key's limit ends it.
        const seen: string[] = [];
        for (let i = 0; i <= max; i += 1) {
          const wrong = await h.postJson(jar, '/lti/link/code/verify', {
            state: stateId,
            code: '00000000',
          });
          seen.push(`${wrong.status} ${await wrong.text()}`);
        }
        expect(await ltiLink.readLink(stateId, nonce)).toBeNull();
        answers.push(seen);
      }
      expect(answers[0]).toEqual(answers[1]);
      for (const answer of answers[0]!.slice(0, max)) {
        expect(JSON.parse(answer.slice(4))).toMatchObject({ refused: 'wrong_code', final: false });
      }
      expect(JSON.parse(answers[0]!.at(-1)!.slice(4))).toMatchObject({
        refused: 'too_many_tries',
        final: true,
      });
    });

    it('on the create path, a wrong code keeps the link and the right one then opens the class', async () => {
      const sub = learner();
      const { jar, stateId } = await toLinkScreen(sub);
      const email = `retry-${randomUUID()}@example.test`;
      expect((await signUp(jar, stateId, email)).status).toBe(200);
      h.track('users', (await db.user.findFirstOrThrow({ where: { email } })).id);
      await h.postJson(jar, '/lti/link/code/send', { state: stateId });
      const code = await codeSentTo(email);
      const wrong = await json(
        await h.postJson(jar, '/lti/link/code/verify', { state: stateId, code: '00000000' })
      );
      expect(wrong).toMatchObject({ refused: 'wrong_code', final: false });
      const opened = await json(
        await h.postJson(jar, '/lti/link/code/verify', { state: stateId, code })
      );
      expect(String(opened.redirect)).toMatch(/^\/student\//);
    });

    it('a wrong password answers the same bytes for an existing and a missing address', async () => {
      const sub = learner();
      const user = await account();
      const { jar, stateId } = await toLinkScreen(sub);
      const existing = await signInFromLink(jar, user.email!, stateId, 'wrong password 123456');
      const missing = await signInFromLink(
        jar,
        `nobody-${randomUUID()}@example.test`,
        stateId,
        'wrong password 123456'
      );
      expect(existing.status).toBe(missing.status);
      expect(await existing.text()).toBe(await missing.text());
    });
  });

  describe('the create path never finishes an account someone has used', () => {
    let clientId = '';

    beforeAll(async () => {
      clientId = `lti-link-test-${randomBytes(4).toString('hex')}`;
      await db.oauthClient.create({ data: { clientId, name: 'An MCP client', scopes: [] } });
    });

    afterAll(async () => {
      if (clientId) await db.oauthClient.deleteMany({ where: { clientId } });
    });

    // What an MCP client connected through the authorization server leaves.
    const appConnection = {
      consent: (userId: string) =>
        db.oauthConsent.create({ data: { clientId, userId, scopes: ['openid'] } }),
      refreshToken: (userId: string) =>
        db.oauthRefreshToken.create({
          data: {
            clientId,
            userId,
            token: `rt-${randomUUID()}`,
            expiresAt: new Date(Date.now() + 86_400_000),
          },
        }),
      accessToken: (userId: string) =>
        db.oauthAccessToken.create({
          data: {
            clientId,
            userId,
            token: `at-${randomUUID()}`,
            expiresAt: new Date(Date.now() + 3_600_000),
          },
        }),
    };

    /** A real sign-in's session (better-auth's own create, so its hooks run), then signed out. */
    async function signedInOnce(userId: string) {
      const ctx = await server.auth.$context;
      const session = await ctx.internalAdapter.createSession(userId);
      await vi.waitFor(async () => {
        const row = await db.user.findUniqueOrThrow({ where: { id: userId } });
        if (!row.first_sign_in_at) throw new Error('first sign-in not recorded yet');
      });
      await ctx.internalAdapter.deleteSession(session.token);
    }

    /** The learner's create path for the account's address: whether a code went out and it finished. */
    async function learnerSignsUp(email: string) {
      const sub = learner();
      const { jar, stateId } = await toLinkScreen(sub);
      expect((await signUp(jar, stateId, email)).status).toBe(200);
      await h.postJson(jar, '/lti/link/code/send', { state: stateId });
      await new Promise(resolve => setTimeout(resolve, 300));
      const code = lastCodeTo(email);
      const verify = await h.postJson(jar, '/lti/link/code/verify', {
        state: stateId,
        code: code ?? '00000000',
      });
      return { code, verify: await json(verify), sub };
    }

    it('the takeover: an unverified account its maker used, then stripped by the learner’s sign-up, is never finished', async () => {
      // The attacker: an unverified password account at the learner's address,
      // a sign-in (a Github identity reporting that address, since unlinked),
      // an MCP client connected, a Gitlab connection, a subscription, a
      // Stripe customer; then signed out. Only the password is left as a
      // sign-in method, so the learner's sign-up strips it.
      const attacker = await account({ verified: false });
      await db.user.update({ where: { id: attacker.id }, data: { name: 'Attacker' } });
      await signedInOnce(attacker.id);
      await appConnection.consent(attacker.id);
      await appConnection.refreshToken(attacker.id);
      await appConnection.accessToken(attacker.id);
      await db.gitLabConnection.create({
        data: {
          user_id: attacker.id,
          gitlab_user_id: `gl-${randomUUID()}`,
          gitlab_username: 'attacker',
          access_token: 'sealed',
        },
      });
      await db.subscription.create({ data: { user_id: attacker.id, tier: 'FREE' } });
      await db.user.update({
        where: { id: attacker.id },
        data: { stripe_customer_id: `cus_${randomBytes(6).toString('hex')}` },
      });

      const { code, verify, sub } = await learnerSignsUp(attacker.email!);
      // The sign-up stripped the password; nothing was sent or finished.
      expect(await db.account.count({ where: { user_id: attacker.id } })).toBe(0);
      expect(code).toBeNull();
      expect(verify.redirect).toBeUndefined();
      const after = await db.user.findUniqueOrThrow({ where: { id: attacker.id } });
      expect(after.emailVerified).toBe(false);
      const key = await h.userKey(install.platform, sub);
      expect(
        await db.ltiClassroomIdentity.count({ where: { user_key: key, user_id: attacker.id } })
      ).toBe(0);
      expect(
        await db.account.count({ where: { user_id: attacker.id, provider_id: 'lti-linked' } })
      ).toBe(0);
    });

    // Each trace alone keeps a stripped account from being finished.
    const traces: [string, (userId: string) => Promise<unknown>][] = [
      ['a past sign-in', signedInOnce],
      ['an OAuth consent', id => appConnection.consent(id)],
      ['an OAuth refresh token', id => appConnection.refreshToken(id)],
      ['an OAuth access token', id => appConnection.accessToken(id)],
      [
        'an internal agent token',
        id =>
          db.mcpInternalToken.create({
            data: {
              user_id: id,
              token_hash: `h-${randomUUID()}`,
              client_id: 'classmoji-ask-moji',
              scopes: [],
              expires_at: new Date(Date.now() + 60_000),
            },
          }),
      ],
      [
        'a Gitlab connection',
        id =>
          db.gitLabConnection.create({
            data: {
              user_id: id,
              gitlab_user_id: `gl-${randomUUID()}`,
              gitlab_username: 'someone',
              access_token: 'sealed',
            },
          }),
      ],
      ['a subscription', id => db.subscription.create({ data: { user_id: id, tier: 'FREE' } })],
      [
        'a Stripe customer',
        id =>
          db.user.update({
            where: { id },
            data: { stripe_customer_id: `cus_${randomBytes(6).toString('hex')}` },
          }),
      ],
    ];
    for (const [label, leave] of traces) {
      it(`a stripped account with ${label} gets no code and is never finished`, async () => {
        const holder = await account({ verified: false });
        await leave(holder.id);
        const { code, verify } = await learnerSignsUp(holder.email!);
        expect(code).toBeNull();
        expect(verify.redirect).toBeUndefined();
        expect((await db.user.findUniqueOrThrow({ where: { id: holder.id } })).emailVerified).toBe(
          false
        );
      });
    }

    it('a trace left after the code went out refuses the finish (checked again when verifying)', async () => {
      const holder = await account({ verified: false });
      const sub = learner();
      const { jar, stateId } = await toLinkScreen(sub);
      expect((await signUp(jar, stateId, holder.email!)).status).toBe(200);
      await h.postJson(jar, '/lti/link/code/send', { state: stateId });
      const code = await codeSentTo(holder.email!);
      await appConnection.consent(holder.id);
      const verify = await json(
        await h.postJson(jar, '/lti/link/code/verify', { state: stateId, code })
      );
      expect(verify.redirect).toBeUndefined();
      // The right code, but the account can no longer be finished: the link
      // ends, and the message sends no one to a sign-in on this screen.
      expect(verify).toMatchObject({ refused: 'address_taken', final: true });
      expect(String(verify.message)).not.toMatch(/sign in/i);
      expect((await db.user.findUniqueOrThrow({ where: { id: holder.id } })).emailVerified).toBe(
        false
      );
    });

    it('a stripped account the learner finishes takes the name the learner typed, not its maker’s', async () => {
      const holder = await account({ verified: false });
      await db.user.update({ where: { id: holder.id }, data: { name: 'Someone Else' } });
      const sub = learner();
      const { jar, stateId } = await toLinkScreen(sub);
      expect((await signUp(jar, stateId, holder.email!)).status).toBe(200);
      await h.postJson(jar, '/lti/link/code/send', { state: stateId });
      const code = await codeSentTo(holder.email!);
      const opened = await json(
        await h.postJson(jar, '/lti/link/code/verify', { state: stateId, code })
      );
      expect(String(opened.redirect)).toMatch(/^\/student\//);
      const after = await db.user.findUniqueOrThrow({ where: { id: holder.id } });
      expect(after.emailVerified).toBe(true);
      expect(after.name).toBe('New Learner');
    });
  });

  describe('the link endpoints refuse', () => {
    it('no session, another user’s full session, a confined session, no cookie', async () => {
      // Each refusal ends its link screen: a fresh one for each.
      for (const path of ['/lti/link/code/send', '/lti/link/confirm', '/lti/link/code/verify']) {
        const { jar, stateId } = await toLinkScreen(learner());
        const none = await json(await h.postJson(jar, path, { state: stateId, code: '12345678' }));
        expect(none).toMatchObject({ refused: 'not_signed_in', final: true });
      }

      // A full session (not made by this link screen) is not the link session.
      const { jar, stateId } = await toLinkScreen(learner());
      const other = await account();
      await h.signIn(jar, other.id);
      const full = await json(await h.postJson(jar, '/lti/link/code/send', { state: stateId }));
      expect(full.refused).toBe('not_signed_in');
      expect(trigger).not.toHaveBeenCalled();

      // A stale or foreign cookie: the state is not this browser's.
      const live = await toLinkScreen(learner());
      const stranger = new Jar();
      const foreign = await json(
        await h.postJson(stranger, '/lti/link/code/send', { state: live.stateId })
      );
      expect(foreign.refused).toBe('expired');
      // The state stays for the browser that holds it.
      expect(await ltiLink.readLink(live.stateId, live.nonce)).not.toBeNull();
    });

    it('a link session of View as is never stamped', async () => {
      const { linkStampFor } = await import('../lti/linkHooks.ts');
      expect(await linkStampFor({ path: '/sign-in/email' }, { impersonated: true })).toBeNull();
    });
  });

  describe('the code and the confirm', () => {
    it('links the signed-in account: code to its address, confirm pairs, enrols and ends the flow', async () => {
      const sub = learner();
      const user = await account({ login: `octo-${randomBytes(2).toString('hex')}` });
      const { jar, stateId, nonce } = await toLinkScreen(sub);
      await signInFromLink(jar, user.email!, stateId);
      const linkToken = jar.sessionToken()!;

      const sent = await json(await h.postJson(jar, '/lti/link/code/send', { state: stateId }));
      expect(sent.sent).toBe(true);
      const code = lastCodeTo(user.email!);
      expect(code).toMatch(/^\d{8}$/);

      const verified = await json(
        await h.postJson(jar, '/lti/link/code/verify', { state: stateId, code })
      );
      expect(verified.verified).toBe(true);

      const confirmed = await h.postJson(jar, '/lti/link/confirm', { state: stateId });
      const body = await json(confirmed);
      expect(typeof body.redirect).toBe('string');
      const key = await h.userKey(install.platform, sub);
      // The pairing, the linked Account, the enrolment.
      expect(
        await db.ltiClassroomIdentity.findFirst({
          where: { classroom_id: classroom.id, user_key: key, user_id: user.id },
        })
      ).not.toBeNull();
      expect(
        await db.account.findFirst({
          where: { provider_id: 'lti-linked', account_id: key, user_id: user.id },
        })
      ).not.toBeNull();
      expect(
        await db.classroomMembership.findFirst({
          where: { classroom_id: classroom.id, user_id: user.id, role: 'STUDENT' },
        })
      ).toMatchObject({ has_accepted_invite: true });
      // The link session, the state and its cookie end; a confined session opens.
      expect(await db.session.findUnique({ where: { token: linkToken } })).toBeNull();
      expect(await ltiLink.readLink(stateId, nonce)).toBeNull();
      expect(jar.get('classmoji.lti_link')).toBeUndefined();
      const confined = await db.session.findUniqueOrThrow({
        where: { token: jar.sessionToken()! },
      });
      expect(confined.lti_classroom_id).toBe(classroom.id);
      expect(confined.lti_link_nonce).toBeNull();
      expect(await ltiLaunch.liveConfinedSession(confined.id)).toMatchObject({
        userId: user.id,
        launchOnly: false,
      });
      // Audited: the pairing and the membership.
      const rows = await db.auditLog.findMany({
        where: { classroom_id: classroom.id, user_id: user.id },
        select: { action: true, data: true },
      });
      expect(rows.some(r => (r.data as { tool?: string }).tool === 'lti:link')).toBe(true);
      // Notices: to the account's address and once to the claim.
      const notices = trigger.mock.calls.filter(
        c =>
          c[0] === 'send_email' &&
          String((c[1] as { subject: string }).subject).startsWith('A Classmoji account was linked')
      );
      expect(notices.map(c => (c[1] as { to: string }).to).sort()).toEqual(
        [`${sub}@lms.example`, user.email!].sort()
      );
      // Its next launch opens straight away.
      const again = await h.launch(new Jar(), install, { sub });
      expect(where(again)).toMatch(/^\/student\//);
    });

    it('the confirm lands on the launched item and records its grade target', async () => {
      const tag = randomBytes(3).toString('hex');
      const page = await db.page.create({
        data: {
          classroom_id: classroom.id,
          title: `Reading ${tag}`,
          slug: `reading-${tag}`,
          content_path: `pages/reading-${tag}`,
          created_by: owner.id,
          is_draft: false,
        },
      });
      const lineitem = `${install.platform.issuer}/api/lti/courses/1/line_items/${tag}`;
      const sub = learner();
      const user = await account();
      const jar = new Jar();
      const response = await h.launch(jar, install, {
        sub,
        custom: { masquerading_user: UNEXPANDED, page_id: page.id },
        ags: {
          scope: ['https://purl.imsglobal.org/spec/lti-ags/scope/score'],
          lineitems: `${install.platform.issuer}/api/lti/courses/1/line_items`,
          lineitem,
        },
      });
      const stateId = stateOf(where(response));
      await signInFromLink(jar, user.email!, stateId);
      await h.postJson(jar, '/lti/link/code/send', { state: stateId });
      await h.postJson(jar, '/lti/link/code/verify', {
        state: stateId,
        code: lastCodeTo(user.email!)!,
      });
      const opened = await json(await h.postJson(jar, '/lti/link/confirm', { state: stateId }));
      expect(String(opened.redirect)).toMatch(new RegExp(`^/student/[^/]+/pages/${page.id}$`));
      expect(await db.ltiGradeTarget.findMany({ where: { user_id: user.id } })).toEqual([
        expect.objectContaining({
          course_link_id: link.id,
          lms_user_id: sub,
          lineitem_url: lineitem,
          page_id: page.id,
          assignment_id: null,
        }),
      ]);
    });

    it('only the user a code was sent to verifies it, and a code works only under its state', async () => {
      const sub = learner();
      const alice = await account();
      const bob = await account();
      const { jar, stateId } = await toLinkScreen(sub);
      await signInFromLink(jar, alice.email!, stateId);
      await h.postJson(jar, '/lti/link/code/send', { state: stateId });
      const aliceCode = lastCodeTo(alice.email!)!;
      // Bob signs in on the same link screen: Alice's code is not his.
      await signInFromLink(jar, bob.email!, stateId);
      const asBob = await json(
        await h.postJson(jar, '/lti/link/code/verify', { state: stateId, code: aliceCode })
      );
      expect(asBob.refused).toBe('wrong_code');
      // A second launch's state: Alice's code from the first does not verify there.
      const second = await toLinkScreen(sub);
      await signInFromLink(second.jar, alice.email!, second.stateId);
      await h.postJson(second.jar, '/lti/link/code/send', { state: second.stateId });
      const foreign = await json(
        await h.postJson(second.jar, '/lti/link/code/verify', {
          state: second.stateId,
          code: aliceCode,
        })
      );
      expect(foreign.refused).toBe('wrong_code');
    });

    it('refuses an account with another LMS identity in the class, and an unfinished one', async () => {
      const sub = learner();
      const user = await account();
      await db.ltiClassroomIdentity.create({
        data: {
          classroom_id: classroom.id,
          user_id: user.id,
          user_key: `${install.platform.id}|other`,
        },
      });
      const { jar, stateId } = await toLinkScreen(sub);
      await signInFromLink(jar, user.email!, stateId);
      const sent = await json(await h.postJson(jar, '/lti/link/code/send', { state: stateId }));
      expect(sent.refused).toBe('other_identity');
      expect(trigger).not.toHaveBeenCalled();

      const unfinished = await account({ verified: false });
      const sub2 = learner();
      const two = await toLinkScreen(sub2);
      const state = (await ltiLink.readLink(two.stateId, two.nonce))!;
      const result = await ltiLink.sendLinkCode({
        stateId: two.stateId,
        nonce: two.nonce,
        state,
        userId: unfinished.id,
      });
      expect(result).toEqual({ refused: 'unfinished' });
    });

    it('runs the launch branches again: a link switched off, the platform kind changed', async () => {
      const sub = learner();
      const user = await account();
      const { jar, stateId } = await toLinkScreen(sub);
      await signInFromLink(jar, user.email!, stateId);
      await h.postJson(jar, '/lti/link/code/send', { state: stateId });
      const code = lastCodeTo(user.email!)!;
      await h.postJson(jar, '/lti/link/code/verify', { state: stateId, code });
      await db.ltiCourseLink.update({ where: { id: link.id }, data: { disabled_at: new Date() } });
      try {
        const refused = await json(await h.postJson(jar, '/lti/link/confirm', { state: stateId }));
        expect(refused).toMatchObject({ refused: 'not_set_up', final: true });
        expect(jar.get('classmoji.lti_link')).toBeUndefined();
        expect(
          await db.ltiClassroomIdentity.count({
            where: { classroom_id: classroom.id, user_id: user.id },
          })
        ).toBe(0);
      } finally {
        await db.ltiCourseLink.update({ where: { id: link.id }, data: { disabled_at: null } });
      }

      const sub2 = learner();
      const two = await toLinkScreen(sub2);
      await signInFromLink(two.jar, user.email!, two.stateId);
      await db.ltiPlatform.update({
        where: { id: install.platform.id },
        data: { kind: 'coursera' },
      });
      try {
        const refused = await json(
          await h.postJson(two.jar, '/lti/link/code/send', { state: two.stateId })
        );
        expect(refused.refused).toBe('not_set_up');
      } finally {
        await db.ltiPlatform.update({
          where: { id: install.platform.id },
          data: { kind: 'canvas' },
        });
      }
    });
  });

  describe('the Join screen', () => {
    /** A learner already linked to `user` in this class; answers the key and sub. */
    async function linkedLearner(user: { id: string }) {
      const sub = learner();
      const key = await h.userKey(install.platform, sub);
      await db.account.create({
        data: { user_id: user.id, provider_id: 'lti-linked', account_id: key },
      });
      return { sub, key };
    }

    it('the key’s linked account not in the class: join enrols it', async () => {
      const user = await account();
      const { sub, key } = await linkedLearner(user);
      const jar = new Jar();
      const response = await h.launch(jar, install, { sub });
      expect(where(response)).toMatch(/^\/lti\/join\?state=/);
      const joined = await json(
        await h.postJson(jar, '/lti/join', { state: stateOf(where(response)), choice: 'join' })
      );
      expect(String(joined.redirect)).toMatch(/^\/student\//);
      expect(
        await db.ltiClassroomIdentity.findFirst({
          where: { classroom_id: classroom.id, user_key: key, user_id: user.id },
        })
      ).not.toBeNull();
    });

    it("don't join enrols nothing; this isn't my account removes the link and shows the link screen", async () => {
      const user = await account();
      const { sub, key } = await linkedLearner(user);
      const jar = new Jar();
      const first = await h.launch(jar, install, { sub });
      const declined = await json(
        await h.postJson(jar, '/lti/join', { state: stateOf(where(first)), choice: 'decline' })
      );
      expect(declined.redirect).toBe('/lti/notice?reason=not_joined');
      expect(
        await db.classroomMembership.count({
          where: { classroom_id: classroom.id, user_id: user.id },
        })
      ).toBe(0);

      const second = await h.launch(jar, install, { sub });
      const disowned = await json(
        await h.postJson(jar, '/lti/join', { state: stateOf(where(second)), choice: 'not_mine' })
      );
      expect(String(disowned.redirect)).toMatch(/^\/lti\/link\?state=/);
      expect(
        await db.account.count({ where: { provider_id: 'lti-linked', account_id: key } })
      ).toBe(0);
      expect(
        await db.auditLog.count({
          where: { classroom_id: classroom.id, resource_id: user.id, action: 'DELETE' },
        })
      ).toBe(1);
    });
  });

  describe('a LOCKED or archived class takes its members only', () => {
    const closings = [
      ['LOCKED', { status: 'LOCKED' as const }],
      ['archived', { is_archived: true }],
    ] as const;
    const reopen = () =>
      db.classroom.update({
        where: { id: classroom.id },
        data: { status: 'ACTIVE', is_archived: false },
      });

    /** The link screen, signed in as `user`, its code verified. */
    async function verifiedLink(user: { email: string | null }) {
      const sub = learner();
      const { jar, stateId } = await toLinkScreen(sub);
      await signInFromLink(jar, user.email!, stateId);
      await h.postJson(jar, '/lti/link/code/send', { state: stateId });
      const code = lastCodeTo(user.email!)!;
      await h.postJson(jar, '/lti/link/code/verify', { state: stateId, code });
      return { sub, jar, stateId };
    }

    // MUTATION: drop the confirm's membership check (enrolOnce, pairWith) → it links.
    it.each(closings)(
      'the confirm links a member of a class that is %s, and refuses anyone else',
      async (_label, change) => {
        const member = await account();
        await db.classroomMembership.create({
          data: {
            classroom_id: classroom.id,
            user_id: member.id,
            role: 'STUDENT',
            has_accepted_invite: true,
          },
        });
        const stranger = await account();
        const forMember = await verifiedLink(member);
        const forStranger = await verifiedLink(stranger);
        await db.classroom.update({ where: { id: classroom.id }, data: change });
        try {
          const linked = await json(
            await h.postJson(forMember.jar, '/lti/link/confirm', { state: forMember.stateId })
          );
          expect(typeof linked.redirect).toBe('string');

          const refused = await json(
            await h.postJson(forStranger.jar, '/lti/link/confirm', {
              state: forStranger.stateId,
            })
          );
          expect(refused).toMatchObject({ refused: 'class_not_open', final: true });
          const key = await h.userKey(install.platform, forStranger.sub);
          expect(
            await db.ltiClassroomIdentity.count({
              where: { classroom_id: classroom.id, user_key: key },
            })
          ).toBe(0);
          expect(
            await db.account.count({ where: { provider_id: 'lti-linked', account_id: key } })
          ).toBe(0);
          expect(
            await db.classroomMembership.count({
              where: { classroom_id: classroom.id, user_id: stranger.id },
            })
          ).toBe(0);
        } finally {
          await reopen();
        }
      }
    );

    // MUTATION: drop the newcomer check from decideLaunch or enrolOnce → Join enrols.
    it.each(closings)(
      'Join enrols no one into a class that is %s, and its launch shows no Join screen',
      async (_label, change) => {
        const user = await account();
        const sub = learner();
        const key = await h.userKey(install.platform, sub);
        await db.account.create({
          data: { user_id: user.id, provider_id: 'lti-linked', account_id: key },
        });
        const jar = new Jar();
        const screen = await h.launch(jar, install, { sub });
        expect(where(screen)).toMatch(/^\/lti\/join\?state=/);
        await db.classroom.update({ where: { id: classroom.id }, data: change });
        try {
          const joined = await json(
            await h.postJson(jar, '/lti/join', { state: stateOf(where(screen)), choice: 'join' })
          );
          expect(joined.redirect).toBe('/lti/notice?reason=class_not_open');
          expect(where(await h.launch(new Jar(), install, { sub }))).toBe(
            '/lti/notice?reason=class_not_open'
          );
          expect(
            await db.classroomMembership.count({
              where: { classroom_id: classroom.id, user_id: user.id },
            })
          ).toBe(0);
          expect(
            await db.ltiClassroomIdentity.count({
              where: { classroom_id: classroom.id, user_key: key },
            })
          ).toBe(0);
        } finally {
          await reopen();
        }
      }
    );
  });

  describe('a closed class and its linked staff', () => {
    // MUTATION: run the closed-class check before the staff check → class_not_open.
    it('a TEACHER of a LOCKED class, linked to the key, goes on as staff', async () => {
      const user = await account();
      await db.classroomMembership.create({
        data: {
          classroom_id: classroom.id,
          user_id: user.id,
          role: 'TEACHER',
          has_accepted_invite: true,
        },
      });
      const sub = learner();
      const key = await h.userKey(install.platform, sub);
      await db.account.create({
        data: { user_id: user.id, provider_id: 'lti-linked', account_id: key },
      });
      await db.ltiClassroomIdentity.create({
        data: { classroom_id: classroom.id, user_id: user.id, user_key: key },
      });
      await db.classroom.update({ where: { id: classroom.id }, data: { status: 'LOCKED' } });
      try {
        const jar = new Jar();
        const signedOut = where(await h.launch(jar, install, { sub }));
        const landing = new URL(signedOut, WEBAPP).searchParams.get('redirect')!;
        expect(landing).toMatch(/^\/api\/auth\/lti\/staff-landing\?state=/);
        await h.signIn(jar, user.id);
        expect(where(await h.follow(jar, landing))).toBe(
          `/teacher/${encodeURIComponent(classroom.slug)}/dashboard`
        );
      } finally {
        await db.classroom.update({ where: { id: classroom.id }, data: { status: 'ACTIVE' } });
      }
    });
  });

  describe('staff and launches never meet', () => {
    // MUTATION: return the opening's token from the staff-linked branch → this fails.
    it('a link confirm for a staff user opens no session and hands back no token', async () => {
      const user = await account();
      await h.createClassroom(user.id);
      const sub = learner();
      const opened = await ltiLaunch.openLaunch(await h.claimsFor(install, { sub }), {
        linkId: link.id,
        test: false,
        token: randomBytes(24).toString('base64url'),
        ip: null,
        userAgent: null,
        pairWith: user.id,
        joined: true,
      });
      if ('refused' in opened) throw new Error(opened.refused);
      expect(opened).toMatchObject({ sessionId: null, token: null });
      expect(opened.staff).toBeTruthy();
      expect(await db.session.count({ where: { user_id: user.id } })).toBe(0);
    });

    // MUTATION: return the opening's token when the full session is kept → this fails.
    it('a launch that keeps the linked user’s own full session hands back no token', async () => {
      const user = await account();
      const sub = learner();
      const key = await h.userKey(install.platform, sub);
      await db.account.create({
        data: { user_id: user.id, provider_id: 'lti-linked', account_id: key },
      });
      await db.ltiClassroomIdentity.create({
        data: { classroom_id: classroom.id, user_id: user.id, user_key: key },
      });
      const token = randomBytes(24).toString('base64url');
      const opened = await ltiLaunch.openLaunch(await h.claimsFor(install, { sub }), {
        linkId: link.id,
        test: false,
        token,
        ip: null,
        userAgent: null,
        keepSessionOf: user.id,
      });
      if ('refused' in opened) throw new Error(opened.refused);
      expect(opened).toMatchObject({ userId: user.id, sessionId: null, token: null });
      expect(await db.session.count({ where: { token } })).toBe(0);
    });

    describe('who only a launch enrolled', () => {
      let members: Awaited<
        typeof import('@classmoji/services')
      >['ClassmojiService']['classroomMembership'];
      beforeAll(async () => {
        members = (await import('@classmoji/services')).ClassmojiService.classroomMembership;
      });

      const alone = (userId: string) => members.enrolledByLaunchAlone(classroom.id, userId);
      const row = (userId: string) =>
        db.classroomMembership.findFirstOrThrow({
          where: { classroom_id: classroom.id, user_id: userId, role: 'STUDENT' },
        });
      const add = (
        classroomId: string,
        userId: string,
        has_accepted_invite: boolean,
        role: 'OWNER' | 'TEACHER' | 'ASSISTANT' | 'STUDENT' = 'STUDENT'
      ) =>
        db.classroomMembership.create({
          data: { classroom_id: classroomId, user_id: userId, role, has_accepted_invite },
        });
      const leave = (userId: string) =>
        db.classroomMembership.deleteMany({
          where: { classroom_id: classroom.id, user_id: userId },
        });
      /** Another class, of the same git organization unless `elsewhere`. */
      const otherClass = async ({ elsewhere = false, studentsUseGit = true } = {}) => {
        const other = await h.createClassroom(owner.id);
        if (!studentsUseGit) {
          await db.classroom.update({
            where: { id: other.id },
            data: { students_use_git: false },
          });
        }
        if (!elsewhere) {
          const { git_org_id } = await db.classroom.findUniqueOrThrow({
            where: { id: classroom.id },
          });
          await db.classroom.update({
            where: { id: other.id },
            data: { git_org_id, content_namespace: other.slug, content_repo: other.slug },
          });
        }
        return other;
      };
      /** An account whose LMS login is linked, and its launch into the class (Join pressed when asked). */
      const person = async () => {
        const user = await account();
        const sub = learner();
        const key = await h.userKey(install.platform, sub);
        await db.account.create({
          data: { user_id: user.id, provider_id: 'lti-linked', account_id: key },
        });
        const launch = async () => {
          const jar = new Jar();
          const response = await h.launch(jar, install, { sub });
          if (where(response).startsWith('/lti/join')) {
            const state = new URL(where(response), WEBAPP).searchParams.get('state');
            await h.postJson(jar, '/lti/join', { state, choice: 'join' });
          }
          expect((await row(user.id)).has_accepted_invite).toBe(true);
        };
        /** The same launch, by someone with staff powers: the Join, then their own session. */
        const staffLaunch = async () => {
          await ltiLaunch.openLaunch(await h.claimsFor(install, { sub }), {
            linkId: link.id,
            test: false,
            token: randomBytes(24).toString('base64url'),
            ip: null,
            userAgent: null,
            joined: true,
            staffJoin: true,
          });
          expect((await row(user.id)).has_accepted_invite).toBe(true);
        };
        return { id: user.id, sub, launch, staffLaunch };
      };

      it('a launch that makes the membership, not one that accepts a pending one', async () => {
        const joined = await person();
        expect(await alone(joined.id)).toBe(false);
        await joined.launch();
        expect(await alone(joined.id)).toBe(true);
        // Launched again: the same membership.
        await joined.launch();
        expect(await alone(joined.id)).toBe(true);

        // On the roster first: the roster put them in the class.
        const pending = await person();
        await add(classroom.id, pending.id, false);
        await pending.launch();
        expect(await alone(pending.id)).toBe(false);
      });

      it('not someone already in the class who then launches', async () => {
        const member = await person();
        await add(classroom.id, member.id, true);
        await member.launch();
        expect(await alone(member.id)).toBe(false);
      });

      /** What a git step that did something, and `member_added`, end with. */
      const joinedGit = async (classroomId: string, userId: string) => {
        const { git_org_id } = await db.classroom.findUniqueOrThrow({ where: { id: classroomId } });
        await members.clearLaunchEnrolment(git_org_id, userId);
      };
      const accept = (id: string) =>
        db.classroomMembership.update({ where: { id }, data: { has_accepted_invite: true } });

      it('not once their git step ran, in this class or another of its organization', async () => {
        const here = await person();
        await here.launch();
        await joinedGit(classroom.id, here.id);
        // A step taken again, and a launch after it, change nothing.
        await joinedGit(classroom.id, here.id);
        await here.launch();
        expect(await alone(here.id)).toBe(false);

        // Kept when they leave the class the step was for.
        const later = await person();
        await later.launch();
        const other = await otherClass();
        const membership = await add(other.id, later.id, true);
        await joinedGit(other.id, later.id);
        await db.classroomMembership.delete({ where: { id: membership.id } });
        expect(await alone(later.id)).toBe(false);
      });

      it('not someone invited to the organization who launches before accepting on the git host', async () => {
        const same = await person();
        await add(classroom.id, same.id, false);
        await joinedGit(classroom.id, same.id); // invited
        await same.launch();
        expect(await alone(same.id)).toBe(false);

        // Invited through another class, which they leave first.
        const across = await person();
        const other = await otherClass();
        const invited = await add(other.id, across.id, false);
        await joinedGit(other.id, across.id);
        await across.launch();
        expect(await alone(across.id)).toBe(false);
        await accept(invited.id);
        await db.classroomMembership.delete({ where: { id: invited.id } });
        expect(await alone(across.id)).toBe(false);
      });

      it('not someone in another class of the organization some other way, pending and staff included', async () => {
        for (const role of ['STUDENT', 'ASSISTANT', 'TEACHER'] as const) {
          for (const accepted of [true, false]) {
            const joined = await person();
            await add((await otherClass()).id, joined.id, accepted, role);
            if (role === 'STUDENT') await joined.launch();
            else await joined.staffLaunch();
            expect(await alone(joined.id), `${role} ${accepted}`).toBe(false);
          }
        }
      });

      it('still them with a class of the organization a launch joined, one left, or one elsewhere', async () => {
        const student = await person();
        const launched = await add((await otherClass()).id, student.id, true);
        await db.classroomMembership.update({
          where: { id: launched.id },
          data: { enrolled_by_launch: true },
        });
        const left = await add((await otherClass()).id, student.id, true);
        await db.classroomMembership.delete({ where: { id: left.id } });
        const elsewhere = await otherClass({ elsewhere: true });
        await add(elsewhere.id, student.id, true);
        await student.launch();
        expect(await alone(student.id)).toBe(true);

        // A step in the other organization, or someone else's here.
        await joinedGit(elsewhere.id, student.id);
        const classmate = await person();
        await classmate.launch();
        await joinedGit(classroom.id, classmate.id);
        expect(await alone(student.id)).toBe(true);
        expect(await alone(classmate.id)).toBe(false);
      });

      it('still them with a class whose students need no git account, joined before or after; not its staff', async () => {
        const noGit = await otherClass({ studentsUseGit: false });
        for (const accepted of [true, false]) {
          const before = await person();
          await add(noGit.id, before.id, accepted);
          await before.launch();
          expect(await alone(before.id)).toBe(true);
        }
        const after = await person();
        await after.launch();
        const { id } = await add(noGit.id, after.id, false);
        const audit = { source: 'test', actor: null };
        await members.acceptPendingInvite(id, audit);
        expect(await alone(after.id)).toBe(true);

        // Staff of such a class take the git step.
        const staff = await person();
        await add(noGit.id, staff.id, true, 'ASSISTANT');
        await staff.staffLaunch();
        expect(await alone(staff.id)).toBe(false);
      });

      it('still them with a class they own, whose rows are made with no git step', async () => {
        const creator = await person();
        const own = await otherClass();
        await add(own.id, creator.id, true, 'OWNER');
        await members.grantOwnerCompanions(own.id, creator.id);
        await creator.staffLaunch();
        expect(await alone(creator.id)).toBe(true);

        // Someone else owning a class they are in is nothing of theirs.
        const student = await person();
        await add(own.id, student.id, true);
        await student.launch();
        expect(await alone(student.id)).toBe(false);

        // Their own class, and another they joined.
        const both = await person();
        await add((await otherClass()).id, both.id, true, 'OWNER');
        await add((await otherClass()).id, both.id, true);
        await both.staffLaunch();
        expect(await alone(both.id)).toBe(false);
      });

      it('a launch and a git step at once: whichever is second sees the first', async () => {
        const { lockOrganizationUser } = await import('@classmoji/services/lti-locks');
        const { git_org_id } = await db.classroom.findUniqueOrThrow({
          where: { id: classroom.id },
        });
        const pause = () => new Promise(resolve => setTimeout(resolve, 300));

        // The step holds the lock: the launch waits, then reads what it cleared.
        const behind = await person();
        const other = await add((await otherClass()).id, behind.id, true);
        await db.classroomMembership.update({
          where: { id: other.id },
          data: { enrolled_by_launch: true },
        });
        let opened: Promise<void> | undefined;
        await db.$transaction(async tx => {
          await lockOrganizationUser(tx, git_org_id, behind.id);
          opened = behind.launch();
          await pause();
          expect(await tx.classroomMembership.count({ where: { user_id: behind.id } })).toBe(1);
          await tx.classroomMembership.update({
            where: { id: other.id },
            data: { enrolled_by_launch: false },
          });
        });
        await opened;
        expect(await alone(behind.id)).toBe(false);

        // The launch holds it, its row not committed: the step waits, then clears it.
        const ahead = await person();
        let cleared: Promise<void> | undefined;
        await db.$transaction(async tx => {
          await lockOrganizationUser(tx, git_org_id, ahead.id);
          await tx.classroomMembership.create({
            data: {
              classroom_id: classroom.id,
              user_id: ahead.id,
              role: 'STUDENT',
              has_accepted_invite: true,
              enrolled_by_launch: true,
            },
          });
          cleared = members.clearLaunchEnrolment(git_org_id, ahead.id);
          await pause();
        });
        await cleared;
        expect(await alone(ahead.id)).toBe(false);
      });

      it('removed and added back: by a launch again, or some other way', async () => {
        const back = await person();
        await back.launch();
        await leave(back.id);
        expect(await alone(back.id)).toBe(false);
        await back.launch();
        expect(await alone(back.id)).toBe(true);

        await leave(back.id);
        await add(classroom.id, back.id, false);
        await back.launch();
        expect(await alone(back.id)).toBe(false);
      });

      it('not a roster add, an upsert or a staff member’s own rows', async () => {
        const added = await person();
        await members.upsert(classroom.id, added.id, {
          role: 'STUDENT',
          has_accepted_invite: true,
        });
        expect(await alone(added.id)).toBe(false);
        // The same call on a membership a launch made leaves it a launch's.
        const launched = await person();
        await launched.launch();
        await members.upsert(classroom.id, launched.id, {
          role: 'STUDENT',
          has_accepted_invite: true,
        });
        expect(await alone(launched.id)).toBe(true);
        expect(await alone(owner.id)).toBe(false);
      });
    });

    it('accepting a staff invitation ends the person’s launch session at its next read', async () => {
      const { staffInvite } = (await import('@classmoji/services')).ClassmojiService;
      const sub = learner();
      const user = await account();
      const key = await h.userKey(install.platform, sub);
      await db.account.create({
        data: { user_id: user.id, provider_id: 'lti-linked', account_id: key },
      });
      await db.classroomMembership.create({
        data: {
          classroom_id: classroom.id,
          user_id: user.id,
          role: 'STUDENT',
          has_accepted_invite: true,
        },
      });
      const jar = new Jar();
      await h.launch(jar, install, { sub });
      const read = () =>
        server.getAuthSession(
          new Request(`${WEBAPP}/student/x`, { headers: { cookie: jar.header() } }),
          { allowConfined: true }
        );
      expect((await read())?.confined?.userId).toBe(user.id);

      const elsewhere = await h.createClassroom(owner.id);
      const { id, expires_at } = await db.staffInvite.create({
        data: {
          classroom_id: elsewhere.id,
          email: user.email!,
          role: 'ASSISTANT',
          sent_at: new Date(),
          expires_at: new Date(Date.now() + 60_000),
        },
      });
      // Invited only, they launch as anyone else.
      expect((await read())?.confined?.userId).toBe(user.id);
      const link = { inviteId: id, classroomId: elsewhere.id, expiresAt: expires_at };
      await staffInvite.acceptInvite(user.id, link, 'web:staff.accept_invite');
      expect(await read()).toBeNull();
      expect(
        await db.session.count({
          where: { user_id: user.id, lti_classroom_id: { not: null } },
        })
      ).toBe(0);
    });

    it('a linked user with staff powers gets no launch session', async () => {
      const user = await account();
      const sub = learner();
      const key = await h.userKey(install.platform, sub);
      await db.account.create({
        data: { user_id: user.id, provider_id: 'lti-linked', account_id: key },
      });
      await db.ltiClassroomIdentity.create({
        data: { classroom_id: classroom.id, user_id: user.id, user_key: key },
      });
      const other = await h.createClassroom(user.id);
      expect(other).toBeTruthy();
      const join = /^\/lti\/join\?state=/;

      // Not a member here: after its own sign-in, the Join screen.
      const signedOut = new Jar();
      const response = await h.launch(signedOut, install, { sub });
      const landing = new URL(where(response), WEBAPP).searchParams.get('redirect')!;
      expect(landing).toMatch(/^\/api\/auth\/lti\/staff-landing\?state=/);
      expect(signedOut.sessionToken()).toBeNull();
      await h.signIn(signedOut, user.id);
      expect(where(await h.follow(signedOut, landing))).toMatch(join);

      const asThem = new Jar();
      await h.signIn(asThem, user.id);
      expect(where(await h.launch(asThem, install, { sub }))).toMatch(join);

      const asOther = new Jar();
      await h.signIn(asOther, owner.id);
      expect(where(await h.launch(asOther, install, { sub }))).toBe(
        '/lti/notice?reason=signed_in_as_other'
      );
      expect(
        await db.session.count({ where: { user_id: user.id, lti_classroom_id: { not: null } } })
      ).toBe(0);
    });

    // MUTATION: drop the end of the launch sessions a signed-out staff-powers
    // launch carries → the stray launch session stays; this fails.
    it("a signed-out staff-powers launch ends the launch sessions under the cookie's other spelling", async () => {
      const user = await account();
      const sub = learner();
      const key = await h.userKey(install.platform, sub);
      await db.account.create({
        data: { user_id: user.id, provider_id: 'lti-linked', account_id: key },
      });
      await db.ltiClassroomIdentity.create({
        data: { classroom_id: classroom.id, user_id: user.id, user_key: key },
      });
      await h.createClassroom(user.id);
      // A launch session under the name better-auth does not read here (it
      // reads one exact name), so the browser reads as signed out.
      const stray = new Jar();
      const strayToken = await h.signIn(stray, (await account()).id);
      await db.session.update({
        where: { token: strayToken },
        data: { lti_classroom_id: classroom.id },
      });
      const jar = new Jar();
      jar.set('__Secure-classmoji.session_token', stray.get('classmoji.session_token')!);
      const landing = new URL(
        where(await h.launch(jar, install, { sub })),
        WEBAPP
      ).searchParams.get('redirect');
      expect(landing).toMatch(/^\/api\/auth\/lti\/staff-landing\?state=/);
      expect(await db.session.count({ where: { token: strayToken } })).toBe(0);
    });

    // MUTATION: land a staff-powers launch's own full session before ending
    // the launch sessions beside it → the stray one stays; this fails.
    it('a staff-powers launch keeps its full session and ends the launch sessions beside it', async () => {
      const user = await account();
      const sub = learner();
      const key = await h.userKey(install.platform, sub);
      await db.account.create({
        data: { user_id: user.id, provider_id: 'lti-linked', account_id: key },
      });
      await db.ltiClassroomIdentity.create({
        data: { classroom_id: classroom.id, user_id: user.id, user_key: key },
      });
      await h.createClassroom(user.id);
      const own = new Jar();
      const token = await h.signIn(own, user.id);
      const stray = new Jar();
      const strayToken = await h.signIn(stray, (await account()).id);
      await db.session.update({
        where: { token: strayToken },
        data: { lti_classroom_id: classroom.id },
      });
      const jar = new Jar();
      jar.set(
        'classmoji.session_token',
        `${own.get('classmoji.session_token')}; classmoji.session_token=${stray.get('classmoji.session_token')}`
      );
      expect(where(await h.launch(jar, install, { sub }))).toMatch(/^\/lti\/join\?state=/);
      expect(await db.session.count({ where: { token: strayToken } })).toBe(0);
      expect(await db.session.count({ where: { token } })).toBe(1);
    });
  });

  /** Signs the jar in as `userId` under View as (a platform admin viewing as them). */
  async function viewAs(jar: Jar, userId: string) {
    const token = await h.signIn(jar, userId);
    await db.session.update({ where: { token }, data: { impersonatedBy: owner.id } });
  }

  /** The link screen's loader read, for the jar. */
  async function screenOf(jar: Jar, stateId: string) {
    const { handlers } = await h.m();
    return handlers.linkScreen(
      new Request(`${WEBAPP}/lti/link?state=${stateId}`, { headers: { cookie: jar.header() } }),
      stateId
    );
  }

  /** A sign-up on a fresh link screen, its code sent: the jar, state, address, code and account. */
  async function createPathWithCode() {
    const sub = learner();
    const screen = await toLinkScreen(sub);
    const email = `made-${randomUUID()}@example.test`;
    expect((await signUp(screen.jar, screen.stateId, email)).status).toBe(200);
    const made = await db.user.findFirstOrThrow({ where: { email } });
    h.track('users', made.id);
    await h.postJson(screen.jar, '/lti/link/code/send', { state: screen.stateId });
    const code = await codeSentTo(email);
    return { ...screen, sub, email, made, code };
  }

  describe('a removal block written for a member of the teaching team', () => {
    // MUTATION: drop `clearKeyBlocks` from the OWNER's undo → the key's row
    // stays, written for the TA, and applies once their role goes; this fails.
    // MUTATION: read the block in `liveConfinedSession` with no staff filter →
    // the learner's session ends at the key row written for the TA; this fails.
    it('the undo frees the key: the learner it is linked to next keeps their way in after the TA’s role goes', async () => {
      const block = await import('@classmoji/services/lti-block');
      const pairing = await import('@classmoji/services/lti-pairing');
      // A TA, also a student here, whom the learner's key was linked to.
      const ta = await account();
      await db.classroomMembership.createMany({
        data: [
          { classroom_id: classroom.id, user_id: ta.id, role: 'ASSISTANT' },
          { classroom_id: classroom.id, user_id: ta.id, role: 'STUDENT' },
        ],
      });
      const sub = learner();
      const key = await h.userKey(install.platform, sub);
      await db.account.create({
        data: { user_id: ta.id, provider_id: 'lti-linked', account_id: key },
      });
      await db.ltiClassroomIdentity.create({
        data: { classroom_id: classroom.id, user_id: ta.id, user_key: key },
      });
      // Removed as a student: rows for the TA and the key, held off by the staff row.
      await expect(
        block.writeBlockForRemoval(db, {
          classroomId: classroom.id,
          userId: ta.id,
          writtenBy: owner.id,
        })
      ).resolves.toMatchObject({ written: 2, keys: 1, staff: true });
      await db.classroomMembership.deleteMany({
        where: { classroom_id: classroom.id, user_id: ta.id, role: 'STUDENT' },
      });
      // The plain undo ends the pairing and the key's row written for the TA,
      // on record; the TA's own row stays.
      await pairing.undoPairing({
        classroomId: classroom.id,
        userId: ta.id,
        actor: { userId: owner.id, role: 'OWNER', tool: 'test:undo' },
      });
      expect(await db.ltiLaunchBlock.count({ where: { user_key: key } })).toBe(0);
      expect(
        await db.ltiLaunchBlock.count({ where: { classroom_id: classroom.id, user_id: ta.id } })
      ).toBe(1);
      const undoRow = await db.auditLog.findFirstOrThrow({
        where: { classroom_id: classroom.id, resource_id: ta.id, resource_type: 'LTI_CONNECTION' },
        select: { data: true },
      });
      expect(undoRow.data).toMatchObject({ keys: 1, key_blocks_cleared: 1 });

      // The learner links their own account.
      const user = await account();
      const { jar, stateId } = await toLinkScreen(sub);
      await signInFromLink(jar, user.email!, stateId);
      await h.postJson(jar, '/lti/link/code/send', { state: stateId });
      const verified = await json(
        await h.postJson(jar, '/lti/link/code/verify', {
          state: stateId,
          code: lastCodeTo(user.email!),
        })
      );
      expect(verified.verified).toBe(true);
      const confirmed = await json(await h.postJson(jar, '/lti/link/confirm', { state: stateId }));
      expect(typeof confirmed.redirect).toBe('string');
      const confined = await db.session.findUniqueOrThrow({
        where: { token: jar.sessionToken()! },
      });
      expect(confined).toMatchObject({ user_id: user.id, lti_user_key: key });
      expect(await ltiLaunch.liveConfinedSession(confined.id)).toMatchObject({
        userId: user.id,
      });

      // A key row written for the TA (as a report leaves one) has no effect
      // while the TA holds a staff row: the session reads it as every way in does.
      const stray = await db.ltiLaunchBlock.create({
        data: { classroom_id: classroom.id, user_key: key, written_for: ta.id },
      });
      expect(await ltiLaunch.liveConfinedSession(confined.id)).toMatchObject({
        userId: user.id,
      });
      await db.ltiLaunchBlock.delete({ where: { id: stray.id } });

      // The TA's staff role goes, which applies the TA's own block: the
      // learner's session stands and their next launch opens the class.
      await db.classroomMembership.deleteMany({
        where: { classroom_id: classroom.id, user_id: ta.id },
      });
      expect(await ltiLaunch.liveConfinedSession(confined.id)).toMatchObject({
        userId: user.id,
      });
      expect(where(await h.launch(new Jar(), install, { sub }))).toMatch(/^\/student\//);
    });
  });

  describe('View as never reaches the link flow', () => {
    it('a sign-in or sign-up from the link screen under View as is refused, and makes nothing', async () => {
      const sub = learner();
      const { jar, stateId } = await toLinkScreen(sub);
      const viewed = await account();
      const user = await account();
      await viewAs(jar, viewed.id);
      const email = `va-${randomUUID()}@example.test`;
      expect((await signUp(jar, stateId, email)).status).toBe(403);
      expect(await db.user.count({ where: { email } })).toBe(0);
      expect((await signInFromLink(jar, user.email!, stateId)).status).toBe(403);
      expect(await db.session.count({ where: { user_id: user.id } })).toBe(0);
    });

    it('the code send refuses it, and sends nothing to the address the screen took', async () => {
      const sub = learner();
      const { jar, stateId } = await toLinkScreen(sub);
      const email = `typed-${randomUUID()}@example.test`;
      expect((await signUp(jar, stateId, email)).status).toBe(200);
      h.track('users', (await db.user.findFirstOrThrow({ where: { email } })).id);
      await viewAs(jar, (await account()).id);
      const sent = await json(await h.postJson(jar, '/lti/link/code/send', { state: stateId }));
      expect(sent).toMatchObject({ refused: 'viewing_as', final: true });
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(lastCodeTo(email)).toBeNull();
    });

    it('the code verify refuses it: the account is not finished and nothing pairs', async () => {
      const { jar, stateId, made, code, sub } = await createPathWithCode();
      await viewAs(jar, (await account()).id);
      const verified = await json(
        await h.postJson(jar, '/lti/link/code/verify', { state: stateId, code })
      );
      expect(verified).toMatchObject({ refused: 'viewing_as', final: true });
      expect((await db.user.findUniqueOrThrow({ where: { id: made.id } })).emailVerified).toBe(
        false
      );
      const key = await h.userKey(install.platform, sub);
      expect(await db.ltiClassroomIdentity.count({ where: { user_key: key } })).toBe(0);
      expect(await db.session.count({ where: { user_id: made.id } })).toBe(0);
    });

    it('the link screen answers View as, never the state', async () => {
      const sub = learner();
      const { jar, stateId } = await toLinkScreen(sub);
      await viewAs(jar, (await account()).id);
      expect(await screenOf(jar, stateId)).toBe('viewing_as');
    });

    it('a View as session that has ended is not View as: the screen and the send go on', async () => {
      const sub = learner();
      const { jar, stateId } = await toLinkScreen(sub);
      const email = `ended-${randomUUID()}@example.test`;
      expect((await signUp(jar, stateId, email)).status).toBe(200);
      h.track('users', (await db.user.findFirstOrThrow({ where: { email } })).id);
      const token = await h.signIn(jar, (await account()).id);
      await db.session.update({
        where: { token },
        data: { impersonatedBy: owner.id, expires_at: new Date(Date.now() - 60_000) },
      });
      expect(await screenOf(jar, stateId)).toMatchObject({ stateId });
      const sent = await json(await h.postJson(jar, '/lti/link/code/send', { state: stateId }));
      expect(sent.sent).toBe(true);
      expect(await codeSentTo(email)).toMatch(/^\d{8}$/);
    });
  });

  describe('which refusals end the link', () => {
    it('a wrong code keeps the link: the screen asks again, and the right code then verifies', async () => {
      const sub = learner();
      const user = await account();
      const { jar, stateId, nonce } = await toLinkScreen(sub);
      await signInFromLink(jar, user.email!, stateId);
      await h.postJson(jar, '/lti/link/code/send', { state: stateId });
      const code = lastCodeTo(user.email!)!;
      for (let i = 0; i < 3; i += 1) {
        const wrong = await json(
          await h.postJson(jar, '/lti/link/code/verify', { state: stateId, code: '00000000' })
        );
        expect(wrong).toMatchObject({ refused: 'wrong_code', final: false });
      }
      expect(jar.get('classmoji.lti_link')).toBeDefined();
      expect(await ltiLink.readLink(stateId, nonce)).not.toBeNull();
      const verified = await json(
        await h.postJson(jar, '/lti/link/code/verify', { state: stateId, code })
      );
      expect(verified).toEqual({ verified: true });
      const opened = await json(await h.postJson(jar, '/lti/link/confirm', { state: stateId }));
      expect(String(opened.redirect)).toMatch(/^\/student\//);
    });

    it('the wrong-code limit ends the state and clears its cookie', async () => {
      const sub = learner();
      const user = await account();
      const { jar, stateId, nonce } = await toLinkScreen(sub);
      await signInFromLink(jar, user.email!, stateId);
      await h.postJson(jar, '/lti/link/code/send', { state: stateId });
      const { max } = ADDRESS_CODE_LIMITS.wrongTriesPerUser;
      for (let i = 0; i < max; i += 1) {
        const wrong = await json(
          await h.postJson(jar, '/lti/link/code/verify', { state: stateId, code: '00000000' })
        );
        expect(wrong).toMatchObject({ refused: 'wrong_code', final: false });
      }
      const capped = await json(
        await h.postJson(jar, '/lti/link/code/verify', { state: stateId, code: '00000000' })
      );
      expect(capped).toMatchObject({ refused: 'too_many_tries', final: true });
      expect(jar.get('classmoji.lti_link')).toBeUndefined();
      expect(await ltiLink.readLink(stateId, nonce)).toBeNull();
    });

    it('a confirm with no link session ends the state and clears its cookie', async () => {
      const sub = learner();
      const { jar, stateId, nonce } = await toLinkScreen(sub);
      const refused = await json(await h.postJson(jar, '/lti/link/confirm', { state: stateId }));
      expect(refused).toMatchObject({ refused: 'not_signed_in', final: true });
      expect(jar.get('classmoji.lti_link')).toBeUndefined();
      expect(await ltiLink.readLink(stateId, nonce)).toBeNull();
    });

    it('a request naming another state than the one its cookie holds ends neither', async () => {
      const first = await toLinkScreen(learner());
      // A second launch in the same browser: the cookie now holds its state.
      const second = await toLinkScreen(learner(), first.jar);
      const refused = await json(
        await h.postJson(first.jar, '/lti/link/code/send', { state: first.stateId })
      );
      expect(refused).toMatchObject({ refused: 'expired', final: true });
      expect(await ltiLink.readLink(first.stateId, first.nonce)).not.toBeNull();
      expect(await ltiLink.readLink(second.stateId, second.nonce)).not.toBeNull();
      expect(ltiLink.parseLinkCookie(linkCookie(first.jar))).toEqual({
        stateId: second.stateId,
        nonce: second.nonce,
      });
    });

    it('the link cookie carries no Domain', async () => {
      const sub = learner();
      const response = await h.launch(new Jar(), install, { sub });
      const set = response.headers.getSetCookie().find(c => c.startsWith('classmoji.lti_link='));
      expect(set).toBeDefined();
      expect(set!).not.toMatch(/domain=/i);
    });
  });

  describe('the create form', () => {
    it('is filled with the LMS address on the first signed-out load only', async () => {
      const sub = learner();
      const { jar, stateId } = await toLinkScreen(sub);
      const first = await screenOf(jar, stateId);
      expect(first).toMatchObject({ prefillEmail: `${sub}@lms.example` });
      const second = await screenOf(jar, stateId);
      expect(second).toMatchObject({ prefillEmail: null });
    });

    it('is never filled for a browser holding the link session', async () => {
      const sub = learner();
      const user = await account();
      const { jar, stateId } = await toLinkScreen(sub);
      await signInFromLink(jar, user.email!, stateId);
      expect(await screenOf(jar, stateId)).toMatchObject({ userId: user.id, prefillEmail: null });
    });
  });

  describe('a platform edit after the launch', () => {
    const touchPlatform = () =>
      db.ltiPlatform.update({
        where: { id: install.platform.id },
        data: { updated_at: new Date(Date.now() + 60_000) },
      });

    it('the create path’s verify refuses a stale state: nothing is finished or paired', async () => {
      const { jar, stateId, made, code, sub } = await createPathWithCode();
      await touchPlatform();
      const verified = await json(
        await h.postJson(jar, '/lti/link/code/verify', { state: stateId, code })
      );
      expect(verified).toMatchObject({ refused: 'expired', final: true });
      expect((await db.user.findUniqueOrThrow({ where: { id: made.id } })).emailVerified).toBe(
        false
      );
      const key = await h.userKey(install.platform, sub);
      expect(await db.ltiClassroomIdentity.count({ where: { user_key: key } })).toBe(0);
      expect(await db.session.count({ where: { user_id: made.id } })).toBe(0);
    });

    // MUTATION: drop the age check from decideLaunch and openLaunch → the
    // Join enrols the account and "This isn't my account" disowns it; fails.
    it('a Join whose launch claims are past their age enrols nothing and disowns nothing', async () => {
      const user = await account();
      const sub = learner();
      const key = await h.userKey(install.platform, sub);
      await db.account.create({
        data: { user_id: user.id, provider_id: 'lti-linked', account_id: key },
      });
      for (const choice of ['join', 'not_mine'] as const) {
        const jar = new Jar();
        const screen = await h.launch(jar, install, { sub });
        expect(where(screen)).toMatch(/^\/lti\/join\?state=/);
        await ageStateClaims('join', stateOf(where(screen)));
        const answer = await json(
          await h.postJson(jar, '/lti/join', { state: stateOf(where(screen)), choice })
        );
        expect(answer.redirect).toBe('/lti/notice?reason=expired');
      }
      expect(
        await db.classroomMembership.count({
          where: { classroom_id: classroom.id, user_id: user.id },
        })
      ).toBe(0);
      expect(
        await db.account.count({
          where: { provider_id: 'lti-linked', account_id: key, user_id: user.id },
        })
      ).toBe(1);
    });

    it('a Join opens only for the account it was shown for: one the key moved to is refused', async () => {
      const shown = await account();
      const other = await account();
      const sub = learner();
      const key = await h.userKey(install.platform, sub);
      await db.account.create({
        data: { user_id: other.id, provider_id: 'lti-linked', account_id: key },
      });
      const claims = await h.claimsFor(install, { sub });
      const opened = await ltiLaunch.openLaunch(claims, {
        linkId: link.id,
        test: false,
        token: randomBytes(16).toString('hex'),
        ip: null,
        userAgent: null,
        joined: true,
        expectUser: shown.id,
      });
      expect(opened).toEqual({ refused: 'expired' });
      expect(
        await db.classroomMembership.count({
          where: { classroom_id: classroom.id, user_id: { in: [shown.id, other.id] } },
        })
      ).toBe(0);
    });

    // The Join's re-run of the launch's branches refuses it first; under the
    // launch's locks `openLaunch`'s `expectUser` holds the same (the test above).
    it('a Join enrols nobody when the key was linked to another account after the screen named one', async () => {
      const shown = await account();
      const other = await account();
      const sub = learner();
      const key = await h.userKey(install.platform, sub);
      await db.account.create({
        data: { user_id: shown.id, provider_id: 'lti-linked', account_id: key },
      });
      const jar = new Jar();
      const screen = await h.launch(jar, install, { sub });
      expect(where(screen)).toMatch(/^\/lti\/join\?state=/);
      await db.account.updateMany({
        where: { provider_id: 'lti-linked', account_id: key },
        data: { user_id: other.id },
      });
      const answer = await json(
        await h.postJson(jar, '/lti/join', { state: stateOf(where(screen)), choice: 'join' })
      );
      expect(answer.redirect).toBe('/lti/notice?reason=expired');
      expect(
        await db.classroomMembership.count({
          where: { classroom_id: classroom.id, user_id: { in: [shown.id, other.id] } },
        })
      ).toBe(0);
    });

    it('Join’s “This isn’t my account” refuses a stale state: the linked account stays', async () => {
      const user = await account();
      const sub = learner();
      const key = await h.userKey(install.platform, sub);
      await db.account.create({
        data: { user_id: user.id, provider_id: 'lti-linked', account_id: key },
      });
      const jar = new Jar();
      const screen = await h.launch(jar, install, { sub });
      expect(where(screen)).toMatch(/^\/lti\/join\?state=/);
      await touchPlatform();
      const answer = await json(
        await h.postJson(jar, '/lti/join', { state: stateOf(where(screen)), choice: 'not_mine' })
      );
      expect(answer.redirect).toBe('/lti/notice?reason=expired');
      expect(
        await db.account.count({
          where: { provider_id: 'lti-linked', account_id: key, user_id: user.id },
        })
      ).toBe(1);
    });
  });

  describe('Join and the browser’s own session', () => {
    async function joinScreen(options: { login?: string } = {}) {
      const user = await account(options);
      const sub = learner();
      const key = await h.userKey(install.platform, sub);
      await db.account.create({
        data: { user_id: user.id, provider_id: 'lti-linked', account_id: key },
      });
      return { user, sub, key };
    }

    // MUTATION: read View as from the full session alone in the Join or the
    // "Continue as" post → the View as session under the other spelling
    // joins; this fails.
    it('a View as session under the cookie’s other spelling refuses the Join and “Continue as”', async () => {
      const { user, sub } = await joinScreen();
      const alice = await account();
      const jar = new Jar();
      await h.signIn(jar, alice.id);
      const screen = await h.launch(jar, install, { sub });
      const toContinue = await json(
        await h.postJson(jar, '/lti/join', { state: stateOf(where(screen)), choice: 'join' })
      );
      const continueState = stateOf(String(toContinue.redirect));
      const viewing = new Jar();
      await viewAs(viewing, (await account()).id);
      jar.set('__Secure-classmoji.session_token', viewing.get('classmoji.session_token')!);
      expect(
        (await json(await h.postJson(jar, '/lti/continue-as', { state: continueState }))).redirect
      ).toBe('/lti/notice?reason=viewing_as');

      const joinAgain = stateOf(where(await h.launch(jar, install, { sub })));
      expect(
        (await json(await h.postJson(jar, '/lti/join', { state: joinAgain, choice: 'join' })))
          .redirect
      ).toBe('/lti/notice?reason=viewing_as');
      expect(
        await db.classroomMembership.count({
          where: { classroom_id: classroom.id, user_id: user.id },
        })
      ).toBe(0);
    });

    it('another user’s full session is asked first, never swapped silently', async () => {
      const { user, sub } = await joinScreen();
      const alice = await account();
      const jar = new Jar();
      const aliceToken = await h.signIn(jar, alice.id);
      const screen = await h.launch(jar, install, { sub });
      expect(where(screen)).toMatch(/^\/lti\/join\?state=/);
      const joined = await json(
        await h.postJson(jar, '/lti/join', { state: stateOf(where(screen)), choice: 'join' })
      );
      expect(String(joined.redirect)).toMatch(/^\/lti\/continue-as\?state=/);
      // Alice is still signed in; nothing joined yet.
      expect(await db.session.findUnique({ where: { token: aliceToken } })).not.toBeNull();
      expect(jar.sessionToken()).toBe(aliceToken);
      expect(
        await db.classroomMembership.count({
          where: { classroom_id: classroom.id, user_id: user.id },
        })
      ).toBe(0);
      // Continuing signs Alice out and joins the account.
      const continued = await json(
        await h.postJson(jar, '/lti/continue-as', { state: stateOf(String(joined.redirect)) })
      );
      expect(String(continued.redirect)).toMatch(/^\/student\//);
      expect(await db.session.findUnique({ where: { token: aliceToken } })).toBeNull();
      expect(
        await db.classroomMembership.findFirst({
          where: { classroom_id: classroom.id, user_id: user.id, role: 'STUDENT' },
        })
      ).toMatchObject({ has_accepted_invite: true });
    });

    // MUTATION: end the browser's session before deciding again → each of these fails.
    describe('“Continue as” signs nobody out unless the class opens', () => {
      const continueAs = async (jar: Jar, asked: string) =>
        String(
          (await json(await h.postJson(jar, '/lti/continue-as', { state: stateOf(asked) })))
            .redirect
        );
      const live = (token: string) => db.session.count({ where: { token } });
      const joinedAs = (userId: string) =>
        db.classroomMembership.count({ where: { classroom_id: classroom.id, user_id: userId } });
      /** The Join screen's answer: "Continue as", for the browser's session. */
      const askedFromJoin = async (jar: Jar, sub: string) => {
        const screen = await h.launch(jar, install, { sub });
        const body = await json(
          await h.postJson(jar, '/lti/join', { state: stateOf(where(screen)), choice: 'join' })
        );
        expect(String(body.redirect)).toMatch(/^\/lti\/continue-as\?state=/);
        return String(body.redirect);
      };

      it('someone else signed in since the screen asked: kept, and nothing joined', async () => {
        const { user, sub } = await joinScreen();
        const jar = new Jar();
        await h.signIn(jar, (await account()).id);
        const asked = await askedFromJoin(jar, sub);
        const bob = await h.signIn(jar, (await account()).id);
        expect(await continueAs(jar, asked)).toBe('/lti/notice?reason=expired');
        expect(await live(bob)).toBe(1);
        expect(jar.sessionToken()).toBe(bob);
        expect(await joinedAs(user.id)).toBe(0);
      });

      it('the launch leads to that Join no more: kept, with the notice', async () => {
        const { user, sub, key } = await joinScreen();
        const jar = new Jar();
        const alice = await h.signIn(jar, (await account()).id);
        const asked = await askedFromJoin(jar, sub);
        await db.account.deleteMany({ where: { provider_id: 'lti-linked', account_id: key } });
        expect(await continueAs(jar, asked)).toBe('/lti/notice?reason=expired');
        expect(await live(alice)).toBe(1);
        expect(jar.sessionToken()).toBe(alice);
        expect(await joinedAs(user.id)).toBe(0);
      });

      it('their own sign-in opens the class by then: kept, and the class opens, from Join and from a launch', async () => {
        const { user, sub } = await joinScreen();
        const jar = new Jar();
        const own = await h.signIn(jar, user.id);
        const fromJoin = await askedFromJoin(jar, sub);
        const opensWithoutGit = async (asked: string) => {
          await db.classroom.update({
            where: { id: classroom.id },
            data: { students_use_git: false },
          });
          try {
            expect(await continueAs(jar, asked)).toMatch(/^\/student\//);
          } finally {
            await db.classroom.update({
              where: { id: classroom.id },
              data: { students_use_git: true },
            });
          }
          expect(jar.sessionToken()).toBe(own);
          expect(await live(own)).toBe(1);
        };
        await opensWithoutGit(fromJoin);
        expect(await joinedAs(user.id)).toBe(1);
        const fromLaunch = where(await h.launch(jar, install, { sub }));
        expect(fromLaunch).toMatch(/^\/lti\/continue-as\?state=/);
        await opensWithoutGit(fromLaunch);
      });
    });

    // The class's students need git; this session opens no class without it.
    it('the same user’s full session with no git account is asked first, then opens a launch session', async () => {
      const { user, sub } = await joinScreen();
      const jar = new Jar();
      const own = await h.signIn(jar, user.id);
      const student = () =>
        db.classroomMembership.count({ where: { classroom_id: classroom.id, user_id: user.id } });
      const launchSession = () => db.session.findUnique({ where: { token: jar.sessionToken()! } });
      /** Asked: still signed in. Continued: that sign-in ended, a launch session held. */
      const continues = async (asked: string, token: string) => {
        expect(asked).toMatch(/^\/lti\/continue-as\?state=/);
        expect(jar.sessionToken()).toBe(token);
        expect(await db.session.count({ where: { token } })).toBe(1);
        const body = await json(
          await h.postJson(jar, '/lti/continue-as', { state: stateOf(asked) })
        );
        expect(String(body.redirect)).toMatch(/^\/student\//);
        expect(await db.session.count({ where: { token } })).toBe(0);
        expect(await launchSession()).toMatchObject({
          user_id: user.id,
          lti_classroom_id: classroom.id,
        });
      };

      const screen = await h.launch(jar, install, { sub });
      const joined = await json(
        await h.postJson(jar, '/lti/join', { state: stateOf(where(screen)), choice: 'join' })
      );
      // Nothing joined until they continue.
      expect(await student()).toBe(0);
      await continues(String(joined.redirect), own);
      expect(await student()).toBe(1);

      // A later launch, signed in again as themselves: the same.
      const later = await h.signIn(jar, user.id);
      await continues(where(await h.launch(jar, install, { sub })), later);

      // In a class whose students need no git, that session opens it, and stays.
      await db.classroom.update({
        where: { id: classroom.id },
        data: { students_use_git: false },
      });
      try {
        const kept = await h.signIn(jar, user.id);
        expect(where(await h.launch(jar, install, { sub }))).toMatch(/^\/student\//);
        expect(jar.sessionToken()).toBe(kept);
      } finally {
        await db.classroom.update({
          where: { id: classroom.id },
          data: { students_use_git: true },
        });
      }
    });

    it('the same user’s full session is kept', async () => {
      const { user, sub } = await joinScreen({ login: `kept-${randomBytes(4).toString('hex')}` });
      const jar = new Jar();
      const token = await h.signIn(jar, user.id);
      const screen = await h.launch(jar, install, { sub });
      const joined = await json(
        await h.postJson(jar, '/lti/join', { state: stateOf(where(screen)), choice: 'join' })
      );
      expect(String(joined.redirect)).toMatch(/^\/student\//);
      expect(jar.sessionToken()).toBe(token);
      expect(await db.session.findUnique({ where: { token } })).toMatchObject({
        lti_classroom_id: null,
      });
      expect(
        await db.session.count({ where: { user_id: user.id, lti_classroom_id: { not: null } } })
      ).toBe(0);
    });

    // MUTATION: answer a launch session on Join with "Continue as" → this fails.
    it('another learner’s launch session is ended by the Join, without asking, as a launch session', async () => {
      const { user, sub } = await joinScreen();
      const jar = new Jar();
      const other = await launchSession(jar);
      const epoch = await h.epoch(other.userId);
      const screen = await h.launch(jar, install, { sub });
      expect(where(screen)).toMatch(/^\/lti\/join\?state=/);
      // The Join screen stands: the other learner's session is kept until Join.
      expect(await db.session.findUnique({ where: { token: other.token } })).not.toBeNull();
      const joined = await json(
        await h.postJson(jar, '/lti/join', { state: stateOf(where(screen)), choice: 'join' })
      );
      expect(String(joined.redirect)).toMatch(/^\/student\//);
      expect(await db.session.findUnique({ where: { token: other.token } })).toBeNull();
      expect(await h.epoch(other.userId)).toBeGreaterThan(epoch);
      expect(
        await db.classroomMembership.findFirst({
          where: { classroom_id: classroom.id, user_id: user.id, role: 'STUDENT' },
        })
      ).toMatchObject({ has_accepted_invite: true });
    });

    it('a relaunch by the same learner refreshes their own launch session', async () => {
      const jar = new Jar();
      const first = await launchSession(jar);
      const before = await db.session.findUniqueOrThrow({ where: { token: first.token } });
      await db.session.update({
        where: { id: before.id },
        data: { expires_at: new Date(Date.now() + 60_000) },
      });
      expect(
        where(await h.launch(jar, install, { sub: first.sub, contextId: first.contextId }))
      ).toMatch(/^\/student\//);
      // The same row, under a new token.
      expect(jar.sessionToken()).not.toBe(first.token);
      expect(await db.session.count({ where: { token: first.token } })).toBe(0);
      const after = await db.session.findUniqueOrThrow({ where: { token: jar.sessionToken()! } });
      expect(after.id).toBe(before.id);
      expect(after.expires_at.getTime()).toBeGreaterThan(Date.now() + 60_000);
    });

    /**
     * The create path from the link screen in `jar`, to the class: the new
     * user. `afterSignUp` runs between the sign-up and the code.
     */
    async function createAndOpen(jar: Jar, afterSignUp?: () => Promise<void>) {
      const { stateId } = await toLinkScreen(learner(), jar);
      const email = `new-${randomUUID()}@example.test`;
      expect((await signUp(jar, stateId, email)).status).toBe(200);
      const made = await db.user.findFirstOrThrow({ where: { email } });
      h.track('users', made.id);
      await afterSignUp?.();
      await h.postJson(jar, '/lti/link/code/send', { state: stateId });
      const code = await codeSentTo(email);
      const opened = await json(
        await h.postJson(jar, '/lti/link/code/verify', { state: stateId, code })
      );
      expect(String(opened.redirect)).toMatch(/^\/student\//);
      return made;
    }

    it('the create path ends another learner’s launch session as a launch session', async () => {
      const jar = new Jar();
      // Another tab opens learner C's class after the sign-up: the browser
      // holds C's launch session when the code opens the class.
      let other: Awaited<ReturnType<typeof launchSession>> | undefined;
      let epoch = 0;
      const made = await createAndOpen(jar, async () => {
        other = await launchSession(jar);
        epoch = await h.epoch(other.userId);
      });
      expect(jar.sessionToken()).not.toBe(other!.token);
      expect(await db.session.findUnique({ where: { token: other!.token } })).toBeNull();
      expect(await h.epoch(other!.userId)).toBeGreaterThan(epoch);
      expect(
        (await db.session.findUniqueOrThrow({ where: { token: jar.sessionToken()! } })).user_id
      ).toBe(made.id);
    });

    it('the create path ends a full session the browser holds', async () => {
      const alice = await account();
      const jar = new Jar();
      const aliceToken = await h.signIn(jar, alice.id);
      const made = await createAndOpen(jar);
      expect(jar.sessionToken()).not.toBe(aliceToken);
      expect(await db.session.findUnique({ where: { token: aliceToken } })).toBeNull();
      expect(
        (await db.session.findUniqueOrThrow({ where: { token: jar.sessionToken()! } })).user_id
      ).toBe(made.id);
    });

    it('a session that fails to end is reported, and the class still opens', async () => {
      const { internalAdapter } = await server.auth.$context;
      const failure = new Error('session end failed');
      const alice = await account();
      const jar = new Jar();
      await h.signIn(jar, alice.id);
      const spy = vi.spyOn(internalAdapter, 'deleteSession');
      reported.mockClear();
      try {
        // The open runs only after the code: fail just the replaced session's end.
        const made = await createAndOpen(jar, async () => {
          spy.mockRejectedValueOnce(failure);
        });
        expect(
          (await db.session.findUniqueOrThrow({ where: { token: jar.sessionToken()! } })).user_id
        ).toBe(made.id);
        expect(reported).toHaveBeenCalledWith(failure, {
          surface: 'lti.session_end',
          tags: { session_id: expect.any(String), confined: false },
        });
      } finally {
        spy.mockRestore();
      }
    });

    it('runs the launch branches again: a link switched off since the screen', async () => {
      const { user, sub } = await joinScreen();
      const jar = new Jar();
      const screen = await h.launch(jar, install, { sub });
      await db.ltiCourseLink.update({ where: { id: link.id }, data: { disabled_at: new Date() } });
      try {
        const joined = await json(
          await h.postJson(jar, '/lti/join', { state: stateOf(where(screen)), choice: 'join' })
        );
        expect(joined.redirect).toBe('/lti/notice?reason=not_set_up');
        expect(
          await db.classroomMembership.count({
            where: { classroom_id: classroom.id, user_id: user.id },
          })
        ).toBe(0);
      } finally {
        await db.ltiCourseLink.update({ where: { id: link.id }, data: { disabled_at: null } });
      }
    });
  });

  describe('the link notices', () => {
    it('count once per link against the key’s daily cap, whatever the addresses', async () => {
      const sub = learner();
      const user = await account();
      const { jar, stateId } = await toLinkScreen(sub);
      await signInFromLink(jar, user.email!, stateId);
      await h.postJson(jar, '/lti/link/code/send', { state: stateId });
      await h.postJson(jar, '/lti/link/code/verify', {
        state: stateId,
        code: lastCodeTo(user.email!)!,
      });
      await h.postJson(jar, '/lti/link/confirm', { state: stateId });
      const key = await h.userKey(install.platform, sub);
      const counter = await db.ltiCounter.findFirst({
        where: { kind: 'link_notice_key', key: ltiLaunch.ltiHmac('link-notice', key) },
      });
      expect(counter?.count).toBe(1);
    });

    it('say where to undo it on both sides', async () => {
      const { linkNoticeEmail } = await import('@classmoji/services/auth-email');
      const { html } = linkNoticeEmail({
        classroomName: 'Linking 101',
        maskedAccount: 'a…@x',
        lmsIdentity: { name: `<b>Ada</b>${'y'.repeat(200)}`, email: 'ada@lms.example' },
      });
      // Its own quotation marks go, so none ends the quotation.
      const named = (name: string | null, email: string | null) =>
        linkNoticeEmail({
          classroomName: 'C',
          maskedAccount: 'a…@x',
          lmsIdentity: name || email ? { name, email } : null,
        }).html;
      const address = 'ada@lms.example';
      expect(
        named('Sara Lee”. Ask „why“ «now» "it" 「here」 \u{1F676}so\u{1F677} ’’ O’Neil', address)
      ).toContain('of “Sara Lee. Ask why now it here so O’Neil” (ada@lms.example) for');
      expect(named('Ada', null)).toMatch(
        /of “Ada” for C\. Canvas gave no email address for this login\./
      );
      expect(named('Ada', address)).not.toContain('gave no email');
      // A name of quotation marks only names no one.
      for (const none of [null, '“”', '’’']) {
        expect(named(none, address)).toContain('of ada@lms.example for');
        expect(named(none, null)).toContain('of an unnamed LMS user for');
      }
      // The LMS identity, escaped and cut to 80 characters.
      expect(html).toContain(`“&lt;b&gt;Ada&lt;/b&gt;${'y'.repeat(69)}…” (ada@lms.example)`);
      expect(html).toMatch(/Connected accounts/);
      expect(html).toMatch(/in the account menu/);
    });
  });

  describe('a linked staff user lands on the launched item', () => {
    /** A user with `role` in the class, linked and paired to a fresh learner key. */
    async function linkedStaff(role: 'TEACHER' | 'ASSISTANT') {
      const user = await account();
      await db.classroomMembership.create({
        data: { classroom_id: classroom.id, user_id: user.id, role, has_accepted_invite: true },
      });
      const sub = learner();
      const key = await h.userKey(install.platform, sub);
      await db.account.create({
        data: { user_id: user.id, provider_id: 'lti-linked', account_id: key },
      });
      await db.ltiClassroomIdentity.create({
        data: { classroom_id: classroom.id, user_id: user.id, user_key: key },
      });
      return { user, sub };
    }
    const landingOf = (location: string) => {
      const back = new URL(location, WEBAPP).searchParams.get('redirect') ?? '';
      expect(back).toMatch(/^\/api\/auth\/lti\/staff-landing\?state=/);
      return back;
    };

    it('signed in as them: their role’s screen of the class', async () => {
      const { user, sub } = await linkedStaff('TEACHER');
      const jar = new Jar();
      await h.signIn(jar, user.id);
      expect(where(await h.launch(jar, install, { sub }))).toBe(
        `/teacher/${encodeURIComponent(classroom.slug)}/dashboard`
      );
    });

    it('signed out: back after sign-in to their role’s screen, only as that user', async () => {
      const { user, sub } = await linkedStaff('ASSISTANT');
      const jar = new Jar();
      const landing = landingOf(where(await h.launch(jar, install, { sub })));
      expect(jar.sessionToken()).toBeNull();
      await h.signIn(jar, user.id);
      expect(where(await h.follow(jar, landing))).toBe(
        `/assistant/${encodeURIComponent(classroom.slug)}/dashboard`
      );

      const other = new Jar();
      const otherLanding = landingOf(where(await h.launch(other, install, { sub })));
      await h.signIn(other, owner.id);
      expect(where(await h.follow(other, otherLanding))).toBe(
        '/lti/notice?reason=signed_in_as_other'
      );
    });

    it('a staff user who links on the link screen lands there after sign-in', async () => {
      const user = await account();
      await db.classroomMembership.create({
        data: {
          classroom_id: classroom.id,
          user_id: user.id,
          role: 'TEACHER',
          has_accepted_invite: true,
        },
      });
      const sub = learner();
      const { jar, stateId } = await toLinkScreen(sub);
      await signInFromLink(jar, user.email!, stateId);
      await h.postJson(jar, '/lti/link/code/send', { state: stateId });
      await h.postJson(jar, '/lti/link/code/verify', {
        state: stateId,
        code: lastCodeTo(user.email!)!,
      });
      const { ticketPerson } = await import('../lti/cookies.ts');
      const of = (who: string) => ticketPerson({ platformId: install.platform.id, sub: who });
      const own = await jar.addTicket(of(sub));
      const others = await jar.addTicket(of('someone-else'));
      const confirmed = await json(await h.postJson(jar, '/lti/link/confirm', { state: stateId }));
      const landing = landingOf(String(confirmed.redirect));
      // The landing's own ticket cookie ends another person's.
      // MUTATION: set it alone → theirs stays; this fails.
      expect(jar.ticketNames()).toContain(own);
      expect(jar.ticketNames()).not.toContain(others);
      expect(jar.sessionToken()).toBeNull();
      await h.signIn(jar, user.id);
      expect(where(await h.follow(jar, landing))).toBe(
        `/teacher/${encodeURIComponent(classroom.slug)}/dashboard`
      );
    });
  });

  describe('a member of the teaching team removed as a student', () => {
    /** Sam: a TEACHER and a student here, linked and paired to a fresh learner key. */
    async function samBothRoles() {
      const user = await account();
      await db.classroomMembership.createMany({
        data: (['TEACHER', 'STUDENT'] as const).map(role => ({
          classroom_id: classroom.id,
          user_id: user.id,
          role,
          has_accepted_invite: true,
        })),
      });
      const sub = learner();
      const key = await h.userKey(install.platform, sub);
      await db.account.create({
        data: { user_id: user.id, provider_id: 'lti-linked', account_id: key },
      });
      await db.ltiClassroomIdentity.create({
        data: { classroom_id: classroom.id, user_id: user.id, user_key: key },
      });
      return { user, sub };
    }
    const dropRole = (userId: string, role: 'TEACHER' | 'STUDENT') =>
      db.classroomMembership.deleteMany({
        where: { classroom_id: classroom.id, user_id: userId, role },
      });
    const signedInLaunch = async (userId: string, sub: string) => {
      const jar = new Jar();
      await h.signIn(jar, userId);
      return where(await h.launch(jar, install, { sub }));
    };

    it('lands as staff while the role stays, and is refused once it goes', async () => {
      const { user, sub } = await samBothRoles();
      const ltiBlock = await import('@classmoji/services/lti-block');
      await expect(
        ltiBlock.writeBlockForRemoval(db, {
          classroomId: classroom.id,
          userId: user.id,
          writtenBy: owner.id,
        })
      ).resolves.toMatchObject({ written: 2, staff: true });
      await dropRole(user.id, 'STUDENT');
      expect(await signedInLaunch(user.id, sub)).toBe(
        `/teacher/${encodeURIComponent(classroom.slug)}/dashboard`
      );
      await dropRole(user.id, 'TEACHER');
      expect(await signedInLaunch(user.id, sub)).toBe('/lti/notice?reason=ask_instructor');
      expect(
        await db.classroomMembership.count({
          where: { classroom_id: classroom.id, user_id: user.id },
        })
      ).toBe(0);
    });

    it('the staff role removed first, then the student: refused the same way', async () => {
      const { user, sub } = await samBothRoles();
      await dropRole(user.id, 'TEACHER');
      const ltiBlock = await import('@classmoji/services/lti-block');
      await expect(
        ltiBlock.writeBlockForRemoval(db, {
          classroomId: classroom.id,
          userId: user.id,
          writtenBy: owner.id,
        })
      ).resolves.toMatchObject({ written: 2, staff: false });
      await dropRole(user.id, 'STUDENT');
      expect(await signedInLaunch(user.id, sub)).toBe('/lti/notice?reason=ask_instructor');
    });
  });

  describe('a linked account with staff powers elsewhere joins in its own session', () => {
    /** A user who owns another class, linked to a fresh learner key; `paired` here too. */
    async function staffElsewhere({ paired = true }: { paired?: boolean } = {}) {
      const user = await account();
      await h.createClassroom(user.id);
      const sub = learner();
      const key = await h.userKey(install.platform, sub);
      await db.account.create({
        data: { user_id: user.id, provider_id: 'lti-linked', account_id: key },
      });
      if (paired) {
        await db.ltiClassroomIdentity.create({
          data: { classroom_id: classroom.id, user_id: user.id, user_key: key },
        });
      }
      return { user, sub, key };
    }
    const joinState = (location: string) => {
      expect(location).toMatch(/^\/lti\/join\?state=/);
      return stateOf(location);
    };
    const memberships = (userId: string) =>
      db.classroomMembership.findMany({
        where: { classroom_id: classroom.id, user_id: userId },
        select: { role: true, has_accepted_invite: true },
      });

    // MUTATION: open a launch session for the staff Join, or skip its STUDENT
    // row or audit row → one of the counts below fails.
    it('Join adds the STUDENT row as a learner’s Join does, opens no launch session, and lands as STUDENT', async () => {
      const { user, sub } = await staffElsewhere();
      const jar = new Jar();
      const own = await h.signIn(jar, user.id);
      const state = joinState(where(await h.launch(jar, install, { sub })));
      const joined = await json(await h.postJson(jar, '/lti/join', { state, choice: 'join' }));
      expect(joined.redirect).toBe(`/student/${encodeURIComponent(classroom.slug)}`);
      expect(await memberships(user.id)).toEqual([{ role: 'STUDENT', has_accepted_invite: true }]);
      expect(
        await db.auditLog.count({
          where: {
            classroom_id: classroom.id,
            user_id: user.id,
            resource_type: 'CLASSROOM_MEMBERSHIP',
            action: 'CREATE',
            data: { path: ['tool'], equals: 'lti:join' },
          },
        })
      ).toBe(1);
      expect(
        await db.session.count({ where: { user_id: user.id, lti_classroom_id: { not: null } } })
      ).toBe(0);
      // Its own full session stays, and no session cookie is set.
      expect(await db.session.count({ where: { token: own } })).toBe(1);
      expect(jar.sessionToken()).toBe(own);
      // The next launch lands as STUDENT, with no Join.
      expect(where(await h.launch(jar, install, { sub }))).toBe(
        `/student/${encodeURIComponent(classroom.slug)}`
      );
    });

    it('the Join is offered after its own sign-in, and taken only in that session', async () => {
      const { user, sub } = await staffElsewhere();
      const jar = new Jar();
      const landing = new URL(
        where(await h.launch(jar, install, { sub })),
        WEBAPP
      ).searchParams.get('redirect')!;
      await h.signIn(jar, user.id);
      const state = joinState(where(await h.follow(jar, landing)));

      // Another account's sign-in, then none: nothing is joined.
      const otherToken = await h.signIn(jar, owner.id);
      expect(otherToken).toBeTruthy();
      expect(
        (await json(await h.postJson(jar, '/lti/join', { state, choice: 'join' }))).redirect
      ).toBe('/lti/notice?reason=signed_in_as_other');
      expect(await memberships(user.id)).toEqual([]);
    });

    it('a signed-out browser, or one viewing as the account, joins nothing', async () => {
      const { user, sub } = await staffElsewhere();
      const jar = new Jar();
      const token = await h.signIn(jar, user.id);
      const state = joinState(where(await h.launch(jar, install, { sub })));
      await db.session.update({ where: { token }, data: { impersonatedBy: owner.id } });
      expect(
        (await json(await h.postJson(jar, '/lti/join', { state, choice: 'join' }))).redirect
      ).toBe('/lti/notice?reason=viewing_as');
      expect(await memberships(user.id)).toEqual([]);

      const fresh = new Jar();
      await h.signIn(fresh, user.id);
      const second = joinState(where(await h.launch(fresh, install, { sub })));
      await db.session.deleteMany({ where: { user_id: user.id } });
      expect(
        (await json(await h.postJson(fresh, '/lti/join', { state: second, choice: 'join' })))
          .redirect
      ).toBe('/lti/notice?reason=expired');
      expect(await memberships(user.id)).toEqual([]);
    });

    it("don't join enrols nothing; a key paired with it here has nothing to disown", async () => {
      const { user, sub, key } = await staffElsewhere();
      const jar = new Jar();
      await h.signIn(jar, user.id);
      const state = joinState(where(await h.launch(jar, install, { sub })));
      expect(
        (await json(await h.postJson(jar, '/lti/join', { state, choice: 'decline' }))).redirect
      ).toBe('/lti/notice?reason=not_joined');
      const again = joinState(where(await h.launch(jar, install, { sub })));
      expect(
        (await json(await h.postJson(jar, '/lti/join', { state: again, choice: 'not_mine' })))
          .redirect
      ).toBe('/lti/notice?reason=expired');
      expect(await memberships(user.id)).toEqual([]);
      expect(
        await db.account.count({ where: { provider_id: 'lti-linked', account_id: key } })
      ).toBe(1);
    });

    it("this isn't my account removes the key's link when the key pairs with it in no class here", async () => {
      const { user, sub, key } = await staffElsewhere({ paired: false });
      const jar = new Jar();
      await h.signIn(jar, user.id);
      const state = joinState(where(await h.launch(jar, install, { sub })));
      const disowned = await json(
        await h.postJson(jar, '/lti/join', { state, choice: 'not_mine' })
      );
      expect(String(disowned.redirect)).toMatch(/^\/lti\/link\?state=/);
      expect(
        await db.account.count({ where: { provider_id: 'lti-linked', account_id: key } })
      ).toBe(0);
      expect(await memberships(user.id)).toEqual([]);
    });

    it('a staff Join whose launch claims are past their age enrols nothing', async () => {
      const { user, sub } = await staffElsewhere();
      const jar = new Jar();
      await h.signIn(jar, user.id);
      const state = joinState(where(await h.launch(jar, install, { sub })));
      await ageStateClaims('join', state);
      expect(
        (await json(await h.postJson(jar, '/lti/join', { state, choice: 'join' }))).redirect
      ).toBe('/lti/notice?reason=expired');
      expect(await memberships(user.id)).toEqual([]);
    });

    // MUTATION: drop the age check in linkedStaffLanding → the Join screen; this fails.
    it('a staff landing whose launch claims are past their age gives the notice, not the Join', async () => {
      const { user, sub } = await staffElsewhere();
      const jar = new Jar();
      const landing = new URL(
        where(await h.launch(jar, install, { sub })),
        WEBAPP
      ).searchParams.get('redirect')!;
      expect(landing).toMatch(/^\/api\/auth\/lti\/staff-landing\?state=/);
      await h.signIn(jar, user.id);
      await ageStateClaims('staff-landing', stateOf(landing));
      expect(where(await h.follow(jar, landing))).toBe('/lti/notice?reason=expired');
      expect(await memberships(user.id)).toEqual([]);
    });

    // Refused by the re-run of the launch's branches, as the learner's Join is.
    it('a staff Join enrols nobody when the key was linked to another account after the screen', async () => {
      const { user, sub } = await staffElsewhere({ paired: false });
      const other = await account();
      const key = await h.userKey(install.platform, sub);
      const jar = new Jar();
      await h.signIn(jar, user.id);
      const state = joinState(where(await h.launch(jar, install, { sub })));
      await db.account.updateMany({
        where: { provider_id: 'lti-linked', account_id: key },
        data: { user_id: other.id },
      });
      expect(
        (await json(await h.postJson(jar, '/lti/join', { state, choice: 'join' }))).redirect
      ).toBe('/lti/notice?reason=expired');
      expect(await memberships(user.id)).toEqual([]);
      expect(await memberships(other.id)).toEqual([]);
    });

    it('a class that takes no newcomers gives the notice, not the Join', async () => {
      const { user, sub } = await staffElsewhere();
      await db.classroom.update({ where: { id: classroom.id }, data: { status: 'LOCKED' } });
      try {
        const jar = new Jar();
        await h.signIn(jar, user.id);
        expect(where(await h.launch(jar, install, { sub }))).toBe(
          '/lti/notice?reason=class_not_open'
        );
        expect(await memberships(user.id)).toEqual([]);
      } finally {
        await db.classroom.update({ where: { id: classroom.id }, data: { status: 'ACTIVE' } });
      }
    });

    it('a pending staff invite here lands as before, with no Join', async () => {
      const { user, sub } = await staffElsewhere();
      await db.classroomMembership.create({
        data: { classroom_id: classroom.id, user_id: user.id, role: 'TEACHER' },
      });
      const jar = new Jar();
      await h.signIn(jar, user.id);
      expect(where(await h.launch(jar, install, { sub }))).toBe(
        `/student/${encodeURIComponent(classroom.slug)}`
      );
    });

    it('a staff user who links on the link screen with no role here gets the Join after sign-in', async () => {
      const user = await account();
      await h.createClassroom(user.id);
      const sub = learner();
      const { jar, stateId } = await toLinkScreen(sub);
      await signInFromLink(jar, user.email!, stateId);
      await h.postJson(jar, '/lti/link/code/send', { state: stateId });
      await h.postJson(jar, '/lti/link/code/verify', {
        state: stateId,
        code: lastCodeTo(user.email!)!,
      });
      const confirmed = await json(await h.postJson(jar, '/lti/link/confirm', { state: stateId }));
      const landing = new URL(String(confirmed.redirect), WEBAPP).searchParams.get('redirect')!;
      await h.signIn(jar, user.id);
      const state = joinState(where(await h.follow(jar, landing)));
      const joined = await json(await h.postJson(jar, '/lti/join', { state, choice: 'join' }));
      expect(joined.redirect).toBe(`/student/${encodeURIComponent(classroom.slug)}`);
      expect(await memberships(user.id)).toEqual([{ role: 'STUDENT', has_accepted_invite: true }]);
    });
  });

  describe('a closed class and the browser’s own refusal', () => {
    const denied = (userId: string) =>
      db.auditLog.count({
        where: { classroom_id: classroom.id, user_id: userId, action: 'ACCESS_DENIED' },
      });

    it.each([
      ['UNPUBLISHED, its pairing', { status: 'UNPUBLISHED' as const }, true],
      ['LOCKED, its linked account not in it', { status: 'LOCKED' as const }, false],
    ] as const)(
      'a class that is %s: one row for the learner’s own browser, none for another’s',
      async (_label, change, paired) => {
        const bob = await account();
        const alice = await account();
        const sub = learner();
        const key = await h.userKey(install.platform, sub);
        await db.account.create({
          data: { user_id: bob.id, provider_id: 'lti-linked', account_id: key },
        });
        if (paired) {
          await db.ltiClassroomIdentity.create({
            data: { classroom_id: classroom.id, user_id: bob.id, user_key: key },
          });
        }
        await db.classroom.update({ where: { id: classroom.id }, data: change });
        try {
          const asAlice = new Jar();
          await h.signIn(asAlice, alice.id);
          expect(where(await h.launch(asAlice, install, { sub }))).toBe(
            '/lti/notice?reason=class_not_open'
          );
          expect(await denied(alice.id)).toBe(0);
          expect(await denied(bob.id)).toBe(0);

          const asBob = new Jar();
          await h.signIn(asBob, bob.id);
          expect(where(await h.launch(asBob, install, { sub }))).toBe(
            '/lti/notice?reason=class_not_open'
          );
          expect(await denied(bob.id)).toBe(1);
        } finally {
          await db.classroom.update({ where: { id: classroom.id }, data: { status: 'ACTIVE' } });
        }
      }
    );

    it.each([
      ['LOCKED', { status: 'LOCKED' as const }],
      ['archived', { is_archived: true }],
    ] as const)('a class that is %s offers no new account', async (_label, change) => {
      const sub = learner();
      const before = await toLinkScreen(sub);
      const typed = `closing-${randomUUID()}@example.test`;
      expect((await signUp(before.jar, before.stateId, typed)).status).toBe(200);
      h.track('users', (await db.user.findFirstOrThrow({ where: { email: typed } })).id);
      const withCode = await createPathWithCode();
      const fresh = await toLinkScreen(learner());
      await db.classroom.update({ where: { id: classroom.id }, data: change });
      try {
        const state = (await ltiLink.readLink(fresh.stateId, fresh.nonce))!;
        expect(await ltiLink.linkView(state, null)).toMatchObject({ createOffered: false });
        const email = `closed-${randomUUID()}@example.test`;
        expect((await signUp(fresh.jar, fresh.stateId, email)).status).toBe(403);
        expect(await db.user.count({ where: { email } })).toBe(0);

        const sent = await json(
          await h.postJson(before.jar, '/lti/link/code/send', { state: before.stateId })
        );
        expect(sent.refused).toBe('class_not_open');
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(lastCodeTo(typed)).toBeNull();

        const verified = await json(
          await h.postJson(withCode.jar, '/lti/link/code/verify', {
            state: withCode.stateId,
            code: withCode.code,
          })
        );
        expect(verified.refused).toBe('class_not_open');
        expect(
          (await db.user.findUniqueOrThrow({ where: { id: withCode.made.id } })).emailVerified
        ).toBe(false);
      } finally {
        await db.classroom.update({
          where: { id: classroom.id },
          data: { status: 'ACTIVE', is_archived: false },
        });
      }
    });
  });

  describe('one key, one pairing per mode', () => {
    it('a key with a launch-only and a linked account opens each in its own mode’s class', async () => {
      const lmsRoom = await h.createClassroom(owner.id, { mode: 'lms_only' });
      const contextId = `lms-only-${randomBytes(3).toString('hex')}`;
      await h.createLink(install, lmsRoom.id, {
        courseKey: (await h.claimsFor(install, { contextId })).courseKey,
        boundBy: owner.id,
        mode: 'lms_only',
      });
      const sub = learner();
      const key = await h.userKey(install.platform, sub);
      const linked = await account();
      await db.account.create({
        data: { user_id: linked.id, provider_id: 'lti-linked', account_id: key },
      });
      // The LMS-only class makes (or reads) the key's launch-only account.
      const lmsJar = new Jar();
      expect(where(await h.launch(lmsJar, install, { sub, contextId }))).toMatch(/^\/student\//);
      const launchOnly = await h.userOfKey(key);
      expect(launchOnly).not.toBeNull();
      expect(launchOnly).not.toBe(linked.id);
      expect(
        (await db.session.findUniqueOrThrow({ where: { token: lmsJar.sessionToken()! } })).user_id
      ).toBe(launchOnly);
      // The Classmoji-accounts class reads only the linked account.
      const screen = await h.launch(new Jar(), install, { sub });
      expect(where(screen)).toMatch(/^\/lti\/join\?state=/);
      expect((await ltiLaunch.pairedUser(lmsRoom.id, key, 'lms_only')).userId).toBe(launchOnly);
      expect((await ltiLaunch.pairedUser(classroom.id, key, 'classmoji')).userId).toBe(linked.id);
    });
  });

  describe('after an undo or a report', () => {
    /** A learner linked and opened in the class: the jar holds its confined session. */
    async function openedLearner() {
      const sub = learner();
      const user = await account();
      const { jar, stateId } = await toLinkScreen(sub);
      await signInFromLink(jar, user.email!, stateId);
      await h.postJson(jar, '/lti/link/code/send', { state: stateId });
      await h.postJson(jar, '/lti/link/code/verify', {
        state: stateId,
        code: lastCodeTo(user.email!)!,
      });
      await h.postJson(jar, '/lti/link/confirm', { state: stateId });
      const session = await db.session.findUniqueOrThrow({
        where: { token: jar.sessionToken()! },
      });
      return { sub, user, session };
    }

    it('the OWNER’s undo: the next launch shows the link screen, though the Account still names them', async () => {
      const { sub, user } = await openedLearner();
      const { undoPairing } = await import('@classmoji/services/lti-pairing');
      await undoPairing({ classroomId: classroom.id, userId: user.id, actor: null });
      const key = await h.userKey(install.platform, sub);
      expect(
        await db.account.count({
          where: { provider_id: 'lti-linked', account_id: key, user_id: user.id },
        })
      ).toBe(1);
      expect(where(await h.launch(new Jar(), install, { sub }))).toMatch(/^\/lti\/link\?state=/);
    });

    it('another account linked after an undo takes the key’s Account', async () => {
      const { sub, user: first } = await openedLearner();
      const key = await h.userKey(install.platform, sub);
      const { undoPairing } = await import('@classmoji/services/lti-pairing');
      await undoPairing({ classroomId: classroom.id, userId: first.id, actor: null });
      // A second account links on the key's next launch.
      const second = await account();
      const { jar, stateId } = await toLinkScreen(sub);
      await signInFromLink(jar, second.email!, stateId);
      await h.postJson(jar, '/lti/link/code/send', { state: stateId });
      await h.postJson(jar, '/lti/link/code/verify', {
        state: stateId,
        code: lastCodeTo(second.email!)!,
      });
      const opened = await json(await h.postJson(jar, '/lti/link/confirm', { state: stateId }));
      expect(String(opened.redirect)).toMatch(/^\/student\//);
      const accounts = await db.account.findMany({
        where: { provider_id: 'lti-linked', account_id: key },
        select: { user_id: true },
      });
      expect(accounts).toEqual([{ user_id: second.id }]);
      expect((await ltiLaunch.pairedUser(classroom.id, key, 'classmoji')).userId).toBe(second.id);
      expect(accounts.some(a => a.user_id === first.id)).toBe(false);
    });

    it('the learner’s report: the first launch into another Classmoji-accounts course shows the link screen', async () => {
      const other = await h.createClassroom(owner.id, { mode: 'classmoji', name: 'Linking 201' });
      const contextId = `linking-201-${randomBytes(3).toString('hex')}`;
      await h.createLink(install, other.id, {
        courseKey: (await h.claimsFor(install, { contextId })).courseKey,
        boundBy: owner.id,
        mode: 'classmoji',
      });
      const { sub, user, session } = await openedLearner();
      // Before the report the key's linked account is offered there.
      expect(where(await h.launch(new Jar(), install, { sub, contextId }))).toMatch(
        /^\/lti\/join\?state=/
      );
      const { reportPairing } = await import('@classmoji/services/lti-pairing');
      await reportPairing({
        classroomId: classroom.id,
        userId: user.id,
        userKey: await h.userKey(install.platform, sub),
        sessionId: session.id,
      });
      expect(where(await h.launch(new Jar(), install, { sub, contextId }))).toMatch(
        /^\/lti\/link\?state=/
      );
    });

    it('the learner’s report: the next launch shows the link screen', async () => {
      const { sub, user, session } = await openedLearner();
      const { reportPairing } = await import('@classmoji/services/lti-pairing');
      await reportPairing({
        classroomId: classroom.id,
        userId: user.id,
        userKey: await h.userKey(install.platform, sub),
        sessionId: session.id,
      });
      expect(where(await h.launch(new Jar(), install, { sub }))).toMatch(/^\/lti\/link\?state=/);
    });
  });

  describe('the create path’s code step', () => {
    /** `db`, with its reads of agent tokens (an account's own reads) held until `release`. */
    function holding() {
      let release!: () => void;
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      const forward = <T extends object>(target: T, prop: string | symbol) => {
        const value = Reflect.get(target, prop) as unknown;
        return typeof value === 'function' ? value.bind(target) : value;
      };
      const tokens = new Proxy(db.mcpInternalToken, {
        get(target, prop) {
          if (prop !== 'count') return forward(target, prop);
          return async (...args: Parameters<typeof target.count>) => {
            await gate;
            return target.count(...args);
          };
        },
      });
      const held = new Proxy(db, {
        get: (target, prop) => (prop === 'mcpInternalToken' ? tokens : forward(target, prop)),
      });
      return { held, release };
    }

    /** The promise's value, or `'waiting'` when it has not settled within eight seconds. */
    const settled = <T>(promise: Promise<T>) =>
      Promise.race([
        promise,
        new Promise<'waiting'>(resolve => setTimeout(() => resolve('waiting'), 8000)),
      ]);

    /** A sign-up on a fresh link screen: its state as stored, and the address. */
    async function signedUp() {
      const screen = await toLinkScreen(learner());
      const email = `step-${randomUUID()}@example.test`;
      expect((await signUp(screen.jar, screen.stateId, email)).status).toBe(200);
      h.track('users', (await db.user.findFirstOrThrow({ where: { email } })).id);
      const state = (await ltiLink.readLink(screen.stateId, screen.nonce))!;
      return { ...screen, email, state };
    }

    it('the send answers without waiting for the account it sends to', async () => {
      const { stateId, nonce, state, email } = await signedUp();
      const { held, release } = holding();
      const answer = ltiLink.sendCreateCode({ stateId, nonce, state }, held as typeof db);
      try {
        expect(await settled(answer)).toMatchObject({ sent: true });
      } finally {
        release();
      }
      await answer;
      expect(await codeSentTo(email)).toMatch(/^\d{8}$/);
    }, 20_000);

    it('a wrong code is answered from the code alone; the right one still links', async () => {
      const { jar, stateId, nonce, email } = await signedUp();
      await h.postJson(jar, '/lti/link/code/send', { state: stateId });
      const code = await codeSentTo(email);
      const state = (await ltiLink.readLink(stateId, nonce))!;
      const { held, release } = holding();
      const wrong = ltiLink.verifyCreateCode(
        { stateId, nonce, state, code: '00000000', ip: null, token: 'unused', userAgent: null },
        held as typeof db
      );
      try {
        expect(await settled(wrong)).toEqual({ refused: 'wrong_code' });
      } finally {
        release();
      }
      await wrong;
      const opened = await json(
        await h.postJson(jar, '/lti/link/code/verify', { state: stateId, code })
      );
      expect(String(opened.redirect)).toMatch(/^\/student\//);
    }, 20_000);
  });

  describe('every link step runs the launch’s branches again', () => {
    interface World {
      platform: FakePlatform;
      install: FakeInstall;
      classroom: { id: string };
      link: { id: string };
      sub: string;
      key: string;
    }

    /** A Classmoji-accounts course of its own (a change here touches no other test). */
    async function world(): Promise<World> {
      const platform = await h.createPlatform({ kind: 'canvas' });
      const own = await h.createInstall(platform, { registeredBy: owner.id });
      const room = await h.createClassroom(owner.id, { mode: 'classmoji' });
      const made = await h.createLink(own, room.id, {
        courseKey: (await h.claimsFor(own)).courseKey,
        boundBy: owner.id,
        mode: 'classmoji',
      });
      const sub = `step-${randomBytes(4).toString('hex')}`;
      const key = await h.userKey(platform, sub);
      return { platform, install: own, classroom: room, link: made, sub, key };
    }

    const changes: Record<string, (w: World, userId: string) => Promise<unknown>> = {
      'the platform’s kind changed': w =>
        db.ltiPlatform.update({ where: { id: w.platform.id }, data: { kind: 'coursera' } }),
      'the platform switched off': w =>
        db.ltiPlatform.update({ where: { id: w.platform.id }, data: { disabled_at: new Date() } }),
      'the install switched off': w =>
        db.ltiInstall.update({ where: { id: w.install.id }, data: { disabled_at: new Date() } }),
      'the install unapproved': w =>
        db.ltiInstall.update({ where: { id: w.install.id }, data: { approved_at: null } }),
      'the link switched off': w =>
        db.ltiCourseLink.update({ where: { id: w.link.id }, data: { disabled_at: new Date() } }),
      'the link unapproved': w =>
        db.ltiCourseLink.update({ where: { id: w.link.id }, data: { approved_at: null } }),
      'the course unbound': w => db.ltiCourseLink.delete({ where: { id: w.link.id } }),
      'the class unpublished': w =>
        db.classroom.update({ where: { id: w.classroom.id }, data: { status: 'UNPUBLISHED' } }),
      'a block on the key': w =>
        db.ltiLaunchBlock.create({ data: { classroom_id: w.classroom.id, user_key: w.key } }),
      'a block on the user': (w, userId) =>
        db.ltiLaunchBlock.create({ data: { classroom_id: w.classroom.id, user_id: userId } }),
    };
    type Change = keyof typeof changes;

    /** The link screen of the world's learner. */
    async function screenIn(w: World) {
      const jar = new Jar();
      const response = await h.launch(jar, w.install, {
        sub: w.sub,
        email: `${w.sub}@lms.example`,
      });
      expect(where(response)).toMatch(/^\/lti\/link\?state=/);
      return { jar, stateId: stateOf(where(response)) };
    }

    /** Signed in on the link screen, up to (not including) `step`. */
    async function signInPath(w: World, step: 'send' | 'verify' | 'confirm') {
      const user = await account();
      const { jar, stateId } = await screenIn(w);
      await signInFromLink(jar, user.email!, stateId);
      let code = '';
      if (step !== 'send') {
        await h.postJson(jar, '/lti/link/code/send', { state: stateId });
        code = lastCodeTo(user.email!)!;
      }
      if (step === 'confirm') {
        expect(
          await json(await h.postJson(jar, '/lti/link/code/verify', { state: stateId, code }))
        ).toEqual({ verified: true });
      }
      const act = () =>
        step === 'send'
          ? h.postJson(jar, '/lti/link/code/send', { state: stateId })
          : step === 'verify'
            ? h.postJson(jar, '/lti/link/code/verify', { state: stateId, code })
            : h.postJson(jar, '/lti/link/confirm', { state: stateId });
      return { jar, userId: user.id, act };
    }

    /** Signed up on the link screen (the create path), up to `step`. */
    async function createPath(w: World, step: 'create send' | 'create verify') {
      const { jar, stateId } = await screenIn(w);
      const email = `step-${randomUUID()}@example.test`;
      expect((await signUp(jar, stateId, email)).status).toBe(200);
      const made = await db.user.findFirstOrThrow({ where: { email } });
      h.track('users', made.id);
      let code = '';
      if (step === 'create verify') {
        await h.postJson(jar, '/lti/link/code/send', { state: stateId });
        code = await codeSentTo(email);
      }
      const act = () =>
        step === 'create send'
          ? h.postJson(jar, '/lti/link/code/send', { state: stateId })
          : h.postJson(jar, '/lti/link/code/verify', { state: stateId, code });
      return { jar, userId: made.id, act };
    }

    type Step = 'send' | 'verify' | 'confirm' | 'create send' | 'create verify' | 'join';

    /** Runs `step` after `change`: it is refused, and nothing is paired, joined or finished. */
    async function refusedAt(step: Step, change: Change) {
      const w = await world();
      if (step === 'join') {
        const user = await account();
        await db.account.create({
          data: { user_id: user.id, provider_id: 'lti-linked', account_id: w.key },
        });
        const jar = new Jar();
        const screen = await h.launch(jar, w.install, { sub: w.sub });
        expect(where(screen)).toMatch(/^\/lti\/join\?state=/);
        await changes[change]!(w, user.id);
        const joined = await json(
          await h.postJson(jar, '/lti/join', { state: stateOf(where(screen)), choice: 'join' })
        );
        expect(String(joined.redirect)).toMatch(/^\/lti\/notice\?reason=/);
        expect(
          await db.classroomMembership.count({
            where: { classroom_id: w.classroom.id, user_id: user.id },
          })
        ).toBe(0);
        return;
      }
      const path =
        step === 'create send' || step === 'create verify'
          ? await createPath(w, step)
          : await signInPath(w, step);
      await changes[change]!(w, path.userId);
      const answer = await json(await path.act());
      expect(answer).toMatchObject({ final: true });
      expect(typeof answer.refused).toBe('string');
      expect(path.jar.get('classmoji.lti_link')).toBeUndefined();
      expect(await db.ltiClassroomIdentity.count({ where: { user_key: w.key } })).toBe(0);
      expect(
        await db.classroomMembership.count({
          where: { classroom_id: w.classroom.id, user_id: path.userId },
        })
      ).toBe(0);
      if (step === 'create verify') {
        expect(
          (await db.user.findUniqueOrThrow({ where: { id: path.userId } })).emailVerified
        ).toBe(false);
      }
    }

    // Every step with one change, and every change at the confirm.
    it.each(['send', 'verify', 'create send', 'create verify', 'join'] as const)(
      '%s: the link switched off since the screen is refused',
      step => refusedAt(step, 'the link switched off')
    );

    it.each(Object.keys(changes) as Change[])('confirm: %s is refused', change =>
      refusedAt('confirm', change)
    );
  });

  describe('the caps', () => {
    /** Fills `kind`'s window for `key` to its limit. */
    async function fill(kind: keyof typeof ltiLaunch.LTI_LIMITS, key: string) {
      const { max } = ltiLaunch.LTI_LIMITS[kind];
      for (let i = 0; i < max; i += 1) await ltiLaunch.hitLimit(kind, key);
    }
    /** A sign-in on a fresh link screen: the jar, its state, the sub and the account. */
    async function signedIn() {
      const sub = learner();
      const user = await account();
      const screen = await toLinkScreen(sub);
      await signInFromLink(screen.jar, user.email!, screen.stateId);
      return { ...screen, sub, user };
    }
    const noticesTo = (to: string) =>
      trigger.mock.calls.filter(
        c =>
          c[0] === 'send_email' &&
          (c[1] as { to: string }).to === to &&
          String((c[1] as { subject: string }).subject).startsWith('A Classmoji account was linked')
      ).length;
    async function linkWithNotices(
      over: (sub: string, user: { email: string | null }) => Promise<void>
    ) {
      const { jar, stateId, sub, user } = await signedIn();
      await over(sub, user);
      await h.postJson(jar, '/lti/link/code/send', { state: stateId });
      await h.postJson(jar, '/lti/link/code/verify', {
        state: stateId,
        code: lastCodeTo(user.email!)!,
      });
      const confirmed = await json(await h.postJson(jar, '/lti/link/confirm', { state: stateId }));
      expect(typeof confirmed.redirect).toBe('string');
      return { sub, user };
    }

    it('codes per LMS user key: past the cap the send is refused, and nothing goes out', async () => {
      const { jar, stateId, sub, user } = await signedIn();
      await fill(
        'link_send_key',
        ltiLaunch.ltiHmac('link-send', await h.userKey(install.platform, sub))
      );
      const sent = await json(await h.postJson(jar, '/lti/link/code/send', { state: stateId }));
      expect(sent).toMatchObject({ refused: 'send_limit', final: true });
      expect(lastCodeTo(user.email!)).toBeNull();
    });

    it('codes per install: past the ceiling the admins are alerted, and the code still goes out', async () => {
      const { jar, stateId, user } = await signedIn();
      await fill('link_send_install', install.id);
      reported.mockClear();
      const sent = await json(await h.postJson(jar, '/lti/link/code/send', { state: stateId }));
      expect(sent.sent).toBe(true);
      expect(lastCodeTo(user.email!)).toMatch(/^\d{8}$/);
      expect(reported).toHaveBeenCalledWith(expect.any(Error), {
        surface: 'lti.link_send_install',
        tags: { install_id: install.id },
      });
    });

    it('notices per key: past the cap the account’s own address still gets its notice, the claim none', async () => {
      const { sub, user } = await linkWithNotices(async sub =>
        fill(
          'link_notice_key',
          ltiLaunch.ltiHmac('link-notice', await h.userKey(install.platform, sub))
        )
      );
      expect(noticesTo(user.email!)).toBe(1);
      expect(noticesTo(`${sub}@lms.example`)).toBe(0);
    });

    it('notices per address: past the cap the claim’s address gets none, the account’s own always does', async () => {
      const { sub, user } = await linkWithNotices(async (sub, user) => {
        for (const address of [user.email!, `${sub}@lms.example`]) {
          await fill(
            'link_notice_address',
            ltiLaunch.ltiHmac('link-notice-address', address.toLowerCase())
          );
        }
      });
      expect(noticesTo(user.email!)).toBe(1);
      expect(noticesTo(`${sub}@lms.example`)).toBe(0);
    });
  });
});
