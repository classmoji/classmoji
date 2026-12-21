/**
 * A launch session's cookies on an https deployment, through the real
 * handlers and the real exported `auth`, on a real database: a learner launch
 * sets the token and `dont_remember` cookies `SameSite=None; Secure` with the
 * deployment's cookie Domain (so the session reaches Classmoji framed inside
 * the LMS page, and the pages and slides hosts). A full session keeps
 * better-auth's `SameSite=Lax` on every path: a sign-in, a refresh and View as.
 * A request another site starts counts with a launch session only as a page
 * or frame navigation. A launch inside the LMS frame keeps its session under
 * its own cookie name (`lti_frame_token`, Partitioned), and a request that
 * carries that cookie writes and expires only it: never a first-party session
 * cookie, which the frame cannot read.
 *
 * Runs only against a local database that is not the shared dev one:
 *   DATABASE_URL=postgresql://…@localhost:5432/<scratch> npx vitest run src/__tests__/ltiFrameCookies.integration.test.ts
 */

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT, type KeyLike } from 'jose';
import { hashPassword } from 'better-auth/crypto';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

const WEBAPP = 'https://app.classmoji.example';
const DOMAIN = '.classmoji.example';
const ADMIN_ID = randomUUID();
process.env.WEBAPP_URL = WEBAPP;
process.env.COOKIE_DOMAIN = DOMAIN;
process.env.PLATFORM_ADMIN_USER_IDS = ADMIN_ID;
process.env.BETTER_AUTH_SECRET ??= 'lti-frame-cookies-test-secret-at-least-32-chars';

const platformKeys = vi.hoisted(() => ({ jwks: null as unknown }));
vi.mock('@classmoji/services/lti-fetch', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/services/lti-fetch')>()),
  ltiFetchJson: vi.fn(async () => platformKeys.jwks),
}));

/** `frameCopyOf` fails while `on` (a copy that could not be made). */
const copyFails = vi.hoisted(() => ({ on: false }));
vi.mock('@classmoji/services/lti-launch', async importOriginal => {
  const real = await importOriginal<typeof import('@classmoji/services/lti-launch')>();
  return {
    ...real,
    frameCopyOf: (...args: Parameters<typeof real.frameCopyOf>) =>
      copyFails.on ? Promise.reject(new Error('copy failed')) : real.frameCopyOf(...args),
  };
});
const reported = vi.hoisted(() => [] as { surface?: string }[]);
vi.mock('@classmoji/utils/error-report', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/utils/error-report')>()),
  reportError: (_error: unknown, context: { surface?: string } = {}) => {
    reported.push(context);
  },
}));

const SUFFIX = `${Date.now()}`;
const ISS = `https://fake-lms-frame-${SUFFIX}.example`;
const CLIENT_ID = 'fake-client';
const DEPLOYMENT_ID = 'fake-deployment';
const COURSE = `frame-course-${SUFFIX}`;
const KID = 'frame-key-1';
const LEARNER = 'frame-learner';
const LEARNER_B = 'frame-learner-b';
const PASSWORD = 'frame-password-123';
const TOKEN_COOKIE = '__Secure-classmoji.session_token';
const FRAME_COOKIE = '__Secure-classmoji.lti_frame_token';
/** Every session cookie name, the frame's included (and better-auth's chunks). */
const SESSION_NAME =
  /^(?:__Secure-)?classmoji\.(?:session_token|session_data|dont_remember|lti_frame_token)(?:\.\d+)?$/;
const FIRST_PARTY_NAME =
  /^(?:__Secure-)?classmoji\.(?:session_token|session_data|dont_remember)(?:\.\d+)?$/;
const nameOf = (entry: string) => entry.split('=')[0]!;
/** Whether `entry` expires the frame cookie (sent under every variant, unpartitioned ones included). */
const expiresFrameCookie = (entry: string) =>
  nameOf(entry) === FRAME_COOKIE && /;\s*max-age=0/i.test(entry);
/**
 * The session Set-Cookie entries, writes and expiries alike, that are not
 * Partitioned: besides the frame cookie's own expiry, which also goes out
 * without `Partitioned`, to delete a copy a browser stored outside the
 * LMS's partition.
 */
const unpartitionedSessionCookies = (response: Response) =>
  response.headers
    .getSetCookie()
    .filter(
      entry =>
        SESSION_NAME.test(nameOf(entry)) &&
        !/;\s*Partitioned/i.test(entry) &&
        !expiresFrameCookie(entry)
    );
/** The frame cookie's expiry: every variant, with and without the Domain and `Partitioned`. */
const expectFrameExpiry = (entries: string[]) => {
  const expiry = entries.filter(entry => nameOf(entry) === FRAME_COOKIE);
  expect(expiry).toHaveLength(4);
  for (const entry of expiry) expect(entry).toMatch(/;\s*max-age=0/i);
  const domain = new RegExp(`;\\s*Domain=${DOMAIN.replace(/\./g, '\\.')}`, 'i');
  const variants = expiry.map(
    entry =>
      `${domain.test(entry) ? 'domain' : 'host'}:${/;\s*Partitioned/i.test(entry) ? 'p' : 'u'}`
  );
  expect(variants.sort()).toEqual(['domain:p', 'domain:u', 'host:p', 'host:u']);
};

