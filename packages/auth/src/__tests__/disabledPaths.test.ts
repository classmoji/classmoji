/**
 * Paths better-auth's HTTP router answers 404 for (`disabledPaths` in
 * server.ts), through the same `auth.handler` every app mounts.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serializeSignedCookie } from 'better-call';
import { hashPassword } from 'better-auth/crypto';

process.env.WEBAPP_URL = 'http://localhost:3000';
process.env.BETTER_AUTH_SECRET = 'test-secret-that-is-at-least-32-chars!!';
// A Github app, so a social sign-in answers with its redirect.
process.env.GITHUB_CLIENT_ID = 'test-github-client';
process.env.GITHUB_CLIENT_SECRET = 'test-github-secret';

const mocks = vi.hoisted(() => {
  const client: Record<string, Record<string, unknown>> = {};
  for (const model of ['user', 'session', 'account', 'verification']) {
    client[model] = {
      findFirst: vi.fn(() => Promise.resolve(null)),
      findUnique: vi.fn(() => Promise.resolve(null)),
      findMany: vi.fn(() => Promise.resolve([])),
      create: vi.fn(({ data }: { data: unknown }) => Promise.resolve(data)),
      update: vi.fn(({ data }: { data: unknown }) => Promise.resolve(data)),
      delete: vi.fn(() => Promise.resolve({})),
      deleteMany: vi.fn(() => Promise.resolve({ count: 0 })),
      count: vi.fn(() => Promise.resolve(0)),
    };
  }
  // better-auth looks some models up by their schema name.
  client.Verification = client.verification;
  client.User = client.user;
  client.Session = client.session;
  client.Account = client.account;
  const sendAuthOtp = vi.fn(async () => {});
  return { client, sendAuthOtp };
});

vi.mock('@classmoji/database', async () => {
  const { standInClient } = await import('./support/prismaStandIn.ts');
  const client = standInClient(mocks.client);
  return { default: () => client };
});
// `@classmoji/auth/server` imports these services from their own subpaths:
// each is the same member of the ClassmojiService fake below.
const { fromServicesFake } = await vi.hoisted(() => import('./support/servicesFake.ts'));
vi.mock('@classmoji/services/audit', () => fromServicesFake('audit'));
vi.mock('@classmoji/services/auth-email', () => fromServicesFake('authEmail'));
vi.mock('@classmoji/services/classroom', () => fromServicesFake('classroom'));
vi.mock('@classmoji/services/classroom-membership', () => fromServicesFake('classroomMembership'));
vi.mock('@classmoji/services/github-user-token', () => fromServicesFake('githubUserToken'));
vi.mock('@classmoji/services/subscription', () => fromServicesFake('subscription'));
vi.mock('@classmoji/services/gitlab-instance', () => fromServicesFake('gitlabInstance'));
vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    user: { findById: vi.fn(), findByLogin: vi.fn() },
    classroom: { findBySlug: vi.fn(), getClassroomForUI: (c: unknown) => c },
    classroomMembership: { findByClassroomAndUser: vi.fn() },
    githubUserToken: { getGitHubTokenForUser: vi.fn(async () => null) },
    subscription: { getProStateForClassroomId: vi.fn() },
    authEmail: { sendAuthOtp: mocks.sendAuthOtp },
  },
}));

const {
  auth,
  ADMIN_PATHS_NOT_USED,
  COOKIE_PREFIX,
  OAUTH_PATHS_NOT_USED,
  UNSUPPORTED_CODE_TYPE_MESSAGE,
} = await import('../server.ts');

/** Every endpoint this better-auth declares, with its first method and whether it is server-only. */
const DECLARED = Object.values(auth.api as Record<string, unknown>)
  .map(
    e =>
      e as { path?: unknown; options?: { method?: unknown; metadata?: { SERVER_ONLY?: unknown } } }
  )
  .filter(e => typeof e?.path === 'string')
  .map(e => ({
    path: e.path as string,
    method: String([e.options?.method].flat()[0] ?? 'GET'),
    serverOnly: Boolean(e.options?.metadata?.SERVER_ONLY),
  }));
const methodOf = (path: string) => DECLARED.find(e => e.path === path && !e.serverOnly)?.method;

