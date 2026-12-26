/**
 * A Coursera login initiation with `Origin: null` (Safari, in a tab opened
 * from a page whose referrer policy is `no-referrer` or `same-origin`), on a
 * real database: its launch opens nothing until the browser answers
 * "Continue as <name>?" (`/lti/confirm`). Continue goes on as any launch
 * does; "Not me", a replay from another browser, a stale answer and another
 * site's post open nothing, and the same browser's second post of an answer
 * goes where the first went. A launch no session could open is refused before
 * the question. A Canvas null Origin and a framed initiation are refused
 * before any state is made.
 *
 * Runs only against a local database that is not the shared dev one:
 *   DATABASE_URL=postgresql://…@localhost:5432/<scratch> npx vitest run src/__tests__/ltiConfirm.integration.test.ts
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SignJWT } from 'jose';
import { Jar, LTI, makeHarness, ROLE, RUN, WEBAPP, type FakeInstall } from './ltiHarness.ts';

const keysByUrl = vi.hoisted(() => new Map<string, unknown>());
vi.mock('@classmoji/services/lti-fetch', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/services/lti-fetch')>()),
  ltiFetchJson: vi.fn(async (url: string) => {
    const keys = keysByUrl.get(url);
    if (!keys) throw new Error('unreachable');
    return keys;
  }),
}));

const DL = 'https://purl.imsglobal.org/spec/lti-dl/claim/';
const SAME_ORIGIN = { origin: WEBAPP, 'sec-fetch-site': 'same-origin' };

describe.skipIf(!RUN)('LTI: a Coursera launch asked about first (real database)', async () => {
  const h = makeHarness(keysByUrl);
  const { db, handlers, launch } = await h.m();

  let owner: { id: string };
  let classroom: { id: string; slug: string; name: string };
  let closed: { id: string; name: string };
  let locked: { id: string; name: string };
  let coursera: FakeInstall;
  let pending: FakeInstall;
  let unlinked: FakeInstall;
  let canvas: FakeInstall;
  const learners: Record<string, string> = {};

  beforeAll(async () => {
    owner = await h.createUser('Confirm owner');
    classroom = await h.createClassroom(owner.id, { name: 'Web <Dev> 101' });
    const platform = await h.createPlatform({ kind: 'coursera' });
    for (const sub of ['mooc-1', 'mooc-2', 'mooc-3', 'mooc-4', 'mooc-5', 'mooc-6']) {
      learners[sub] = await h.userKey(platform, sub);
    }
    coursera = await h.createInstall(platform, { registeredBy: owner.id });
    await h.createLink(coursera, classroom.id, { courseKey: 'C1', boundBy: owner.id });
    closed = await h.createClassroom(owner.id, { name: 'Closed class' });
    await db.classroom.update({ where: { id: closed.id }, data: { status: 'UNPUBLISHED' } });
    await h.createLink(coursera, closed.id, { courseKey: 'C4', boundBy: owner.id });
    locked = await h.createClassroom(owner.id, { name: 'Locked class' });
    await db.classroom.update({ where: { id: locked.id }, data: { status: 'LOCKED' } });
    await h.createLink(coursera, locked.id, { courseKey: 'C5', boundBy: owner.id });
    const off = await h.createLink(coursera, (await h.createClassroom(owner.id)).id, {
      courseKey: 'C6',
      boundBy: owner.id,
    });
    await db.ltiCourseLink.update({ where: { id: off.id }, data: { disabled_at: new Date() } });
    pending = await h.createInstall(platform, { registeredBy: owner.id, proven: false });
    unlinked = await h.createInstall(platform, { registeredBy: owner.id });
    canvas = await h.createInstall(
      await h.createPlatform({
        kind: 'canvas',
        multiTenant: true,
        apiOrigin: 'https://*.instructure.com',
      }),
      { registeredBy: owner.id, tenant: 'school-a.instructure.com' }
    );
  });

  afterAll(() => h.cleanup());

  const where = (response: Response) => response.headers.get('location') ?? '';
  /** A copy of the jar as it stands (a request sent before a response came back). */
  const copyOf = (jar: Jar) => {
    const copy = new Jar();
    for (const pair of jar.header().split('; ').filter(Boolean)) {
      const at = pair.indexOf('=');
      copy.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return copy;
  };
  const stateRows = (kind: string) =>
    db.verification.count({ where: { identifier: { startsWith: `lti:${kind}:` } } });
  const confirmOf = (html: string) => /name="confirm" value="([^"]+)"/.exec(html)?.[1] ?? null;

  /** A null-origin login and its launch; answers the launch's response and its page. */
  async function launchUnconfirmed(
    jar: Jar,
    install: FakeInstall,
    o: Parameters<typeof h.idToken>[2] = {},
    launchHeaders: Record<string, string> = {}
  ) {
    const { state, nonce, location } = await h.login(jar, install, {}, { origin: 'null' });
    expect(location).not.toBeNull();
    const response = await h.post(jar, state, await h.idToken(install, nonce, o), launchHeaders);
    const html = response.status === 200 ? await response.clone().text() : '';
    return { response, html, confirm: confirmOf(html) };
  }

  async function answer(
    jar: Jar,
    confirm: string | null,
    reply: string,
    headers: Record<string, string> = SAME_ORIGIN
  ) {
    return jar.take(
      await handlers.handleLtiConfirm(
        new Request(`${WEBAPP}/lti/confirm`, {
          method: 'POST',
          headers: {
            cookie: jar.header(),
            'content-type': 'application/x-www-form-urlencoded',
            ...headers,
          },
          body: new URLSearchParams({ confirm: confirm ?? '', answer: reply }).toString(),
        })
      )
    );
  }

  const LEARNER = (sub: string) => ({ sub, contextId: 'ondemand~C1!~S1' });

  describe('the login', () => {
    it('takes a top-level Coursera POST with Origin null, and refuses it framed', async () => {
      expect((await h.login(new Jar(), coursera, {}, { origin: 'null' })).location).not.toBeNull();
      const framed = await h.login(
        new Jar(),
        coursera,
        {},
        { origin: 'null', 'sec-fetch-dest': 'iframe' }
      );
      expect(framed.location).toBeNull();
      // The notice shows in Coursera's frame.
      expect(framed.response.status).toBe(200);
      expect(await framed.response.text()).toContain('couldn');
      expect(framed.response.headers.get('content-security-policy')).toContain(
        'frame-ancestors https://www.coursera.org'
      );
      expect(framed.response.headers.getSetCookie()).toEqual([]);
    });

    it('still refuses a Canvas POST with Origin null', async () => {
      const refused = await h.login(new Jar(), canvas, {}, { origin: 'null' });
      expect(refused.location).toBeNull();
      expect(where(refused.response)).toBe('/lti/notice?reason=refused');
      expect(refused.response.headers.getSetCookie()).toEqual([]);
    });
  });

  describe('the launch', () => {
    it('opens nothing and asks "Continue as <name>?", naming the class, on a page no frame shows', async () => {
      const jar = new Jar();
      const { response, html, confirm } = await launchUnconfirmed(jar, coursera, LEARNER('mooc-1'));
      expect(response.status).toBe(200);
      expect(html).toContain('Continue as <bdi class="name">Ada Learner</bdi>?');
      expect(html).toContain('<strong>Web &#60;Dev&#62; 101</strong>');
      expect(html).toContain('<form method="post" action="/lti/confirm">');
      expect(html).toContain('name="answer" value="continue"');
      expect(html).toContain('name="answer" value="not_me"');
      expect(confirm).toMatch(/^[A-Za-z0-9_-]{32}$/);
      expect(response.headers.get('x-frame-options')).toBe('DENY');
      expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
      expect(response.headers.get('content-security-policy')).toContain("script-src 'none'");
      expect(response.headers.get('referrer-policy')).toBe('same-origin');
      // The Lax ticket cookie is set; no session, no learner, nothing else.
      // MUTATION: name it as a launch that waits on no page → this fails.
      expect(jar.ticketNames()).toEqual([
        expect.stringMatching(/^classmoji\.lti_ticket\.[0-9a-f]$/),
      ]);
      expect(jar.sessionToken()).toBeNull();
      expect(await h.userOfKey(learners['mooc-1']!)).toBeNull();
    });

    it('names the token’s own name only, and says "Continue to Classmoji?" when it gives none', async () => {
      const { html } = await launchUnconfirmed(new Jar(), coursera, {
        ...LEARNER('mooc-2'),
        omit: ['name'],
      });
      expect(html).toContain('Continue to Classmoji?');
      expect(html).not.toContain('ada@lms.example');
    });

    it('is refused inside a frame, with the notice that frame shows', async () => {
      const jar = new Jar();
      const { response, html, confirm } = await launchUnconfirmed(
        jar,
        coursera,
        LEARNER('mooc-2'),
        {
          'sec-fetch-dest': 'iframe',
        }
      );
      expect(response.status).toBe(200);
      expect(html).toContain('This launch couldn&#39;t be checked');
      expect(confirm).toBeNull();
      expect(jar.binding()).toBeNull();
    });

    it('asks before a staff launch, a bind and an install’s proof launch too', async () => {
      const instructor = { sub: 'teacher-1', roles: [ROLE('Instructor')] };
      const staff = await launchUnconfirmed(new Jar(), coursera, {
        ...instructor,
        contextId: 'ondemand~C1!~S1',
      });
      expect(staff.confirm).not.toBeNull();

      const bind = await launchUnconfirmed(new Jar(), unlinked, {
        ...instructor,
        contextId: 'ondemand~C2!~S1',
      });
      expect(bind.confirm).not.toBeNull();
      // No class yet: the LMS's course title.
      expect(bind.html).toContain('<strong>Fake course</strong>');

      const jar = new Jar();
      const proof = await launchUnconfirmed(jar, pending, {
        ...instructor,
        contextId: 'ondemand~C3!~S1',
      });
      expect(proof.confirm).not.toBeNull();
      expect(where(await answer(jar, proof.confirm, 'not_me'))).toBe('/lti/notice?reason=not_me');
      const row = await db.ltiInstall.findUniqueOrThrow({ where: { id: pending.id } });
      expect(row.proven_at).toBeNull();
      expect(row.proof_launch).toBeNull();
    });

    it('asks before a deep linking request, and Continue goes on to the picker', async () => {
      const jar = new Jar();
      const { state, nonce } = await h.login(jar, coursera, {}, { origin: 'null' });
      const payload = h.payload(coursera, nonce, {
        roles: [ROLE('Instructor')],
        contextId: 'ondemand~C1!~S1',
        messageType: 'LtiDeepLinkingRequest',
        omit: [`${LTI}resource_link`],
      });
      payload[`${DL}deep_linking_settings`] = {
        deep_link_return_url: `${coursera.platform.issuer}/dl`,
        accept_types: ['ltiResourceLink'],
        accept_presentation_document_targets: ['iframe', 'window'],
        accept_multiple: true,
      };
      const now = Math.floor(Date.now() / 1000);
      const token = await new SignJWT(payload)
        .setProtectedHeader({ alg: 'RS256', kid: coursera.platform.kid })
        .setIssuer(coursera.platform.issuer)
        .setAudience(coursera.clientId)
        .setSubject('dl-teacher')
        .setIssuedAt(now)
        .setExpirationTime(now + 300)
        .sign(coursera.platform.privateKey);
      const response = await h.post(jar, state, token);
      expect(response.status).toBe(200);
      const html = await response.text();
      // The LMS course's title: the class is named only past the picker's gate.
      expect(html).toContain('<strong>Fake course</strong>');
      expect(html).not.toContain('Web &#60;Dev&#62; 101');
      const { ticketPerson } = await import('../lti/cookies.ts');
      const of = (sub: string) => ticketPerson({ platformId: coursera.platform.id, sub });
      const own = await jar.addTicket(of('dl-teacher'));
      const others = await jar.addTicket(of('mooc-4'));
      const continued = await answer(jar, confirmOf(html), 'continue');
      expect(continued.status).toBe(303);
      expect(where(continued)).toMatch(/^\/lti\/deep-link\?state=[A-Za-z0-9_-]{32}$/);
      // Whose request it is stays with it: their own tickets stay, another's went.
      expect(jar.ticketNames()).toContain(own);
      expect(jar.ticketNames()).not.toContain(others);
    });
  });

  describe('the answer', () => {
    it('Continue opens exactly as a launch with a confirmed login does', async () => {
      const jar = new Jar();
      const { confirm } = await launchUnconfirmed(jar, coursera, LEARNER('mooc-3'));
      const continued = await answer(jar, confirm, 'continue');
      expect(continued.status).toBe(303);
      expect(where(continued)).toMatch(/^\/api\/auth\/lti\/continue\?ticket=/);
      const opened = await h.follow(jar, where(continued));
      expect(where(opened)).toBe(`/student/${classroom.slug}`);
      expect(jar.sessionToken()).not.toBeNull();
      expect(await h.userOfKey(learners['mooc-3']!)).not.toBeNull();

      // The same launch with Coursera's own Origin lands the same way.
      const plain = new Jar();
      expect(where(await h.launch(plain, coursera, LEARNER('mooc-4')))).toBe(
        `/student/${classroom.slug}`
      );
    });

    it('"Not me" writes nothing and opens nothing, and the launch cannot be continued after', async () => {
      const jar = new Jar();
      const { confirm } = await launchUnconfirmed(jar, coursera, LEARNER('mooc-5'));
      const sessionsBefore = await db.session.count();
      const declined = await answer(jar, confirm, 'not_me');
      expect(declined.status).toBe(303);
      expect(where(declined)).toBe('/lti/notice?reason=not_me');
      expect(jar.sessionToken()).toBeNull();
      expect(await h.userOfKey(learners['mooc-5']!)).toBeNull();
      expect(await db.session.count()).toBe(sessionsBefore);
      // A later Continue of the same launch is answered as the first answer was.
      const after = await answer(jar, confirm, 'continue');
      expect(where(after)).toBe('/lti/notice?reason=not_me');
      expect(after.headers.getSetCookie()).toEqual([]);
      expect(jar.sessionToken()).toBeNull();
      expect(await h.userOfKey(learners['mooc-5']!)).toBeNull();
      expect(await db.session.count()).toBe(sessionsBefore);
    });

    it('refuses a replay (another browser, another site’s post, the continue step), leaving the launch to its own browser', async () => {
      const jar = new Jar();
      const { confirm } = await launchUnconfirmed(jar, coursera, LEARNER('mooc-6'));

      // Another site's post (its Origin, or a cross-site fetch) changes nothing.
      expect(
        where(await answer(jar, confirm, 'continue', { origin: 'https://elsewhere.example' }))
      ).toBe('/lti/notice?reason=refused');
      expect(
        where(
          await answer(jar, confirm, 'continue', {
            origin: WEBAPP,
            'sec-fetch-site': 'cross-site',
          })
        )
      ).toBe('/lti/notice?reason=refused');
      expect(where(await answer(jar, confirm, 'continue', {}))).toBe('/lti/notice?reason=refused');
      // The confirm id is no ticket: the continue step does not take it.
      const asTicket = await h.follow(jar, `/api/auth/lti/continue?ticket=${confirm}`);
      expect(where(asTicket)).toBe('/lti/notice?reason=expired');
      expect(jar.sessionToken()).toBeNull();

      // Another browser holding the id (no ticket cookie, or its own) gets nothing.
      expect(where(await answer(new Jar(), confirm, 'continue'))).toBe(
        '/lti/notice?reason=expired'
      );
      const otherBrowser = new Jar();
      await launchUnconfirmed(otherBrowser, coursera, LEARNER('mooc-6'));
      expect(where(await answer(otherBrowser, confirm, 'continue'))).toBe(
        '/lti/notice?reason=expired'
      );
      expect(otherBrowser.sessionToken()).toBeNull();
      expect(await h.userOfKey(learners['mooc-6']!)).toBeNull();

      // None of that used the launch up: its own browser answers it after.
      const continued = await answer(jar, confirm, 'continue');
      expect(where(continued)).toMatch(/^\/api\/auth\/lti\/continue\?ticket=/);
      expect(where(await h.follow(jar, where(continued)))).toBe(`/student/${classroom.slug}`);
    });

    it('refuses a stale answer: the launch’s ten minutes over', async () => {
      const jar = new Jar();
      const { confirm } = await launchUnconfirmed(jar, coursera, LEARNER('mooc-4'));
      const { count } = await db.verification.updateMany({
        where: { identifier: `lti:confirm:${launch.ltiHmac('confirm', confirm!)}` },
        data: { expires_at: new Date(Date.now() - 24 * 3_600_000) },
      });
      expect(count).toBe(1);
      expect(where(await answer(jar, confirm, 'continue'))).toBe('/lti/notice?reason=expired');
      expect(jar.sessionToken()).toBeNull();
    });

    it('refuses an answer that is neither Continue nor "Not me", and a GET-shaped post', async () => {
      const jar = new Jar();
      const { confirm } = await launchUnconfirmed(jar, coursera, LEARNER('mooc-2'));
      expect(where(await answer(jar, confirm, 'yes'))).toBe('/lti/notice?reason=refused');
      // Still there for the real answer.
      expect(where(await answer(jar, confirm, 'continue'))).toMatch(
        /^\/api\/auth\/lti\/continue\?ticket=/
      );
      const get = await handlers.handleLtiConfirm(
        new Request(`${WEBAPP}/lti/confirm?confirm=${confirm}&answer=continue`, {
          headers: { cookie: jar.header(), ...SAME_ORIGIN },
        })
      );
      expect(where(get)).toBe('/lti/notice?reason=refused');
    });

    it('logs a code for the question and each first answer, with no name, id or hint', async () => {
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      try {
        const yes = new Jar();
        const asked = await launchUnconfirmed(yes, coursera, LEARNER('mooc-1'));
        await answer(yes, asked.confirm, 'continue');
        // A second post of the same answer logs nothing more.
        await answer(yes, asked.confirm, 'continue');
        const no = new Jar();
        const declined = await launchUnconfirmed(no, coursera, LEARNER('mooc-1'));
        await answer(no, declined.confirm, 'not_me');
        const lines = info.mock.calls.map(call => call.join(' '));
        expect(lines.filter(l => l === '[lti] launch unconfirmed: asked')).toHaveLength(2);
        expect(lines.filter(l => l === '[lti] launch unconfirmed: continued')).toHaveLength(1);
        expect(lines).toContain('[lti] launch unconfirmed: not_me');
        const all = lines.join('\n');
        expect(all).not.toMatch(/Ada|mooc-1|hint/);
        expect(all).not.toContain(asked.confirm!);
      } finally {
        info.mockRestore();
      }
    });

    it('sends the ticket cookie again with its full ten minutes on Continue, and none on "Not me"', async () => {
      const jar = new Jar();
      const { confirm } = await launchUnconfirmed(jar, coursera, LEARNER('mooc-3'));
      const [name] = jar.ticketNames();
      const value = jar.get(name!);
      const continued = await answer(jar, confirm, 'continue');
      const cookie = continued.headers
        .getSetCookie()
        .find(c => c.startsWith('classmoji.lti_ticket'));
      // The same binding (the ticket is bound to it), a fresh lifetime.
      expect(cookie).toBeDefined();
      expect(cookie!.split(';')[0]).toBe(`${name}=${value}`);
      expect(cookie).toMatch(/Max-Age=600/i);
      expect(cookie).toMatch(/SameSite=Lax/i);

      const no = new Jar();
      const declined = await launchUnconfirmed(no, coursera, LEARNER('mooc-3'));
      expect((await answer(no, declined.confirm, 'not_me')).headers.getSetCookie()).toEqual([]);
    });

    // The launch post is cross-site: the browser's other ticket cookies come with the answer.
    // MUTATION: end no other person's cookies with an answer → theirs stay; this fails.
    it.each(['continue', 'not_me'])(
      "either answer ends another person's tickets, and keeps this one's (%s), a later post of it too",
      async reply => {
        const { ticketPerson } = await import('../lti/cookies.ts');
        const of = (sub: string) => ticketPerson({ platformId: coursera.platform.id, sub });
        const jar = new Jar();
        const { confirm } = await launchUnconfirmed(jar, coursera, LEARNER('mooc-3'));
        const [asked] = jar.ticketNames();
        const own = await jar.addTicket(of('mooc-3'));
        const others = await jar.addTicket(of('mooc-4'));
        const again = jar.copy();
        for (const browser of [jar, again]) {
          await answer(browser, confirm, reply);
          expect(browser.ticketNames().sort()).toEqual([asked, own].sort());
          expect(browser.ticketNames()).not.toContain(others);
        }
      }
    );

    it('answers a double click as its first post: the same place, from the cookie before or after it', async () => {
      const jar = new Jar();
      const { confirm } = await launchUnconfirmed(jar, coursera, LEARNER('mooc-4'));
      const sentFirst = copyOf(jar);
      const tickets = await stateRows('ticket');
      const first = await answer(jar, confirm, 'continue');
      expect(where(first)).toMatch(/^\/api\/auth\/lti\/continue\?ticket=/);
      // Sent before the first answer came back, and after.
      expect(where(await answer(sentFirst, confirm, 'continue'))).toBe(where(first));
      expect(where(await answer(jar, confirm, 'continue'))).toBe(where(first));
      // Whatever the later post says: the first answer stands.
      expect(where(await answer(jar, confirm, 'not_me'))).toBe(where(first));
      expect(await stateRows('ticket')).toBe(tickets + 1);
      const opened = await h.follow(jar, where(first));
      expect(where(opened)).toBe(`/student/${classroom.slug}`);
      expect(jar.sessionToken()).not.toBeNull();
      // Its ticket is used once: a later post leads to the used ticket, which opens nothing.
      const again = copyOf(sentFirst);
      expect(where(await h.follow(again, where(await answer(again, confirm, 'continue'))))).toBe(
        '/lti/notice?reason=expired'
      );
      expect(again.sessionToken()).toBeNull();
    });

    it('takes one of two posts at once, and the other goes where it went, storing nothing', async () => {
      const jar = new Jar();
      const { confirm } = await launchUnconfirmed(jar, coursera, LEARNER('mooc-2'));
      const tickets = await stateRows('ticket');
      const [a, b] = await Promise.all([
        answer(copyOf(jar), confirm, 'continue'),
        answer(copyOf(jar), confirm, 'continue'),
      ]);
      expect(where(a)).toMatch(/^\/api\/auth\/lti\/continue\?ticket=/);
      expect(where(b)).toBe(where(a));
      expect(await stateRows('ticket')).toBe(tickets + 1);
    });
  });

  describe('before the question', () => {
    const confirmRows = () => stateRows('confirm');

    it('refuses a learner the class does not take, with the notice a confirmed launch gets, naming no class', async () => {
      const cases: [string, Parameters<typeof h.idToken>[2], string][] = [
        // The class is not published.
        ['unpublished', { sub: 'mooc-1', contextId: 'ondemand~C4!~S1' }, 'class_not_open'],
        // LOCKED, and the learner is not a member.
        ['locked', { sub: 'mooc-1', contextId: 'ondemand~C5!~S1' }, 'class_not_open'],
        // The course's link is turned off.
        ['link off', { sub: 'mooc-1', contextId: 'ondemand~C6!~S1' }, 'not_set_up'],
      ];
      for (const [, o, reason] of cases) {
        const rows = await confirmRows();
        const jar = new Jar();
        const { response, confirm } = await launchUnconfirmed(jar, coursera, o);
        expect(response.status).toBe(303);
        expect(where(response)).toBe(`/lti/notice?reason=${reason}`);
        expect(confirm).toBeNull();
        expect(await confirmRows()).toBe(rows);
        expect(jar.binding()).toBeNull();
        expect(jar.sessionToken()).toBeNull();
        // The same launch with Coursera's own Origin gets the same notice.
        expect(where(await h.launch(new Jar(), coursera, o))).toBe(`/lti/notice?reason=${reason}`);
      }
    });

    it('asks a staff launch into a class closed to all but its owners, naming the LMS course, not the class', async () => {
      const { html, confirm } = await launchUnconfirmed(new Jar(), coursera, {
        sub: 'teacher-2',
        roles: [ROLE('Instructor')],
        contextId: 'ondemand~C4!~S1',
      });
      expect(confirm).not.toBeNull();
      expect(html).toContain('<strong>Fake course</strong>');
      expect(html).not.toContain('Closed class');
    });

    it('refreshes no endpoint of a staff launch before the answer, and does once Continue goes on', async () => {
      const nrps = `${coursera.platform.issuer}/nrps/C1`;
      const link = await db.ltiCourseLink.findFirstOrThrow({
        where: { install_id: coursera.id, course_key: 'C1' },
      });
      await db.ltiCourseLink.update({
        where: { id: link.id },
        data: { nrps_memberships_url: null },
      });
      const jar = new Jar();
      const { confirm, html } = await launchUnconfirmed(jar, coursera, {
        sub: 'teacher-3',
        roles: [ROLE('Instructor')],
        contextId: 'ondemand~C1!~S1',
        nrps,
      });
      expect(confirm).not.toBeNull();
      // An open class: named.
      expect(html).toContain('<strong>Web &#60;Dev&#62; 101</strong>');
      const read = () =>
        db.ltiCourseLink
          .findUniqueOrThrow({ where: { id: link.id } })
          .then(r => r.nrps_memberships_url);
      expect(await read()).toBeNull();
      await h.follow(jar, where(await answer(jar, confirm, 'continue')));
      expect(await read()).toBe(nrps);
    });
  });

  describe('the name shown', () => {
    it('drops bidi and zero-width characters, cuts it to 80 characters, and sets it apart', async () => {
      const { html } = await launchUnconfirmed(new Jar(), coursera, {
        ...LEARNER('mooc-1'),
        name: `Ada\u202E\u200B Lovelace ${'x'.repeat(200)}`,
      });
      const shown = /<bdi class="name">([^<]*)<\/bdi>/.exec(html)?.[1] ?? '';
      expect(shown.startsWith('Ada Lovelace xxx')).toBe(true);
      expect(shown).not.toMatch(/[\u202A-\u202E\u2066-\u2069\u200B\u200E\u200F]/);
      expect(Array.from(shown)).toHaveLength(80);
      expect(shown.endsWith('…')).toBe(true);
    });
  });
});