class Jar {
  private cookies = new Map<string, string>();
  take(response: Response) {
    for (const entry of response.headers.getSetCookie()) {
      const [pair] = entry.split(';');
      const at = pair!.indexOf('=');
      const name = pair!.slice(0, at);
      const value = pair!.slice(at + 1);
      if (/;\s*max-age=0/i.test(entry) || value === '') this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return response;
  }
  header() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  set(name: string, value: string) {
    this.cookies.set(name, value);
  }
  get(name: string) {
    return this.cookies.get(name);
  }
  sessionNames() {
    return [...this.cookies.keys()].filter(name => SESSION_NAME.test(name));
  }
  frameToken() {
    const value = this.cookies.get(FRAME_COOKIE);
    return value ? decodeURIComponent(value).split('.')[0]! : null;
  }
}

/** The response's Set-Cookie entries that write (not expire) a cookie named `stem`. */
const written = (response: Response, stem: string) =>
  response.headers
    .getSetCookie()
    .filter(entry => entry.split('=')[0]!.endsWith(stem) && !/;\s*max-age=0/i.test(entry));

describe.skipIf(!RUN)('launch session cookies on https (real database)', async () => {
  const { default: getPrisma } = await import('@classmoji/database');
  const { auth, embedSession, frameCookieMiddleware, frameSessionIdOf, getAuthSession } =
    await import('../server.ts');
  const { endSessionByToken, frameCopyOf } = await import('@classmoji/services/lti-launch');
  const { handleLtiLogin, handleLtiLaunch, handleLtiFrameCheck } =
    await import('../lti/handlers.ts');
  /** `request` answered as the webapp answers it: through its root middleware. */
  const throughRoot = (request: Request, answer: (request: Request) => Promise<Response>) =>
    frameCookieMiddleware({ request }, () => answer(request));
  const { ltiUserKey } = await import('@classmoji/services/lti');
  const db = getPrisma();

  let privateKey: KeyLike;
  const ids = {
    owner: '',
    admin: ADMIN_ID,
    org: '',
    classroom: '',
    otherClassroom: '',
    platform: '',
    install: '',
    link: '',
  };
  const slug = `lti-frame-${SUFFIX}`;
  const ownerEmail = `frame-owner-${SUFFIX}@example.test`;

  beforeAll(async () => {
    const pair = await generateKeyPair('RS256');
    privateKey = pair.privateKey;
    const jwk = await exportJWK(pair.publicKey);
    platformKeys.jwks = { keys: [{ ...jwk, kid: KID, alg: 'RS256', use: 'sig' }] };

    const owner = await db.user.create({
      data: { name: 'Frame owner', email: ownerEmail, emailVerified: true },
    });
    ids.owner = owner.id;
    await db.account.create({
      data: {
        user_id: owner.id,
        provider_id: 'credential',
        account_id: owner.id,
        password: await hashPassword(PASSWORD),
      },
    });
    await db.user.create({
      data: {
        id: ADMIN_ID,
        name: 'Frame admin',
        email: `frame-admin-${SUFFIX}@example.test`,
        emailVerified: true,
      },
    });
    await db.account.create({
      data: {
        user_id: ADMIN_ID,
        provider_id: 'credential',
        account_id: ADMIN_ID,
        password: await hashPassword(PASSWORD),
      },
    });
    const org = await db.gitOrganization.create({
      data: { provider: 'GITHUB', provider_id: `frame-${SUFFIX}`, login: `frame-${SUFFIX}` },
    });
    ids.org = org.id;
    const classroom = await db.classroom.create({
      data: {
        slug,
        name: 'Frame class',
        git_org_id: org.id,
        content_namespace: 'x',
        content_repo: 'x',
        lti_learner_accounts: 'lms_only',
      },
    });
    ids.classroom = classroom.id;
    await db.classroomMembership.create({
      data: {
        classroom_id: classroom.id,
        user_id: owner.id,
        role: 'OWNER',
        has_accepted_invite: true,
      },
    });
    const platform = await db.ltiPlatform.create({
      data: {
        name: 'Fake LMS',
        issuer: ISS,
        auth_url: `${ISS}/auth`,
        keys_url: `${ISS}/jwks`,
        api_origin: ISS,
        token_url: `${ISS}/token`,
        kind: 'other',
        replay_checked_at: new Date(),
      },
    });
    ids.platform = platform.id;
    const install = await db.ltiInstall.create({
      data: {
        platform_id: platform.id,
        client_id: CLIENT_ID,
        deployment_id: DEPLOYMENT_ID,
        registered_by: owner.id,
        proven_at: new Date(),
        approved_at: new Date(),
        prerollout_user_keys: [ltiUserKey(platform, LEARNER), ltiUserKey(platform, LEARNER_B)],
      },
    });
    ids.install = install.id;
    const courseLink = await db.ltiCourseLink.create({
      data: {
        install_id: install.id,
        platform_id: platform.id,
        course_key: COURSE,
        classroom_id: classroom.id,
        bound_by: owner.id,
        approved_at: new Date(),
        learner_accounts: 'lms_only',
      },
    });
    ids.link = courseLink.id;
  });

  afterAll(async () => {
    const learnerIds = (
      await db.account.findMany({
        where: { provider_id: 'lti', account_id: { contains: ids.platform } },
      })
    ).map(a => a.user_id);
    await db.ltiCourseLink.deleteMany({ where: { platform_id: ids.platform } });
    await db.ltiInstall.deleteMany({ where: { platform_id: ids.platform } });
    await db.ltiPlatform.deleteMany({ where: { id: ids.platform } });
    await db.classroom.deleteMany({ where: { id: { in: [ids.classroom, ids.otherClassroom] } } });
    await db.gitOrganization.deleteMany({ where: { id: ids.org } });
    await db.user.deleteMany({ where: { id: { in: [ids.owner, ids.admin, ...learnerIds] } } });
  });

  /** A whole learner launch; `headers` go on every request, `seen` collects each response. */
  async function launch(
    jar: Jar,
    headers: Record<string, string> = {},
    seen: Response[] = [],
    course = COURSE,
    sub = LEARNER
  ) {
    const url = new URL(`${WEBAPP}/lti/login`);
    url.search = new URLSearchParams({
      iss: ISS,
      login_hint: 'hint',
      client_id: CLIENT_ID,
    }).toString();
    const started = jar.take(
      await handleLtiLogin(new Request(url, { headers: { cookie: jar.header(), ...headers } }))
    );
    seen.push(started);
    const location = new URL(started.headers.get('location')!);
    const state = location.searchParams.get('state')!;
    const nonce = location.searchParams.get('nonce')!;
    const token = await new SignJWT({
      nonce,
      name: 'Frame Learner',
      'https://purl.imsglobal.org/spec/lti/claim/message_type': 'LtiResourceLinkRequest',
      'https://purl.imsglobal.org/spec/lti/claim/version': '1.3.0',
      'https://purl.imsglobal.org/spec/lti/claim/deployment_id': DEPLOYMENT_ID,
      'https://purl.imsglobal.org/spec/lti/claim/target_link_uri': `${WEBAPP}/lti/launch`,
      'https://purl.imsglobal.org/spec/lti/claim/context': { id: course, title: 'Frame course' },
      'https://purl.imsglobal.org/spec/lti/claim/resource_link': { id: 'rl-1' },
      'https://purl.imsglobal.org/spec/lti/claim/roles': [
        'http://purl.imsglobal.org/vocab/lis/v2/membership#Learner',
      ],
    })
      .setProtectedHeader({ alg: 'RS256', kid: KID })
      .setIssuer(ISS)
      .setAudience(CLIENT_ID)
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);
    const launched = jar.take(
      await handleLtiLaunch(
        new Request(`${WEBAPP}/lti/launch`, {
          method: 'POST',
          headers: {
            cookie: jar.header(),
            'content-type': 'application/x-www-form-urlencoded',
            ...headers,
          },
          body: new URLSearchParams({ id_token: token, state }).toString(),
        })
      )
    );
    seen.push(launched);
    let answer = await passFrameCheck(jar, launched, headers, seen);
    const next = answer.headers.get('location')!;
    expect(next.startsWith('/api/auth/lti/continue')).toBe(true);
    const done = jar.take(
      await auth.handler(
        new Request(`${WEBAPP}${next}`, { headers: { cookie: jar.header(), ...headers } })
      )
    );
    seen.push(done);
    answer = await passFrameCheck(jar, done, headers, seen);
    return answer;
  }

  /**
   * A frame check page (a framed launch step that set a partitioned cookie)
   * posts its check, as the page does, and answers what that gives; any other
   * response is answered as it is.
   */
  async function passFrameCheck(
    jar: Jar,
    response: Response,
    headers: Record<string, string>,
    seen: Response[] = []
  ) {
    if (response.status !== 200) return response;
    const html = await response.clone().text();
    const check = /name="check" value="([^"]+)"/.exec(html)?.[1];
    const frame = /name="frame" value="([^"]+)"/.exec(html)?.[1] ?? '';
    if (!check) return response;
    const checked = jar.take(
      await handleLtiFrameCheck(
        new Request(`${WEBAPP}/lti/frame-check`, {
          method: 'POST',
          headers: {
            cookie: jar.header(),
            'content-type': 'application/x-www-form-urlencoded',
            ...headers,
            'sec-fetch-site': 'same-origin',
          },
          body: new URLSearchParams({ check, frame }).toString(),
        }),
        frameSessionIdOf
      )
    );
    seen.push(checked);
    return checked;
  }

  it('inside the LMS frame the launch writes only the Partitioned frame cookie; in a new tab nothing is Partitioned', async () => {
    const framed: Response[] = [];
    const done = await launch(new Jar(), { 'sec-fetch-dest': 'iframe' }, framed);
    // Each cookie the frame set came back: on to the item.
    expect(done.status).toBe(303);
    expect(done.headers.get('location')).toBe(`/student/${slug}`);
    const [login, posted] = framed;
    const crossSitePartitioned = (entry: string | undefined) =>
      Boolean(
        entry &&
        /; SameSite=None/.test(entry) &&
        /; Secure/.test(entry) &&
        /; Partitioned/.test(entry)
      );
    const state = login!.headers.getSetCookie().filter(entry => !/;\s*max-age=0/i.test(entry));
    expect(state).toHaveLength(1);
    expect(crossSitePartitioned(state[0])).toBe(true);
    expect(crossSitePartitioned(written(posted!, 'lti_ticket')[0])).toBe(true);
    const [frame] = framed.flatMap(response => written(response, 'lti_frame_token'));
    expect(crossSitePartitioned(frame)).toBe(true);
    expect(frame).toMatch(new RegExp(`;\\s*Domain=${DOMAIN.replace(/\./g, '\\.')}`, 'i'));
    expect(nameOf(frame!)).toBe(FRAME_COOKIE);
    const firstParty = framed
      .flatMap(response => response.headers.getSetCookie())
      .filter(entry => FIRST_PARTY_NAME.test(nameOf(entry)));
    expect(firstParty).toEqual([]);

    const tab: Response[] = [];
    await launch(new Jar(), {}, tab);
    const all = tab.flatMap(response => response.headers.getSetCookie());
    expect(all.length).toBeGreaterThan(0);
    expect(all.filter(entry => /Partitioned/i.test(entry))).toEqual([]);
    expect(all.filter(entry => nameOf(entry) === FRAME_COOKIE)).toEqual([]);
  });

  // MUTATION: skip `keepInFrameJar` in fixConfinedCookies, or set a framed
  // session's cookie without `partitioned` → an unpartitioned session cookie
  // is written from the frame; this fails.
  it('a request carrying only the frame cookie writes no unpartitioned session cookie', async () => {
    const framed = { 'sec-fetch-dest': 'iframe' };
    const inFrame = {
      'sec-fetch-dest': 'empty',
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'cors',
    };
    const jar = new Jar();
    await launch(jar, framed);
    expect(jar.sessionNames()).toEqual([FRAME_COOKIE]);

    // A second launch in the frame.
    const relaunch: Response[] = [];
    await launch(jar, framed, relaunch);
    for (const response of relaunch) expect(unpartitionedSessionCookies(response)).toEqual([]);
    expect(jar.sessionNames()).toEqual([FRAME_COOKIE]);

    // A session read from inside the frame finds the frame session.
    const getSession = async (from: Jar) =>
      from.take(
        await auth.handler(
          new Request(`${WEBAPP}/api/auth/get-session?disableCookieCache=true`, {
            headers: { cookie: from.header(), ...inFrame },
          })
        )
      );
    const read = await getSession(jar);
    expect(unpartitionedSessionCookies(read)).toEqual([]);
    expect((await read.json())?.user?.name).toBe('Frame Learner');
    const page = await getAuthSession(
      new Request(`${WEBAPP}/student/${slug}`, {
        headers: {
          cookie: jar.header(),
          'sec-fetch-site': 'cross-site',
          'sec-fetch-mode': 'navigate',
          'sec-fetch-dest': 'iframe',
        },
      }),
      { allowConfined: true }
    );
    expect(page?.confined?.classroomId).toBe(ids.classroom);

    // A read when the row is due for an update.
    await db.session.update({
      where: { token: jar.frameToken()! },
      data: { expires_at: new Date(Date.now() + 60 * 60 * 1000) },
    });
    expect(unpartitionedSessionCookies(await getSession(jar))).toEqual([]);

    // A path a launch session may not use is refused and writes nothing.
    const refused = await auth.handler(
      new Request(`${WEBAPP}/api/auth/update-user`, {
        method: 'POST',
        headers: {
          cookie: jar.header(),
          origin: WEBAPP,
          'content-type': 'application/json',
          ...inFrame,
        },
        body: JSON.stringify({ name: 'Renamed' }),
      })
    );
    expect(refused.status).toBe(403);
    expect(unpartitionedSessionCookies(refused)).toEqual([]);

    // A sign-in from the frame is refused: its cookies would land in a jar the frame cannot read.
    const signInFromFrame = await auth.handler(
      new Request(`${WEBAPP}/api/auth/sign-in/email`, {
        method: 'POST',
        headers: {
          cookie: jar.header(),
          origin: WEBAPP,
          'content-type': 'application/json',
          ...inFrame,
        },
        body: JSON.stringify({ email: ownerEmail, password: PASSWORD }),
      })
    );
    expect(signInFromFrame.status).toBe(403);
    expect(unpartitionedSessionCookies(signInFromFrame)).toEqual([]);
    expect(
      signInFromFrame.headers.getSetCookie().filter(e => SESSION_NAME.test(nameOf(e)))
    ).toEqual([]);
    expect(await db.session.count({ where: { token: jar.frameToken()! } })).toBe(1);

    // Sign-out ends the frame session and expires the frame cookie, Partitioned.
    const token = jar.frameToken()!;
    const signedOut = jar.take(
      await auth.handler(
        new Request(`${WEBAPP}/api/auth/sign-out`, {
          method: 'POST',
          headers: {
            cookie: jar.header(),
            origin: WEBAPP,
            'content-type': 'application/json',
            ...inFrame,
          },
          body: '{}',
        })
      )
    );
    expect(signedOut.status).toBe(200);
    expect(unpartitionedSessionCookies(signedOut)).toEqual([]);
    expectFrameExpiry(signedOut.headers.getSetCookie());
    expect(await db.session.count({ where: { token } })).toBe(0);
    expect(jar.sessionNames()).toEqual([]);

    // A read with a frame cookie whose row is gone reads as signed out, and
    // the root middleware expires that cookie only.
    const dead = new Jar();
    await launch(dead, framed);
    await db.session.deleteMany({ where: { token: dead.frameToken()! } });
    const gone = await throughRoot(
      new Request(`${WEBAPP}/api/auth/get-session?disableCookieCache=true`, {
        headers: { cookie: dead.header(), ...inFrame },
      }),
      request => auth.handler(request)
    );
    expect(await gone.json()).toBeNull();
    expect(unpartitionedSessionCookies(gone)).toEqual([]);
    expectFrameExpiry(gone.headers.getSetCookie());
    expect(gone.headers.getSetCookie().filter(entry => nameOf(entry) !== FRAME_COOKIE)).toEqual([]);
  });

  // MUTATION: read the frame cookie without the live launch row check
  // (`liveFrameSession`) → the planted full session is read; this fails.
  it('a frame cookie naming a full session, a link session or a session of no course link reads as signed out, and is expired', async () => {
    const inFrame = {
      'sec-fetch-dest': 'empty',
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': 'cors',
    };
    const owner = new Jar();
    await signIn(owner, ownerEmail);
    const ownerValue = owner.get(TOKEN_COOKIE)!;
    const ownerToken = decodeURIComponent(ownerValue).split('.')[0]!;
    const plant = (value: string) => `${FRAME_COOKIE}=${value}`;
    const read = (cookie: string) =>
      throughRoot(
        new Request(`${WEBAPP}/api/auth/get-session?disableCookieCache=true`, {
          headers: { cookie, ...inFrame },
        }),
        request => auth.handler(request)
      );

    // The owner's full session planted as the frame cookie gives nothing.
    const planted = await read(plant(ownerValue));
    expect(await planted.json()).toBeNull();
    expectFrameExpiry(planted.headers.getSetCookie());
    expect(
      await getAuthSession(
        new Request(`${WEBAPP}/student/${slug}`, {
          headers: { cookie: plant(ownerValue), ...inFrame },
        }),
        { allowConfined: true }
      )
    ).toBeNull();

    // A link session, and a confined session of no course link, the same.
    for (const marks of [
      { lti_classroom_id: ids.classroom, lti_course_link_id: ids.link, lti_link_nonce: 'nonce-x' },
      { lti_classroom_id: ids.classroom },
    ]) {
      const other = new Jar();
      await signIn(other, ownerEmail);
      const otherValue = other.get(TOKEN_COOKIE)!;
      await db.session.update({
        where: { token: decodeURIComponent(otherValue).split('.')[0]! },
        data: marks,
      });
      const answer = await read(plant(otherValue));
      expect(await answer.json()).toBeNull();
      expectFrameExpiry(answer.headers.getSetCookie());
      expect(
        await frameSessionIdOf(
          new Request(`${WEBAPP}/student/${slug}`, {
            headers: { cookie: plant(otherValue), ...inFrame },
          })
        )
      ).toBeNull();
    }

    // A framed launch with the planted cookie replaces nothing of the owner's.
    const jar = new Jar();
    jar.set(FRAME_COOKIE, ownerValue);
    await launch(jar, { 'sec-fetch-dest': 'iframe' });
    expect(await db.session.count({ where: { token: ownerToken } })).toBe(1);
    expect(jar.frameToken()).not.toBe(ownerToken);
    // The frame's own live launch session is read, and nothing is expired.
    const live = await read(`${FRAME_COOKIE}=${jar.get(FRAME_COOKIE)}`);
    expect((await live.json())?.user?.name).toBe('Frame Learner');
    expect(live.headers.getSetCookie()).toEqual([]);
  });

  // MUTATION: let the development fallback read the first-party cookie
  // beside a frame cookie → the owner is read inside the frame; this fails.
  it('in development, a frame cookie that reads as signed out never falls back to the first-party session beside it', async () => {
    const owner = new Jar();
    await signIn(owner, ownerEmail);
    const cookie = `${TOKEN_COOKIE}=${owner.get(TOKEN_COOKIE)}; ${FRAME_COOKIE}=${encodeURIComponent('gone.c2ln')}`;
    const before = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    try {
      const inFrame = await getAuthSession(
        new Request(`${WEBAPP}/student/${slug}`, {
          headers: { cookie, 'sec-fetch-dest': 'iframe' },
        }),
        { allowConfined: true }
      );
      expect(inFrame).toBeNull();
      // Top level the frame cookie is not read, and the sign-in is.
      const top = await getAuthSession(
        new Request(`${WEBAPP}/student/${slug}`, {
          headers: { cookie, 'sec-fetch-dest': 'document' },
        }),
        { allowConfined: true }
      );
      expect(top?.userId).toBe(ids.owner);
    } finally {
      process.env.NODE_ENV = before;
    }
  });

  it("a sign-out from the frame beside a first-party launch session ends the frame's session only", async () => {
    const tab = new Jar();
    await launch(tab);
    const tabToken = decodeURIComponent(tab.get(TOKEN_COOKIE)!).split('.')[0]!;
    const jar = new Jar();
    await launch(jar, { 'sec-fetch-dest': 'iframe' });
    const frameToken = jar.frameToken()!;
    // A browser that allows third-party cookies sends the tab's SameSite=None cookies into the frame.
    jar.set(TOKEN_COOKIE, tab.get(TOKEN_COOKIE)!);
    const signedOut = await auth.handler(
      new Request(`${WEBAPP}/api/auth/sign-out`, {
        method: 'POST',
        headers: {
          cookie: jar.header(),
          origin: WEBAPP,
          'content-type': 'application/json',
          'sec-fetch-dest': 'empty',
          'sec-fetch-site': 'same-origin',
          'sec-fetch-mode': 'cors',
        },
        body: '{}',
      })
    );
    expect(signedOut.status).toBe(200);
    expect(unpartitionedSessionCookies(signedOut)).toEqual([]);
    expect(
      signedOut.headers.getSetCookie().filter(entry => FIRST_PARTY_NAME.test(nameOf(entry)))
    ).toEqual([]);
    expect(await db.session.count({ where: { token: frameToken } })).toBe(0);
    expect(await db.session.count({ where: { token: tabToken } })).toBe(1);
  });

  async function signIn(jar: Jar, email: string) {
    return jar.take(
      await auth.handler(
        new Request(`${WEBAPP}/api/auth/sign-in/email`, {
          method: 'POST',
          headers: { cookie: jar.header(), 'content-type': 'application/json', origin: WEBAPP },
          body: JSON.stringify({ email, password: PASSWORD }),
        })
      )
    );
  }

  it('a learner launch sets the token and dont_remember cookies SameSite=None; Secure, with the Domain', async () => {
    const done = await launch(new Jar());
    expect(done.status).toBe(302);
    for (const stem of ['session_token', 'dont_remember']) {
      const [entry] = written(done, stem);
      expect(entry, stem).toBeDefined();
      expect(entry).toMatch(/;\s*SameSite=None/i);
      expect(entry).toMatch(/;\s*Secure/i);
      expect(entry).toMatch(new RegExp(`;\\s*Domain=${DOMAIN.replace(/\./g, '\\.')}`, 'i'));
      expect(entry).not.toMatch(/max-age/i);
    }
  });

  it('a launch session counts on a cross-site frame navigation, and on nothing else another site starts', async () => {
    const jar = new Jar();
    await launch(jar);
    const read = (method: string, headers: Record<string, string>) =>
      getAuthSession(
        new Request(`${WEBAPP}/student/${slug}`, {
          method,
          headers: { cookie: jar.header(), ...headers },
        }),
        { allowConfined: true }
      );
    const framed = await read('GET', {
      'sec-fetch-site': 'cross-site',
      'sec-fetch-mode': 'navigate',
      'sec-fetch-dest': 'iframe',
    });
    expect(framed?.confined?.classroomId).toBe(ids.classroom);
    expect(
      await read('POST', { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' })
    ).toBeNull();
    expect(
      await read('GET', { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' })
    ).toBeNull();
    // The session stands: a refused cross-site request ends nothing.
    const again = await read('POST', { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' });
    expect(again?.confined?.classroomId).toBe(ids.classroom);
  });

  it("names the frame origins of its own course link's platform, and only those", async () => {
    const jar = new Jar();
    await launch(jar);
    const read = () =>
      getAuthSession(
        new Request(`${WEBAPP}/student/${slug}`, { headers: { cookie: jar.header() } }),
        { allowConfined: true }
      );
    expect((await read())?.confined?.frameOrigins).toEqual([]);
    expect((await read())?.confined?.linksStayInFrame).toBe(false);
    expect((await read())?.confined?.frameResizeOrigins).toEqual([]);
    await db.ltiPlatform.update({ where: { id: ids.platform }, data: { kind: 'coursera' } });
    try {
      expect((await read())?.confined?.frameOrigins).toEqual([
        'https://www.coursera.org',
        'https://d10o6em2qtnr4q.cloudfront.net',
      ]);
      // Coursera's session is not partitioned: its new tabs keep it.
      expect((await read())?.confined?.linksStayInFrame).toBe(false);
      // Coursera documents no frame height message.
      expect((await read())?.confined?.frameResizeOrigins).toEqual([]);
    } finally {
      await db.ltiPlatform.update({ where: { id: ids.platform }, data: { kind: 'other' } });
    }
    // Canvas: its own install's pinned origin, never another install's.
    const before = await db.ltiInstall.findUniqueOrThrow({
      where: { id: ids.install },
      select: { api_origin: true, tenant: true },
    });
    await db.ltiPlatform.update({ where: { id: ids.platform }, data: { kind: 'canvas' } });
    await db.ltiInstall.update({
      where: { id: ids.install },
      data: { api_origin: 'https://school-a.instructure.com', tenant: 'school-a.instructure.com' },
    });
    try {
      expect((await read())?.confined?.frameOrigins).toEqual(['https://school-a.instructure.com']);
      // Canvas partitions a framed launch's session: its links stay in the frame.
      expect((await read())?.confined?.linksStayInFrame).toBe(true);
      // Canvas's frame messages (its window size, the frame's height) go to its own origin.
      expect((await read())?.confined?.frameResizeOrigins).toEqual([
        'https://school-a.instructure.com',
      ]);
    } finally {
      await db.ltiPlatform.update({ where: { id: ids.platform }, data: { kind: 'other' } });
      await db.ltiInstall.update({ where: { id: ids.install }, data: before });
    }
  });

  it('a full session keeps SameSite=Lax on sign-in, refresh and View as', async () => {
    const owner = new Jar();
    const signedIn = await signIn(owner, ownerEmail);
    expect(signedIn.status).toBe(200);
    const [token] = written(signedIn, 'session_token');
    expect(token).toMatch(/;\s*SameSite=Lax/i);
    expect(signedIn.headers.getSetCookie().join('\n')).not.toMatch(/SameSite=None/i);

    // A refresh: the row is due for an update, so /get-session writes the token again.
    await db.session.updateMany({
      where: { user_id: ids.owner, lti_classroom_id: null },
      data: { expires_at: new Date(Date.now() + 60 * 60 * 1000) },
    });
    const refreshed = owner.take(
      await auth.handler(
        new Request(`${WEBAPP}/api/auth/get-session?disableCookieCache=true`, {
          headers: { cookie: owner.header() },
        })
      )
    );
    const [again] = written(refreshed, 'session_token');
    expect(again, 'the refresh writes the token cookie').toBeDefined();
    expect(again).toMatch(/;\s*SameSite=Lax/i);
    expect(refreshed.headers.getSetCookie().join('\n')).not.toMatch(/SameSite=None/i);

    // View as: a platform admin views as the owner.
    const admin = new Jar();
    await signIn(admin, `frame-admin-${SUFFIX}@example.test`);
    const viewing = admin.take(
      await auth.handler(
        new Request(`${WEBAPP}/api/auth/admin/impersonate-user`, {
          method: 'POST',
          headers: { cookie: admin.header(), 'content-type': 'application/json', origin: WEBAPP },
          body: JSON.stringify({ userId: ids.owner }),
        })
      )
    );
    expect(viewing.status).toBe(200);
    const [viewToken] = written(viewing, 'session_token');
    expect(viewToken).toMatch(/;\s*SameSite=Lax/i);
    expect(viewing.headers.getSetCookie().join('\n')).not.toMatch(/SameSite=None/i);
    expect(TOKEN_COOKIE).toBe(viewToken!.split('=')[0]);
  });
  describe("a Coursera plugin frame's copy of a launch session (/lti/embed)", () => {
    /** The plugin item's frame navigation, as Coursera's page frames it. */
    const PLUGIN = {
      'sec-fetch-dest': 'iframe',
      'sec-fetch-site': 'cross-site',
      'sec-fetch-mode': 'navigate',
    };
    const tokenOf = (raw: string) => {
      const value = decodeURIComponent(raw);
      return value.slice(0, value.lastIndexOf('.'));
    };
    /** The App Item tab: a top-level launch, and its first-party session row. */
    async function appItemTab() {
      const tab = new Jar();
      await launch(tab);
      const source = await db.session.findUniqueOrThrow({
        where: { token: tokenOf(tab.get(TOKEN_COOKIE)!) },
      });
      return { tab, source };
    }
    /** The plugin frame after storage access: the tab's first-party cookies. */
    const pluginFrame = (tab: Jar) => {
      const frame = new Jar();
      for (const name of tab.sessionNames()) frame.set(name, tab.get(name)!);
      return frame;
    };
    /** One `/lti/embed` load: `embedSession`, its cookie taken into the jar. */
    async function embed(
      jar: Jar,
      headers: Record<string, string> = PLUGIN,
      { link = ids.link, method = 'GET' }: { link?: string; method?: string } = {}
    ) {
      const answer = await embedSession(
        new Request(`${WEBAPP}/lti/embed?link=${link}`, {
          method,
          headers: { cookie: jar.header(), ...headers },
        }),
        link
      );
      const headersOut = new Headers();
      for (const cookie of answer.setCookies) headersOut.append('set-cookie', cookie);
      jar.take(new Response(null, { headers: headersOut }));
      return answer;
    }
    const copiesOf = (sourceId: string) =>
      db.session.findMany({ where: { lti_source_session_id: sourceId } });

    // MUTATION: drop the copy in embedSession, set it under the token's own
    // name, or without Partitioned → this fails.
    it('a framed load through the first-party launch session sets its copy, Partitioned, as one row of its own', async () => {
      const { tab, source } = await appItemTab();
      const frame = pluginFrame(tab);
      const answer = await embed(frame);
      expect(answer.confined?.courseLinkId).toBe(ids.link);
      expect(nameOf(answer.setCookies[0]!)).toBe(FRAME_COOKIE);
      expect(answer.setCookies[0]).toMatch(/; Secure/);
      expect(answer.setCookies[0]).toMatch(/; SameSite=None/);
      expect(answer.setCookies[0]).toMatch(/; Partitioned/);
      expect(answer.setCookies[0]).toMatch(new RegExp(`; Domain=${DOMAIN.replace(/\./g, '\\.')}`));
      expect(answer.setCookies[0]).not.toMatch(/Max-Age/);
      const copies = await copiesOf(source.id);
      expect(copies).toHaveLength(1);
      const [copy] = copies;
      expect(copy!.token).toBe(frame.frameToken());
      expect(copy!.token).not.toBe(source.token);
      expect(copy).toMatchObject({
        user_id: source.user_id,
        lti_classroom_id: source.lti_classroom_id,
        lti_course_link_id: source.lti_course_link_id,
        lti_user_key: source.lti_user_key,
        lti_acting_id: source.lti_acting_id,
        expires_at: source.expires_at,
      });

      // A nested pages frame sends the frame cookie alone, and reads the copy.
      const nested = await getAuthSession(
        new Request(`https://pages.classmoji.example/${slug}/pages/intro`, {
          headers: { cookie: `${FRAME_COOKIE}=${frame.get(FRAME_COOKIE)}`, ...PLUGIN },
        }),
        { allowConfined: true }
      );
      expect(nested?.confined?.sessionId).toBe(copy!.id);
      expect(nested?.confined?.classroomId).toBe(ids.classroom);
      // The copy names its source's launch, as the source does: what binds to
      // the launch (the report page's token) holds in the frame and the tab alike.
      expect(nested?.confined?.launchId).toBe(source.id);
      expect(answer.confined?.launchId).toBe(source.id);
      const inTab = await getAuthSession(
        new Request(`${WEBAPP}/`, { headers: { cookie: tab.header() } }),
        { allowConfined: true }
      );
      expect(inTab?.confined).toMatchObject({ sessionId: source.id, launchId: source.id });
    });

    // MUTATION: drop the unique reuse in frameCopyOf → a second row; this fails.
    it('a reload reuses the copy; a frame that lost its cookie, or two loads at once, get the same copy back', async () => {
      const { tab, source } = await appItemTab();
      const frame = pluginFrame(tab);
      await embed(frame);
      const token = frame.frameToken();
      const reload = await embed(frame);
      expect(reload.setCookies).toEqual([]);
      expect(reload.confined?.courseLinkId).toBe(ids.link);
      const lost = await embed(pluginFrame(tab));
      expect(lost.setCookies).toHaveLength(1);
      expect(lost.setCookies[0]).toContain(`${FRAME_COOKIE}=`);
      const [a, b] = await Promise.all([embed(pluginFrame(tab)), embed(pluginFrame(tab))]);
      const copies = await copiesOf(source.id);
      expect(copies).toHaveLength(1);
      expect(copies[0]!.token).toBe(token);
      for (const answer of [lost, a, b]) expect(answer.setCookies).toEqual(lost.setCookies);
    });

    // MUTATION: drop the framed or GET guard → a copy; drop the re-read
    // without the frame cookie → the stale frame gets no copy; this fails.
    it('makes no copy top level or for a HEAD; a frame cookie that reads nothing gives way to a copy', async () => {
      const { tab, source } = await appItemTab();
      const top = await embed(pluginFrame(tab), {
        'sec-fetch-dest': 'document',
        'sec-fetch-site': 'cross-site',
        'sec-fetch-mode': 'navigate',
      });
      expect(top.confined?.courseLinkId).toBe(ids.link);
      expect(top.setCookies).toEqual([]);
      expect((await embed(pluginFrame(tab), PLUGIN, { method: 'HEAD' })).setCookies).toEqual([]);
      expect(await copiesOf(source.id)).toEqual([]);

      // A frame cookie that reads nothing: the request is read again without
      // it, as one that sent none, and the copy replaces it.
      const stale = pluginFrame(tab);
      stale.set(FRAME_COOKIE, encodeURIComponent('gone.c2ln'));
      const answer = await embed(stale);
      expect(answer.confined?.sessionId).toBe(source.id);
      expect(nameOf(answer.setCookies[0]!)).toBe(FRAME_COOKIE);
      expect(answer.setCookies[0]).not.toMatch(/Max-Age/);
      const [copy] = await copiesOf(source.id);
      expect(stale.frameToken()).toBe(copy!.token);

      // With nothing to copy, the dead cookie is expired, Partitioned.
      const alone = new Jar();
      alone.set(FRAME_COOKIE, encodeURIComponent('gone.c2ln'));
      const none = await embed(alone);
      expect(none.confined).toBeNull();
      expectFrameExpiry(none.setCookies);
    });

    // MUTATION: drop the refresh (end the session and make a new one) → the
    // copy is gone; or move the source's expiry alone → the copy's stays; or
    // keep the old token → it still reads; this fails.
    it("a relaunch by the same learner refreshes the session: the same row under a new token, and the plugin's copy reads after it", async () => {
      const { tab, source } = await appItemTab();
      const frame = pluginFrame(tab);
      await embed(frame);
      const [copy] = await copiesOf(source.id);
      // An hour later (the expiry moved back by an hour stands for it).
      const earlier = new Date(source.expires_at.getTime() - 60 * 60 * 1000);
      await db.session.updateMany({
        where: { OR: [{ id: source.id }, { id: copy!.id }] },
        data: { expires_at: earlier },
      });
      const oldCookie = tab.header();
      await launch(tab);
      const token = tokenOf(tab.get(TOKEN_COOKIE)!);
      expect(token).not.toBe(source.token);
      const refreshed = await db.session.findUniqueOrThrow({ where: { id: source.id } });
      expect(refreshed.token).toBe(token);
      expect(refreshed.expires_at.getTime()).toBeGreaterThan(earlier.getTime());
      // The old token reads no one; the new one reads the learner.
      const reads = async (cookie: string) => {
        const read = await auth.handler(
          new Request(`${WEBAPP}/api/auth/get-session?disableCookieCache=true`, {
            headers: { cookie },
          })
        );
        return ((await read.json()) as { user?: { id: string } } | null)?.user?.id ?? null;
      };
      expect(await reads(oldCookie)).toBeNull();
      expect(await reads(tab.header())).toBe(source.user_id);
      const [kept] = await copiesOf(source.id);
      expect(kept!.id).toBe(copy!.id);
      expect(kept!.expires_at.getTime()).toBe(refreshed.expires_at.getTime());
      // The plugin's next load reads its copy as it is: no card, nothing set.
      const answer = await embed(frame);
      expect(answer.confined?.sessionId).toBe(copy!.id);
      expect(answer.setCookies).toEqual([]);
    });

    // MUTATION: drop the re-read without the frame cookie → the relaunched
    // plugin shows the card; or refresh a session past its expiry → the old
    // row stands; this fails.
    it('a relaunch after the session expired makes a new one, and the plugin loads with no card, on a new copy', async () => {
      const { tab, source } = await appItemTab();
      const frame = pluginFrame(tab);
      await embed(frame);
      const [old] = await copiesOf(source.id);
      await db.session.update({
        where: { id: source.id },
        data: { expires_at: new Date(Date.now() - 1000) },
      });
      await launch(tab);
      const relaunched = await db.session.findUniqueOrThrow({
        where: { token: tokenOf(tab.get(TOKEN_COOKIE)!) },
      });
      expect(relaunched.id).not.toBe(source.id);
      // The expired session is not revived: gone, or still past its expiry.
      const stale = await db.session.findUnique({ where: { id: source.id } });
      expect(stale?.expires_at.getTime() ?? 0).toBeLessThan(Date.now());
      // The frame keeps its dead frame cookie; storage access sends it the tab's new cookies.
      for (const name of tab.sessionNames()) frame.set(name, tab.get(name)!);
      const answer = await embed(frame);
      expect(answer.confined?.sessionId).toBe(relaunched.id);
      const [copy] = await copiesOf(relaunched.id);
      expect(copy!.token).not.toBe(old!.token);
      expect(frame.frameToken()).toBe(copy!.token);
      expect((await embed(frame)).setCookies).toEqual([]);
    });

    // MUTATION: refresh whatever the session's user or course link → the old
    // session stands; this fails.
    it('a relaunch by another learner, or of another course link, replaces the session and ends its copy', async () => {
      const { tab, source } = await appItemTab();
      await embed(pluginFrame(tab));
      await launch(tab, {}, [], COURSE, LEARNER_B);
      expect(await db.session.count({ where: { id: source.id } })).toBe(0);
      expect(await copiesOf(source.id)).toEqual([]);
      const theirs = await db.session.findUniqueOrThrow({
        where: { token: tokenOf(tab.get(TOKEN_COOKIE)!) },
      });
      expect(theirs.user_id).not.toBe(source.user_id);

      const other = await otherCourseLink();
      const second = await appItemTab();
      await embed(pluginFrame(second.tab));
      await launch(second.tab, {}, [], other.course);
      expect(await db.session.count({ where: { id: second.source.id } })).toBe(0);
      expect(await copiesOf(second.source.id)).toEqual([]);
      const otherSession = await db.session.findUniqueOrThrow({
        where: { token: tokenOf(second.tab.get(TOKEN_COOKIE)!) },
      });
      expect(otherSession.lti_course_link_id).toBe(other.link);
    });

    // MUTATION: accept the P2003 race as an error (rethrow) → this fails.
    it('a source that ends while its copy is made gives no copy', async () => {
      const { source } = await appItemTab();
      const racing = Object.create(db) as typeof db;
      Object.defineProperty(racing, 'session', {
        value: new Proxy(db.session, {
          get(target, key) {
            if (key === 'create') {
              return async (args: Parameters<typeof db.session.create>[0]) => {
                await db.session.delete({ where: { id: source.id } });
                return db.session.create(args);
              };
            }
            const value = Reflect.get(target, key);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        }),
      });
      expect(await frameCopyOf(source.id, racing)).toBeNull();
      expect(await db.session.count({ where: { lti_source_session_id: source.id } })).toBe(0);
    });

    /** A second course link of the install, in a class of its own: its course key. */
    let otherLink: { course: string; link: string } | null = null;
    async function otherCourseLink() {
      if (otherLink) return otherLink;
      const classroom = await db.classroom.create({
        data: {
          slug: `${slug}-other`,
          name: 'Other frame class',
          git_org_id: ids.org,
          content_namespace: 'x-other',
          content_repo: 'x-other',
          lti_learner_accounts: 'lms_only',
        },
      });
      ids.otherClassroom = classroom.id;
      await db.classroomMembership.create({
        data: {
          classroom_id: classroom.id,
          user_id: ids.owner,
          role: 'OWNER',
          has_accepted_invite: true,
        },
      });
      const link = await db.ltiCourseLink.create({
        data: {
          install_id: ids.install,
          platform_id: ids.platform,
          course_key: `${COURSE}-other`,
          classroom_id: classroom.id,
          bound_by: ids.owner,
          approved_at: new Date(),
          learner_accounts: 'lms_only',
        },
      });
      otherLink = { course: `${COURSE}-other`, link: link.id };
      return otherLink;
    }

    // MUTATION: return the frame read whatever its course link, or read the
    // frame cookie only on a frame navigation → these fail.
    it("another link's live copy gives way to this link's copy; a fetch reads the frame cookie and makes no copy", async () => {
      const other = await otherCourseLink();
      const otherTab = new Jar();
      await launch(otherTab, {}, [], other.course);
      const otherFrame = pluginFrame(otherTab);
      await embed(otherFrame, PLUGIN, { link: other.link });
      const otherCopy = otherFrame.frameToken()!;
      expect(otherCopy).toBeTruthy();

      // That frame, with this link's first-party session beside its cookie.
      const { tab, source } = await appItemTab();
      const frame = pluginFrame(tab);
      frame.set(FRAME_COOKIE, otherFrame.get(FRAME_COOKIE)!);
      const answer = await embed(frame);
      expect(answer.confined?.sessionId).toBe(source.id);
      const [copy] = await copiesOf(source.id);
      expect(frame.frameToken()).toBe(copy!.token);
      // The other link's copy stands.
      expect(await db.session.count({ where: { token: otherCopy } })).toBe(1);

      // A fetch from inside the frame reads the frame cookie: this link's
      // copy, nothing set; another link's copy is none, and makes no copy.
      const FETCH = { 'sec-fetch-dest': 'empty', 'sec-fetch-site': 'same-origin' };
      const fetched = await embed(frame, FETCH);
      expect(fetched.confined?.sessionId).toBe(copy!.id);
      expect(fetched.setCookies).toEqual([]);
      const crossed = pluginFrame(tab);
      crossed.set(FRAME_COOKIE, otherFrame.get(FRAME_COOKIE)!);
      const otherFetch = await embed(crossed, FETCH);
      expect(otherFetch.confined?.sessionId).toBe(source.id);
      expectFrameExpiry(otherFetch.setCookies);
      expect(await copiesOf(source.id)).toHaveLength(1);
    });

    // MUTATION: drop the catch around frameCopyOf in embedSession → the load fails; this fails.
    it('a copy that cannot be made is reported, and the load reads the session with no cookie set', async () => {
      const { tab, source } = await appItemTab();
      reported.length = 0;
      copyFails.on = true;
      try {
        const answer = await embed(pluginFrame(tab));
        expect(answer.confined?.sessionId).toBe(source.id);
        expect(answer.setCookies).toEqual([]);
        const stale = pluginFrame(tab);
        stale.set(FRAME_COOKIE, encodeURIComponent('gone.c2ln'));
        expectFrameExpiry((await embed(stale)).setCookies);
      } finally {
        copyFails.on = false;
      }
      expect(reported.map(entry => entry.surface)).toEqual(['lti.frame_copy', 'lti.frame_copy']);
    });

    /** The user `/get-session` reads for `cookie`, as a request of `dest`. */
    const userOf = async (cookie: string, dest: string | null) => {
      const read = await auth.handler(
        new Request(`${WEBAPP}/api/auth/get-session?disableCookieCache=true`, {
          headers: { cookie, ...(dest ? { 'sec-fetch-dest': dest } : {}) },
        })
      );
      return ((await read.json()) as { user?: { id: string } } | null)?.user?.id ?? null;
    };

    // MUTATION: match the frame cookie without its `__Secure-` prefix → the
    // plain one is read, and the sign-in beside it refused; this fails.
    it('a frame cookie without its __Secure- prefix is never read', async () => {
      const { tab, source } = await appItemTab();
      const frame = pluginFrame(tab);
      await embed(frame);
      const copyValue = frame.get(FRAME_COOKIE)!;
      const owner = new Jar();
      await signIn(owner, ownerEmail);
      const ownerToken = `${TOKEN_COOKIE}=${owner.get(TOKEN_COOKIE)}`;
      const plain = `classmoji.lti_frame_token=${copyValue}`;
      expect(await userOf(`${FRAME_COOKIE}=${copyValue}; ${ownerToken}`, 'empty')).toBe(
        source.user_id
      );
      expect(await userOf(`${plain}; ${ownerToken}`, 'empty')).toBe(ids.owner);
      expect(await userOf(plain, 'iframe')).toBeNull();
      const planted = new Jar();
      planted.set('classmoji.lti_frame_token', copyValue);
      expect((await signIn(planted, ownerEmail)).status).toBe(200);
    });

    // MUTATION: read the frame cookie on a top-level request → the learner is
    // read beside the owner's own sign-in; drop the expiry → no Set-Cookie;
    // this fails.
    it('a top-level request reads its first-party cookies, never the frame cookie, and expires it', async () => {
      const { tab, source } = await appItemTab();
      const frame = pluginFrame(tab);
      await embed(frame);
      const owner = new Jar();
      await signIn(owner, ownerEmail);
      const cookie = `${FRAME_COOKIE}=${frame.get(FRAME_COOKIE)}; ${TOKEN_COOKIE}=${owner.get(TOKEN_COOKIE)}`;
      expect(await userOf(cookie, 'document')).toBe(ids.owner);
      expect(await userOf(cookie, 'iframe')).toBe(source.user_id);
      // A request that names no destination reads it (collab's socket read sends the cookie alone).
      expect(await userOf(`${FRAME_COOKIE}=${frame.get(FRAME_COOKIE)}`, null)).toBe(source.user_id);

      const expiryOf = async (headers: Record<string, string>, response = new Response('x')) =>
        (
          await frameCookieMiddleware(
            { request: new Request(`${WEBAPP}/`, { headers }) },
            async () => response
          )
        ).headers
          .getSetCookie()
          .filter(entry => nameOf(entry) === FRAME_COOKIE);
      const expiry = await expiryOf({ cookie, 'sec-fetch-dest': 'document' });
      expectFrameExpiry(expiry);
      for (const entry of expiry) {
        for (const part of [/; Secure/, /; SameSite=None/]) expect(entry).toMatch(part);
      }
      expect(await expiryOf({ cookie, 'sec-fetch-dest': 'iframe' })).toEqual([]);
      expect(await expiryOf({ cookie })).toEqual([]);
      expect(
        await expiryOf({
          cookie: `classmoji.lti_frame_token=${frame.get(FRAME_COOKIE)}`,
          'sec-fetch-dest': 'document',
        })
      ).toEqual([]);
      // A response that sets the frame cookie itself is left as it is.
      const setting = new Response('x', {
        headers: { 'set-cookie': `${FRAME_COOKIE}=new; Path=/; Partitioned` },
      });
      expect(await expiryOf({ cookie, 'sec-fetch-dest': 'document' }, setting)).toEqual([
        `${FRAME_COOKIE}=new; Path=/; Partitioned`,
      ]);
      const redirect = await frameCookieMiddleware(
        {
          request: new Request(`${WEBAPP}/`, { headers: { cookie, 'sec-fetch-dest': 'document' } }),
        },
        async () => Response.redirect(`${WEBAPP}/x`, 302)
      );
      expect(redirect.status).toBe(302);
      expectFrameExpiry(redirect.headers.getSetCookie());

      // A launch opened in a new tab beside the leaked frame cookie is the
      // tab's own: its session goes to the first-party cookies, and the
      // frame's session is neither read nor ended.
      const leaked = new Jar();
      leaked.set(FRAME_COOKIE, frame.get(FRAME_COOKIE)!);
      const copy = frame.frameToken()!;
      await launch(leaked, { 'sec-fetch-dest': 'document' });
      expect(leaked.get(TOKEN_COOKIE)).toBeDefined();
      expect(leaked.frameToken()).toBe(copy);
      expect(await db.session.count({ where: { token: copy } })).toBe(1);
    });

    // MUTATION: let a full session or another link's session through → a copy; this fails.
    it('a full session, another course link and a copy get the card and no copy', async () => {
      const owner = new Jar();
      await signIn(owner, ownerEmail);
      const full = await embed(pluginFrame(owner));
      expect(full).toEqual({ confined: null, setCookies: [] });
      expect(
        await db.session.count({
          where: { user_id: ids.owner, lti_source_session_id: { not: null } },
        })
      ).toBe(0);

      const { tab, source } = await appItemTab();
      const other = await embed(pluginFrame(tab), PLUGIN, { link: randomUUID() });
      expect(other).toEqual({ confined: null, setCookies: [] });
      expect(await copiesOf(source.id)).toEqual([]);

      // The copy's token under the first-party name is a copy, never copied again.
      const frame = pluginFrame(tab);
      await embed(frame);
      const [copy] = await copiesOf(source.id);
      const asFirstParty = new Jar();
      asFirstParty.set(TOKEN_COOKIE, frame.get(FRAME_COOKIE)!);
      asFirstParty.set(
        '__Secure-classmoji.dont_remember',
        tab.get('__Secure-classmoji.dont_remember')!
      );
      const again = await embed(asFirstParty);
      expect(again.confined?.sessionId).toBe(copy!.id);
      expect(again.setCookies).toEqual([]);
      expect(await copiesOf(copy!.id)).toEqual([]);
    });

    // MUTATION: drop the source check in liveConfinedSession → the copy stands; this fails.
    it("the copy ends with its source: a sign-out in the App Item tab, another learner's launch there, or its expiry", async () => {
      const read = (jar: Jar) =>
        getAuthSession(
          new Request(`${WEBAPP}/student/${slug}`, {
            headers: { cookie: jar.header(), ...PLUGIN },
          }),
          { allowConfined: true }
        );

      // Sign-out in the tab: the copy's row goes with the source's.
      const first = await appItemTab();
      const frame = pluginFrame(first.tab);
      await embed(frame);
      const signedOut = await auth.handler(
        new Request(`${WEBAPP}/api/auth/sign-out`, {
          method: 'POST',
          headers: {
            cookie: first.tab.header(),
            origin: WEBAPP,
            'content-type': 'application/json',
          },
          body: '{}',
        })
      );
      expect(signedOut.status).toBe(200);
      expect(await db.session.count({ where: { id: first.source.id } })).toBe(0);
      expect(await copiesOf(first.source.id)).toEqual([]);
      expect(await read(frame)).toBeNull();
      // The frame's next load expires the dead frame cookie; after a relaunch
      // in the tab, the load after that copies the new session.
      const stale = await embed(frame);
      expectFrameExpiry(stale.setCookies);
      expect(frame.frameToken()).toBeNull();

      // Another learner's launch in the tab ends the old session, and its copy with it.
      const second = await appItemTab();
      const frame2 = pluginFrame(second.tab);
      await embed(frame2);
      expect(await copiesOf(second.source.id)).toHaveLength(1);
      await launch(second.tab, {}, [], COURSE, LEARNER_B);
      expect(await copiesOf(second.source.id)).toEqual([]);
      expect(await read(frame2)).toBeNull();

      // Expired: a source past its expiry ends the copy, whatever the copy's own.
      const third = await appItemTab();
      const frame3 = pluginFrame(third.tab);
      await embed(frame3);
      expect((await read(frame3))?.confined?.courseLinkId).toBe(ids.link);
      await db.session.update({
        where: { id: third.source.id },
        data: { expires_at: new Date(Date.now() - 1000) },
      });
      await db.session.updateMany({
        where: { lti_source_session_id: third.source.id },
        data: { expires_at: new Date(Date.now() + 60 * 60 * 1000) },
      });
      expect(await read(frame3)).toBeNull();
    });

    // MUTATION: cascade the other way, or end the source with the copy → the source goes; this fails.
    it('ending the copy keeps the source', async () => {
      const { tab, source } = await appItemTab();
      const frame = pluginFrame(tab);
      await embed(frame);
      const [copy] = await copiesOf(source.id);
      const signedOut = frame.take(
        await auth.handler(
          new Request(`${WEBAPP}/api/auth/sign-out`, {
            method: 'POST',
            headers: {
              cookie: frame.header(),
              origin: WEBAPP,
              'content-type': 'application/json',
              'sec-fetch-dest': 'empty',
              'sec-fetch-site': 'same-origin',
              'sec-fetch-mode': 'cors',
            },
            body: '{}',
          })
        )
      );
      expect(signedOut.status).toBe(200);
      expect(unpartitionedSessionCookies(signedOut)).toEqual([]);
      expect(await db.session.count({ where: { id: copy!.id } })).toBe(0);
      expect(await db.session.count({ where: { id: source.id } })).toBe(1);
      await endSessionByToken(copy!.token);
      expect(await db.session.count({ where: { id: source.id } })).toBe(1);
      const tabRead = await getAuthSession(
        new Request(`${WEBAPP}/student/${slug}`, { headers: { cookie: tab.header() } }),
        { allowConfined: true }
      );
      expect(tabRead?.confined?.sessionId).toBe(source.id);
    });
  });
});