/** One request through the router, as a signed-out browser on the webapp would send it. */
const routed = (path: string, method = methodOf(path) ?? 'POST') =>
  auth.handler(
    new Request(`http://localhost:3000/api/auth${path}`, {
      method,
      headers: {
        origin: 'http://localhost:3000',
        cookie: 'classmoji.session_token=x',
        ...(method === 'GET' ? {} : { 'content-type': 'application/json' }),
      },
      ...(method === 'GET' ? {} : { body: JSON.stringify({}) }),
    })
  );

const BASE = 'http://localhost:3000/api/auth';

describe('disabled better-auth paths', () => {
  it('answers /list-sessions with 404', async () => {
    const res = await auth.handler(
      new Request(`${BASE}/list-sessions`, { headers: { cookie: 'classmoji.session_token=x' } })
    );
    expect(res.status).toBe(404);
  });

  it.each([['/get-access-token'], ['/refresh-token']])('answers POST %s with 404', async path => {
    const res = await auth.handler(
      new Request(`${BASE}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: 'classmoji.session_token=x' },
        body: JSON.stringify({ providerId: 'github' }),
      })
    );
    expect(res.status).toBe(404);
  });

  // better-auth 1.7's session edit, the email-OTP email change, and deleting
  // one's own account (nothing in the product deletes a person).
  it.each([
    ['/update-session'],
    ['/email-otp/request-email-change'],
    ['/email-otp/change-email'],
    ['/delete-user'],
    ['/delete-user/callback'],
  ])('answers %s with 404', async path => {
    expect(methodOf(path)).toBeDefined();
    expect((await routed(path)).status).toBe(404);
  });

  it.each([['/sign-in/email-otp'], ['/email-otp/check-verification-otp']])(
    'answers POST %s with 404',
    async path => {
      const res = await auth.handler(
        new Request(`${BASE}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'someone@example.com', otp: '123456', type: 'sign-in' }),
        })
      );
      expect(res.status).toBe(404);
    }
  );

  // The flows the sign-in page does use stay up: verifying an address,
  // requesting a reset code and resetting a password with it.
  it.each([
    ['/email-otp/verify-email'],
    ['/email-otp/reset-password'],
    ['/email-otp/request-password-reset'],
  ])('still routes POST %s', async path => {
    const res = await auth.handler(
      new Request(`${BASE}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'someone@example.com', otp: '123456', password: 'x' }),
      })
    );
    expect(res.status).not.toBe(404);
  });

  it('leaves the in-process auth.api.getAccessToken and refreshToken in place', async () => {
    // Router-only: the endpoint still runs in-process and answers as it would
    // without a session, not with the router's 404.
    expect(typeof auth.api.getAccessToken).toBe('function');
    expect(typeof auth.api.refreshToken).toBe('function');
    const error = await auth.api
      .getAccessToken({ body: { accountId: 'acct-1' }, headers: new Headers() })
      .then(
        () => null,
        (e: unknown) => e
      );
    // No session in this call: the endpoint's own 401, not the router's 404.
    expect(error).toMatchObject({ statusCode: 401 });
  });

  it('lists the account-deletion paths among the ones the router turns off', () => {
    // They would also refuse while `user.deleteUser` is off; the list is what
    // keeps them off whatever that option says.
    expect(auth.options.disabledPaths).toEqual(
      expect.arrayContaining(['/delete-user', '/delete-user/callback'])
    );
  });

  it('still serves /get-session', async () => {
    const res = await auth.handler(new Request(`${BASE}/get-session`));
    expect(res.status).toBe(200);
  });
});

describe('/verify-password', () => {
  const PASSWORD = 'correct-horse-battery-1';
  const replaced = [
    [mocks.client.session!, 'findFirst'],
    [mocks.client.user!, 'findFirst'],
    [mocks.client.account!, 'findMany'],
    [mocks.client.account!, 'findFirst'],
  ] as const;
  const originals = replaced.map(([model, key]) => model[key]);
  afterEach(() => {
    replaced.forEach(([model, key], i) => (model[key] = originals[i]));
  });

  /** A signed-in password user, as Prisma returns the rows better-auth reads. */
  async function passwordUser(): Promise<Headers> {
    const now = new Date();
    mocks.client.session!.findFirst = vi.fn(() =>
      Promise.resolve({
        id: 'sess-1',
        token: 'token-1',
        user_id: 'user-1',
        expires_at: new Date(Date.now() + 86_400_000),
        created_at: now,
        updated_at: now,
        impersonatedBy: null,
      })
    );
    mocks.client.user!.findFirst = vi.fn(() =>
      Promise.resolve({
        id: 'user-1',
        name: 'User',
        email: 'user@example.edu',
        emailVerified: true,
        created_at: now,
        updated_at: now,
      })
    );
    const credential = {
      id: 'acct-1',
      user_id: 'user-1',
      account_id: 'user-1',
      provider_id: 'credential',
      password: await hashPassword(PASSWORD),
      created_at: now,
      updated_at: now,
    };
    // better-auth 1.7 reads the credential account with findFirst.
    mocks.client.account!.findMany = vi.fn(async () => [credential]);
    mocks.client.account!.findFirst = vi.fn(async () => credential);
    const cookie = (
      await serializeSignedCookie(
        `${COOKIE_PREFIX}.session_token`,
        'token-1',
        process.env.BETTER_AUTH_SECRET!
      )
    ).split(';')[0]!;
    return new Headers({ cookie });
  }

  it('answers POST /verify-password with 404', async () => {
    const headers = await passwordUser();
    headers.set('content-type', 'application/json');
    const res = await auth.handler(
      new Request(`${BASE}/verify-password`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ password: PASSWORD }),
      })
    );
    expect(res.status).toBe(404);
  });

  it('still verifies a password in-process (auth.api.verifyPassword)', async () => {
    const headers = await passwordUser();

    await expect(
      auth.api.verifyPassword({ body: { password: PASSWORD }, headers })
    ).resolves.toEqual({ status: true });
    await expect(
      auth.api.verifyPassword({ body: { password: 'not-the-password' }, headers })
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe("the admin plugin's endpoints", () => {
  /**
   * Every `/admin/*` endpoint this better-auth version serves over HTTP, with
   * its method. oauth-provider adds `/admin/oauth2/*` endpoints too, all
   * server-only (the router never serves them); they are checked below.
   */
  const adminEndpoints = DECLARED.filter(e => e.path.startsWith('/admin/') && !e.serverOnly);
  const KEPT = ['/admin/impersonate-user', '/admin/stop-impersonating'];

  it('turns off every one but View as start and stop', () => {
    expect(adminEndpoints.length).toBeGreaterThan(KEPT.length);
    expect([...ADMIN_PATHS_NOT_USED, ...KEPT].sort()).toEqual(
      adminEndpoints.map(e => e.path).sort()
    );
  });

  // A served `/admin/*` path this list doesn't know fails the test above; a
  // server-only one must stay server-only and unrouted.
  const serverOnlyAdmin = DECLARED.filter(e => e.path.startsWith('/admin/') && e.serverOnly);

  it('leaves only server-only endpoints under /admin/oauth2', () => {
    expect(serverOnlyAdmin.length).toBe(9);
    for (const e of DECLARED.filter(d => d.path.startsWith('/admin/oauth2/'))) {
      expect([e.path, e.serverOnly]).toEqual([e.path, true]);
    }
  });

  it.each(serverOnlyAdmin.map(e => [e.path.replace(/:[a-z_]+/g, 'x'), e.method] as const))(
    'answers %s (%s, server-only) with 404',
    async (path, method) => {
      expect((await routed(path, method)).status).toBe(404);
    }
  );

  it.each(ADMIN_PATHS_NOT_USED.map(path => [path]))('answers %s with 404', async path => {
    const method = adminEndpoints.find(e => e.path === path)?.method ?? 'POST';
    const res = await auth.handler(
      new Request(`${BASE}${path}`, {
        method,
        headers: {
          origin: 'http://localhost:3000',
          cookie: 'classmoji.session_token=x',
          ...(method === 'GET' ? {} : { 'content-type': 'application/json' }),
        },
        ...(method === 'GET' ? {} : { body: JSON.stringify({ userId: 'u1', role: 'admin' }) }),
      })
    );
    expect(res.status).toBe(404);
  });

  it.each(KEPT.map(path => [path]))('still routes POST %s', async path => {
    const res = await auth.handler(
      new Request(`${BASE}${path}`, {
        method: 'POST',
        headers: { origin: 'http://localhost:3000', 'content-type': 'application/json' },
        body: JSON.stringify({ userId: 'u1' }),
      })
    );
    // No session: the endpoint's own refusal, not the router's 404.
    expect(res.status).not.toBe(404);
    expect(res.status).toBe(401);
  });

  it('leaves the in-process auth.api admin endpoints in place', async () => {
    const error = await auth.api.listUsers({ query: {}, headers: new Headers() }).then(
      () => null,
      (e: unknown) => e
    );
    // No session in this call: the endpoint's own 401, not the router's 404.
    expect(error).toMatchObject({ statusCode: 401 });
  });
});

describe("the authorization server's endpoints", () => {
  // Written out, not read from server.ts: dropping a path from the server's
  // list must fail here.
  const OFF = [
    '/oauth2/create-client',
    '/oauth2/get-client',
    '/oauth2/get-clients',
    '/oauth2/update-client',
    '/oauth2/delete-client',
    '/oauth2/client/rotate-secret',
    '/oauth2/client/rotate-keys',
    '/oauth2/get-consent',
    '/oauth2/get-consents',
    '/oauth2/update-consent',
    '/oauth2/delete-consent',
    '/oauth2/end-session',
    '/oauth2/end-session/confirm',
    '/oauth2/userinfo',
    '/oauth2/introspect',
    '/oauth2/public-client',
    '/oauth2/public-client-prelogin',
    '/oauth2/continue',
    '/token',
  ];
  const KEPT = [
    '/oauth2/authorize',
    '/oauth2/token',
    '/oauth2/register',
    '/oauth2/consent',
    '/oauth2/revoke',
    '/jwks',
  ];

  it('turns off exactly the written-out list', () => {
    expect([...OAUTH_PATHS_NOT_USED].sort()).toEqual([...OFF].sort());
  });

  // A new `/oauth2/*` endpoint from an upgrade fails here until someone
  // decides whether it is kept or turned off.
  it('knows every /oauth2 endpoint the router could serve', () => {
    const served = DECLARED.filter(e => e.path.startsWith('/oauth2/') && !e.serverOnly).map(
      e => e.path
    );
    expect([...new Set(served)].sort()).toEqual(
      [...OFF, ...KEPT].filter(p => p.startsWith('/oauth2/')).sort()
    );
  });

  it('turns off only paths this better-auth declares', () => {
    for (const path of OAUTH_PATHS_NOT_USED)
      expect([path, methodOf(path)]).not.toEqual([path, undefined]);
  });

  it.each(OFF.map(path => [path]))('answers %s with 404', async path => {
    expect((await routed(path)).status).toBe(404);
  });

  // The flows MCP clients and the consent page use stay up.
  it.each(KEPT.map(path => [path]))('still routes %s', async path => {
    expect((await routed(path)).status).not.toBe(404);
  });

  // #919: what the discovery documents advertise is what the router serves.
  // The documents are oauth-provider's own, read in-process, then filtered as
  // the webapp's four /.well-known routes filter them.
  describe('the discovery documents', async () => {
    const { servedDiscoveryDocument } = await import('../oauthHttp.ts');
    const api = auth.api as unknown as Record<string, () => Promise<Record<string, unknown>>>;
    const documents = [
      ['oauth-authorization-server', await api.getOAuthServerConfig()],
      ['openid-configuration', await api.getOpenIdConfig()],
    ] as const;
    /** Every URL a document names for a client to call, under the auth base path. */
    const advertised = (document: Record<string, unknown>) =>
      Object.entries(document)
        .filter(([key, value]) => (key.endsWith('_endpoint') || key === 'jwks_uri') && value)
        .map(([key, value]) => [key, new URL(String(value)).pathname.replace(/^\/api\/auth/, '')]);

    it.each(documents)('%s as written names endpoints the router turns off', (_name, raw) => {
      const paths = advertised(raw).map(([, path]) => path);
      expect(paths.some(path => (OFF as string[]).includes(path))).toBe(true);
      expect(raw.backchannel_logout_supported).toBe(true);
    });

    it.each(documents)('%s as served names only endpoints that answer', async (_name, raw) => {
      const served = servedDiscoveryDocument(raw);
      const endpoints = advertised(served);
      expect(endpoints.length).toBeGreaterThan(0);
      for (const [key, path] of endpoints) {
        expect(KEPT, key).toContain(path);
        const method = path === '/oauth2/authorize' || path === '/jwks' ? 'GET' : 'POST';
        expect((await routed(path, method)).status, key).not.toBe(404);
      }
      // Gone with their endpoint, and the capabilities never offered.
      for (const key of Object.keys(served)) {
        expect(key).not.toMatch(/^(introspection_endpoint|userinfo_endpoint|end_session_endpoint)/);
        expect(key).not.toMatch(/^(dpop_|backchannel_logout_)/);
      }
      expect(served.issuer).toBe(raw.issuer);
    });
  });

  it("serves nothing under the 1.4 mcp plugin's paths", async () => {
    for (const path of ['/mcp/authorize', '/mcp/token', '/mcp/register', '/mcp/get-session']) {
      expect(DECLARED.some(e => e.path === path)).toBe(false);
      expect(
        (
          await routed(
            path,
            path === '/mcp/authorize' || path === '/mcp/get-session' ? 'GET' : 'POST'
          )
        ).status
      ).toBe(404);
    }
  });

  it('leaves the in-process endpoints in place (consents, a session JWT)', async () => {
    // No session in these calls: each endpoint's own 401, not the router's 404.
    const consents = await (auth.api as any).getOAuthConsents({ headers: new Headers() }).then(
      () => null,
      (e: unknown) => e
    );
    expect(consents).toMatchObject({ statusCode: 401 });
    const token = await (auth.api as any).getToken({ headers: new Headers() }).then(
      () => null,
      (e: unknown) => e
    );
    expect(token).toMatchObject({ statusCode: 401 });
  });
});

describe('/email-otp/send-verification-otp', () => {
  const USER = {
    id: 'u1',
    name: 'U',
    email: 'someone@example.com',
    emailVerified: false,
    image: null,
    created_at: new Date(),
    updated_at: new Date(),
  };
  const send = (type: string) =>
    auth.handler(
      new Request(`${BASE}/email-otp/send-verification-otp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ email: USER.email, type }),
      })
    );

  beforeEach(() => {
    mocks.sendAuthOtp.mockClear();
    (mocks.client.user.findFirst as ReturnType<typeof vi.fn>).mockImplementation(
      async ({ where }: { where?: { email?: string } }) =>
        where?.email === USER.email ? USER : null
    );
  });
  afterEach(() => {
    (mocks.client.user.findFirst as ReturnType<typeof vi.fn>).mockImplementation(async () => null);
  });

  it.each([['forget-password'], ['sign-in'], ['anything-else']])(
    'refuses type %s with a 400 and sends nothing',
    async type => {
      const res = await send(type);

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ message: UNSUPPORTED_CODE_TYPE_MESSAGE });
      expect(mocks.sendAuthOtp).not.toHaveBeenCalled();
    }
  );

  it('still sends an email-verification code', async () => {
    const res = await send('email-verification');

    expect(res.status).toBe(200);
    expect(mocks.sendAuthOtp).toHaveBeenCalledWith(
      USER.email,
      expect.any(String),
      'email-verification'
    );
  });
});

describe('the deprecated reset-code path (/forget-password/email-otp)', () => {
  const USER = {
    id: 'u1',
    name: 'U',
    email: 'someone@example.com',
    emailVerified: true,
    image: null,
    created_at: new Date(),
    updated_at: new Date(),
  };

  beforeEach(() => {
    mocks.sendAuthOtp.mockClear();
    (mocks.client.user.findFirst as ReturnType<typeof vi.fn>).mockImplementation(
      async ({ where }: { where?: { email?: string } }) =>
        where?.email === USER.email ? USER : null
    );
  });
  afterEach(() => {
    (mocks.client.user.findFirst as ReturnType<typeof vi.fn>).mockImplementation(async () => null);
  });

  it('answers POST with 404 and mails no code', async () => {
    const res = await auth.handler(
      new Request(`${BASE}/forget-password/email-otp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ email: USER.email }),
      })
    );

    expect(res.status).toBe(404);
    expect(mocks.sendAuthOtp).not.toHaveBeenCalled();
  });

  it('would mail a code for that address if it were routed (control: in-process)', async () => {
    await expect(
      auth.api.forgetPasswordEmailOTP({ body: { email: USER.email }, headers: new Headers() })
    ).resolves.toMatchObject({ success: true });
    expect(mocks.sendAuthOtp).toHaveBeenCalledWith(
      USER.email,
      expect.any(String),
      'forget-password'
    );
  });

  it('leaves the path the sign-in page uses mailing the code', async () => {
    const res = await auth.handler(
      new Request(`${BASE}/email-otp/request-password-reset`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ email: USER.email }),
      })
    );

    expect(res.status).toBe(200);
    expect(mocks.sendAuthOtp).toHaveBeenCalledWith(
      USER.email,
      expect.any(String),
      'forget-password'
    );
  });
});

