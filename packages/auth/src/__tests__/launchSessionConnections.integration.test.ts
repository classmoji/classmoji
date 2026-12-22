/**
 * App connections (the OAuth server's authorization codes, tokens and
 * consents) and launch sessions, on a real database, through the real
 * exported `auth`: better-auth's router and hooks, @better-auth/oauth-provider
 * and the LTI endpoints.
 *  - an LTI endpoint takes no authorization query: Join, "Continue as", the
 *    link screen's code and confirm, the bind;
 *  - a sign-in from the link screen takes none either;
 *  - /oauth2/authorize, consent and continue refuse a launch session, a link
 *    session and a frame's copy, whether the request's cookie or the request
 *    in progress carries it;
 *  - /oauth2/token refuses a code and a refresh token bound to one;
 *  - the MCP server refuses an access token that names one;
 *  - the same steps in the person's own full session go through.
 *
 *   DATABASE_URL=postgresql://…@localhost:5432/<scratch> npx vitest run src/__tests__/launchSessionConnections.integration.test.ts
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { hashPassword, makeSignature } from 'better-auth/crypto';
import { Jar, makeHarness, RUN, WEBAPP, type FakeInstall } from './ltiHarness.ts';

const keysByUrl = vi.hoisted(() => new Map<string, unknown>());
vi.mock('@classmoji/services/lti-fetch', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/services/lti-fetch')>()),
  ltiFetchJson: vi.fn(async (url: string) => {
    const keys = keysByUrl.get(url);
    if (!keys) throw new Error('unreachable');
    return keys;
  }),
}));
vi.mock('@trigger.dev/sdk', async importOriginal => {
  const real = await importOriginal<typeof import('@trigger.dev/sdk')>();
  return { ...real, tasks: { ...real.tasks, trigger: vi.fn(async () => ({ id: 'run_1' })) } };
});

const PASSWORD = 'correct horse battery staple 42';
const REDIRECT = 'http://localhost:33418/callback';

describe.skipIf(!RUN)('app connections and launch sessions (real database)', async () => {
  const h = makeHarness(keysByUrl);
  const { db, server } = await h.m();
  const passwordHash = await hashPassword(PASSWORD);
  const clientId = `launch-conn-${randomBytes(4).toString('hex')}`;
  const verifier = `v-${'x'.repeat(50)}`;
  const challenge = createHash('sha256').update(verifier).digest('base64url');

  let owner: { id: string };
  let install: FakeInstall;
  let classroom: { id: string; slug: string };
  const keys: string[] = [];

  beforeAll(async () => {
    owner = await h.createUser('Connections owner');
    install = await h.createInstall(await h.createPlatform({ kind: 'canvas' }), {
      registeredBy: owner.id,
    });
    classroom = await h.createClassroom(owner.id, { mode: 'classmoji' });
    await h.createLink(install, classroom.id, {
      courseKey: (await h.claimsFor(install)).courseKey,
      boundBy: owner.id,
      mode: 'classmoji',
    });
    await db.oauthClient.create({
      data: {
        id: randomUUID(),
        clientId,
        name: 'Test client',
        disabled: false,
        redirectUris: [REDIRECT],
        grantTypes: ['authorization_code', 'refresh_token'],
        responseTypes: ['code'],
        scopes: ['openid', 'profile', 'email', 'offline_access', 'read', 'write'],
        tokenEndpointAuthMethod: 'none',
        applicationType: 'native',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
  });

  afterAll(async () => {
    await db.oauthClient.deleteMany({ where: { clientId } });
    await h.cleanup();
  });

  const where = (response: Response) => response.headers.get('location') ?? '';
  const stateOf = (path: string) => new URL(path, WEBAPP).searchParams.get('state')!;
  const json = async (response: Response) => (await response.json()) as Record<string, unknown>;

  /** A Classmoji account with a password, and an LMS learner linked to it. */
  async function linkedAccount() {
    const user = await h.createUser('Linked learner');
    await db.user.update({ where: { id: user.id }, data: { emailVerified: true } });
    const sub = `conn-${randomBytes(4).toString('hex')}`;
    const key = await h.userKey(install.platform, sub);
    keys.push(key);
    await db.ltiInstall.update({ where: { id: install.id }, data: { prerollout_user_keys: keys } });
    await db.account.createMany({
      data: [
        {
          user_id: user.id,
          provider_id: 'credential',
          account_id: user.id,
          password: passwordHash,
        },
        { user_id: user.id, provider_id: 'lti-linked', account_id: key },
      ],
    });
    return { user, sub, key };
  }

  const authorizeQuery = (extra: Record<string, string> = {}) =>
    new URLSearchParams({
      client_id: clientId,
      response_type: 'code',
      redirect_uri: REDIRECT,
      scope: 'read write',
      state: 'st',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      ...extra,
    });

  const authorize = (jar: Jar, extra: Record<string, string> = {}, headers = {}) =>
    server.auth.handler(
      new Request(`${WEBAPP}/api/auth/oauth2/authorize?${authorizeQuery(extra)}`, {
        headers: { cookie: jar.header(), ...headers },
      })
    );

  /** An authorization for the client `userId` has connected, signed as the server signs one. */
  async function connectedQuery(userId: string) {
    const now = new Date();
    await db.oauthConsent.create({
      data: {
        id: randomUUID(),
        clientId,
        userId,
        scopes: ['read', 'write', 'offline_access'],
        resources: [server.MCP_RESOURCE],
        createdAt: now,
        updatedAt: now,
      },
    });
    const query = authorizeQuery({
      resource: server.MCP_RESOURCE,
      scope: 'read write offline_access',
      exp: String(Math.floor(now.getTime() / 1000) + 600),
    });
    query.sort();
    const { secret } = await server.auth.$context;
    query.set('sig', await makeSignature(query.toString(), secret));
    return query.toString();
  }

  const codesFor = async (userId: string) =>
    (
      await db.verification.findMany({ where: { value: { contains: '"authorization_code"' } } })
    ).filter(row => (JSON.parse(row.value) as { userId?: string }).userId === userId).length;

  async function exchange(body: Record<string, string>) {
    const response = await server.auth.handler(
      new Request(`${WEBAPP}/api/auth/oauth2/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: clientId, ...body }).toString(),
      })
    );
    return { status: response.status, body: (await response.json()) as Record<string, string> };
  }
  const redeem = (code: string) =>
    exchange({
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT,
      code_verifier: verifier,
    });

  /** The learner's launch session, opened by the Join screen, in a fresh jar. */
  async function launchSession(learner: { sub: string }) {
    const jar = new Jar();
    const screen = await h.launch(jar, install, { sub: learner.sub });
    if (where(screen).startsWith('/lti/join')) {
      await h.postJson(jar, '/lti/join', { state: stateOf(where(screen)), choice: 'join' });
    }
    const session = await db.session.findUniqueOrThrow({ where: { token: jar.sessionToken()! } });
    expect(session.lti_classroom_id).toBe(classroom.id);
    return { jar, session };
  }

  /** The session row a request in progress carries, as better-auth reads it. */
  async function inProgress(path: string, sessionId: string) {
    const context = await server.auth.$context;
    const { token } = await db.session.findUniqueOrThrow({ where: { id: sessionId } });
    const session = await context.internalAdapter.findSession(token);
    const rule = server.BEFORE_HOOK_RULES.find(r => r.name === 'app-connection')!;
    return rule.run({
      path,
      method: 'POST',
      body: { accept: true },
      headers: new Headers(),
      authorizeSettings: {},
      context: { ...context, session },
    } as never);
  }

  describe('a request that opens a launch session', () => {
    it('Join: connects no app, and issues no code', async () => {
      const learner = await linkedAccount();
      const query = await connectedQuery(learner.user.id);
      const jar = new Jar();
      const screen = await h.launch(jar, install, { sub: learner.sub });
      const state = stateOf(where(screen));

      const answer = await json(
        await h.postJson(jar, '/lti/join', { state, choice: 'join', oauth_query: query })
      );
      expect(answer.url).toBeUndefined();
      expect(await codesFor(learner.user.id)).toBe(0);
      expect(jar.sessionToken()).toBeNull();
      // The screen's state is still there: the same Join opens the class.
      const joined = await json(await h.postJson(jar, '/lti/join', { state, choice: 'join' }));
      expect(String(joined.redirect)).toMatch(/^\/student\//);
      expect(await codesFor(learner.user.id)).toBe(0);
    });

    it('issues no code for the session a response sets, whatever its endpoint takes', async () => {
      const learner = await linkedAccount();
      const query = await connectedQuery(learner.user.id);
      const jar = new Jar();
      const screen = await h.launch(jar, install, { sub: learner.sub });
      const rule = server.BEFORE_HOOK_RULES.find(r => r.name === 'lti-no-app-connection')!;
      const spy = vi.spyOn(rule, 'run').mockResolvedValue(undefined);
      try {
        const response = await h.postJson(jar, '/lti/join', {
          state: stateOf(where(screen)),
          choice: 'join',
          oauth_query: query,
        });
        expect(response.status).toBe(403);
        expect((await json(response)).url).toBeUndefined();
      } finally {
        spy.mockRestore();
      }
      expect(await codesFor(learner.user.id)).toBe(0);
    });

    it('"Continue as": connects no app, and issues no code', async () => {
      const learner = await linkedAccount();
      const query = await connectedQuery(learner.user.id);
      await launchSession(learner);
      const other = await h.createUser('Someone else');
      const jar = new Jar();
      const token = await h.signIn(jar, other.id);
      const screen = await h.launch(jar, install, { sub: learner.sub });
      expect(where(screen)).toMatch(/^\/lti\/continue-as\?state=/);

      const answer = await json(
        await h.postJson(jar, '/lti/continue-as', {
          state: stateOf(where(screen)),
          oauth_query: query,
        })
      );
      expect(answer.url).toBeUndefined();
      expect(await codesFor(learner.user.id)).toBe(0);
      expect(jar.sessionToken()).toBe(token);
    });

    it.each([
      ['/lti/link/code/send', {}],
      ['/lti/link/code/verify', { code: '12345678' }],
      ['/lti/link/confirm', {}],
      ['/lti/bind', { classroomId: 'x', mode: 'lms_only' }],
    ])('%s takes no authorization query', async (path, body) => {
      const query = await connectedQuery((await linkedAccount()).user.id);
      const response = await h.postJson(new Jar(), path, {
        state: 'x',
        ...body,
        oauth_query: query,
      });
      expect(response.status).toBe(403);
    });

    it('a sign-in from the link screen: connects no app, and issues no code', async () => {
      const { user } = await linkedAccount();
      const query = await connectedQuery(user.id);
      // A learner with no link yet, on the link screen.
      const sub = `conn-new-${randomBytes(4).toString('hex')}`;
      keys.push(await h.userKey(install.platform, sub));
      await db.ltiInstall.update({
        where: { id: install.id },
        data: { prerollout_user_keys: keys },
      });
      const jar = new Jar();
      const screen = await h.launch(jar, install, { sub });
      expect(where(screen)).toMatch(/^\/lti\/link\?state=/);

      const answer = await json(
        await h.postJson(jar, '/sign-in/email', {
          email: user.email,
          password: PASSWORD,
          callbackURL: `/lti/link?state=${stateOf(where(screen))}`,
          oauth_query: query,
        })
      );
      expect(answer.url).toBeUndefined();
      expect(await codesFor(user.id)).toBe(0);
      expect(jar.sessionToken()).toBeNull();
    });
  });

  describe('the authorizing endpoints', () => {
    it('refuse a launch session, a link session and a frame copy, from the session itself', async () => {
      const learner = await linkedAccount();
      const { session } = await launchSession(learner);
      const copy = await db.session.create({
        data: {
          user_id: session.user_id,
          token: randomBytes(24).toString('base64url'),
          expires_at: session.expires_at,
          lti_classroom_id: session.lti_classroom_id,
          lti_course_link_id: session.lti_course_link_id,
          lti_user_key: session.lti_user_key,
          lti_source_session_id: session.id,
        },
      });
      const link = await db.session.create({
        data: {
          user_id: session.user_id,
          token: randomBytes(24).toString('base64url'),
          expires_at: session.expires_at,
          lti_classroom_id: session.lti_classroom_id,
          lti_link_nonce: randomBytes(16).toString('hex'),
        },
      });
      for (const id of [session.id, copy.id, link.id]) {
        for (const path of ['/oauth2/authorize', '/oauth2/consent', '/oauth2/continue']) {
          await expect(inProgress(path, id)).rejects.toMatchObject({ statusCode: 403 });
        }
      }
      // The person's own full session goes through.
      const jar = new Jar();
      const token = await h.signIn(jar, learner.user.id);
      const own = await db.session.findUniqueOrThrow({ where: { token } });
      await expect(inProgress('/oauth2/authorize', own.id)).resolves.toBeUndefined();
    });

    it('refuse a launch session the cookie names, first party and in the frame', async () => {
      const learner = await linkedAccount();
      const { jar, session } = await launchSession(learner);
      expect((await authorize(jar)).status).toBe(403);
      const framed = new Jar();
      framed.set('classmoji.lti_frame_token', jar.get('classmoji.session_token')!);
      expect(framed.frameToken()).toBe(session.token);
      expect((await authorize(framed, {}, { 'sec-fetch-dest': 'empty' })).status).toBe(403);
    });
  });

  describe('the token endpoint', () => {
    /** An authorization code stored for `session`, as the provider stores one. */
    async function codeBoundTo(session: { id: string; user_id: string }) {
      const code = randomBytes(16).toString('hex');
      await db.verification.create({
        data: {
          identifier: createHash('sha256').update(code).digest('base64url'),
          expires_at: new Date(Date.now() + 600_000),
          value: JSON.stringify({
            type: 'authorization_code',
            query: {
              ...Object.fromEntries(authorizeQuery()),
              scope: 'read write offline_access',
              resource: server.MCP_RESOURCE,
            },
            userId: session.user_id,
            sessionId: session.id,
            authTime: Date.now(),
            resource: [server.MCP_RESOURCE],
          }),
        },
      });
      return code;
    }

    it('refuses a code bound to a launch session, and takes one bound to a full session', async () => {
      const learner = await linkedAccount();
      await connectedQuery(learner.user.id);
      const { session } = await launchSession(learner);
      const refused = await redeem(await codeBoundTo(session));
      expect(refused).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
      expect(refused.body.access_token).toBeUndefined();

      const token = await h.signIn(new Jar(), learner.user.id);
      const own = await db.session.findUniqueOrThrow({ where: { token } });
      expect((await redeem(await codeBoundTo(own))).body.access_token).toBeTruthy();
    });

    it('refuses a refresh token bound to a launch session; the MCP refuses an access token naming one', async () => {
      const learner = await linkedAccount();
      await connectedQuery(learner.user.id);
      const token = await h.signIn(new Jar(), learner.user.id);
      const own = await db.session.findUniqueOrThrow({ where: { token } });
      const issued = await redeem(await codeBoundTo(own));
      const { resolveJwtAccessToken } =
        await import('../../../../apps/mcp/src/auth/jwtAccessToken.ts');
      await expect(resolveJwtAccessToken(issued.body.access_token!)).resolves.toMatchObject({
        userId: learner.user.id,
      });

      // The same grant, its session now one a launch opened.
      await db.session.update({
        where: { id: own.id },
        data: { lti_classroom_id: classroom.id },
      });
      await expect(resolveJwtAccessToken(issued.body.access_token!)).rejects.toMatchObject({
        name: 'UnauthorizedError',
      });
      const refresh = { grant_type: 'refresh_token', refresh_token: issued.body.refresh_token! };
      expect(await exchange(refresh)).toMatchObject({
        status: 400,
        body: { error: 'invalid_grant' },
      });
      await db.session.update({ where: { id: own.id }, data: { lti_classroom_id: null } });
      expect((await exchange(refresh)).body.access_token).toBeTruthy();
    });
  });
});
