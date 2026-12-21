/**
 * A whole LTI 1.3 launch against a fake platform, on a real database: the
 * platform has its own RSA key, signs each id_token, and drives
 * `/lti/login` → `/lti/launch` → `/api/auth/lti/continue` through the real
 * handlers and the real exported `auth` (better-auth's router, hooks and the
 * LTI plugin). Only the platform's keys fetch is stood in for (`ltiFetchJson`
 * answers the fake platform's key set), since `ltiFetch` reaches public https
 * addresses only.
 *
 * Covers: a learner launch provisioning a launch-only account, its STUDENT
 * membership, its audit row and a confined session with the right cookies;
 * the confined session's default deny and its classroom confinement; replay,
 * a wrong audience, another browser's state, a refusal before rollout; a
 * block; a staff launch; a sign-in path ending the confined session.
 *
 * Runs only against a local database that is not the shared dev one:
 *   DATABASE_URL=postgresql://…@localhost:5432/<scratch> npx vitest run src/__tests__/ltiLaunchFlow.integration.test.ts
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT, type KeyLike } from 'jose';

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
const isSharedDevDb = /\/classmoji(\?|$)/.test(DATABASE_URL);
const RUN = Boolean(DATABASE_URL) && isLocal && !isSharedDevDb;

const WEBAPP = 'http://localhost:3000';
process.env.WEBAPP_URL = WEBAPP;
process.env.BETTER_AUTH_SECRET ??= 'lti-launch-flow-test-secret-at-least-32-chars';

const platformKeys = vi.hoisted(() => ({ jwks: null as unknown }));
vi.mock('@classmoji/services/lti-fetch', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/services/lti-fetch')>()),
  ltiFetchJson: vi.fn(async () => platformKeys.jwks),
}));

const ISS = `https://fake-lms-${Date.now()}.example`;
const CLIENT_ID = 'fake-client';
const DEPLOYMENT_ID = 'fake-deployment';
const COURSE = `fake-course-${Date.now()}`;
const KID = 'fake-key-1';
const LEARNER = 'roles-learner';
const ROLE = (r: string) => `http://purl.imsglobal.org/vocab/lis/v2/membership#${r}`;

/** Cookies as a browser keeps them: Set-Cookie applied in order. */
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
  names() {
    return [...this.cookies.keys()];
  }
}