describe('reset-code rate limits', () => {
  it('limits the path that mails a reset code to 3 a minute per client', () => {
    const rules = auth.options.rateLimit?.customRules ?? {};
    expect(rules['/email-otp/request-password-reset']).toEqual({ window: 60, max: 3 });
  });

  it('keeps no rate rule for a path the router turns off', () => {
    const rules = auth.options.rateLimit?.customRules ?? {};
    const disabled = auth.options.disabledPaths ?? [];
    expect(disabled).toContain('/forget-password/email-otp');
    expect(Object.keys(rules).filter(path => disabled.includes(path))).toEqual([]);
  });
});

describe('sign-in rate limits', () => {
  it('lets a class on one network start a Github or Gitlab sign-in together', () => {
    const rules = auth.options.rateLimit?.customRules ?? {};
    expect(rules['/sign-in/social']).toEqual({ window: 10, max: 100 });
    expect(rules['/gitlab-instance/sign-in']).toEqual({ window: 10, max: 100 });
  });

  it('keeps the password, code and Gitlab setup rules as they were', () => {
    const rules = auth.options.rateLimit?.customRules ?? {};
    expect(rules['/sign-in/email']).toEqual({ window: 60, max: 5 });
    expect(rules['/sign-up/email']).toEqual({ window: 60, max: 3 });
    expect(rules['/email-otp/send-verification-otp']).toEqual({ window: 60, max: 3 });
    expect(rules['/email-otp/verify-email']).toEqual({ window: 60, max: 5 });
    expect(rules['/email-otp/reset-password']).toEqual({ window: 60, max: 5 });
    expect(rules['/email-otp/request-password-reset']).toEqual({ window: 60, max: 3 });
    expect(rules['/gitlab-instance/setup']).toEqual({ window: 60 * 60, max: 5 });
    expect(rules['/gitlab-instance/link']).toEqual({ window: 60, max: 10 });
  });

  it('refuses none of 30 social sign-ins from one address in 10 s, and the 6th password sign-in in a minute', async () => {
    const ctx = await auth.$context;
    const enabled = ctx.rateLimit.enabled;
    ctx.rateLimit.enabled = true;
    // Addresses of their own for each run: the limiter's memory store lives as
    // long as the process.
    const run = Date.now();
    const post = (path: string, ip: string, body: unknown) =>
      auth.handler(
        new Request(`${BASE}${path}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: 'http://localhost:3000',
            'x-forwarded-for': ip,
          },
          body: JSON.stringify(body),
        })
      );
    try {
      const socialIp = `203.0.113.${run % 250}`;
      const social: number[] = [];
      for (let i = 0; i < 30; i++) {
        const res = await post('/sign-in/social', socialIp, {
          provider: 'github',
          callbackURL: '/',
        });
        social.push(res.status);
      }
      expect(social).toEqual(Array(30).fill(200));

      const emailIp = `198.51.100.${run % 250}`;
      const email: number[] = [];
      for (let i = 0; i < 6; i++) {
        const res = await post('/sign-in/email', emailIp, {
          email: 'student@example.edu',
          password: 'wrong-password',
        });
        email.push(res.status);
      }
      expect(email.slice(0, 5)).not.toContain(429);
      expect(email[5]).toBe(429);
    } finally {
      ctx.rateLimit.enabled = enabled;
    }
  });
});

describe('the session cookie cache', () => {
  const version = auth.options.session!.cookieCache!.version as unknown as (
    session: unknown,
    user: { emailVerified: boolean }
  ) => string;

  it('serves a verified account, and matches the caches written before versions were set', () => {
    expect(version({}, { emailVerified: true })).toBe('1');
  });

  it('never matches for an account whose address is not verified', () => {
    const written = version({}, { emailVerified: false });
    expect(written).not.toBe('1');
    expect(version({}, { emailVerified: false })).not.toBe(written);
  });
});
