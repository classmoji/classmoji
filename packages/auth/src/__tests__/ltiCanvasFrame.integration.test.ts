/**
 * A Canvas launch inside the course page's frame, through the real handlers,
 * on a real database:
 *
 *  - the framed login with a storage target stores the state through the
 *    platform's storage (`storagePutPage`), framed only by the install's own
 *    origin; unframed, or with no target, it is the cookie redirect;
 *  - a framed launch whose state cookie did not come back reads the state
 *    from storage (`storageGetPage`); the storage value is taken from a
 *    same-origin post only, for its own state only, once;
 *  - a framed launch that needs a screen a frame may not show answers "Open
 *    in a new tab", whose handoff `/lti/resume` takes from a same-origin post
 *    only, once, and turns into a first-party ticket;
 *  - a framed launch refused by its claims and records alone (a learner in a
 *    class with no approved learner-accounts mode) is a notice inside the frame; one the
 *    browser's own session could change (an instructor in a course not bound
 *    yet, a staff launch into a class open only to its owners) opens in a new
 *    tab, where the owner's session gets the bind; a blocked learner, a class
 *    not open to a learner, a launch-only account in a Classmoji-accounts
 *    class and an open the enrolment refuses are notices inside the frame,
 *    and one nothing may frame (its install or platform switched off since
 *    the launch) is the notice screen;
 *  - the frame keeps its session under its own cookie (`lti_frame_token`): a
 *    learner's launch in the frame replaces another learner's frame session
 *    there, without asking, and the next request reads the new learner alone;
 *    the first-party sessions sent into the frame (launch sessions, a full
 *    sign-in, an instructor's own) are neither read nor ended there, and a
 *    top-level launch ends every first-party launch session it carries.
 *
 * Runs only against a local database that is not the shared dev one:
 *   DATABASE_URL=postgresql://…@localhost:5432/<scratch> npx vitest run src/__tests__/ltiCanvasFrame.integration.test.ts
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { LTI_NOTICES } from '@classmoji/utils/lti-notices';
import { escapeHtml } from '../lti/framePages.ts';
import {
  Jar,
  makeHarness,
  ROLE,
  RUN,
  TEST_USER,
  UNEXPANDED,
  WEBAPP,
  type FakeInstall,
} from './ltiHarness.ts';

const NEW_TAB_HANDOFF = /name="handoff" value="([^"]+)"/;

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
const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };
const CROSS_SITE = { 'sec-fetch-site': 'cross-site' };
const TARGET = 'post_message_forwarding';

/** The JSON data block a storage page carries. */
async function pageData(response: Response) {
  const html = await response.text();
  const match = /<script type="application\/json" id="lti-data">([^<]*)<\/script>/.exec(html);
  return { html, data: match ? (JSON.parse(match[1]!) as Record<string, string>) : null };
}

const frameAncestors = (response: Response) =>
  /frame-ancestors ([^;]+)/.exec(response.headers.get('content-security-policy') ?? '')?.[1];

/** A refusal inside the course frame: a notice page the platform may frame, not a redirect. */
async function expectFramedNotice(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get('location')).toBeNull();
  expect(frameAncestors(response)).toBe(`https://${TENANT}`);
  expect(await response.text()).toContain('<p class="title">');
}