describe.skipIf(!RUN)('LTI launch against a fake platform (real database)', async () => {
  const { default: getPrisma } = await import('@classmoji/database');
  const { auth, getAuthSession } = await import('../server.ts');
  const { handleLtiLogin, handleLtiLaunch } = await import('../lti/handlers.ts');
  const { ltiUserKey } = await import('@classmoji/services/lti');
  const db = getPrisma();

  let privateKey: KeyLike;
  let otherKey: KeyLike;
  const ids = {
    owner: '',
    org: '',
    classroom: '',
    other: '',
    platform: '',
    install: '',
    link: '',
    slug: `lti-flow-${Date.now()}`,
  };
  let learnerKey = '';

  beforeAll(async () => {
    const pair = await generateKeyPair('RS256');
    privateKey = pair.privateKey;
    otherKey = (await generateKeyPair('RS256')).privateKey;
    const jwk = await exportJWK(pair.publicKey);
    platformKeys.jwks = { keys: [{ ...jwk, kid: KID, alg: 'RS256', use: 'sig' }] };

    const owner = await db.user.create({
      data: { name: 'Flow owner', email: `flow-${Date.now()}@example.test` },
    });
    ids.owner = owner.id;
    const org = await db.gitOrganization.create({
      data: { provider: 'GITHUB', provider_id: `flow-${Date.now()}`, login: `flow-${Date.now()}` },
    });
    ids.org = org.id;
    const classroom = await db.classroom.create({
      data: {
        slug: ids.slug,
        name: 'Flow class',
        git_org_id: org.id,
        content_namespace: 'x',
        content_repo: 'x',
        lti_learner_accounts: 'lms_only',
      },
    });
    ids.classroom = classroom.id;
    const other = await db.classroom.create({
      data: {
        slug: `${ids.slug}-other`,
        name: 'Other class',
        git_org_id: org.id,
        content_namespace: 'y',
        content_repo: 'y',
      },
    });
    ids.other = other.id;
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
    learnerKey = ltiUserKey(platform, LEARNER);
    const install = await db.ltiInstall.create({
      data: {
        platform_id: platform.id,
        client_id: CLIENT_ID,
        deployment_id: DEPLOYMENT_ID,
        registered_by: owner.id,
        proven_at: new Date(),
        approved_at: new Date(),
        prerollout_user_keys: [learnerKey],
      },
    });
    ids.install = install.id;
    const link = await db.ltiCourseLink.create({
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
    ids.link = link.id;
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
    await db.classroom.deleteMany({ where: { id: { in: [ids.classroom, ids.other] } } });
    await db.gitOrganization.deleteMany({ where: { id: ids.org } });
    await db.user.deleteMany({ where: { id: { in: [ids.owner, ...learnerIds] } } });
  });

  interface LaunchOptions {
    sub?: string;
    roles?: string[];
    aud?: string;
    key?: KeyLike;
    name?: string;
    custom?: Record<string, string>;
  }

  /** Login: the platform's initiation; answers the auth redirect's state and nonce. */
  async function login(jar: Jar) {
    const url = new URL(`${WEBAPP}/lti/login`);
    url.search = new URLSearchParams({
      iss: ISS,
      login_hint: 'hint',
      client_id: CLIENT_ID,
    }).toString();
    const response = jar.take(
      await handleLtiLogin(new Request(url, { headers: { cookie: jar.header() } }))
    );
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('location')!);
    return {
      location,
      state: location.searchParams.get('state')!,
      nonce: location.searchParams.get('nonce')!,
    };
  }

  /** The fake platform's id_token for a login. */
  function idToken(nonce: string, options: LaunchOptions = {}) {
    return new SignJWT({
      nonce,
      name: options.name ?? 'Ada Learner',
      email: 'ada@lms.example',
      'https://purl.imsglobal.org/spec/lti/claim/message_type': 'LtiResourceLinkRequest',
      'https://purl.imsglobal.org/spec/lti/claim/version': '1.3.0',
      'https://purl.imsglobal.org/spec/lti/claim/deployment_id': DEPLOYMENT_ID,
      'https://purl.imsglobal.org/spec/lti/claim/target_link_uri': `${WEBAPP}/lti/launch`,
      'https://purl.imsglobal.org/spec/lti/claim/context': { id: COURSE, title: 'Fake course' },
      'https://purl.imsglobal.org/spec/lti/claim/resource_link': { id: 'rl-1' },
      'https://purl.imsglobal.org/spec/lti/claim/roles': options.roles ?? [ROLE('Learner')],
      'https://purl.imsglobal.org/spec/lti/claim/custom': options.custom ?? {},
    })
      .setProtectedHeader({ alg: 'RS256', kid: KID })
      .setIssuer(ISS)
      .setAudience(options.aud ?? CLIENT_ID)
      .setSubject(options.sub ?? LEARNER)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(options.key ?? privateKey);
  }

  async function post(jar: Jar, state: string, token: string) {
    return jar.take(
      await handleLtiLaunch(
        new Request(`${WEBAPP}/lti/launch`, {
          method: 'POST',
          headers: { cookie: jar.header(), 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ id_token: token, state }).toString(),
        })
      )
    );
  }

  async function follow(jar: Jar, path: string) {
    return jar.take(
      await auth.handler(new Request(`${WEBAPP}${path}`, { headers: { cookie: jar.header() } }))
    );
  }

  /** A whole launch; answers the final response (the redirect after continue). */
  async function launch(jar: Jar, options: LaunchOptions = {}) {
    const { state, nonce } = await login(jar);
    const launched = await post(jar, state, await idToken(nonce, options));
    const location = launched.headers.get('location')!;
    if (!location.startsWith('/api/auth/lti/continue')) return launched;
    return follow(jar, location);
  }

  it('the login redirect names the fixed launch URL and form_post', async () => {
    const { location } = await login(new Jar());
    expect(location.origin + location.pathname).toBe(`${ISS}/auth`);
    expect(location.searchParams.get('redirect_uri')).toBe(`${WEBAPP}/lti/launch`);
    expect(location.searchParams.get('response_mode')).toBe('form_post');
    expect(location.searchParams.get('prompt')).toBe('none');
  });

  it('a learner launch makes a launch-only account, enrols it and opens a confined session', async () => {
    const jar = new Jar();
    const done = await launch(jar);
    expect(done.status).toBe(302);
    expect(done.headers.get('location')).toBe(`/student/${ids.slug}`);

    const setCookies = done.headers.getSetCookie();
    const token = setCookies.find(
      c => c.startsWith('classmoji.session_token=') && !/max-age=0/i.test(c)
    );
    expect(token).toBeDefined();
    expect(token).not.toMatch(/max-age/i);
    expect(setCookies.some(c => c.startsWith('classmoji.dont_remember='))).toBe(true);
    expect(
      setCookies.filter(c => c.startsWith('classmoji.session_data') && !/max-age=0/i.test(c))
    ).toEqual([]);

    const account = await db.account.findFirst({
      where: { provider_id: 'lti', account_id: learnerKey },
    });
    expect(account).not.toBeNull();
    const user = await db.user.findUnique({ where: { id: account!.user_id } });
    expect(user?.lti_created_at).not.toBeNull();
    expect(user?.email).toBeNull();
    const membership = await db.classroomMembership.findFirst({
      where: { classroom_id: ids.classroom, user_id: account!.user_id },
    });
    expect(membership).toMatchObject({ role: 'STUDENT', has_accepted_invite: true });
    const session = await db.session.findFirst({ where: { user_id: account!.user_id } });
    expect(session?.lti_classroom_id).toBe(ids.classroom);
    const audit = await db.auditLog.findFirst({
      where: {
        classroom_id: ids.classroom,
        user_id: account!.user_id,
        resource_type: 'CLASSROOM_MEMBERSHIP',
      },
    });
    expect(audit?.action).toBe('CREATE');
    expect((audit?.data as { tool?: string } | undefined)?.tool).toBe('lti:launch');

    // Default deny: a caller that does not allow confined sessions sees none.
    const request = new Request(`${WEBAPP}/student/${ids.slug}`, {
      headers: { cookie: jar.header() },
    });
    expect(await getAuthSession(request)).toBeNull();
    const confined = await getAuthSession(request, { allowConfined: true });
    expect(confined?.confined?.classroomId).toBe(ids.classroom);
    expect(JSON.stringify(confined?.session)).not.toContain('email');

    // /get-session hands the user out redacted.
    const got = await follow(jar, '/api/auth/get-session');
    const body = (await got.json()) as {
      user: Record<string, unknown>;
      session: Record<string, unknown>;
    };
    // Both markers of the confined session, and none of its other LTI fields.
    expect(body.session.lti_classroom_id).toBe(ids.classroom);
    expect(body.session.lti_course_link_id).toBe(session!.lti_course_link_id);
    expect(body.session.lti_course_link_id).toBeTruthy();
    expect(
      Object.keys(body.session)
        .filter(k => k.startsWith('lti_'))
        .sort()
    ).toEqual(['lti_classroom_id', 'lti_course_link_id']);
    expect(Object.keys(body.user).sort()).toEqual([
      'createdAt',
      'id',
      'image',
      'name',
      'updatedAt',
    ]);
    expect(
      got.headers.getSetCookie().filter(c => c.includes('session_data') && !/max-age=0/i.test(c))
    ).toEqual([]);

    // Another better-auth path refuses it.
    const refused = await auth.handler(
      new Request(`${WEBAPP}/api/auth/update-user`, {
        method: 'POST',
        headers: { cookie: jar.header(), 'content-type': 'application/json', origin: WEBAPP },
        body: JSON.stringify({ name: 'x' }),
      })
    );
    expect(refused.status).toBe(403);

    // Still refused when another session-token cookie (the other name, a junk
    // value) comes first in the header: better-auth reads its own name only.
    const decoyed = await auth.handler(
      new Request(`${WEBAPP}/api/auth/update-user`, {
        method: 'POST',
        headers: {
          cookie: `__Secure-classmoji.session_token=decoy; ${jar.header()}`,
          'content-type': 'application/json',
          origin: WEBAPP,
        },
        body: JSON.stringify({ name: 'x' }),
      })
    );
    expect(decoyed.status).toBe(403);

    // Still refused when the token cookie's value comes in double quotes,
    // which better-auth drops before it reads the session.
    const quotedCookie = jar
      .header()
      .replace(/(classmoji\.session_token=)([^;]+)/, (_m, name, value) => `${name}"${value}"`);
    expect(quotedCookie).toContain('classmoji.session_token="');
    const quoted = await auth.handler(
      new Request(`${WEBAPP}/api/auth/update-user`, {
        method: 'POST',
        headers: {
          cookie: quotedCookie,
          'content-type': 'application/json',
          origin: WEBAPP,
        },
        body: JSON.stringify({ name: 'x' }),
      })
    );
    expect(quoted.status).toBe(403);

    // The classroom gate: its own classroom as STUDENT, never another.
    const { assertClassroomAccess } = await import('../server.ts');
    const own = await assertClassroomAccess({
      request,
      classroomSlug: ids.slug,
      allowedRoles: ['STUDENT'],
    });
    expect(own.membership?.role).toBe('STUDENT');
    await db.classroomMembership.create({
      data: {
        classroom_id: ids.other,
        user_id: account!.user_id,
        role: 'STUDENT',
        has_accepted_invite: true,
      },
    });
    await expect(
      assertClassroomAccess({
        request,
        classroomSlug: `${ids.slug}-other`,
        allowedRoles: ['STUDENT'],
      })
    ).rejects.toMatchObject({ status: 403 });
  });

  it('a second launch by the same learner opens the same account, with no second membership row', async () => {
    const jar = new Jar();
    expect((await launch(jar)).status).toBe(302);
    const accounts = await db.account.findMany({
      where: { provider_id: 'lti', account_id: learnerKey },
    });
    expect(accounts).toHaveLength(1);
    const rows = await db.classroomMembership.count({
      where: { classroom_id: ids.classroom, user_id: accounts[0]!.user_id, role: 'STUDENT' },
    });
    expect(rows).toBe(1);
  });

  it('refuses a replayed id_token', async () => {
    const jar = new Jar();
    const { state, nonce } = await login(jar);
    const stateCookies = jar.header();
    const token = await idToken(nonce);
    expect((await post(jar, state, token)).headers.get('location')).toMatch(
      /^\/api\/auth\/lti\/continue/
    );
    // The same post again, with the state cookie the platform's browser sent.
    const replayJar = new Jar();
    const replay = await handleLtiLaunch(
      new Request(`${WEBAPP}/lti/launch`, {
        method: 'POST',
        headers: { cookie: stateCookies, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ id_token: token, state }).toString(),
      })
    );
    replayJar.take(replay);
    expect(replay.headers.get('location')).toBe('/lti/notice?reason=refused');
  });

  it('refuses a token for another audience, signed by another key, or from another browser', async () => {
    const wrongAud = await launch(new Jar(), { aud: 'someone-else' });
    expect(wrongAud.headers.get('location')).toBe('/lti/notice?reason=refused');
    const wrongKey = await launch(new Jar(), { key: otherKey });
    expect(wrongKey.headers.get('location')).toBe('/lti/notice?reason=refused');

    const mine = new Jar();
    const { state, nonce } = await login(mine);
    const elsewhere = await post(new Jar(), state, await idToken(nonce));
    expect(elsewhere.headers.get('location')).toBe('/lti/notice?reason=expired');
  });

  it('a ticket opened in another browser does nothing', async () => {
    const jar = new Jar();
    const { state, nonce } = await login(jar);
    const launched = await post(jar, state, await idToken(nonce, { sub: 'ticket-thief-target' }));
    const location = launched.headers.get('location')!;
    const stolen = await follow(new Jar(), location);
    expect(stolen.headers.get('location')).toBe('/lti/notice?reason=expired');
  });

  it('before rollout, a learner not on the install list is not provisioned', async () => {
    const done = await launch(new Jar(), { sub: 'not-listed' });
    expect(done.headers.get('location')).toBe('/lti/notice?reason=not_set_up');
    const key = ltiUserKey({ id: ids.platform, multi_tenant: false }, 'not-listed');
    expect(await db.account.count({ where: { provider_id: 'lti', account_id: key } })).toBe(0);
  });

  it('a blocked learner is told to ask their instructor', async () => {
    const blockedSub = 'blocked-learner';
    const key = ltiUserKey({ id: ids.platform, multi_tenant: false }, blockedSub);
    await db.ltiInstall.update({
      where: { id: ids.install },
      data: { prerollout_user_keys: [learnerKey, key] },
    });
    await db.ltiLaunchBlock.create({ data: { classroom_id: ids.classroom, user_key: key } });
    const done = await launch(new Jar(), { sub: blockedSub });
    expect(done.headers.get('location')).toBe('/lti/notice?reason=ask_instructor');
    expect(await db.account.count({ where: { provider_id: 'lti', account_id: key } })).toBe(0);
  });

  it('a staff launch sends a signed-out browser to sign in, returning to its landing', async () => {
    const done = await launch(new Jar(), { sub: 'staff-person', roles: [ROLE('Instructor')] });
    const location = done.headers.get('location') ?? '';
    expect(location.startsWith('/?redirect=')).toBe(true);
    expect(decodeURIComponent(location.slice('/?redirect='.length))).toMatch(
      /^\/api\/auth\/lti\/staff-landing\?state=[\w-]+$/
    );
  });

  it('a sign-in path ends the confined session and runs signed out', async () => {
    const jar = new Jar();
    expect((await launch(jar)).status).toBe(302);
    const account = await db.account.findFirst({
      where: { provider_id: 'lti', account_id: learnerKey },
    });
    const before = await db.session.count({ where: { user_id: account!.user_id } });
    expect(before).toBeGreaterThan(0);
    const token = jar
      .header()
      .split('; ')
      .find(c => c.startsWith('classmoji.session_token='))!
      .split('=')[1]!;
    const raw = decodeURIComponent(token);
    const sessionToken = raw.slice(0, raw.lastIndexOf('.'));
    await auth.handler(
      new Request(`${WEBAPP}/api/auth/sign-in/email`, {
        method: 'POST',
        headers: { cookie: jar.header(), 'content-type': 'application/json', origin: WEBAPP },
        body: JSON.stringify({ email: 'nobody@example.test', password: 'wrong-password-123' }),
      })
    );
    expect(await db.session.count({ where: { token: sessionToken } })).toBe(0);
  });
});
