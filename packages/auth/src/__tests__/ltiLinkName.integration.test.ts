/**
 * Whose LMS login the link screen links, on a real database, through the real
 * handlers and the real exported `auth` (a Classmoji-accounts class on a
 * `canvas` platform):
 *  - the launch's login names the LMS user its token does: linked as ever,
 *    with nothing to type;
 *  - it names another one, or the token carries no LTI 1.1 id: nothing links
 *    until the LMS user's name (its email when it has none) is typed, on the
 *    sign-in path at the confirm and on the create path before the sign-up,
 *    for the address it was typed beside; a step that skips it is refused and
 *    leaves the link to be answered;
 *  - the answer travels with the launch: in the LMS frame, its new tab, and
 *    the Join screen's "This isn't my account"; a changed login state is no
 *    login;
 *  - an account linked already and a staff launch are never asked;
 *  - an LMS user with neither a name nor an email gets the notice.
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
const TYPED = '  zoe obrien lee ';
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

  async function account() {
    const user = await h.createUser('Sara Lee');
    await db.user.update({ where: { id: user.id }, data: { emailVerified: true } });
    await db.account.create({
      data: {
        user_id: user.id,
        provider_id: 'credential',
        account_id: user.id,
        password: passwordHash,
      },
    });
    return { id: user.id, email: user.email! };
  }

  /** A launch to the link screen, and what that screen reads. */
  async function toLinkScreen(options: LaunchOptions = {}) {
    const who = await learner();
    const jar = new Jar();
    const response = await h.launch(jar, install, { sub: who.sub, name: NAME, ...options });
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

  function lastCodeTo(to: string) {
    const call = trigger.mock.calls
      .filter(c => c[0] === 'send_email' && (c[1] as { to: string }).to === to)
      .at(-1);
    const html = (call?.[1] as { html?: string } | undefined)?.html ?? '';
    return { html, code: /letter-spacing:6px;">(\d{8})</.exec(html)?.[1] ?? null };
  }

  /** Signs in on the link screen and checks the code: the confirm is next. */
  async function toConfirm(jar: Jar, stateId: string) {
    const user = await account();
    await h.postJson(jar, '/sign-in/email', {
      email: user.email,
      password: PASSWORD,
      callbackURL: `/lti/link?state=${stateId}`,
    });
    // The account's name is not read out before its code is checked.
    expect((await screenOf(jar, stateId)).account?.name).toBeNull();
    await h.postJson(jar, '/lti/link/code/send', { state: stateId });
    await h.postJson(jar, '/lti/link/code/verify', {
      state: stateId,
      code: lastCodeTo(user.email).code,
    });
    return user;
  }
  const confirm = async (jar: Jar, stateId: string, lmsName?: string) =>
    json(await h.postJson(jar, '/lti/link/confirm', { state: stateId, lmsName }));
  const paired = (userId: string) => db.ltiClassroomIdentity.count({ where: { user_id: userId } });

  const ASKED: [string, LaunchOptions][] = [
    ['names another LMS user', { legacyUserId: 'someone-else' }],
    ['is matched by one LTI 1.1 id and not the other', { lti1p1UserId: 'someone-else' }],
    ['cannot be compared: the token carries no LTI 1.1 id', { legacyUserId: null }],
  ];

  it('a login that names its own LMS user links with nothing to type', async () => {
    const { jar, stateId } = await toLinkScreen({ lti1p1UserId: 'hint' });
    expect((await screenOf(jar, stateId)).typeToLink).toBeNull();
    const user = await toConfirm(jar, stateId);
    expect(String((await confirm(jar, stateId)).redirect)).toMatch(/^\/student\//);
    expect(await paired(user.id)).toBe(1);
  });

  describe.each(ASKED)('a login that %s', (_label, options) => {
    it('sign-in path: the confirm links only once the name is typed', async () => {
      const { jar, stateId } = await toLinkScreen(options);
      const user = await toConfirm(jar, stateId);
      expect(await screenOf(jar, stateId)).toMatchObject({
        typeToLink: NAME,
        lmsName: NAME,
        lmsEmail: 'ada@lms.example',
        account: { name: 'Sara Lee' },
      });
      // Both emails name the LMS identity.
      expect(lastCodeTo(user.email).html).toContain(`“${NAME}”`);

      for (const typed of [undefined, '', 'Sara Lee', 'Zoë', 'ada@lms.example']) {
        expect(await confirm(jar, stateId, typed)).toMatchObject({
          refused: 'wrong_name',
          final: false,
        });
      }
      expect(await paired(user.id)).toBe(0);
      expect(await db.classroomMembership.count({ where: { user_id: user.id } })).toBe(0);

      expect(String((await confirm(jar, stateId, TYPED)).redirect)).toMatch(/^\/student\//);
      expect(await paired(user.id)).toBe(1);
      expect(lastCodeTo(user.email).html).toContain(`the LMS login of “${NAME}”`);
    });

    it('create path: no account is made, finished or linked before the name is typed', async () => {
      const { jar, stateId } = await toLinkScreen(options);
      const email = `new-${randomUUID()}@example.test`;
      const signUp = (address = email) =>
        h.postJson(jar, '/sign-up/email', {
          name: 'New Person',
          email: address,
          password: PASSWORD,
          callbackURL: `/lti/link?state=${stateId}`,
        });
      const name = async (lmsName: string) =>
        json(await h.postJson(jar, '/lti/link/name', { state: stateId, email, lmsName }));

      expect((await signUp()).status).toBe(403);
      expect(await name('New Person')).toMatchObject({ refused: 'wrong_name', final: false });
      expect((await signUp()).status).toBe(403);
      expect(await db.user.count({ where: { email } })).toBe(0);
      // Later steps on their own make nothing either.
      expect(
        await json(await h.postJson(jar, '/lti/link/code/verify', { state: stateId, code: '1' }))
      ).toMatchObject({ refused: 'not_signed_in' });
    });

    it('create path: the typed name holds for the address it was typed beside, and links', async () => {
      const { jar, stateId } = await toLinkScreen(options);
      const email = `new-${randomUUID()}@example.test`;
      const signUp = (address: string) =>
        h.postJson(jar, '/sign-up/email', {
          name: 'New Person',
          email: address,
          password: PASSWORD,
          callbackURL: `/lti/link?state=${stateId}`,
        });
      expect(
        await json(
          await h.postJson(jar, '/lti/link/name', { state: stateId, email, lmsName: TYPED })
        )
      ).toEqual({ confirmed: true });
      expect((await signUp(`other-${email}`)).status).toBe(403);
      expect((await signUp(email)).status).toBe(200);
      const made = await db.user.findFirstOrThrow({ where: { email } });
      h.track('users', made.id);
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
      expect(await paired(made.id)).toBe(1);
    });
  });

  it('a name typed on one link state answers no other', async () => {
    const one = await toLinkScreen({ legacyUserId: 'someone-else' });
    const two = await toLinkScreen({ legacyUserId: 'someone-else' });
    const email = `new-${randomUUID()}@example.test`;
    // The second state, named from the first one's browser.
    expect(
      await json(
        await h.postJson(one.jar, '/lti/link/name', { state: two.stateId, email, lmsName: TYPED })
      )
    ).toMatchObject({ refused: 'expired' });
    await h.postJson(one.jar, '/lti/link/name', { state: one.stateId, email, lmsName: TYPED });
    const signUp = await h.postJson(two.jar, '/sign-up/email', {
      name: 'New Person',
      email,
      password: PASSWORD,
      callbackURL: `/lti/link?state=${two.stateId}`,
    });
    expect(signUp.status).toBe(403);
  });

  it('with no name, the email is asked for; a name of given and family names counts', async () => {
    const { jar, stateId } = await toLinkScreen({ legacyUserId: null, omit: ['name'] });
    expect(await screenOf(jar, stateId)).toMatchObject({
      typeToLink: 'ada@lms.example',
      lmsName: null,
    });
    await toConfirm(jar, stateId);
    expect(await confirm(jar, stateId, 'ada')).toMatchObject({ refused: 'wrong_name' });
    expect(String((await confirm(jar, stateId, ' ADA@lms.example ')).redirect)).toMatch(
      /^\/student\//
    );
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

  it('in the LMS frame: the question goes with the launch to its new tab', async () => {
    const FRAMED = { 'sec-fetch-dest': 'iframe' };
    const SAME = { origin: WEBAPP, 'sec-fetch-site': 'same-origin' };
    for (const [legacyUserId, asks] of [
      ['someone-else', true],
      ['hint', false],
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
      expect((await screenOf(tab, stateOf(where(screen)))).typeToLink).toBe(asks ? NAME : null);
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

  it('“This isn’t my account” on the Join screen leads to a link that still asks', async () => {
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
    expect((await screenOf(jar, stateOf(String(answer.redirect)))).typeToLink).toBe(NAME);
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
