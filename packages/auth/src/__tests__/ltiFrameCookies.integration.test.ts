/**
 * A launch session's cookies on an https deployment, through the real
 * handlers and the real exported `auth`, on a real database: a learner launch
 * sets the token and `dont_remember` cookies `SameSite=None; Secure` with the
 * deployment's cookie Domain (so the session reaches Classmoji framed inside
 * the LMS page, and the pages and slides hosts). A full session keeps
 * better-auth's `SameSite=Lax` on every path: a sign-in, a refresh and View as.
 * A request another site starts counts with a launch session only as a page
 * or frame navigation.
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

const SUFFIX = `${Date.now()}`;
const ISS = `https://fake-lms-frame-${SUFFIX}.example`;
const CLIENT_ID = 'fake-client';
const DEPLOYMENT_ID = 'fake-deployment';
const COURSE = `frame-course-${SUFFIX}`;
const KID = 'frame-key-1';
const LEARNER = 'frame-learner';
const PASSWORD = 'frame-password-123';
const TOKEN_COOKIE = '__Secure-classmoji.session_token';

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
}

/** The response's Set-Cookie entries that write (not expire) a cookie named `stem`. */
const written = (response: Response, stem: string) =>
  response.headers
    .getSetCookie()
    .filter(entry => entry.split('=')[0]!.endsWith(stem) && !/;\s*max-age=0/i.test(entry));

describe.skipIf(!RUN)('launch session cookies on https (real database)', async () => {
  const { default: getPrisma } = await import('@classmoji/database');
  const { auth, getAuthSession } = await import('../server.ts');
  const { handleLtiLogin, handleLtiLaunch } = await import('../lti/handlers.ts');
  const { ltiUserKey } = await import('@classmoji/services/lti');
  const db = getPrisma();

  let privateKey: KeyLike;
  const ids = { owner: '', admin: ADMIN_ID, org: '', classroom: '', platform: '', install: '' };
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
        prerollout_user_keys: [ltiUserKey(platform, LEARNER)],
      },
    });
    ids.install = install.id;
    await db.ltiCourseLink.create({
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
    await db.classroom.deleteMany({ where: { id: ids.classroom } });
    await db.gitOrganization.deleteMany({ where: { id: ids.org } });
    await db.user.deleteMany({ where: { id: { in: [ids.owner, ids.admin, ...learnerIds] } } });
  });

  /** A whole learner launch; `headers` go on every request, `seen` collects each response. */
  async function launch(jar: Jar, headers: Record<string, string> = {}, seen: Response[] = []) {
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
      'https://purl.imsglobal.org/spec/lti/claim/context': { id: COURSE, title: 'Frame course' },
      'https://purl.imsglobal.org/spec/lti/claim/resource_link': { id: 'rl-1' },
      'https://purl.imsglobal.org/spec/lti/claim/roles': [
        'http://purl.imsglobal.org/vocab/lis/v2/membership#Learner',
      ],
    })
      .setProtectedHeader({ alg: 'RS256', kid: KID })
      .setIssuer(ISS)
      .setAudience(CLIENT_ID)
      .setSubject(LEARNER)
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
    const next = launched.headers.get('location')!;
    expect(next.startsWith('/api/auth/lti/continue')).toBe(true);
    const done = jar.take(
      await auth.handler(
        new Request(`${WEBAPP}${next}`, { headers: { cookie: jar.header(), ...headers } })
      )
    );
    seen.push(done);
    return done;
  }

  it('inside the LMS frame every launch cookie is Partitioned; in a new tab none is', async () => {
    const framed: Response[] = [];
    const done = await launch(new Jar(), { 'sec-fetch-dest': 'iframe' }, framed);
    expect(done.status).toBe(302);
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
    for (const stem of ['session_token', 'dont_remember']) {
      expect(crossSitePartitioned(written(done, stem)[0]), stem).toBe(true);
    }

    const tab: Response[] = [];
    await launch(new Jar(), {}, tab);
    const all = tab.flatMap(response => response.headers.getSetCookie());
    expect(all.length).toBeGreaterThan(0);
    expect(all.filter(entry => /Partitioned/i.test(entry))).toEqual([]);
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
    await db.ltiPlatform.update({ where: { id: ids.platform }, data: { kind: 'coursera' } });
    try {
      expect((await read())?.confined?.frameOrigins).toEqual([
        'https://www.coursera.org',
        'https://d10o6em2qtnr4q.cloudfront.net',
      ]);
      // Coursera's session is not partitioned: its new tabs keep it.
      expect((await read())?.confined?.linksStayInFrame).toBe(false);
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
});
