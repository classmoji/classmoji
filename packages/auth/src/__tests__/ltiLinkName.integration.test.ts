/**
 * Whose LMS login the link screen links, on a real database, through the real
 * handlers and the real exported `auth` (a Classmoji-accounts class on a
 * `canvas` platform):
 *  - the LMS email is the Classmoji account's own verified address, and the
 *    launch's login names the user its token does: linked as ever, nothing to
 *    type;
 *  - another email: that email is typed; no email, or a login that names someone else or no one: the name; both
 *    when both hold. On the sign-in path at
 *    the confirm, on the create path before the sign-up and for the address it
 *    was typed beside; a step that skips it is refused and leaves the link to
 *    be answered;
 *  - what the login named travels with the launch: in the LMS frame, its new tab, and
 *    the Join screen's "This isn't my account"; a changed login state is no
 *    login;
 *  - an account linked already and a staff launch are never asked;
 *  - an LMS user with neither a name nor an email gets the notice, and so does
 *    one with an email alone under a login that names someone else; an email
 *    that is not an address gets a notice of its own;
 *  - "This isn't me" ends the link.
 * Github and Gitlab: ltiLinkProvider.integration.test.ts.
 *
 *   DATABASE_URL=postgresql://…@localhost:5432/<scratch> npx vitest run src/__tests__/ltiLinkName.integration.test.ts
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { hashPassword } from 'better-auth/crypto';
import { Jar, makeHarness, ROLE, RUN, WEBAPP, type FakeInstall } from './ltiHarness.ts';

const keysByUrl = vi.hoisted(() => new Map<string, unknown>());
vi.mock('@classmoji/services/lti-fetch', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/services/lti-fetch')>()),
  ltiFetchJson: vi.fn(async (url: string) => {
    const keys = keysByUrl.get(url);
    if (!keys) throw new Error('unreachable');
    return keys;
  }),
}));
const trigger = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({ id: 'run_1' })));
vi.mock('@trigger.dev/sdk', async importOriginal => {
  const real = await importOriginal<typeof import('@trigger.dev/sdk')>();
  return { ...real, tasks: { ...real.tasks, trigger } };
});

const PASSWORD = 'correct horse battery staple 42';
const NAME = 'Zoë O’Brien-Lee';
const TYPED = { name: '  zoe obrien lee ' };
const EMAIL = 'mal.reed@lms.example';
const TYPED_EMAIL = { email: ' MAL.reed@lms.example ' };
const ASK_NAME = { email: null, name: NAME };
type Typed = { email?: string; name?: string };
type LaunchOptions = Parameters<ReturnType<typeof makeHarness>['launch']>[2];

describe.skipIf(!RUN)('whose LMS login is linked (real database)', async () => {
  const h = makeHarness(keysByUrl);
  const { db, handlers, server } = await h.m();
  const ltiLink = await import('@classmoji/services/lti-link');
  const passwordHash = await hashPassword(PASSWORD);
  let owner: { id: string };
  let install: FakeInstall;
  let classroom: { id: string; slug: string };
  const keys: string[] = [];

  beforeAll(async () => {
    owner = await h.createUser('Name owner');
    install = await h.createInstall(await h.createPlatform({ kind: 'canvas' }), {
      registeredBy: owner.id,
      tenant: 'school.instructure.com',
    });
    classroom = await h.createClassroom(owner.id, { mode: 'classmoji' });
    await h.createLink(install, classroom.id, {
      courseKey: (await h.claimsFor(install)).courseKey,
      boundBy: owner.id,
      mode: 'classmoji',
    });
  });
  afterAll(() => h.cleanup());

  const where = (response: Response) => response.headers.get('location') ?? '';
  const stateOf = (path: string) => new URL(path, WEBAPP).searchParams.get('state')!;
  const json = async (response: Response) => (await response.json()) as Record<string, unknown>;

  async function learner() {
    const sub = `name-${randomBytes(4).toString('hex')}`;
    const key = await h.userKey(install.platform, sub);
    keys.push(key);
    await db.ltiInstall.update({ where: { id: install.id }, data: { prerollout_user_keys: keys } });
    return { sub, key };
  }

  async function account(email?: string) {
    const user = await h.createUser('Sara Lee');
    const row = await db.user.update({
      where: { id: user.id },
      data: { emailVerified: true, ...(email ? { email } : {}) },
    });
    await db.account.create({
      data: {
        user_id: user.id,
        provider_id: 'credential',
        account_id: user.id,
        password: passwordHash,
      },
    });
    return { id: user.id, email: row.email! };
  }

  /** A launch to the link screen, and what that screen reads. */
  async function toLinkScreen(options: LaunchOptions = {}) {
    const who = await learner();
    const jar = new Jar();
    const response = await h.launch(jar, install, {
      sub: who.sub,
      name: NAME,
      email: EMAIL,
      ...options,
    });
    expect(where(response)).toMatch(/^\/lti\/link\?state=/);
    return { jar, ...who, stateId: stateOf(where(response)) };
  }
  const screenOf = async (jar: Jar, stateId: string) => {
    const link = await handlers.linkScreen(
      new Request(`${WEBAPP}/lti/link?state=${stateId}`, { headers: { cookie: jar.header() } }),
      stateId
    );
    if (!link || link === 'viewing_as') throw new Error('no link screen');
    return ltiLink.linkView(link.state, link.userId);
  };

  /** Whether the link state's login names the user its token does. */
  const loginOf = async (jar: Jar, stateId: string) => {
    const cookie = ltiLink.parseLinkCookie(decodeURIComponent(jar.get('classmoji.lti_link') ?? ''));
    return (await ltiLink.readLink(stateId, cookie!.nonce))?.claims.loginMatches;
  };

  function lastCodeTo(to: string) {
    const call = trigger.mock.calls
      .filter(c => c[0] === 'send_email' && (c[1] as { to: string }).to === to)
      .at(-1);
    const html = (call?.[1] as { html?: string } | undefined)?.html ?? '';
    return { html, code: /letter-spacing:6px;">(\d{8})</.exec(html)?.[1] ?? null };
  }

  /** Signs in on the link screen and checks the code: the confirm is next. */
  async function toConfirm(jar: Jar, stateId: string, email?: string) {
    const user = await account(email);
    await h.postJson(jar, '/sign-in/email', {
      email: user.email,
      password: PASSWORD,
      callbackURL: `/lti/link?state=${stateId}`,
    });
    // Neither the account's name nor what is asked is read out before its code is checked.
    expect(await screenOf(jar, stateId)).toMatchObject({ ask: null, account: { name: null } });
    await h.postJson(jar, '/lti/link/code/send', { state: stateId });
    await h.postJson(jar, '/lti/link/code/verify', {
      state: stateId,
      code: lastCodeTo(user.email).code,
    });
    return user;
  }
  const confirm = async (jar: Jar, stateId: string, typed?: Typed) =>
    json(await h.postJson(jar, '/lti/link/confirm', { state: stateId, typed }));
  const paired = (userId: string) => db.ltiClassroomIdentity.count({ where: { user_id: userId } });

  const own = () => `own-${randomUUID()}@school.example`;
  const signUpAs = (jar: Jar, stateId: string, email: string) =>
    h.postJson(jar, '/sign-up/email', {
      name: 'New Person',
      email,
      password: PASSWORD,
      callbackURL: `/lti/link?state=${stateId}`,
    });
  const name = async (jar: Jar, stateId: string, email: string, typed?: Typed) =>
    json(await h.postJson(jar, '/lti/link/name', { state: stateId, email, typed }));

  describe('the same email, and a login that names the same user', () => {
    it('sign-in path: links with nothing to type, the address in any case', async () => {
      const email = own();
      const { jar, stateId } = await toLinkScreen({
        email: email.toUpperCase(),
        lti1p1UserId: 'hint',
      });
      const user = await toConfirm(jar, stateId, email);
      expect((await screenOf(jar, stateId)).ask).toBeNull();
      expect(String((await confirm(jar, stateId)).redirect)).toMatch(/^\/student\//);
      expect(await paired(user.id)).toBe(1);
    });

    it('create path: the sign-up asks nothing, and the code links', async () => {
      const email = own();
      const { jar, stateId } = await toLinkScreen({ email });
      expect(await name(jar, stateId, email)).toEqual({ confirmed: true });
      // Another address on the same screen is asked about.
      expect(await name(jar, stateId, own())).toEqual({ ask: { email, name: null } });
      expect((await signUpAs(jar, stateId, own())).status).toBe(403);
      expect((await signUpAs(jar, stateId, email)).status).toBe(200);
      const made = await db.user.findFirstOrThrow({ where: { email } });
      h.track('users', made.id);
      await linkByCode(jar, stateId, email);
      expect(await paired(made.id)).toBe(1);
    });
  });

  /** The create path's last step: the code to `email`, which links. */
  async function linkByCode(jar: Jar, stateId: string, email: string) {
    await h.postJson(jar, '/lti/link/code/send', { state: stateId });
    const code = await vi.waitFor(() => {
      const sent = lastCodeTo(email);
      if (!sent.code) throw new Error('no code yet');
      return sent.code;
    });
    const opened = await json(
      await h.postJson(jar, '/lti/link/code/verify', { state: stateId, code })
    );
    expect(String(opened.redirect)).toMatch(/^\/student\//);
  }

  const ASKED: {
    label: string;
    options: (email: string) => LaunchOptions;
    ask: { email: string | null; name: string | null };
    typed: Typed;
  }[] = [
    {
      label: 'another email under a login that names the same user',
      options: () => ({ legacyUserId: 'hint' }),
      ask: { email: EMAIL, name: null },
      typed: TYPED_EMAIL,
    },
    {
      label: 'another email under a login that names someone else',
      options: () => ({ legacyUserId: 'someone-else' }),
      ask: { email: EMAIL, name: NAME },
      typed: { ...TYPED_EMAIL, ...TYPED },
    },
    {
      label: 'no email',
      options: () => ({ omit: ['email'] }),
      ask: ASK_NAME,
      typed: TYPED,
    },
    {
      label: 'the same email under a login that names someone else',
      options: email => ({ email, legacyUserId: 'someone-else' }),
      ask: ASK_NAME,
      typed: TYPED,
    },
    {
      label: 'the same email under a login one of whose two ids is someone else’s',
      options: email => ({ email, lti1p1UserId: 'someone-else' }),
      ask: ASK_NAME,
      typed: TYPED,
    },
    {
      label: 'the same email and no LTI 1.1 id to compare',
      options: email => ({ email, legacyUserId: null }),
      ask: ASK_NAME,
      typed: TYPED,
    },
  ];

  describe.each(ASKED)('$label', ({ options, ask, typed }) => {
    it('sign-in path: the confirm links only once it is typed', async () => {
      const email = own();
      const { jar, stateId } = await toLinkScreen(options(email));
      const user = await toConfirm(jar, stateId, email);
      expect(await screenOf(jar, stateId)).toMatchObject({
        ask,
        lmsName: NAME,
        account: { name: 'Sara Lee' },
      });
      // Both emails give the LMS login's name and its email.
      const lms = (await screenOf(jar, stateId)).lmsEmail;
      const login = lms ? `the LMS login of “${NAME}” (${lms})` : `the LMS login of “${NAME}”`;
      const noEmail = 'Canvas gave no email address for this login.';
      expect(lastCodeTo(user.email).html.includes(noEmail)).toBe(!lms);
      expect(lastCodeTo(user.email).html).toContain(login);
      for (const wrong of [
        undefined,
        {},
        ...['', 'Sara Lee', email, 'yes'].map(text => ({ email: text, name: text })),
        // Each part alone, when both are asked.
        ...(ask.email && ask.name ? [TYPED_EMAIL, TYPED] : []),
      ]) {
        expect(await confirm(jar, stateId, wrong)).toMatchObject({
          refused: 'wrong_name',
          final: false,
        });
      }
      expect(await paired(user.id)).toBe(0);
      expect(await db.classroomMembership.count({ where: { user_id: user.id } })).toBe(0);
      expect(String((await confirm(jar, stateId, typed)).redirect)).toMatch(/^\/student\//);
      expect(await paired(user.id)).toBe(1);
      expect(lastCodeTo(user.email).html).toContain(login);
    });

    it('create path: no account is made before it is typed, for the address it was typed beside', async () => {
      const email = own();
      const { jar, stateId } = await toLinkScreen(options(email));
      expect((await signUpAs(jar, stateId, email)).status).toBe(403);
      expect(await name(jar, stateId, email)).toEqual({ ask });
      expect(await name(jar, stateId, email, { name: 'New Person', email })).toMatchObject({
        refused: 'wrong_name',
        final: false,
      });
      expect((await signUpAs(jar, stateId, email)).status).toBe(403);
      expect(await db.user.count({ where: { email } })).toBe(0);

      expect(await name(jar, stateId, email, typed)).toEqual({ confirmed: true });
      expect((await signUpAs(jar, stateId, `other-${email}`)).status).toBe(403);
      expect((await signUpAs(jar, stateId, email)).status).toBe(200);
      const made = await db.user.findFirstOrThrow({ where: { email } });
      h.track('users', made.id);
      await linkByCode(jar, stateId, email);
      expect(await paired(made.id)).toBe(1);
    });
  });

  it('an answer on one link state counts on no other', async () => {
    const one = await toLinkScreen();
    const two = await toLinkScreen();
    const email = own();
    // The second state, answered from the first one's browser.
    expect(await name(one.jar, two.stateId, email, TYPED_EMAIL)).toMatchObject({
      refused: 'expired',
    });
    expect(await name(one.jar, one.stateId, email, TYPED_EMAIL)).toEqual({ confirmed: true });
    expect((await signUpAs(two.jar, two.stateId, email)).status).toBe(403);
  });

  it('an LMS user with neither a name nor an email gets the notice, and no link state', async () => {
    for (const legacyUserId of ['hint', null]) {
      const { sub } = await learner();
      const response = await h.launch(new Jar(), install, {
        sub,
        legacyUserId,
        omit: ['name', 'email'],
      });
      expect(where(response)).toBe('/lti/notice?reason=no_identity');
    }
  });

  it('an LMS user with an email alone gets it too, unless the login names the same user', async () => {
    const nameless = async (options: LaunchOptions) =>
      where(
        await h.launch(new Jar(), install, {
          sub: (await learner()).sub,
          email: EMAIL,
          ...options,
          omit: ['name'],
        })
      );
    for (const options of [{ legacyUserId: 'someone-else' }, { legacyUserId: null }]) {
      expect(await nameless(options)).toBe('/lti/notice?reason=no_identity');
    }
    expect(await nameless({})).toMatch(/^\/lti\/link\?state=/);
  });

  it('an email that is not an address gets its own notice, whatever the name and the login', async () => {
    for (const options of [
      {},
      { legacyUserId: 'someone-else' },
      { omit: ['name'] },
    ] as LaunchOptions[]) {
      const { sub } = await learner();
      const response = await h.launch(new Jar(), install, {
        sub,
        name: NAME,
        email: 'mal@lms',
        ...options,
      });
      expect(where(response)).toBe('/lti/notice?reason=unusable_email');
    }
  });

  it('“This isn’t me” ends the link, its session and its cookie, in its own browser only', async () => {
    const { jar, stateId } = await toLinkScreen();
    const user = await toConfirm(jar, stateId);
    const cancel = async (from: Jar) =>
      json(await h.postJson(from, '/lti/link/cancel', { state: stateId }));
    expect(await cancel((await toLinkScreen()).jar)).toMatchObject({ refused: 'expired' });
    expect(await screenOf(jar, stateId)).toMatchObject({ verified: true });

    const cookie = ltiLink.parseLinkCookie(decodeURIComponent(jar.get('classmoji.lti_link')!))!;
    expect(await cancel(jar)).toEqual({ cancelled: true });
    expect(await ltiLink.readLink(stateId, cookie.nonce)).toBeNull();
    expect(await db.session.count({ where: { user_id: user.id } })).toBe(0);
    expect(jar.get('classmoji.lti_link') ?? '').toBe('');
    expect(await confirm(jar, stateId, TYPED_EMAIL)).toMatchObject({ refused: 'expired' });
    expect(await paired(user.id)).toBe(0);
  });

  it('in the LMS frame: what the login named goes with the launch to its new tab', async () => {
    const FRAMED = { 'sec-fetch-dest': 'iframe' };
    const SAME = { origin: WEBAPP, 'sec-fetch-site': 'same-origin' };
    for (const [legacyUserId, loginMatches] of [
      ['someone-else', false],
      ['hint', true],
    ] as const) {
      const { sub } = await learner();
      const frame = new Jar();
      const { state, nonce } = await h.login(frame, install, {}, FRAMED);
      const launched = await h.post(
        frame,
        state,
        await h.idToken(install, nonce, { sub, name: NAME, legacyUserId }),
        FRAMED
      );
      const page = await launched.text();
      const form = (path: string, body: Record<string, string>, jar: Jar, headers = {}) =>
        new Request(`${WEBAPP}${path}`, {
          method: 'POST',
          headers: {
            cookie: jar.header(),
            'content-type': 'application/x-www-form-urlencoded',
            ...SAME,
            ...headers,
          },
          body: new URLSearchParams(body).toString(),
        });
      const value = (html: string, field: string) =>
        new RegExp(`name="${field}" value="([^"]+)"`).exec(html)?.[1] ?? '';
      const checked = frame.take(
        await handlers.handleLtiFrameCheck(
          form(
            '/lti/frame-check',
            { check: value(page, 'check'), frame: value(page, 'frame') },
            frame,
            FRAMED
          ),
          server.frameSessionIdOf
        )
      );
      const offered = frame.take(
        await server.auth.handler(
          new Request(`${WEBAPP}${where(checked)}`, {
            headers: { cookie: frame.header(), ...FRAMED },
          })
        )
      );
      const tab = new Jar();
      const resumed = tab.take(
        await handlers.handleLtiResume(
          form('/lti/resume', { handoff: value(await offered.text(), 'handoff') }, tab)
        )
      );
      const next = /href="([^"]+)"/.exec(await resumed.text())![1]!.replaceAll('&#38;', '&');
      const screen = await h.follow(tab, next);
      expect(where(screen)).toMatch(/^\/lti\/link\?state=/);
      expect(await loginOf(tab, stateOf(where(screen)))).toBe(loginMatches);
    }
  });

  it('a login state changed on the way is no login', async () => {
    const { sub } = await learner();
    const jar = new Jar();
    const { state, nonce } = await h.login(jar, install);
    const cookie = jar
      .header()
      .split('; ')
      .find(pair => pair.includes(state))!;
    const [name, value] = [
      cookie.slice(0, cookie.indexOf('=')),
      cookie.slice(cookie.indexOf('=') + 1),
    ];
    const [payload, signature] = decodeURIComponent(value).split('.') as [string, string];
    const { h: mark, ...rest } = JSON.parse(Buffer.from(payload, 'base64url').toString()) as Record<
      string,
      unknown
    >;
    // The hint itself is not in it.
    expect(mark).toBeTruthy();
    expect(mark).not.toBe('hint');
    jar.set(
      name,
      encodeURIComponent(
        `${Buffer.from(JSON.stringify({ ...rest, h: 'x' })).toString('base64url')}.${signature}`
      )
    );
    const response = await h.post(jar, state, await h.idToken(install, nonce, { sub }));
    expect(where(response)).toBe('/lti/notice?reason=expired');
  });

  it('“This isn’t my account” on the Join screen keeps what the login named', async () => {
    const { sub, key } = await learner();
    const user = await account();
    await db.account.create({
      data: { user_id: user.id, provider_id: 'lti-linked', account_id: key },
    });
    const jar = new Jar();
    const screen = await h.launch(jar, install, { sub, name: NAME, legacyUserId: 'someone-else' });
    expect(where(screen)).toMatch(/^\/lti\/join\?state=/);
    const answer = await json(
      await h.postJson(jar, '/lti/join', { state: stateOf(where(screen)), choice: 'not_mine' })
    );
    expect(await loginOf(jar, stateOf(String(answer.redirect)))).toBe(false);
  });

  it('the same on a staff account’s Join screen, which keeps the LMS email too', async () => {
    const { sub, key } = await learner();
    const user = await account();
    await db.account.create({
      data: { user_id: user.id, provider_id: 'lti-linked', account_id: key },
    });
    const elsewhere = await h.createClassroom(owner.id);
    await db.classroomMembership.create({
      data: {
        classroom_id: elsewhere.id,
        user_id: user.id,
        role: 'TEACHER',
        has_accepted_invite: true,
      },
    });
    const jar = new Jar();
    await h.signIn(jar, user.id);
    const screen = await h.launch(jar, install, { sub, name: NAME, email: EMAIL });
    expect(where(screen)).toMatch(/^\/lti\/join\?state=/);
    const answer = await json(
      await h.postJson(jar, '/lti/join', { state: stateOf(where(screen)), choice: 'not_mine' })
    );
    const stateId = stateOf(String(answer.redirect));
    expect(await loginOf(jar, stateId)).toBe(true);
    expect(await name(jar, stateId, EMAIL)).toEqual({ confirmed: true });
    expect(await name(jar, stateId, own())).toEqual({ ask: { email: EMAIL, name: null } });
  });

  it('a linked learner and a staff launch are never asked', async () => {
    const options = { legacyUserId: 'merged-id', name: NAME };
    // Linked already: the class opens, and a Join screen asks no name.
    const { sub, key } = await learner();
    const user = await account();
    await db.account.create({
      data: { user_id: user.id, provider_id: 'lti-linked', account_id: key },
    });
    const jar = new Jar();
    const join = await h.launch(jar, install, { sub, ...options });
    const joined = await json(
      await h.postJson(jar, '/lti/join', { state: stateOf(where(join)), choice: 'join' })
    );
    expect(String(joined.redirect)).toMatch(/^\/student\//);
    expect(where(await h.launch(new Jar(), install, { sub, ...options }))).toMatch(/^\/student\//);

    const staff = new Jar();
    await h.signIn(staff, owner.id);
    expect(
      where(
        await h.launch(staff, install, { sub: 'staff', roles: [ROLE('Instructor')], ...options })
      )
    ).toBe(`/admin/${classroom.slug}/dashboard`);
  });
});