describe.skipIf(!RUN)('a Canvas launch inside the course frame (real database)', async () => {
  const h = makeHarness(keysByUrl);
  const { db, handlers, launch: ltiLaunchService } = await h.m();

  let install: FakeInstall;
  let slug: string;
  let owner: { id: string };
  let classroomId: string;
  afterAll(() => h.cleanup());
  beforeAll(async () => {
    owner = await h.createUser('Frame owner');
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
    slug = classroom.slug;
    classroomId = classroom.id;
    await h.createLink(install, classroom.id, { courseKey: 'canvas-1', boundBy: owner.id });
    const modeless = await h.createClassroom(owner.id, { mode: null });
    await h.createLink(install, modeless.id, { courseKey: 'canvas-modeless', boundBy: owner.id });
  });

  const learner = { sub: 'frame-learner', contextId: 'canvas-1' };

  /** Canvas's initiation: a form POST from the tenant's page, framed or in a new tab. */
  async function login(jar: Jar, headers: Record<string, string>, target: string | null = TARGET) {
    const body = new URLSearchParams({
      iss: install.platform.issuer,
      login_hint: 'hint',
      client_id: install.clientId,
      ...(target ? { lti_storage_target: target } : {}),
    });
    return jar.take(
      await handlers.handleLtiLogin(
        new Request(`${WEBAPP}/lti/login`, {
          method: 'POST',
          headers: {
            cookie: jar.header(),
            'content-type': 'application/x-www-form-urlencoded',
            origin: `https://${TENANT}`,
            ...headers,
          },
          body: body.toString(),
        })
      )
    );
  }

  /** A framed login answered with the put page: its state, nonce and stored value. */
  async function framedLogin(jar = new Jar()) {
    const response = await login(jar, FRAMED);
    expect(response.status).toBe(200);
    const { data } = await pageData(response);
    const next = new URL(data!.next!);
    return {
      response,
      data: data!,
      state: next.searchParams.get('state')!,
      nonce: next.searchParams.get('nonce')!,
    };
  }

  async function launchPost(
    jar: Jar,
    body: Record<string, string>,
    headers: Record<string, string>
  ) {
    return jar.take(
      await handlers.handleLtiLaunch(
        new Request(`${WEBAPP}/lti/launch`, {
          method: 'POST',
          headers: {
            cookie: jar.header(),
            'content-type': 'application/x-www-form-urlencoded',
            ...headers,
          },
          body: new URLSearchParams(body).toString(),
        })
      )
    );
  }

  async function follow(jar: Jar, path: string, headers: Record<string, string> = {}) {
    const { server } = await h.m();
    return jar.take(
      await server.auth.handler(
        new Request(`${WEBAPP}${path}`, { headers: { cookie: jar.header(), ...headers } })
      )
    );
  }

  async function resume(jar: Jar, handoff: string, headers: Record<string, string>) {
    return jar.take(
      await handlers.handleLtiResume(
        new Request(`${WEBAPP}/lti/resume`, {
          method: 'POST',
          headers: {
            cookie: jar.header(),
            'content-type': 'application/x-www-form-urlencoded',
            ...headers,
          },
          body: new URLSearchParams({ handoff }).toString(),
        })
      )
    );
  }

  /** The signed frame claims each check's page carried beside it (`checkOf`). */
  const framesOf = new Map<string, string>();

  /** The frame-check page's check value, or null for any other answer. */
  async function checkOf(response: Response) {
    if (response.status !== 200) return null;
    const html = await response.clone().text();
    const check = /name="check" value="([^"]+)"/.exec(html)?.[1] ?? null;
    const frame = /name="frame" value="([^"]+)"/.exec(html)?.[1];
    if (check && frame) framesOf.set(check, frame);
    return check;
  }

  /** Posts a frame-check page's check from inside the frame, as its script does. */
  async function postCheck(jar: Jar, check: string, headers: Record<string, string> = SAME_ORIGIN) {
    const { server } = await h.m();
    return jar.take(
      await handlers.handleLtiFrameCheck(
        new Request(`${WEBAPP}/lti/frame-check`, {
          method: 'POST',
          headers: {
            cookie: jar.header(),
            'content-type': 'application/x-www-form-urlencoded',
            ...FRAMED,
            ...headers,
          },
          body: new URLSearchParams({ check, frame: framesOf.get(check) ?? '' }).toString(),
        }),
        server.frameSessionOf
      )
    );
  }

  /** Passes a frame-check page (the cookie came back); any other answer as it is. */
  async function passCheck(jar: Jar, response: Response) {
    const check = await checkOf(response);
    return check ? postCheck(jar, check) : response;
  }

  it("a framed login with a storage target stores the state from a page only the install's origin frames", async () => {
    const { response, data, state } = await framedLogin();
    expect(frameAncestors(response)).toBe(`https://${TENANT}`);
    expect(data).toMatchObject({
      op: 'put',
      target: TARGET,
      origin: install.platform.issuer,
      key: `classmoji_state_${state}`,
    });
    expect(data.value!.length).toBeGreaterThan(0);
    // The cookie path stays as well.
    expect(response.headers.getSetCookie().some(c => c.includes(state))).toBe(true);
  });

  describe('past an address’s limit', () => {
    let addresses = 0;
    /** An address whose logins or launches this minute, and the next, are used up. */
    async function fullAddress(kind: 'login_ip' | 'launch_ip') {
      const ip = `198.51.100.${++addresses}`;
      const { windowSeconds, max } = ltiLaunchService.LTI_LIMITS[kind];
      const start = Math.floor(Date.now() / (windowSeconds * 1000)) * windowSeconds * 1000;
      await db.ltiCounter.deleteMany({ where: { kind, key: ltiLaunchService.ltiHmac('ip', ip) } });
      await db.ltiCounter.createMany({
        data: [start, start + windowSeconds * 1000].map(at => ({
          kind,
          key: ltiLaunchService.ltiHmac('ip', ip),
          window_start: new Date(at),
          count: max,
        })),
      });
      return { 'x-forwarded-for': ip };
    }
    const BUSY = '/lti/notice?reason=busy';
    /** The busy notice, shown in the tenant's page. */
    async function expectBusyInFrame(response: Response) {
      expect(response.status).toBe(200);
      expect(response.headers.get('location')).toBeNull();
      expect(frameAncestors(response)).toBe(`https://${TENANT}`);
      expect(response.headers.get('x-frame-options')).toBeNull();
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(await response.text()).toContain(escapeHtml(LTI_NOTICES.busy.title));
    }
    /** The notice screen's address, which nothing frames. */
    const expectBusyScreen = (response: Response) => {
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe(BUSY);
      expect(response.headers.getSetCookie()).toEqual([]);
    };
    /** A framed login with fields of its own. */
    const loginWith = (body: Record<string, string> | string, headers: Record<string, string>) =>
      handlers.handleLtiLogin(
        new Request(`${WEBAPP}/lti/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
          body: typeof body === 'string' ? body : new URLSearchParams(body).toString(),
        })
      );

    // MUTATION: refuse with no sources → the frame is sent to a screen nothing frames; this fails.
    it('a framed login says so in the course frame; an unframed one goes to the notice screen', async () => {
      const full = await fullAddress('login_ip');
      await expectBusyInFrame(await login(new Jar(), { ...FRAMED, ...full }));
      expectBusyScreen(await login(new Jar(), full));
      // Another address is let in.
      const { status } = await login(new Jar(), { ...FRAMED, 'x-forwarded-for': '198.51.100.250' });
      expect(status).toBe(200);
    });

    // MUTATION: frame it by the request's Origin alone, or with no platform found → one shows; this fails.
    it('a framed login no platform or client of ours holds the page of is never framed by it', async () => {
      const full = { ...FRAMED, ...(await fullAddress('login_ip')) };
      const from = (origin: string) => ({ ...full, origin });
      const known = { iss: install.platform.issuer, client_id: install.clientId, login_hint: 'h' };
      const evil = 'https://evil.example';
      expectBusyScreen(await loginWith(known, from(evil)));
      expectBusyScreen(await loginWith(known, from('null')));
      expectBusyScreen(await loginWith({ ...known, iss: evil }, from(evil)));
      expectBusyScreen(await loginWith({ ...known, iss: evil }, from(`https://${TENANT}`)));
      // A Canvas at an address of its own: its installs' addresses, for their own client alone.
      const its = 'https://canvas.one.example';
      const alone = await h.createPlatform({ kind: 'canvas', apiOrigin: its });
      const at = await h.createInstall(alone, { registeredBy: owner.id });
      const one = { iss: alone.issuer, client_id: at.clientId, login_hint: 'h' };
      const shown = await loginWith(one, from(its));
      expect(shown.status).toBe(200);
      expect(frameAncestors(shown)).toBe(its);
      expectBusyScreen(await loginWith({ ...one, client_id: install.clientId }, from(its)));
      expectBusyScreen(await loginWith(one, from(`https://${TENANT}`)));
      expectBusyScreen(await loginWith({}, from(`https://${TENANT}`)));
      expectBusyScreen(await loginWith('x'.repeat(17 * 1024), from(`https://${TENANT}`)));
    });

    it('a framed launch says so in the course frame, and keeps its state and nonce for the next try', async () => {
      const full = await fullAddress('launch_ip');
      const jar = new Jar();
      const { state, nonce, data } = await framedLogin(jar);
      const body = { id_token: await h.idToken(install, nonce, learner), state };
      const held = jar.header();
      // With the state's cookie, with the platform's storage, and with neither.
      await expectBusyInFrame(await launchPost(jar, body, { ...FRAMED, ...full }));
      await expectBusyInFrame(
        await launchPost(
          new Jar(),
          { ...body, lti_storage_state: data.value! },
          { ...FRAMED, ...SAME_ORIGIN, ...full }
        )
      );
      await expectBusyInFrame(
        await launchPost(new Jar(), body, {
          ...FRAMED,
          ...CROSS_SITE,
          origin: `https://${TENANT}`,
          ...full,
        })
      );
      expectBusyScreen(await launchPost(jar, body, full));
      expect(jar.header()).toBe(held);
      // MUTATION: use the nonce up, or expire the state, on a busy answer → this launch is refused; this fails.
      const again = await launchPost(jar, body, FRAMED);
      expect((await passCheck(jar, again)).headers.get('location')).toMatch(
        /^\/api\/auth\/lti\/continue\?ticket=/
      );
    });

    // MUTATION: take the storage value from any post, or the frame from the Origin alone → one shows; this fails.
    it('a framed launch that names no page of ours is never framed by the page it says', async () => {
      const full = { ...FRAMED, ...(await fullAddress('launch_ip')) };
      const { state, nonce, data } = await framedLogin();
      const body = { id_token: await h.idToken(install, nonce, learner), state };
      const evil = { ...full, origin: 'https://evil.example' };
      expectBusyScreen(await launchPost(new Jar(), body, evil));
      expectBusyScreen(await launchPost(new Jar(), body, full));
      expectBusyScreen(await launchPost(new Jar(), {}, evil));
      expectBusyScreen(await launchPost(new Jar(), { state, id_token: 'a.b.c' }, evil));
      // A stored value another site posts, one not signed by us, one of another login.
      const posted = (value: string, headers: Record<string, string>) =>
        launchPost(new Jar(), { ...body, id_token: 'a.b.c', lti_storage_state: value }, headers);
      expectBusyScreen(await posted(data.value!, { ...evil, ...CROSS_SITE }));
      expectBusyScreen(await posted(`${data.value!}x`, { ...full, ...SAME_ORIGIN }));
      const other = await framedLogin();
      expectBusyScreen(await posted(other.data.value!, { ...full, ...SAME_ORIGIN }));
    });
  });

  it('unframed, or framed with no usable target, the login is the cookie redirect', async () => {
    expect((await login(new Jar(), {})).status).toBe(302);
    expect((await login(new Jar(), FRAMED, null)).status).toBe(302);
    expect((await login(new Jar(), FRAMED, '_top')).status).toBe(302);
  });

  it('a framed launch with no state cookie reads the state from storage and takes it from a same-origin post once', async () => {
    const { data, state, nonce } = await framedLogin();
    const idToken = await h.idToken(install, nonce, learner);
    // The frame's partitioned cookie did not come back.
    const fresh = new Jar();
    const read = await launchPost(
      fresh,
      { id_token: idToken, state, lti_storage_target: TARGET },
      FRAMED
    );
    expect(read.status).toBe(200);
    expect(frameAncestors(read)).toBe(`https://${TENANT}`);
    const { html, data: getData } = await pageData(read);
    expect(getData).toMatchObject({ op: 'get', key: `classmoji_state_${state}` });
    expect(html).toContain('name="lti_storage_state"');

    const withValue = {
      id_token: idToken,
      state,
      lti_storage_target: TARGET,
      lti_storage_state: data.value!,
    };
    // Another site cannot post a stored value (a login it started) into this browser.
    const crossSite = await launchPost(new Jar(), withValue, { ...FRAMED, ...CROSS_SITE });
    expect(crossSite.headers.get('location')).toMatch(/^\/lti\/notice/);
    const noHeaders = await launchPost(new Jar(), withValue, FRAMED);
    expect(noHeaders.headers.get('location')).toMatch(/^\/lti\/notice/);

    const taken = await launchPost(fresh, withValue, { ...FRAMED, ...SAME_ORIGIN });
    expect(await checkOf(taken)).toBeTruthy();
    expect(frameAncestors(taken)).toBe(`https://${TENANT}`);
    expect(taken.headers.getSetCookie().some(c => c.split('=')[0]!.includes('lti_ticket.'))).toBe(
      true
    );
    const checked = await passCheck(fresh, taken);
    expect(checked.status).toBe(303);
    expect(checked.headers.get('location')).toMatch(/^\/api\/auth\/lti\/continue\?ticket=/);

    // Single use: the nonce is spent, said inside the course frame.
    const again = await launchPost(new Jar(), withValue, {
      ...FRAMED,
      ...SAME_ORIGIN,
    });
    await expectFramedNotice(again);

    // The learner's own launch opens inside the frame.
    const opened = await passCheck(
      fresh,
      await follow(fresh, checked.headers.get('location')!, FRAMED)
    );
    expect(opened.status).toBe(303);
    expect(opened.headers.get('location')).toBe(`/student/${slug}`);
  });

  it("a launch with the login's state but no id_token is a notice inside the frame", async () => {
    const { data, state } = await framedLogin();
    // Another school's install of the client: the notice names only the login's page.
    await h.createInstall(install.platform, {
      registeredBy: owner.id,
      clientId: install.clientId,
      tenant: 'other-school.instructure.com',
    });
    const refused = await launchPost(
      new Jar(),
      { state, lti_storage_target: TARGET, lti_storage_state: data.value! },
      { ...FRAMED, ...SAME_ORIGIN }
    );
    await expectFramedNotice(refused);
    await db.ltiInstall.deleteMany({
      where: { client_id: install.clientId, tenant: 'other-school.instructure.com' },
    });
    // Unframed, the same refusal is the notice screen.
    const login2 = await framedLogin();
    const unframed = await launchPost(
      new Jar(),
      { state: login2.state, lti_storage_state: login2.data.value! },
      SAME_ORIGIN
    );
    expect(unframed.headers.get('location')).toBe('/lti/notice?reason=refused');
  });

  it('an act-as launch is its own notice inside the frame, saying to stop acting', async () => {
    const jar = new Jar();
    const { state, nonce } = await framedLogin(jar);
    const refused = await launchPost(
      jar,
      {
        id_token: await h.idToken(install, nonce, {
          ...learner,
          custom: { masquerading_user: '4242' },
        }),
        state,
      },
      FRAMED
    );
    const page = await refused.clone().text();
    await expectFramedNotice(refused);
    expect(page).toContain(escapeHtml(LTI_NOTICES.act_as.title));
    expect(page).toContain(escapeHtml(LTI_NOTICES.act_as.body));
  });

  // MUTATION: drop the course-role check from readLaunchClaims → a staff launch's new tab; this fails.
  it('a launch with no course role (a concluded enrollment) is its own notice inside the frame', async () => {
    const jar = new Jar();
    const { state, nonce } = await framedLogin(jar);
    const refused = await launchPost(
      jar,
      {
        id_token: await h.idToken(install, nonce, {
          ...learner,
          roles: ['http://purl.imsglobal.org/vocab/lis/v2/system/person#User'],
        }),
        state,
      },
      FRAMED
    );
    const page = await refused.clone().text();
    await expectFramedNotice(refused);
    expect(page).toContain(escapeHtml(LTI_NOTICES.not_enrolled.title));
    expect(page).toContain(escapeHtml(LTI_NOTICES.not_enrolled.body));
  });

  // MUTATION: map `no_act_as_field` to the generic notice in `noticeFor` → this fails.
  it('a launch without the act-as field is its own notice inside the frame, for a learner and an instructor', async () => {
    for (const roles of [undefined, [ROLE('Instructor')]]) {
      const jar = new Jar();
      const { state, nonce } = await framedLogin(jar);
      const refused = await launchPost(
        jar,
        {
          id_token: await h.idToken(install, nonce, {
            ...learner,
            ...(roles ? { sub: 'frame-no-field-teacher', roles } : {}),
            custom: {},
          }),
          state,
        },
        FRAMED
      );
      const page = await refused.clone().text();
      await expectFramedNotice(refused);
      expect(page).toContain(escapeHtml(LTI_NOTICES.misconfigured.title));
      expect(page).toContain(escapeHtml(LTI_NOTICES.misconfigured.body));
    }
  });

  it("refuses another login's stored state", async () => {
    const a = await framedLogin();
    const b = await framedLogin();
    const idToken = await h.idToken(install, b.nonce, learner);
    const refused = await launchPost(
      new Jar(),
      { id_token: idToken, state: b.state, lti_storage_state: a.data.value! },
      { ...FRAMED, ...SAME_ORIGIN, origin: WEBAPP }
    );
    // Sent by our own storage page, which names no LMS page: the notice screen.
    expect(refused.headers.get('location')).toMatch(/^\/lti\/notice\?reason=/);
    // Even with the token of the blob's own login, a blob read under another state is refused.
    const c = await framedLogin();
    const d = await framedLogin();
    const underOther = await launchPost(
      new Jar(),
      {
        id_token: await h.idToken(install, c.nonce, learner),
        state: d.state,
        lti_storage_state: c.data.value!,
      },
      { ...FRAMED, ...SAME_ORIGIN, origin: WEBAPP }
    );
    expect(underOther.headers.get('location')).toMatch(/^\/lti\/notice\?reason=/);
  });

  it("a launch with no login state names only the page that sent it, when the client's install holds it", async () => {
    const { nonce } = await framedLogin();
    const body = { id_token: await h.idToken(install, nonce, learner), state: 'x'.repeat(32) };
    const other = await h.createInstall(install.platform, {
      registeredBy: owner.id,
      clientId: install.clientId,
      tenant: 'other-school.example.edu',
    });
    await db.ltiInstall.update({
      where: { id: other.id },
      data: { api_origin: 'https://other-school.example.edu' },
    });
    try {
      const sent = (origin?: string) =>
        launchPost(new Jar(), body, { ...FRAMED, ...(origin ? { origin } : {}) });
      await expectFramedNotice(await sent(`https://${TENANT}`));
      const second = await sent('https://other-school.example.edu');
      expect(frameAncestors(second)).toBe('https://other-school.example.edu');
      // No page to name, or one the client does not hold: the notice screen, which no frame shows.
      for (const origin of [undefined, 'null', WEBAPP, 'https://elsewhere.example.org']) {
        const refused = await sent(origin);
        expect(refused.headers.get('location')).toMatch(/^\/lti\/notice\?reason=/);
      }
    } finally {
      await db.ltiInstall.delete({ where: { id: other.id } });
    }
  });

  it('a framed launch that needs a screen offers a new tab; the handoff works once, from a same-origin post', async () => {
    const jar = new Jar();
    const { state, nonce } = await framedLogin(jar);
    const launched = await launchPost(
      jar,
      {
        id_token: await h.idToken(install, nonce, {
          ...learner,
          sub: 'frame-teacher',
          roles: [ROLE('Instructor')],
        }),
        state,
      },
      FRAMED
    );
    const ticketed = await passCheck(jar, launched);
    expect(ticketed.status).toBe(303);
    const offered = await follow(jar, ticketed.headers.get('location')!, FRAMED);
    expect(offered.status).toBe(200);
    expect(frameAncestors(offered)).toBe(`https://${TENANT}`);
    const html = await offered.text();
    expect(html).toContain('Open in a new tab');
    const handoff = /name="handoff" value="([^"]+)"/.exec(html)?.[1];
    expect(handoff).toBeTruthy();

    // The new tab has none of the frame's cookies.
    const tab = new Jar();
    const crossSite = await resume(tab, handoff!, CROSS_SITE);
    expect(crossSite.headers.get('location')).toMatch(/^\/lti\/notice/);
    for (const origin of ['https://evil.example', 'null', `${WEBAPP}.evil.example`]) {
      const forged = await resume(tab, handoff!, { ...CROSS_SITE, origin });
      expect(forged.headers.get('location')).toBe('/lti/notice?reason=refused');
    }
    const sameSite = await resume(tab, handoff!, { 'sec-fetch-site': 'same-site', origin: WEBAPP });
    expect(sameSite.headers.get('location')).toBe('/lti/notice?reason=refused');
    // MUTATION: count the launch limit before the origin check → this fails.
    // Another site's posts never count against the address's launch limit.
    const ip = `203.0.113.${Math.floor(Math.random() * 250)}`;
    const ipCount = async () =>
      (
        await db.ltiCounter.findMany({
          where: { kind: 'launch_ip', key: ltiLaunchService.ltiHmac('ip', ip) },
          select: { count: true },
        })
      ).reduce((sum, row) => sum + row.count, 0);
    const before = await ipCount();
    for (const origin of ['https://evil.example', 'null']) {
      await resume(tab, handoff!, { ...CROSS_SITE, origin, 'x-forwarded-for': ip });
    }
    expect(await ipCount()).toBe(before);

    // Safari sends the new tab opened from the LMS's frame as cross-site, with our Origin.
    const resumed = await resume(tab, handoff!, { ...CROSS_SITE, origin: WEBAPP });
    expect(resumed.status).toBe(200);
    expect(resumed.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    const page = await resumed.text();
    const next = /url=([^"]+)"/.exec(page)?.[1];
    expect(next).toMatch(/^\/api\/auth\/lti\/continue\?ticket=/);
    const ticketCookie = resumed.headers.getSetCookie().find(c => c.includes('lti_ticket'));
    expect(ticketCookie).toMatch(/SameSite=Lax/);
    expect(ticketCookie).not.toMatch(/Partitioned/);

    // In the tab the launch goes on as one opened there would (not the offer again).
    const continued = await follow(tab, next!);
    expect(continued.status).toBe(302);

    // Single use.
    const again = await resume(new Jar(), handoff!, SAME_ORIGIN);
    expect(again.headers.get('location')).toMatch(/^\/lti\/notice/);
  });
  /** A framed launch of `options` up to its first frame check (the ticket's): the check. */
  async function framedLaunch(jar: Jar, options: Parameters<typeof h.idToken>[2] = learner) {
    const { state, nonce } = await framedLogin(jar);
    const launched = await launchPost(
      jar,
      { id_token: await h.idToken(install, nonce, options), state },
      FRAMED
    );
    expect(frameAncestors(launched)).toBe(`https://${TENANT}`);
    const check = await checkOf(launched);
    expect(check).toBeTruthy();
    return check!;
  }

  const ticketRows = () =>
    db.verification.count({ where: { identifier: { startsWith: 'lti:ticket:' } } });

  /** Expects "Open in a new tab" inside the course frame: its handoff. */
  async function expectNewTabOffer(response: Response) {
    expect(response.status).toBe(200);
    expect(frameAncestors(response)).toBe(`https://${TENANT}`);
    const html = await response.text();
    expect(html).toContain('Open in a new tab');
    const handoff = NEW_TAB_HANDOFF.exec(html)?.[1];
    expect(handoff).toBeTruthy();
    return handoff!;
  }

  // MUTATION: go on when the ticket cookie did not come back → a 303; this fails.
  it('a framed launch whose ticket cookie did not come back offers the launch in a new tab, once', async () => {
    const jar = new Jar();
    const check = await framedLaunch(jar);
    const tickets = await ticketRows();
    // The browser kept none of the frame's partitioned cookies.
    const handoff = await expectNewTabOffer(await postCheck(new Jar(), check));
    expect(await ticketRows()).toBe(tickets - 1);
    // The check is taken once: no second check, no loop; a second post of it
    // (a click while the page posts itself) is the expired notice inside the frame.
    const again = await postCheck(jar, check);
    await expectFramedNotice(again);
    expect(await ticketRows()).toBe(tickets - 1);

    // The new tab goes on first-party, to the class.
    const tab = new Jar();
    const resumed = await resume(tab, handoff, SAME_ORIGIN);
    const next = /url=([^"]+)"/.exec(await resumed.text())?.[1];
    const opened = await follow(tab, next!);
    expect(opened.status).toBe(302);
    expect(opened.headers.get('location')).toBe(`/student/${slug}`);
    expect(tab.sessionToken()).toBeTruthy();
    expect(tab.frameToken()).toBeNull();
  });

  // MUTATION: count any well-formed ticket cookie as this launch's → a 303; this fails.
  it("another launch's ticket cookie does not pass this launch's check", async () => {
    const check = await framedLaunch(new Jar());
    const other = new Jar();
    await framedLaunch(other);
    await expectNewTabOffer(await postCheck(other, check));
  });

  // MUTATION: go on when the frame session cookie did not come back → a 303
  // and the session stands; this fails.
  it('a framed open whose session cookie did not come back ends that session and offers a new tab', async () => {
    const jar = new Jar();
    const ticketed = await postCheck(jar, await framedLaunch(jar));
    expect(ticketed.status).toBe(303);
    const opened = await follow(jar, ticketed.headers.get('location')!, FRAMED);
    const check = await checkOf(opened);
    expect(check).toBeTruthy();
    expect(frameAncestors(opened)).toBe(`https://${TENANT}`);
    const token = jar.frameToken()!;
    const frameSession = await db.session.findUniqueOrThrow({ where: { token } });
    // A browser that dropped the partitioned frame cookie.
    const handoff = await expectNewTabOffer(await postCheck(new Jar(), check!));
    expect(await db.session.count({ where: { token } })).toBe(0);
    const identities = await db.ltiClassroomIdentity.count({
      where: { user_id: frameSession.user_id },
    });

    // The tab opens the same launch first-party, for the same learner, once.
    const tab = new Jar();
    const resumed = await resume(tab, handoff, SAME_ORIGIN);
    const next = /url=([^"]+)"/.exec(await resumed.text())?.[1];
    const opened2 = await follow(tab, next!);
    expect(opened2.status).toBe(302);
    expect(opened2.headers.get('location')).toBe(`/student/${slug}`);
    expect(tab.frameToken()).toBeNull();
    const tabSession = await db.session.findUniqueOrThrow({
      where: { token: tab.sessionToken()! },
    });
    expect(tabSession.user_id).toBe(frameSession.user_id);
    expect(await db.ltiClassroomIdentity.count({ where: { user_id: frameSession.user_id } })).toBe(
      identities
    );
  });

  // MUTATION: drop the same-origin check of the frame check → it goes on; this fails.
  it('a frame check is taken from a same-origin post only', async () => {
    const jar = new Jar();
    const check = await framedLaunch(jar);
    const crossSite = await postCheck(jar, check, CROSS_SITE);
    expect(crossSite.headers.get('location')).toMatch(/^\/lti\/notice/);
    const kept = await postCheck(jar, check);
    expect(kept.status).toBe(303);
    expect(kept.headers.get('location')).toMatch(/^\/api\/auth\/lti\/continue\?ticket=/);
    // A second post of the used check goes on to the same address.
    const twice = await postCheck(jar, check);
    expect(twice.status).toBe(303);
    expect(twice.headers.get('location')).toBe(kept.headers.get('location'));
    // Another site still cannot post it.
    const forged = await postCheck(jar, check, CROSS_SITE);
    expect(forged.headers.get('location')).toMatch(/^\/lti\/notice/);
  });

  /** The stored row of a frame check (`<id>.<binding>`). */
  async function checkRow(check: string) {
    const { launch } = await h.m();
    const identifier = `lti:frame-check:${launch.ltiHmac('frame-check', check.split('.')[0]!)}`;
    return db.verification.findFirst({ where: { identifier } });
  }

  // MUTATION: re-date the mark on each post, or keep the claims in it → this fails.
  it("a frame check's mark keeps the check's expiry and holds only where it went", async () => {
    const jar = new Jar();
    const check = await framedLaunch(jar);
    const before = (await checkRow(check))!;
    await new Promise(resolve => setTimeout(resolve, 20));
    const kept = await postCheck(jar, check);
    expect(kept.status).toBe(303);
    await postCheck(jar, check);
    const mark = (await checkRow(check))!;
    expect(mark.expires_at.getTime()).toBe(before.expires_at.getTime());
    expect(JSON.parse(mark.value).data).toEqual({
      used: true,
      next: kept.headers.get('location'),
    });
  });

  // MUTATION: consume the check before marking it, or answer a post of a check
  // that is used without its cookie, gone or unknown with the notice screen's
  // redirect → this fails.
  it('every later post of a frame check is answered inside the frame, two posts at once included', async () => {
    // Two posts at once whose cookie came back: both go on to the same address.
    const jar = new Jar();
    const check = await framedLaunch(jar);
    const [a, b] = await Promise.all([postCheck(jar, check), postCheck(jar, check)]);
    expect([a.status, b.status]).toEqual([303, 303]);
    expect(b.headers.get('location')).toBe(a.headers.get('location'));

    // Two at once whose cookie did not come back: one offers the new tab, the
    // other is the expired notice inside the frame; never the notice screen.
    const lost = await framedLaunch(new Jar());
    const answers = await Promise.all([postCheck(new Jar(), lost), postCheck(new Jar(), lost)]);
    expect(answers.every(answer => answer.headers.get('location') === null)).toBe(true);
    const texts = await Promise.all(answers.map(answer => answer.clone().text()));
    expect(texts.filter(text => NEW_TAB_HANDOFF.test(text))).toHaveLength(1);
    for (const answer of answers) expect(frameAncestors(answer)).toBe(`https://${TENANT}`);

    // Past its two minutes, or never stored: the expired notice inside the frame.
    const late = await framedLaunch(jar);
    framesOf.set('a'.repeat(32) + '.' + 'b'.repeat(43), framesOf.get(late)!);
    await db.verification.updateMany({
      where: { id: (await checkRow(late))!.id },
      data: { expires_at: new Date(Date.now() - 1000) },
    });
    await expectFramedNotice(await postCheck(jar, late));
    await expectFramedNotice(await postCheck(jar, 'a'.repeat(32) + '.' + 'b'.repeat(43)));

    // Without the signed frame claims, or posted top level: the notice screen.
    const unsigned = await framedLaunch(jar);
    framesOf.set(unsigned, 'forged.claims');
    await db.verification.updateMany({
      where: { id: (await checkRow(unsigned))!.id },
      data: { expires_at: new Date(Date.now() - 1000) },
    });
    expect((await postCheck(jar, unsigned)).headers.get('location')).toBe(
      '/lti/notice?reason=expired'
    );
    expect(
      (await postCheck(jar, late, { ...SAME_ORIGIN, 'sec-fetch-dest': 'document' })).headers.get(
        'location'
      )
    ).toBe('/lti/notice?reason=expired');
  });

  // MUTATION: raise the frame claims' 2000-character limit, or frame the
  // notice for a platform switched off → this fails.
  it('a later post names the frame only through signed claims within the limit, of a platform switched on', async () => {
    const { readFrameClaims, signFrameClaims } = await import('../lti/handoff.ts');
    const jar = new Jar();
    const expire = async (check: string) =>
      db.verification.updateMany({
        where: { id: (await checkRow(check))!.id },
        data: { expires_at: new Date(Date.now() - 1000) },
      });

    // Signed and valid, but over 2000 characters: read as no claims at all.
    const long = await framedLaunch(jar);
    const claims = readFrameClaims(framesOf.get(long)!)!;
    expect(claims).not.toBeNull();
    const padded = signFrameClaims({ ...claims, returnHost: `${'a'.repeat(2100)}.test` });
    expect(padded.length).toBeGreaterThan(2000);
    expect(readFrameClaims(padded)).not.toBeNull();
    framesOf.set(long, padded);
    await expire(long);
    expect((await postCheck(jar, long)).headers.get('location')).toBe('/lti/notice?reason=expired');

    // The platform switched off: its claims frame nothing.
    const off = await framedLaunch(jar);
    await expire(off);
    await db.ltiPlatform.update({
      where: { id: install.platform.id },
      data: { disabled_at: new Date() },
    });
    try {
      const answer = await postCheck(jar, off);
      expect(answer.headers.get('location')).toBe('/lti/notice?reason=expired');
      expect(frameAncestors(answer)).toBeUndefined();
    } finally {
      await db.ltiPlatform.update({
        where: { id: install.platform.id },
        data: { disabled_at: null },
      });
    }
  });

  // MUTATION: leave the check page's form-action at 'self' for a deck → this fails.
  it("a frame check going on to a deck's viewer lets its form go on to the slides app", async () => {
    const formAction = (response: Response) =>
      /form-action ([^;]+)/.exec(response.headers.get('content-security-policy') ?? '')?.[1];
    const deck = await db.slide.create({
      data: {
        classroom_id: classroomId,
        title: 'Frame deck',
        slug: 'frame-deck',
        content_path: 'slides/frame-deck',
        created_by: owner.id,
        is_draft: false,
      },
    });
    const viewer = `${new URL(process.env.SLIDES_URL || 'http://localhost:6500').origin}/${deck.id}?lti_item=deck`;
    const opened = await framedContinue(new Jar(), {
      ...learner,
      custom: { deck: 'frame-deck', masquerading_user: UNEXPANDED },
    });
    const [launched, , continued] = opened.seen;
    // The ticket's check goes on inside this site; the session's, to the deck.
    expect(formAction(launched!)).toBe("'self'");
    expect(await checkOf(continued!)).toBeTruthy();
    expect(formAction(continued!)).toBe(`'self' ${new URL(viewer).origin}`);
    expect(opened.status).toBe(303);
    expect(opened.headers.get('location')).toBe(viewer);

    // A launch landing on the class: 'self' only.
    const home = await framedContinue(new Jar(), learner);
    expect(formAction(home.seen[2]!)).toBe("'self'");
    expect(home.headers.get('location')).toBe(`/student/${slug}`);
  });

  /**
   * A framed launch of `options` through the continue step, inside the frame,
   * passing each frame check: the last answer, with every answer on the way
   * (`seen`).
   */
  async function framedContinue(jar: Jar, options: Parameters<typeof h.idToken>[2]) {
    const { state, nonce } = await framedLogin(jar);
    const launched = await launchPost(
      jar,
      { id_token: await h.idToken(install, nonce, options), state },
      FRAMED
    );
    const ticketed = await passCheck(jar, launched);
    expect(ticketed.status).toBe(303);
    const continued = await follow(jar, ticketed.headers.get('location')!, FRAMED);
    const last = await passCheck(jar, continued);
    const seen = [launched, ticketed, continued, ...(last === continued ? [] : [last])];
    return Object.assign(last, { seen });
  }

  // MUTATION: send every framed notice to a new tab → this test and the frame rule's fail.
  it('a learner in a class with no approved mode gets the notice inside the frame, not a new tab', async () => {
    const answered = await framedContinue(new Jar(), { ...learner, contextId: 'canvas-modeless' });
    expect(answered.status).toBe(200);
    expect(answered.headers.get('location')).toBeNull();
    expect(frameAncestors(answered)).toBe(`https://${TENANT}`);
    const html = await answered.text();
    expect(html).toContain('Not connected');
    expect(html).not.toMatch(NEW_TAB_HANDOFF);
    expect(answered.headers.getSetCookie().some(c => c.includes('session_token'))).toBe(false);

    // Top level, the same launch is the notice screen.
    const jar = new Jar();
    const top = await h.launch(jar, install, { ...learner, contextId: 'canvas-modeless' });
    expect(top.status).toBe(302);
    expect(top.headers.get('location')).toBe('/lti/notice?reason=not_set_up');
  });

  it("an instructor's notice the browser's own session could change opens in a new tab", async () => {
    const teacher = { ...learner, sub: 'frame-owner', contextId: 'canvas-unbound' };
    const offered = await framedContinue(new Jar(), { ...teacher, roles: [ROLE('Instructor')] });
    expect(offered.status).toBe(200);
    expect(frameAncestors(offered)).toBe(`https://${TENANT}`);
    const html = await offered.text();
    expect(html).toContain('Open in a new tab');
    const handoff = NEW_TAB_HANDOFF.exec(html)?.[1];
    expect(handoff).toBeTruthy();

    // In the tab, the owner's own session reaches the bind screen.
    const tab = new Jar();
    await h.signIn(tab, owner.id);
    const resumed = await resume(tab, handoff!, SAME_ORIGIN);
    const next = /url=([^"]+)"/.exec(await resumed.text())?.[1];
    const continued = await follow(tab, next!);
    expect(continued.status).toBe(302);
    expect(continued.headers.get('location')).toMatch(/^\/lti\/bind\?state=/);
  });

  it('the frame rule: a notice only the claims and records decide shows in the frame', async () => {
    const { launch: ltiLaunch } = await h.m();
    const signedOut = { userId: null, confined: false, viewingAs: false };
    const modeless = await ltiLaunch.decideLaunch(
      await h.claimsFor(install, { ...learner, contextId: 'canvas-modeless' }),
      signedOut
    );
    expect(modeless).toEqual({ kind: 'notice', reason: 'not_set_up' });
    expect(ltiLaunch.noticeShowsInFrame(modeless)).toBe(true);
    const unbound = await ltiLaunch.decideLaunch(
      await h.claimsFor(install, {
        ...learner,
        contextId: 'canvas-unbound',
        roles: [ROLE('Instructor')],
      }),
      signedOut
    );
    expect(unbound).toEqual({ kind: 'notice', reason: 'not_set_up', bySession: true });
    expect(ltiLaunch.noticeShowsInFrame(unbound)).toBe(false);
    expect(
      ltiLaunch.noticeShowsInFrame({ kind: 'open', userId: null, test: false, linkId: 'x' })
    ).toBe(false);
  });
  // MUTATION: show any of a Student View's learner notices in the frame → it is
  // not marked for a new tab; this fails.
  it("a Student View's learner notices go to a new tab, where a staff sign-in lands as staff", async () => {
    const { launch: ltiLaunch } = await h.m();
    const signedOut = { userId: null, confined: false, viewingAs: false };
    const course = async (contextId: string, data: Record<string, unknown> = {}) => {
      const room = await h.createClassroom(owner.id);
      if (Object.keys(data).length) {
        await db.classroom.update({ where: { id: room.id }, data });
      }
      const link = await h.createLink(install, room.id, {
        courseKey: contextId,
        boundBy: owner.id,
      });
      return { room, link };
    };
    const decide = async (contextId: string, sub: string, test: boolean) =>
      ltiLaunch.decideLaunch(
        await h.claimsFor(install, {
          ...learner,
          sub,
          contextId,
          roles: test ? [ROLE('Learner'), TEST_USER] : [ROLE('Learner')],
        }),
        signedOut
      );
    const expectPair = async (contextId: string, reason: string, sub = 'frame-sv-n') => {
      const view = await decide(contextId, `${sub}-test`, true);
      expect(view).toEqual({ kind: 'notice', reason, bySession: true });
      expect(ltiLaunch.noticeShowsInFrame(view)).toBe(false);
      const plain = await decide(contextId, sub, false);
      expect(plain).toMatchObject({ kind: 'notice', reason });
      expect(ltiLaunch.noticeShowsInFrame(plain)).toBe(true);
    };

    // A LOCKED class: no STUDENT row for the test student.
    await course('canvas-sv-locked', { status: 'LOCKED' });
    await expectPair('canvas-sv-locked', 'class_not_open');

    // A class with no approved learner-accounts mode.
    await course('canvas-sv-mode', { lti_learner_accounts: null });
    await expectPair('canvas-sv-mode', 'not_set_up');

    // Blocked by key.
    const keyed = await course('canvas-sv-key');
    for (const sub of ['frame-sv-k', 'frame-sv-k-test']) {
      await db.ltiLaunchBlock.create({
        data: {
          classroom_id: keyed.room.id,
          user_key: await h.userKey(install.platform, sub, TENANT),
        },
      });
    }
    await expectPair('canvas-sv-key', 'ask_instructor', 'frame-sv-k');

    // The course's test student blocked by user.
    const byUser = await course('canvas-sv-user');
    const testStudent = await h.createUser('Blocked test student');
    await db.ltiCourseLink.update({
      where: { id: byUser.link.id },
      data: { test_student_id: testStudent.id },
    });
    await db.ltiLaunchBlock.create({
      data: { classroom_id: byUser.room.id, user_id: testStudent.id },
    });
    const view = await decide('canvas-sv-user', 'frame-sv-u-test', true);
    expect(view).toEqual({ kind: 'notice', reason: 'ask_instructor', bySession: true });
  });

  /** The Set-Cookie entries for the browser's first-party session cookies, over every answer. */
  const firstPartySessionCookies = (response: Response & { seen?: Response[] }) =>
    (response.seen ?? [response])
      .flatMap(answer => answer.headers.getSetCookie())
      .filter(entry => /^classmoji\.(session_token|session_data|dont_remember)[=.]/.test(entry));

  // MUTATION: answer a launch session with "Continue as" → the new tab loops; this fails.
  // MUTATION: drop the refresh → a new frame session; this fails.
  it("a learner's relaunch in the frame refreshes their frame session there", async () => {
    const frame = new Jar();
    expect((await framedContinue(frame, learner)).status).toBe(303);
    const token = frame.frameToken()!;
    const before = await db.session.findUniqueOrThrow({ where: { token } });
    await db.session.update({
      where: { token },
      data: { expires_at: new Date(before.expires_at.getTime() - 60 * 60 * 1000) },
    });
    const again = await framedContinue(frame, learner);
    expect(again.status).toBe(303);
    expect(again.headers.get('location')).toBe(`/student/${slug}`);
    // The same row, under a new token the frame cookie now names.
    expect(frame.frameToken()).not.toBe(token);
    expect(await db.session.count({ where: { token } })).toBe(0);
    const after = await db.session.findUniqueOrThrow({ where: { token: frame.frameToken()! } });
    expect(after.id).toBe(before.id);
    expect(after.expires_at.getTime()).toBeGreaterThan(
      before.expires_at.getTime() - 60 * 60 * 1000
    );
  });

  it("a learner's launch in the frame replaces another learner's frame session there", async () => {
    const jar = new Jar();
    const a = await framedContinue(jar, learner);
    expect(a.status).toBe(303);
    expect(a.headers.get('location')).toBe(`/student/${slug}`);
    expect(firstPartySessionCookies(a)).toEqual([]);
    const first = await db.session.findUniqueOrThrow({ where: { token: jar.frameToken()! } });

    const b = await framedContinue(jar, { ...learner, sub: 'frame-learner-b' });
    expect(b.status).toBe(303);
    expect(b.headers.get('location')).toBe(`/student/${slug}`);
    expect(firstPartySessionCookies(b)).toEqual([]);
    expect(await db.session.findUnique({ where: { id: first.id } })).toBeNull();
    const second = await db.session.findUniqueOrThrow({ where: { token: jar.frameToken()! } });
    expect(second.user_id).not.toBe(first.user_id);
  });

  /** Two learners' first-party launch sessions (each opened top level), as raw cookie values. */
  async function firstPartySessions(subs: string[]) {
    const raws: string[] = [];
    for (const sub of subs) {
      const own = new Jar();
      expect((await h.launch(own, install, { ...learner, sub })).status).toBe(302);
      raws.push(own.get('classmoji.session_token')!);
    }
    const rows = await db.session.findMany({
      where: { token: { in: raws.map(tokenOfCookie) } },
      select: { id: true },
    });
    expect(rows).toHaveLength(2);
    // Two cookies of one name in one header (the Jar holds one value per name).
    const jar = new Jar();
    jar.set('classmoji.session_token', `${raws[0]}; classmoji.session_token=${raws[1]}`);
    return { jar, ids: rows.map(row => row.id) };
  }

  /** The session token in a raw signed session cookie value. */
  const tokenOfCookie = (raw: string) => {
    const value = decodeURIComponent(raw);
    return value.slice(0, value.lastIndexOf('.'));
  };

  // MUTATION: keep every launch session the jar carries on a refresh → the
  // other learner's stands; this fails.
  it("a relaunch refreshes the learner's own launch session, wherever it sits in the jar, and ends every other one the jar carries", async () => {
    const raws: string[] = [];
    for (const sub of ['frame-learner', 'frame-learner-b']) {
      const own = new Jar();
      expect((await h.launch(own, install, { ...learner, sub })).status).toBe(302);
      raws.push(own.get('classmoji.session_token')!);
    }
    const [mine, theirs] = await Promise.all(
      raws.map(raw => db.session.findUniqueOrThrow({ where: { token: tokenOfCookie(raw) } }))
    );
    await h.ageSession({ id: mine!.id });
    const jar = new Jar();
    jar.set('classmoji.session_token', `${raws[0]}; classmoji.session_token=${raws[1]}`);
    expect((await h.launch(jar, install, { ...learner, sub: 'frame-learner' })).status).toBe(302);
    const refreshed = await db.session.findUniqueOrThrow({ where: { token: jar.sessionToken()! } });
    expect(refreshed.id).toBe(mine!.id);
    expect(refreshed.token).not.toBe(mine!.token);
    expect(await db.session.count({ where: { id: theirs!.id } })).toBe(0);

    // The learner's own session second in the jar, after another learner's:
    // it is the one refreshed, and the other ends.
    // MUTATION: refresh only the jar's first launch session → a new one opens; this fails.
    const other = new Jar();
    expect((await h.launch(other, install, { ...learner, sub: 'frame-learner-b' })).status).toBe(
      302
    );
    const otherRow = await db.session.findUniqueOrThrow({
      where: { token: other.sessionToken()! },
    });
    const behind = new Jar();
    behind.set(
      'classmoji.session_token',
      `${other.get('classmoji.session_token')}; classmoji.session_token=${jar.get('classmoji.session_token')}`
    );
    expect((await h.launch(behind, install, { ...learner, sub: 'frame-learner' })).status).toBe(
      302
    );
    const second = await db.session.findUniqueOrThrow({
      where: { token: behind.sessionToken()! },
    });
    expect(second.id).toBe(mine!.id);
    expect(await db.session.count({ where: { id: otherRow.id } })).toBe(0);
  });

  /** The user the jar's next request reads (`/get-session`). */
  async function readUser(jar: Jar) {
    const read = await follow(jar, '/api/auth/get-session');
    return ((await read.json()) as { user: { id: string } } | null)?.user.id ?? null;
  }

  // MUTATION: let the frame read or end first-party sessions → their rows go; this fails.
  it("a launch in the frame leaves the browser's first-party sessions, and the frame reads the new learner alone", async () => {
    const { jar, ids } = await firstPartySessions(['frame-learner', 'frame-learner-b']);
    const opened = await framedContinue(jar, { ...learner, sub: 'frame-learner-c' });
    expect(opened.status).toBe(303);
    expect(opened.headers.get('location')).toBe(`/student/${slug}`);
    expect(firstPartySessionCookies(opened)).toEqual([]);
    expect(await db.session.count({ where: { id: { in: ids } } })).toBe(2);
    const frame = await db.session.findUniqueOrThrow({ where: { token: jar.frameToken()! } });
    expect(await readUser(jar)).toBe(frame.user_id);
  });

  // MUTATION: read the frame cookie on a top-level post, or not on the frame's
  // own post → one of the two reads flips; this fails.
  it("a form post inside the frame reads the frame's session; the same post top level does not", async () => {
    const { server } = await h.m();
    const jar = new Jar();
    const opened = await framedContinue(jar, learner);
    expect(opened.status).toBe(303);
    const frame = await db.session.findUniqueOrThrow({ where: { token: jar.frameToken()! } });
    const postFrom = (dest: string) =>
      new Request(`${WEBAPP}/lti/report`, {
        method: 'POST',
        headers: {
          cookie: jar.header(),
          origin: WEBAPP,
          'sec-fetch-site': 'same-origin',
          'sec-fetch-mode': 'navigate',
          'sec-fetch-dest': dest,
        },
      });
    const inFrame = await server.getAuthSession(postFrom('iframe'), { allowConfined: true });
    expect(inFrame?.confined?.sessionId).toBe(frame.id);
    expect(inFrame?.confined?.frameOrigins.length).toBeGreaterThan(0);
    expect(await server.getAuthSession(postFrom('document'), { allowConfined: true })).toBeNull();
  });

  // MUTATION: let a framed launch read the first-party cookies sent into the
  // frame → the launch reuses or asks about them and the frame gets no
  // session of its own; this fails.
  it('a framed launch ignores the first-party sessions sent into the frame and opens its own', async () => {
    const tabJar = new Jar();
    expect((await h.launch(tabJar, install, { ...learner, sub: 'frame-learner' })).status).toBe(
      302
    );
    const tab = tabJar.sessionToken()!;
    const jar = new Jar();
    const own = await h.signIn(jar, owner.id);
    // The same learner again, now inside the frame, beside a full sign-in.
    jar.set(
      'classmoji.session_token',
      `${tabJar.get('classmoji.session_token')}; classmoji.session_token=${jar.get('classmoji.session_token')}`
    );
    const opened = await framedContinue(jar, { ...learner, sub: 'frame-learner' });
    expect(opened.status).toBe(303);
    expect(opened.headers.get('location')).toBe(`/student/${slug}`);
    expect(firstPartySessionCookies(opened)).toEqual([]);
    const frame = await db.session.findUniqueOrThrow({ where: { token: jar.frameToken()! } });
    expect(frame.token).not.toBe(tab);
    expect(await db.session.count({ where: { token: { in: [tab, own] } } })).toBe(2);
  });

  // MUTATION: drop the https guard on the frame copy → a copy over http; this fails.
  it('makes no plugin frame copy over plain http, where the frame cookie is not partitioned', async () => {
    const tab = new Jar();
    expect((await h.launch(tab, install, { ...learner, sub: 'frame-learner' })).status).toBe(302);
    const source = await db.session.findUniqueOrThrow({ where: { token: tab.sessionToken()! } });
    const { server } = await h.m();
    const answer = await server.embedSession(
      new Request(`${WEBAPP}/lti/embed?link=${source.lti_course_link_id}`, {
        headers: { cookie: tab.header(), ...FRAMED },
      }),
      source.lti_course_link_id
    );
    expect(answer.confined?.sessionId).toBe(source.id);
    expect(answer.setCookies).toEqual([]);
    expect(await db.session.count({ where: { lti_source_session_id: source.id } })).toBe(0);
  });

  // MUTATION: end only the session the browser reads first → the other row stays; this fails.
  it('a launch top level ends every first-party launch session the request carries', async () => {
    const { jar, ids } = await firstPartySessions(['frame-learner', 'frame-learner-b']);
    const opened = await h.launch(jar, install, { ...learner, sub: 'frame-learner-c' });
    expect(opened.status).toBe(302);
    expect(await db.session.count({ where: { id: { in: ids } } })).toBe(0);
    const now = await db.session.findUniqueOrThrow({ where: { token: jar.sessionToken()! } });
    expect(await readUser(jar)).toBe(now.user_id);
  });

  // MUTATION: write the frame's session under better-auth's own cookie names,
  // or carry a frame response's session cookies to them → this fails.
  it("an instructor's second Student View launch in the frame leaves their own sign-in alone", async () => {
    const own = new Jar();
    const token = await h.signIn(own, owner.id);
    // The frame is sent none of the first-party Lax cookies.
    const frame = new Jar();
    const studentView = { ...learner, sub: 'frame-owner', roles: [ROLE('Learner'), TEST_USER] };
    const testSessions: string[] = [];
    for (let launch = 0; launch < 2; launch++) {
      const opened = await framedContinue(frame, studentView);
      expect(opened.status).toBe(303);
      expect(firstPartySessionCookies(opened)).toEqual([]);
      testSessions.push(frame.frameToken()!);
      if (launch === 0) await h.ageSession({ token: testSessions[0]! });
    }
    // A Student View session is kept for two minutes when the same person acts,
    // and never refreshed: past them, the test student's session is replaced.
    // MUTATION: refresh a Student View session on a relaunch → one session; this fails.
    expect(testSessions[1]).not.toBe(testSessions[0]);
    expect(await db.session.count({ where: { token: testSessions[0] } })).toBe(0);
    const { server } = await h.m();
    const signOut = frame.take(
      await server.auth.handler(
        new Request(`${WEBAPP}/api/auth/sign-out`, {
          method: 'POST',
          headers: { cookie: frame.header(), origin: WEBAPP, 'content-type': 'application/json' },
          body: '{}',
        })
      )
    );
    expect(signOut.status).toBe(200);
    expect(frame.frameToken()).toBeNull();
    expect(firstPartySessionCookies(signOut)).toEqual([]);
    expect(await db.session.findUnique({ where: { token } })).not.toBeNull();
    expect(own.sessionToken()).toBe(token);
    expect(await readUser(own)).toBe(owner.id);
  });

  // MUTATION: answer "Continue as" to a Student View in a staff member's
  // browser → the tab is sent to the Continue-as screen; this fails.
  // MUTATION: drop the Student View flag from the new tab's landing → this fails.
  it("an instructor's Student View that opens in a new tab keeps their own sign-in", async () => {
    const studentView = { ...learner, sub: 'frame-owner', roles: [ROLE('Learner'), TEST_USER] };
    /** A framed Student View whose ticket cookie did not come back, rerun in `tab`. */
    const inNewTab = async (tab: Jar, options: Parameters<typeof h.idToken>[2] = studentView) => {
      const check = await framedLaunch(new Jar(), options);
      const handoff = await expectNewTabOffer(await postCheck(new Jar(), check));
      const resumed = await resume(tab, handoff, SAME_ORIGIN);
      const next = /url=([^"]+)"/.exec(await resumed.text())?.[1];
      return follow(tab, next!);
    };

    const own = new Jar();
    const token = await h.signIn(own, owner.id);
    const sessions = await db.session.count({ where: { user_id: owner.id } });
    const opened = await inNewTab(own);
    expect(opened.status).toBe(302);
    // Their own page says why Student View did not open.
    expect(opened.headers.get('location')).toBe(
      `/admin/${slug}/dashboard?lti_note=student_view_browser`
    );
    expect(own.sessionToken()).toBe(token);
    expect(await db.session.count({ where: { token } })).toBe(1);
    expect(await db.session.count({ where: { user_id: owner.id } })).toBe(sessions);
    expect(await readUser(own)).toBe(owner.id);

    // A teacher's lands on their own section's page, with the flag.
    const teacher = await h.createUser('Frame Student View teacher');
    await db.classroomMembership.create({
      data: {
        classroom_id: classroomId,
        user_id: teacher.id,
        role: 'TEACHER',
        has_accepted_invite: true,
      },
    });
    const theirTab = new Jar();
    await h.signIn(theirTab, teacher.id);
    expect((await inNewTab(theirTab)).headers.get('location')).toBe(
      `/teacher/${slug}/dashboard?lti_note=student_view_browser`
    );

    // A deck's Student View lands on a page of this site, which carries the line.
    await db.slide.create({
      data: {
        classroom_id: classroomId,
        title: 'Student View deck',
        slug: 'frame-sv-deck',
        content_path: 'slides/frame-sv-deck',
        created_by: owner.id,
        is_draft: false,
      },
    });
    const deckView = await inNewTab(own, {
      ...studentView,
      custom: { deck: 'frame-sv-deck', masquerading_user: UNEXPANDED },
    });
    expect(deckView.headers.get('location')).toBe(
      `/admin/${slug}/dashboard?lti_note=student_view_browser`
    );

    // An instructor's own launch the frame sends to a new tab: no line.
    const offered = await framedContinue(new Jar(), {
      ...learner,
      sub: 'frame-owner',
      roles: [ROLE('Instructor')],
    });
    const staffTab = await resume(own, await expectNewTabOffer(offered), SAME_ORIGIN);
    const staffNext = /url=([^"]+)"/.exec(await staffTab.text())?.[1];
    const staffOpened = await follow(own, staffNext!);
    expect(staffOpened.headers.get('location')).toBe(`/admin/${slug}/dashboard`);

    // A Student View the LMS opens top level, not from the frame: no line.
    const top = await h.launch(own, install, studentView);
    expect(top.status).toBe(302);
    expect(top.headers.get('location')).toBe(`/admin/${slug}/dashboard`);
    expect(own.sessionToken()).toBe(token);

    // Someone not on this class's staff is asked first, as for any learner.
    const outsider = await h.createUser('Frame outsider');
    const theirs = new Jar();
    await h.signIn(theirs, outsider.id);
    const asked = await inNewTab(theirs);
    expect(asked.status).toBe(302);
    expect(asked.headers.get('location')).toMatch(/^\/lti\/continue-as\?state=/);
  });

  // MUTATION: decide the Student View staff landing after the learner checks
  // (the locked class refuses it), take a pending staff invite as staff, or
  // leave TEACHER or ASSISTANT out → this fails.
  // MUTATION: decide it under the learner's entry rule → the owner's Student
  // View into an UNPUBLISHED class gets no staff landing; this fails.
  it("Student View signed in as the class's accepted staff lands as their staff launch does, under the staff entry rule", async () => {
    const studentView = { ...learner, sub: 'frame-sv', roles: [ROLE('Learner'), TEST_USER] };
    const signedIn = async (
      role: 'OWNER' | 'TEACHER' | 'ASSISTANT',
      accepted = true,
      classId = classroomId
    ) => {
      const user = await h.createUser(`Frame ${role.toLowerCase()}`);
      await db.classroomMembership.create({
        data: { classroom_id: classId, user_id: user.id, role, has_accepted_invite: accepted },
      });
      const jar = new Jar();
      await h.signIn(jar, user.id);
      return jar;
    };
    for (const [role, section] of [
      ['TEACHER', 'teacher'],
      ['ASSISTANT', 'assistant'],
    ] as const) {
      const opened = await h.launch(await signedIn(role), install, studentView);
      expect(opened.headers.get('location')).toBe(`/${section}/${slug}/dashboard`);
    }
    // A pending staff invite is not staff: asked first, as any other browser.
    const pending = await h.launch(await signedIn('TEACHER', false), install, studentView);
    expect(pending.headers.get('location')).toMatch(/^\/lti\/continue-as\?state=/);

    // A locked class whose course link has no test student.
    const locked = await h.createClassroom(owner.id);
    await db.classroom.update({ where: { id: locked.id }, data: { status: 'LOCKED' } });
    const link = await h.createLink(install, locked.id, {
      courseKey: 'canvas-locked',
      boundBy: owner.id,
    });
    const view = { ...studentView, contextId: 'canvas-locked' };
    const own = new Jar();
    await h.signIn(own, owner.id);
    expect((await h.launch(own, install, view)).headers.get('location')).toBe(
      `/admin/${locked.slug}/dashboard`
    );
    const teacher = await h.launch(await signedIn('TEACHER', true, locked.id), install, view);
    expect(teacher.headers.get('location')).toBe(`/teacher/${locked.slug}/dashboard`);
    const assistant = await h.launch(await signedIn('ASSISTANT', true, locked.id), install, view);
    expect(assistant.headers.get('location')).toBe(`/assistant/${locked.slug}/dashboard`);
    expect(
      (await db.ltiCourseLink.findUniqueOrThrow({ where: { id: link.id } })).test_student_id
    ).toBeNull();

    // An UNPUBLISHED class takes its owners only: the owner lands as staff,
    // a teacher does not.
    const unpublished = await h.createClassroom(owner.id);
    await db.classroom.update({ where: { id: unpublished.id }, data: { status: 'UNPUBLISHED' } });
    await h.createLink(install, unpublished.id, {
      courseKey: 'canvas-unpublished',
      boundBy: owner.id,
    });
    const hidden = { ...studentView, contextId: 'canvas-unpublished' };
    expect((await h.launch(own, install, hidden)).headers.get('location')).toBe(
      `/admin/${unpublished.slug}/dashboard`
    );
    const refused = await h.launch(
      await signedIn('TEACHER', true, unpublished.id),
      install,
      hidden
    );
    expect(refused.headers.get('location') ?? '').not.toContain(`/${unpublished.slug}/`);
  });

  // MUTATION: flag every Student View the frame sends to a new tab as the
  // browser's doing → the closed class's landing blames the browser; this fails.
  it("a framed Student View the class refuses names that cause on the instructor's landing, never the browser", async () => {
    const closed = await h.createClassroom(owner.id);
    await db.classroom.update({ where: { id: closed.id }, data: { status: 'UNPUBLISHED' } });
    await h.createLink(install, closed.id, { courseKey: 'canvas-closed-sv', boundBy: owner.id });
    const view = {
      ...learner,
      sub: 'frame-sv-closed',
      roles: [ROLE('Learner'), TEST_USER],
      contextId: 'canvas-closed-sv',
    };
    // The frame holds no session of the instructor's: the notice could be
    // another session's, so the frame offers a new tab.
    const handoff = await expectNewTabOffer(await framedContinue(new Jar(), view));
    const own = new Jar();
    await h.signIn(own, owner.id);
    const resumed = await resume(own, handoff, SAME_ORIGIN);
    const next = /url=([^"]+)"/.exec(await resumed.text())?.[1];
    const opened = await follow(own, next!);
    expect(opened.headers.get('location')).toBe(
      `/admin/${closed.slug}/dashboard?lti_note=student_view_class_not_open`
    );
  });

  /** Expects a framed notice with `title`, and no new-tab offer. */
  async function expectNoticeInFrame(response: Response, title: string) {
    expect(response.status).toBe(200);
    expect(response.headers.get('location')).toBeNull();
    expect(frameAncestors(response)).toBe(`https://${TENANT}`);
    const html = await response.text();
    expect(html).toContain(`<p class="title">${title}</p>`);
    expect(html).not.toMatch(NEW_TAB_HANDOFF);
  }

  it('a learner blocked by key gets the notice inside the frame', async () => {
    const key = await h.userKey(install.platform, 'frame-blocked', TENANT);
    await db.ltiLaunchBlock.create({ data: { classroom_id: classroomId, user_key: key } });
    const answered = await framedContinue(new Jar(), { ...learner, sub: 'frame-blocked' });
    await expectNoticeInFrame(answered, 'Ask your instructor');
  });

  it("a learner's launch into a class that isn't open gets the notice inside the frame", async () => {
    const closed = await h.createClassroom(owner.id);
    await db.classroom.update({ where: { id: closed.id }, data: { status: 'UNPUBLISHED' } });
    await h.createLink(install, closed.id, { courseKey: 'canvas-closed', boundBy: owner.id });
    const answered = await framedContinue(new Jar(), { ...learner, contextId: 'canvas-closed' });
    await expectNoticeInFrame(answered, 'This class isn&#39;t open');
  });

  it('a launch-only account in a Classmoji-accounts class gets the notice inside the frame', async () => {
    const accounts = await h.createClassroom(owner.id, { mode: 'classmoji' });
    await h.createLink(install, accounts.id, {
      courseKey: 'canvas-accounts',
      boundBy: owner.id,
      mode: 'classmoji',
    });
    const launchOnly = await db.user.create({
      data: { name: 'Launch-only', lti_created_at: new Date() },
    });
    h.track('users', launchOnly.id);
    await db.ltiClassroomIdentity.create({
      data: {
        classroom_id: accounts.id,
        user_id: launchOnly.id,
        user_key: await h.userKey(install.platform, 'frame-launch-only', TENANT),
      },
    });
    const answered = await framedContinue(new Jar(), {
      ...learner,
      sub: 'frame-launch-only',
      contextId: 'canvas-accounts',
    });
    await expectNoticeInFrame(answered, 'This launch couldn&#39;t be checked');
  });

  it('an open the enrolment refuses gets its notice inside the frame', async () => {
    // A classroom pairing to a regular account: the launch leads to the open,
    // which takes only a launch-only account in an LMS-only class.
    const regular = await h.createUser('Regular account');
    await db.ltiClassroomIdentity.create({
      data: {
        classroom_id: classroomId,
        user_id: regular.id,
        user_key: await h.userKey(install.platform, 'frame-regular', TENANT),
      },
    });
    const answered = await framedContinue(new Jar(), { ...learner, sub: 'frame-regular' });
    await expectNoticeInFrame(answered, 'This launch couldn&#39;t be checked');
    expect(await db.session.count({ where: { user_id: regular.id } })).toBe(0);
  });

  // MUTATION: drop the end of the frame's launch session before a framed
  // staff launch's new tab → the test student's session stands; this fails.
  it("a staff launch in the frame ends the frame's Student View session there, and no first-party one", async () => {
    const own = new Jar();
    const token = await h.signIn(own, owner.id);
    const frame = new Jar();
    const studentView = { ...learner, sub: 'frame-owner', roles: [ROLE('Learner'), TEST_USER] };
    expect((await framedContinue(frame, studentView)).status).toBe(303);
    const testSession = frame.frameToken()!;
    // A browser that allows third-party cookies sends the own sign-in into the frame.
    frame.set('classmoji.session_token', own.get('classmoji.session_token')!);
    const offered = await framedContinue(frame, {
      ...learner,
      sub: 'frame-owner',
      roles: [ROLE('Instructor')],
    });
    expect(offered.status).toBe(200);
    expect(await offered.text()).toContain('Open in a new tab');
    expect(await db.session.count({ where: { token: testSession } })).toBe(0);
    expect(firstPartySessionCookies(offered)).toEqual([]);
    const frameCookies = offered.headers
      .getSetCookie()
      .filter(entry => entry.startsWith('classmoji.lti_frame_token='));
    expect(frameCookies).toHaveLength(1);
    expect(frameCookies[0]).toMatch(/;\s*max-age=0/i);
    expect(frame.frameToken()).toBeNull();
    expect(await db.session.count({ where: { token } })).toBe(1);
  });

  // MUTATION: end the frame's Student View session for a staff launch only,
  // not for a linked user with staff powers → it stands; this fails.
  it("a framed launch of a linked user with staff powers ends the frame's Student View session there", async () => {
    const accounts = await h.createClassroom(owner.id, { mode: 'classmoji' });
    await h.createLink(install, accounts.id, {
      courseKey: 'canvas-powers',
      boundBy: owner.id,
      mode: 'classmoji',
    });
    const staff = await h.createUser('Linked staff');
    await h.createClassroom(staff.id);
    const key = await h.userKey(install.platform, 'frame-powers', TENANT);
    await db.account.create({
      data: { user_id: staff.id, provider_id: 'lti-linked', account_id: key },
    });
    await db.ltiClassroomIdentity.create({
      data: { classroom_id: accounts.id, user_id: staff.id, user_key: key },
    });
    const frame = new Jar();
    const studentView = { ...learner, sub: 'frame-owner', roles: [ROLE('Learner'), TEST_USER] };
    expect((await framedContinue(frame, studentView)).status).toBe(303);
    const testSession = frame.frameToken()!;
    const offered = await framedContinue(frame, {
      ...learner,
      sub: 'frame-powers',
      contextId: 'canvas-powers',
    });
    await expectNewTabOffer(offered);
    expect(await db.session.count({ where: { token: testSession } })).toBe(0);
    expect(frame.frameToken()).toBeNull();
    expect(await db.session.count({ where: { user_id: staff.id } })).toBe(0);
  });

  // MUTATION: drop the end of the launch sessions beside a full session on a
  // staff launch → the learner's stays; this fails.
  it('a staff launch top level keeps the full session and ends the launch sessions beside it', async () => {
    const own = new Jar();
    const token = await h.signIn(own, owner.id);
    const other = new Jar();
    expect((await h.launch(other, install, { ...learner, sub: 'frame-learner-b' })).status).toBe(
      302
    );
    const launchToken = other.sessionToken()!;
    const jar = new Jar();
    jar.set(
      'classmoji.session_token',
      `${own.get('classmoji.session_token')}; classmoji.session_token=${other.get('classmoji.session_token')}`
    );
    const staff = await h.launch(jar, install, {
      ...learner,
      sub: 'frame-owner',
      roles: [ROLE('Instructor')],
    });
    expect(staff.status).toBe(302);
    expect(await db.session.count({ where: { token: launchToken } })).toBe(0);
    expect(await db.session.count({ where: { token } })).toBe(1);
  });

  it('a staff launch into a class open only to its owners opens in a new tab', async () => {
    const closed = await h.createClassroom(owner.id);
    await db.classroom.update({ where: { id: closed.id }, data: { status: 'UNPUBLISHED' } });
    await h.createLink(install, closed.id, { courseKey: 'canvas-closed-staff', boundBy: owner.id });
    const offered = await framedContinue(new Jar(), {
      ...learner,
      sub: 'frame-owner',
      contextId: 'canvas-closed-staff',
      roles: [ROLE('Instructor')],
    });
    expect(offered.status).toBe(200);
    expect(frameAncestors(offered)).toBe(`https://${TENANT}`);
    const html = await offered.text();
    expect(html).toContain('Open in a new tab');
    expect(html).toMatch(NEW_TAB_HANDOFF);
  });

  // MUTATION: let a switched-off platform's launch name frame origins → the
  // notice shows in the frame; this fails.
  it('a framed notice for a platform switched off since the launch is the notice screen', async () => {
    const jar = new Jar();
    const { state, nonce } = await framedLogin(jar);
    const launched = await launchPost(
      jar,
      { id_token: await h.idToken(install, nonce, learner), state },
      FRAMED
    );
    const ticketed = await passCheck(jar, launched);
    expect(ticketed.status).toBe(303);
    await db.ltiPlatform.update({
      where: { id: install.platform.id },
      data: { disabled_at: new Date() },
    });
    try {
      const answered = await follow(jar, ticketed.headers.get('location')!, FRAMED);
      expect(answered.status).toBe(302);
      expect(answered.headers.get('location')).toBe('/lti/notice?reason=not_set_up');
    } finally {
      await db.ltiPlatform.update({
        where: { id: install.platform.id },
        data: { disabled_at: null },
      });
    }
  });

  it('a framed notice nothing may frame is the notice screen', async () => {
    const jar = new Jar();
    const { state, nonce } = await framedLogin(jar);
    const launched = await launchPost(
      jar,
      { id_token: await h.idToken(install, nonce, learner), state },
      FRAMED
    );
    const ticketed = await passCheck(jar, launched);
    expect(ticketed.status).toBe(303);
    // The install is switched off between the launch and its continue step.
    await db.ltiInstall.update({ where: { id: install.id }, data: { disabled_at: new Date() } });
    try {
      const answered = await follow(jar, ticketed.headers.get('location')!, FRAMED);
      expect(answered.status).toBe(302);
      expect(answered.headers.get('location')).toBe('/lti/notice?reason=not_set_up');
    } finally {
      await db.ltiInstall.update({ where: { id: install.id }, data: { disabled_at: null } });
    }
  });
});
