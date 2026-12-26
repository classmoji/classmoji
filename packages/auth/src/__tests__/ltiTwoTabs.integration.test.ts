/**
 * Two launches at the same moment in one browser: two LMS tabs, or two
 * Classmoji items inside one LMS page, framed and top level. Both open, for
 * the same person alone: a ticket still works only in the browser that
 * launched it and once, another person's launch still ends the one before it,
 * and the frame check takes no session but the same person's own of the same
 * class. The launch posts go out as a browser sends them: cross-site, so
 * without the Lax ticket cookies when unframed.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  Jar,
  makeHarness,
  ROLE,
  RUN,
  TEST_USER,
  WEBAPP,
  type FakeInstall,
  type LaunchOptions,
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

const TENANT = 'school.instructure.com';
const FRAMED = { 'sec-fetch-dest': 'iframe' };

describe.skipIf(!RUN)('two launches at once in one browser (real database)', async () => {
  const h = makeHarness(keysByUrl);
  const { db, handlers, server, launch: ltiLaunch } = await h.m();

  let install: FakeInstall;
  let owner: { id: string };
  let slug: string;
  let classroomId: string;
  let otherSlug: string;
  afterAll(() => h.cleanup());
  beforeAll(async () => {
    owner = await h.createUser('Two tabs owner');
    const platform = await h.createPlatform({
      kind: 'canvas',
      multiTenant: true,
      apiOrigin: 'https://*.instructure.com',
    });
    install = await h.createInstall(platform, {
      registeredBy: owner.id,
      tenant: TENANT,
    });
    await db.ltiInstall.update({
      where: { id: install.id },
      data: { api_origin: `https://${TENANT}` },
    });
    const classroom = await h.createClassroom(owner.id);
    ({ slug, id: classroomId } = classroom);
    await h.createLink(install, classroom.id, {
      courseKey: 'one',
      boundBy: owner.id,
    });
    const other = await h.createClassroom(owner.id);
    otherSlug = other.slug;
    await h.createLink(install, other.id, {
      courseKey: 'two',
      boundBy: owner.id,
    });
  });

  let learners = 0;
  /** A learner of their own for each test. */
  const learner = (more: LaunchOptions = {}): LaunchOptions => ({
    sub: `tabs-${++learners}`,
    contextId: 'one',
    ...more,
  });

  type Mode = 'framed' | 'top level';
  const headersOf = (mode: Mode): Record<string, string> => (mode === 'framed' ? FRAMED : {});

  /** The browser's cookies on a cross-site post: unframed, none of the Lax ticket cookies. */
  const crossSiteHeader = (jar: Jar, mode: Mode) =>
    mode === 'framed'
      ? jar.header()
      : jar
          .header()
          .split('; ')
          .filter(pair => !pair.startsWith('classmoji.lti_ticket'))
          .join('; ');

  /** A login; the launch post it leads to, ready to send. */
  async function begin(jar: Jar, mode: Mode, options: LaunchOptions) {
    const { state, nonce } = await h.login(jar, install, {}, headersOf(mode));
    const body = new URLSearchParams({
      id_token: await h.idToken(install, nonce, options),
      state,
    }).toString();
    return () =>
      new Request(`${WEBAPP}/lti/launch`, {
        method: 'POST',
        headers: {
          cookie: crossSiteHeader(jar, mode),
          'content-type': 'application/x-www-form-urlencoded',
          ...headersOf(mode),
        },
        body,
      });
  }

  const get = (jar: Jar, path: string, mode: Mode) =>
    server.auth.handler(
      new Request(`${WEBAPP}${path}`, {
        headers: { cookie: jar.header(), ...headersOf(mode) },
      })
    );

  /** The frame check a response's page posts from inside the frame, or null. */
  async function checkRequest(jar: Jar, response: Response) {
    if (response.status !== 200) return null;
    const html = await response.clone().text();
    const check = /name="check" value="([^"]+)"/.exec(html)?.[1];
    if (!check) return null;
    const frame = /name="frame" value="([^"]+)"/.exec(html)?.[1] ?? '';
    return new Request(`${WEBAPP}/lti/frame-check`, {
      method: 'POST',
      headers: {
        cookie: jar.header(),
        'content-type': 'application/x-www-form-urlencoded',
        ...FRAMED,
        'sec-fetch-site': 'same-origin',
      },
      body: new URLSearchParams({ check, frame }).toString(),
    });
  }

  /** Where a launch step's response leads: its redirect, once its frame check (if any) passed. */
  async function leadsTo(jar: Jar, response: Response) {
    const check = await checkRequest(jar, response);
    if (!check) return response.headers.get('location');
    const answer = jar.take(await handlers.handleLtiFrameCheck(check, server.frameSessionOf));
    return answer.headers.get('location');
  }

  /** The launch posted and its ticket checked: the continue step's address. */
  async function toContinue(jar: Jar, mode: Mode, options: LaunchOptions) {
    const post = await begin(jar, mode, options);
    const next = await leadsTo(jar, jar.take(await handlers.handleLtiLaunch(post())));
    expect(next).toMatch(/^\/api\/auth\/lti\/continue\?ticket=/);
    return next!;
  }

  /** One whole launch; where it lands. */
  async function open(jar: Jar, mode: Mode, options: LaunchOptions) {
    const next = await toContinue(jar, mode, options);
    return leadsTo(jar, jar.take(await get(jar, next, mode)));
  }

  /** Several requests sent before any is answered, their answers applied in order. */
  async function together(jar: Jar, requests: (() => Promise<Response>)[]) {
    const answers = await Promise.all(requests.map(send => send()));
    return answers.map(answer => jar.take(answer));
  }

  const tokenIn = (jar: Jar, mode: Mode) =>
    mode === 'framed' ? jar.frameToken() : jar.sessionToken();
  const sessionIn = async (jar: Jar, mode: Mode) => {
    const token = tokenIn(jar, mode);
    return token ? db.session.findUnique({ where: { token } }) : null;
  };
  const isHome = (location: string | null) =>
    location !== null && new URL(location, WEBAPP).pathname === `/student/${slug}`;

  describe.each<Mode>(['framed', 'top level'])('%s', mode => {
    // MUTATION: one cookie name for every launch → the first ticket reads as another browser's.
    it.each(['a new learner', 'a learner whose session is an hour old'])(
      'every step of two launches of %s interleaved: both open, one session cookie left',
      async who => {
        const jar = new Jar();
        const ada = learner();
        if (who !== 'a new learner') {
          expect(isHome(await open(jar, mode, ada))).toBe(true);
          await h.ageSession({ token: tokenIn(jar, mode)! });
        }
        const posts = [await begin(jar, mode, ada), await begin(jar, mode, ada)];
        const launched = await together(
          jar,
          posts.map(post => () => handlers.handleLtiLaunch(post()))
        );
        const nexts = [
          await leadsTo(jar, launched[0]!),
          await leadsTo(jar, launched[1]!),
        ] as string[];
        for (const next of nexts) expect(next).toMatch(/^\/api\/auth\/lti\/continue\?ticket=/);
        const continued = await together(
          jar,
          nexts.map(next => () => get(jar, next, mode))
        );
        // Both answers are in before either frame's check goes out.
        for (const answer of continued) expect(isHome(await leadsTo(jar, answer))).toBe(true);
        // Whichever cookie the browser kept reads that learner's session.
        const session = await sessionIn(jar, mode);
        expect(session?.lti_classroom_id).toBe(classroomId);
        expect(session?.user_id).toBe(await h.userOfKey(await key(ada)));
      }
    );

    it("the second launch's continue step, run while the first is still under way, leaves the first's cookie working", async () => {
      const jar = new Jar();
      const ada = learner();
      const first = await toContinue(jar, mode, ada);
      const second = await toContinue(jar, mode, ada);
      const opened = jar.take(await get(jar, first, mode));
      const token = tokenIn(jar, mode)!;
      const expires = (await sessionIn(jar, mode))!.expires_at;
      const again = jar.take(await get(jar, second, mode));
      // MUTATION: move the token on every relaunch → the first item's requests read signed out.
      expect(tokenIn(jar, mode)).toBe(token);
      expect((await sessionIn(jar, mode))!.expires_at).toEqual(expires);
      expect(isHome(await leadsTo(jar, again))).toBe(true);
      expect(isHome(await leadsTo(jar, opened))).toBe(true);
    });

    it('a ticket opens only in the browser that launched it, and once', async () => {
      const jar = new Jar();
      const ada = learner();
      const next = await toContinue(jar, mode, ada);
      const ticket = new URL(next, WEBAPP).searchParams.get('ticket')!;
      // Another browser: with no ticket cookie, with one of its own launch, and
      // with its own renamed for the stolen ticket.
      const thief = new Jar();
      await toContinue(thief, mode, learner());
      const renamed = new Jar();
      renamed.set(jar.ticketNames().at(-1)!, thief.get(thief.ticketNames().at(-1)!)!);
      for (const browser of [new Jar(), thief, renamed]) {
        const refused = browser.take(await get(browser, next, mode));
        expect(refused.headers.get('location')).toBe('/lti/notice?reason=expired');
        expect(tokenIn(browser, mode)).toBeNull();
      }
      // None of those reached the ticket: it opens where it was launched, once.
      const spent = jar.copy();
      expect(isHome(await leadsTo(jar, jar.take(await get(jar, next, mode))))).toBe(true);
      const again = await get(spent, next, mode);
      expect(again.headers.get('location')).toBe('/lti/notice?reason=expired');
      expect(ticket.startsWith(ltiLaunch.bindingMark(spent.binding()!))).toBe(true);
    });

    it('a launch post sent twice at once opens one launch; the other is refused as replayed', async () => {
      const jar = new Jar();
      const post = await begin(jar, mode, learner());
      const answers = await Promise.all([
        handlers.handleLtiLaunch(post()),
        handlers.handleLtiLaunch(post()),
      ]);
      const leads: (string | null)[] = [];
      for (const answer of answers) {
        const browser = jar.copy();
        leads.push(await leadsTo(browser, browser.take(answer)));
      }
      expect(leads.filter(to => to?.startsWith('/api/auth/lti/continue'))).toHaveLength(1);
    });

    // MUTATION: keep another person's ticket cookies → the earlier one's ticket still opens; this fails.
    it("another learner's launch ends the tickets and the session of the one before it", async () => {
      const jar = new Jar();
      const [ada, ben] = [learner(), learner()];
      expect(isHome(await open(jar, mode, ada))).toBe(true);
      const adas = (await sessionIn(jar, mode))!;
      const pending = await toContinue(jar, mode, ada);
      expect(isHome(await open(jar, mode, ben))).toBe(true);
      expect(await db.session.count({ where: { id: adas.id } })).toBe(0);
      const bens = (await sessionIn(jar, mode))!;
      expect(bens.user_id).not.toBe(adas.user_id);
      expect(jar.ticketNames()).toHaveLength(1);

      const refused = jar.take(await get(jar, pending, mode));
      expect(refused.headers.get('location')).toBe('/lti/notice?reason=expired');
      expect((await sessionIn(jar, mode))!.id).toBe(bens.id);
    });

    it('a browser keeps at most ten ticket cookies, whoever keeps launching', async () => {
      const jar = new Jar();
      const ada = learner();
      for (let n = 0; n < 13; n++) expect(isHome(await open(jar, mode, ada))).toBe(true);
      expect(jar.ticketNames()).toHaveLength(10);
    });

    it('a session that got its token past the two minutes gets a new one on a relaunch', async () => {
      const jar = new Jar();
      const ada = learner();
      expect(isHome(await open(jar, mode, ada))).toBe(true);
      const { id, token, expires_at } = (await sessionIn(jar, mode))!;
      await db.session.update({
        where: { id },
        data: {
          expires_at: new Date(expires_at.getTime() - ltiLaunch.RELAUNCH_KEEP_TOKEN_MS - 1_000),
        },
      });
      expect(isHome(await open(jar, mode, ada))).toBe(true);
      const now = (await sessionIn(jar, mode))!;
      expect(now.id).toBe(id);
      expect(now.token).not.toBe(token);
      expect(await db.session.count({ where: { token } })).toBe(0);
    });

    it('a Student View relaunch keeps the session of the same person acting only', async () => {
      const jar = new Jar();
      const view = (acting: string): LaunchOptions => ({
        sub: 'test-student',
        contextId: 'one',
        roles: [ROLE('Learner'), TEST_USER],
        custom: { masquerading_user: acting },
      });
      expect(isHome(await open(jar, mode, view('teacher-1')))).toBe(true);
      const first = (await sessionIn(jar, mode))!;
      expect(first.lti_acting_id).toBe('teacher-1');
      expect(isHome(await open(jar, mode, view('teacher-1')))).toBe(true);
      expect((await sessionIn(jar, mode))!.token).toBe(first.token);
      expect(isHome(await open(jar, mode, view('teacher-2')))).toBe(true);
      const theirs = (await sessionIn(jar, mode))!;
      expect(theirs.id).not.toBe(first.id);
      expect(theirs.lti_acting_id).toBe('teacher-2');
      expect(await db.session.count({ where: { id: first.id } })).toBe(0);
    });
  });

  const key = (options: LaunchOptions) => h.userKey(install.platform, options.sub!, TENANT);

  describe('what a frame check takes for the session it is about', () => {
    /** A framed launch up to its session's check, not yet posted. */
    async function atCheck(options: LaunchOptions) {
      const jar = new Jar();
      const next = await toContinue(jar, 'framed', options);
      const page = jar.take(await get(jar, next, 'framed'));
      const session = (await sessionIn(jar, 'framed'))!;
      return { jar, page, session };
    }
    /** That check's answer from a frame whose cookie names `token`. */
    async function answered(
      { jar, page }: Awaited<ReturnType<typeof atCheck>>,
      token: string | null
    ) {
      const browser = new Jar();
      for (const name of jar.ticketNames()) browser.set(name, jar.get(name)!);
      if (token) await holdInFrame(browser, token);
      const check = (await checkRequest(browser, page))!;
      return handlers.handleLtiFrameCheck(check, server.frameSessionOf);
    }
    /** Sets the browser's frame cookie to a session's token, signed as the launch signs it. */
    async function holdInFrame(jar: Jar, token: string) {
      const { createHmac } = await import('node:crypto');
      const { secret } = await server.auth.$context;
      const signature = createHmac('sha256', secret).update(token).digest('base64');
      jar.set('classmoji.lti_frame_token', encodeURIComponent(`${token}.${signature}`));
    }
    /** A second launch session of the same learner, held by another browser. */
    async function sibling(options: LaunchOptions) {
      const jar = new Jar();
      expect(await open(jar, 'framed', options)).toMatch(/^\/student\//);
      return (await sessionIn(jar, 'framed'))!;
    }
    const goesOn = (response: Response) => isHome(response.headers.get('location'));

    it('the one it opened, or another live one of the same person and class', async () => {
      const ada = learner();
      const own = await atCheck(ada);
      expect(goesOn(await answered(own, own.session.token))).toBe(true);
      const second = await atCheck(ada);
      const other = await sibling(ada);
      expect(other.id).not.toBe(second.session.id);
      expect(goesOn(await answered(second, other.token))).toBe(true);
      // Its own session, which another launch may be refreshing, is left as it is.
      expect(await db.session.count({ where: { id: second.session.id } })).toBe(1);
    });

    // MUTATION: take any live launch session → every one of these goes on; this fails.
    it.each([
      ['none', async () => null],
      ["another learner's", async () => (await sibling(learner())).token],
      [
        "the same person's of another class",
        async (ada: LaunchOptions) => (await sibling({ ...ada, contextId: 'two' })).token,
      ],
      [
        "the same person's, expired",
        async (ada: LaunchOptions) => {
          const { id, token } = await sibling(ada);
          await db.session.update({
            where: { id },
            data: { expires_at: new Date(Date.now() - 1_000) },
          });
          return token;
        },
      ],
      [
        "a frame copy of the same person's",
        async (ada: LaunchOptions) => ltiLaunch.frameCopyOf((await sibling(ada)).id),
      ],
      [
        'a link session of the same person',
        async (ada: LaunchOptions) => {
          const { id, token } = await sibling(ada);
          await db.session.update({
            where: { id },
            data: { lti_link_nonce: 'nonce' },
          });
          return token;
        },
      ],
      [
        "the same person's full session",
        async (ada: LaunchOptions) => h.signIn(new Jar(), (await h.userOfKey(await key(ada)))!),
      ],
    ] as [string, (ada: LaunchOptions) => Promise<string | null>][])('not %s', async (_, held) => {
      const ada = learner();
      const launched = await atCheck(ada);
      const token = await held(ada);
      const answer = await answered(launched, token);
      expect(answer.headers.get('location')).toBeNull();
      expect(await answer.text()).toContain('action="/lti/resume"');
      expect(await db.session.count({ where: { id: launched.session.id } })).toBe(0);
    });

    it("a Student View's: the same person acting only", async () => {
      const view = (acting: string): LaunchOptions => ({
        sub: 'test-student',
        contextId: 'one',
        roles: [ROLE('Learner'), TEST_USER],
        custom: { masquerading_user: acting },
      });
      const same = await atCheck(view('teacher-1'));
      expect(goesOn(await answered(same, (await sibling(view('teacher-1'))).token))).toBe(true);

      const launched = await atCheck(view('teacher-1'));
      const theirs = await sibling(view('teacher-2'));
      expect(theirs.user_id).toBe(launched.session.user_id);
      // MUTATION: leave out who acts → another teacher's session answers; this fails.
      const answer = await answered(launched, theirs.token);
      expect(answer.headers.get('location')).toBeNull();
      expect(await answer.text()).toContain('action="/lti/resume"');
    });

    // Two that name nobody may be two people.
    // MUTATION: match a check and a session that both name no one → this fails.
    it("a Student View's that names no one: its own session alone", async () => {
      const { frameCheck } = await import('../lti/handoff.ts');
      const view: LaunchOptions = {
        sub: 'test-student',
        contextId: 'one',
        roles: [ROLE('Learner'), TEST_USER],
        custom: { masquerading_user: 'teacher-1' },
      };
      const launched = await atCheck(view);
      const other = await sibling(view);
      await db.session.updateMany({
        where: { id: { in: [launched.session.id, other.id] } },
        data: { lti_acting_id: null },
      });
      const claims = { ...(await h.claimsFor(install, view)), actingId: null };
      const check = () =>
        frameCheck({
          kind: 'session',
          sessionId: launched.session.id,
          userId: launched.session.user_id,
          classroomId,
          next: `/student/${slug}`,
          claims,
        });
      const own = { ...launched, page: await check() };
      expect(goesOn(await answered(own, launched.session.token))).toBe(true);
      const another = { ...launched, page: await check() };
      expect((await answered(another, other.token)).headers.get('location')).toBeNull();
    });

    it('a check that says no person or class takes the session it names alone', async () => {
      const ada = learner();
      const { frameCheck } = await import('../lti/handoff.ts');
      const other = await sibling(ada);
      const launched = await atCheck(ada);
      const claims = await h.claimsFor(install, ada);
      const check = {
        kind: 'session' as const,
        sessionId: launched.session.id,
        next: `/student/${slug}`,
        claims,
      };
      const page = await frameCheck(check);
      expect(
        (await answered({ ...launched, page }, other.token)).headers.get('location')
      ).toBeNull();
      const again = await atCheck(ada);
      const own = await frameCheck({ ...check, sessionId: again.session.id });
      expect(goesOn(await answered({ ...again, page: own }, again.session.token))).toBe(true);
    });
  });

  it('two classes at once in one browser: each opens, and the browser is left in the last one', async () => {
    const jar = new Jar();
    const ada = learner();
    const nexts = [
      await toContinue(jar, 'top level', ada),
      await toContinue(jar, 'top level', { ...ada, contextId: 'two' }),
    ];
    const landed: (string | null)[] = [];
    for (const next of nexts) {
      landed.push(jar.take(await get(jar, next, 'top level')).headers.get('location'));
    }
    expect(landed.map(to => new URL(to!, WEBAPP).pathname)).toEqual([
      `/student/${slug}`,
      `/student/${otherSlug}`,
    ]);
  });

  describe('a full sign-in in the browser', () => {
    it('two launches at once each still ask "Continue as", and neither touches it', async () => {
      const jar = new Jar();
      const token = await h.signIn(jar, owner.id);
      const ada = learner();
      const nexts = [
        await toContinue(jar, 'top level', ada),
        await toContinue(jar, 'top level', ada),
      ];
      for (const next of nexts) {
        const asked = jar.take(await get(jar, next, 'top level'));
        expect(asked.headers.get('location')).toMatch(/^\/lti\/continue-as\?state=/);
      }
      expect(jar.sessionToken()).toBe(token);
      expect(await h.userOfKey(await key(ada))).toBeNull();
    });

    it('one viewing as someone is still refused', async () => {
      const jar = new Jar();
      const viewed = await h.createUser('Viewed');
      const token = await h.signIn(jar, viewed.id);
      await db.session.update({
        where: { token },
        data: { impersonatedBy: owner.id },
      });
      const next = await toContinue(jar, 'top level', learner());
      const refused = jar.take(await get(jar, next, 'top level'));
      expect(refused.headers.get('location')).toBe('/lti/notice?reason=viewing_as');
    });
  });

  // MUTATION: keep no person at /lti/resume → the learner's own ticket goes, or
  // the other person's stays; this fails.
  it("the new tab a framed launch leaves for keeps that person's tickets and ends another's", async () => {
    const { ticketPerson } = await import('../lti/cookies.ts');
    const ada = learner();
    const frame = new Jar();
    const post = await begin(frame, 'framed', ada);
    // The frame keeps no cookie: the check offers the launch in a new tab.
    const page = await handlers.handleLtiLaunch(post());
    const check = (await checkRequest(new Jar(), page))!;
    const offered = await handlers.handleLtiFrameCheck(check, server.frameSessionOf);
    const handoff = /name="handoff" value="([^"]+)"/.exec(await offered.text())![1]!;

    const tab = new Jar();
    const person = ticketPerson({ platformId: install.platform.id, sub: ada.sub! });
    const own = await tab.addTicket(person);
    const others = await tab.addTicket(ticketPerson({ platformId: install.platform.id, sub: 'x' }));
    tab.take(
      await handlers.handleLtiResume(
        new Request(`${WEBAPP}/lti/resume`, {
          method: 'POST',
          headers: {
            cookie: tab.header(),
            'content-type': 'application/x-www-form-urlencoded',
            'sec-fetch-site': 'same-origin',
          },
          body: new URLSearchParams({ handoff }).toString(),
        })
      )
    );
    expect(tab.ticketNames()).toContain(own);
    expect(tab.ticketNames()).not.toContain(others);
    expect(tab.ticketNames()).toHaveLength(2);
    expect(tab.get(tab.ticketNames().at(-1)!)).toMatch(new RegExp(`\\.${person}$`));
  });

  // MUTATION: expire a dead frame cookie on every response → a launch's own
  // step takes away the cookie another launch just set; this fails.
  it("a launch's own step leaves the frame cookie another launch may just have replaced; any other request ends a dead one", async () => {
    const jar = new Jar();
    expect(isHome(await open(jar, 'framed', learner()))).toBe(true);
    const { id } = (await sessionIn(jar, 'framed'))!;
    await db.session.update({
      where: { id },
      data: { token: `moved-${id}` },
    });
    const passed = async (path: string, method = 'POST') => {
      const response = await server.frameCookieMiddleware(
        {
          request: new Request(`${WEBAPP}${path}`, {
            method,
            headers: { cookie: jar.header(), 'sec-fetch-dest': 'iframe' },
          }),
        } as never,
        async () => new Response('ok')
      );
      return (response as Response).headers.getSetCookie();
    };
    for (const path of ['/lti/login', '/lti/launch', '/lti/frame-check']) {
      expect(await passed(path)).toEqual([]);
    }
    expect(await passed('/api/auth/lti/continue?ticket=t', 'GET')).toEqual([]);
    expect((await passed(`/student/${slug}`)).join()).toMatch(/lti_frame_token=;/);
    expect((await passed('/lti/launched')).join()).toMatch(/lti_frame_token=;/);
    expect((await passed('/api/auth/lti/continue-as')).join()).toMatch(/lti_frame_token=;/);
  });
});
