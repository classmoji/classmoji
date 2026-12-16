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
 *    only, once, and turns into a first-party ticket.
 *
 * Runs only against a local database that is not the shared dev one:
 *   DATABASE_URL=postgresql://…@localhost:5432/<scratch> npx vitest run src/__tests__/ltiCanvasFrame.integration.test.ts
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
  const { db, handlers } = await h.m();

  let install: FakeInstall;
  let slug: string;
  afterAll(() => h.cleanup());
  beforeAll(async () => {
    const owner = await h.createUser('Frame owner');
    const platform = await h.createPlatform({
      kind: 'canvas',
      multiTenant: true,
      apiOrigin: 'https://*.instructure.com',
    });
    const listed = await h.userKey(platform, 'frame-learner', TENANT);
    install = await h.createInstall(platform, {
      registeredBy: owner.id,
      tenant: TENANT,
      prerollout: [listed],
    });
    await db.ltiInstall.update({
      where: { id: install.id },
      data: { api_origin: `https://${TENANT}` },
    });
    const classroom = await h.createClassroom(owner.id);
    slug = classroom.slug;
    await h.createLink(install, classroom.id, { courseKey: 'canvas-1', boundBy: owner.id });
  });

  const learner = { sub: 'frame-learner', contextId: 'canvas-1' };

  async function login(jar: Jar, headers: Record<string, string>, target: string | null = TARGET) {
    const url = new URL(`${WEBAPP}/lti/login`);
    url.search = new URLSearchParams({
      iss: install.platform.issuer,
      login_hint: 'hint',
      client_id: install.clientId,
      ...(target ? { lti_storage_target: target } : {}),
    }).toString();
    return jar.take(
      await handlers.handleLtiLogin(
        new Request(url, { headers: { cookie: jar.header(), ...headers } })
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
    expect(taken.status).toBe(303);
    expect(taken.headers.get('location')).toMatch(/^\/api\/auth\/lti\/continue\?ticket=/);
    expect(taken.headers.getSetCookie().some(c => c.split('=')[0]!.endsWith('lti_ticket'))).toBe(
      true
    );

    // Single use: the nonce is spent, said inside the course frame.
    const again = await launchPost(new Jar(), withValue, {
      ...FRAMED,
      ...SAME_ORIGIN,
    });
    await expectFramedNotice(again);

    // The learner's own launch opens inside the frame.
    const opened = await follow(fresh, taken.headers.get('location')!, FRAMED);
    expect(opened.status).toBe(302);
    expect(opened.headers.get('location')).toBe(`/student/${slug}`);
  });

  it("a launch with the login's state but no id_token is a notice inside the frame", async () => {
    const { data, state } = await framedLogin();
    const refused = await launchPost(
      new Jar(),
      { state, lti_storage_target: TARGET, lti_storage_state: data.value! },
      { ...FRAMED, ...SAME_ORIGIN }
    );
    await expectFramedNotice(refused);
    // Unframed, the same refusal is the notice screen.
    const login2 = await framedLogin();
    const unframed = await launchPost(
      new Jar(),
      { state: login2.state, lti_storage_state: login2.data.value! },
      SAME_ORIGIN
    );
    expect(unframed.headers.get('location')).toBe('/lti/notice?reason=refused');
  });

  it("refuses another login's stored state", async () => {
    const a = await framedLogin();
    const b = await framedLogin();
    const idToken = await h.idToken(install, b.nonce, learner);
    const refused = await launchPost(
      new Jar(),
      { id_token: idToken, state: b.state, lti_storage_state: a.data.value! },
      { ...FRAMED, ...SAME_ORIGIN }
    );
    await expectFramedNotice(refused);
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
      { ...FRAMED, ...SAME_ORIGIN }
    );
    await expectFramedNotice(underOther);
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
    expect(launched.status).toBe(303);
    const offered = await follow(jar, launched.headers.get('location')!, FRAMED);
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

    const resumed = await resume(tab, handoff!, SAME_ORIGIN);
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
});
