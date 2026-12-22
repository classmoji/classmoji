/**
 * The link screen's Github and Gitlab sign-in, end to end, on a real database
 * through the real handlers and the real exported `auth`, with stub
 * providers (their token and user endpoints answered by a stub `fetch`):
 *  - the sign-in from the link screen, the provider's callback, and the
 *    session it makes, stamped as the state's link session; then the code,
 *    the confirm and the class;
 *  - a callback in a browser whose cookie holds no link state is refused
 *    (the link has expired) and makes no session;
 *  - a provider account that belongs to no one is refused (no account uses
 *    this sign-in) and makes no new account there;
 *  - each refusal answers the browser with a redirect to the link screen,
 *    naming the refusal's fixed code (`?error=`), and sets no session cookie.
 *
 *   DATABASE_URL=postgresql://…@localhost:5432/<scratch> npx vitest run src/__tests__/ltiLinkProvider.integration.test.ts
 */

import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Jar, makeHarness, RUN, WEBAPP, type FakeInstall } from './ltiHarness.ts';

// The providers are registered from these when the auth module loads.
const savedEnv = vi.hoisted(() => {
  const names = [
    'GITHUB_CLIENT_ID',
    'GITHUB_CLIENT_SECRET',
    'GITLAB_CLIENT_ID',
    'GITLAB_CLIENT_SECRET',
    'GITLAB_ISSUER',
  ];
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
  process.env.GITHUB_CLIENT_ID = 'stub-github-client';
  process.env.GITHUB_CLIENT_SECRET = 'stub-github-secret';
  process.env.GITLAB_CLIENT_ID = 'stub-gitlab-client';
  process.env.GITLAB_CLIENT_SECRET = 'stub-gitlab-secret';
  delete process.env.GITLAB_ISSUER;
  return saved;
});

const keysByUrl = vi.hoisted(() => new Map<string, unknown>());
vi.mock('@classmoji/services/lti-fetch', async importOriginal => ({
  ...(await importOriginal<typeof import('@classmoji/services/lti-fetch')>()),
  ltiFetchJson: vi.fn(async (url: string) => {
    const keys = keysByUrl.get(url);
    if (!keys) throw new Error('unreachable');
    return keys;
  }),
}));

// Codes go out through Trigger's `send_email`: stand in for the client.
const trigger = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({ id: 'run_1' })));
vi.mock('@trigger.dev/sdk', async importOriginal => {
  const real = await importOriginal<typeof import('@trigger.dev/sdk')>();
  return { ...real, tasks: { ...real.tasks, trigger } };
});

/** What the stub providers answer for the next callback. */
const profiles = {
  github: { id: 0, login: '', email: '', name: 'Linker' },
  gitlab: { id: 0, username: '', email: '', name: 'Linker', state: 'active', email_verified: true },
};

const realFetch = globalThis.fetch;
const stubFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const answer = (body: unknown) => Response.json(body);
  switch (url.split('?')[0]) {
    case 'https://github.com/login/oauth/access_token':
      return answer({ access_token: 'stub-gh-token', token_type: 'bearer', scope: '' });
    case 'https://api.github.com/user':
      return answer(profiles.github);
    case 'https://api.github.com/user/emails':
      return answer([{ email: profiles.github.email, primary: true, verified: true }]);
    case 'https://gitlab.com/oauth/token':
      return answer({ access_token: 'stub-gl-token', token_type: 'bearer' });
    case 'https://gitlab.com/api/v4/user':
      return answer(profiles.gitlab);
    default:
      return realFetch(input, init);
  }
};

describe.skipIf(!RUN)('LTI link screen: provider sign-in (real database)', async () => {
  const h = makeHarness(keysByUrl);
  const { db } = await h.m();
  const ltiLink = await import('@classmoji/services/lti-link');
  const hooks = await import('../lti/linkHooks.ts');

  let owner: { id: string };
  let install: FakeInstall;
  let classroom: { id: string };
  const SUBS: string[] = [];

  beforeAll(async () => {
    vi.stubGlobal('fetch', stubFetch);
    owner = await h.createUser('Provider owner');
    const platform = await h.createPlatform({ kind: 'canvas' });
    install = await h.createInstall(platform, { registeredBy: owner.id });
    classroom = await h.createClassroom(owner.id, { mode: 'classmoji' });
    await h.createLink(install, classroom.id, {
      courseKey: (await h.claimsFor(install)).courseKey,
      boundBy: owner.id,
      mode: 'classmoji',
    });
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    await h.cleanup();
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  const where = (response: Response) => response.headers.get('location') ?? '';

  /** A fresh learner's link screen: the jar, its state id and nonce. */
  async function linkScreen(options: { legacyUserId?: string } = {}) {
    const sub = `prov-${randomBytes(4).toString('hex')}`;
    SUBS.push(await h.userKey(install.platform, sub));
    await db.ltiInstall.update({ where: { id: install.id }, data: { prerollout_user_keys: SUBS } });
    const jar = new Jar();
    const response = await h.launch(jar, install, { sub, ...options });
    expect(where(response)).toMatch(/^\/lti\/link\?state=/);
    const stateId = new URL(where(response), WEBAPP).searchParams.get('state')!;
    const cookie = ltiLink.parseLinkCookie(
      decodeURIComponent(jar.get('classmoji.lti_link') ?? '')
    )!;
    return { jar, stateId, nonce: cookie.nonce, sub };
  }

  /** A Classmoji account (address verified) that signs in with `provider` as `accountId`. */
  async function providerAccount(provider: 'github' | 'gitlab', accountId: string, login: string) {
    const user = await h.createUser('Linker');
    await db.user.update({ where: { id: user.id }, data: { emailVerified: true } });
    await db.account.create({
      data: { user_id: user.id, provider_id: provider, account_id: accountId, username: login },
    });
    return db.user.findUniqueOrThrow({ where: { id: user.id } });
  }

  /** The provider sign-in from the link screen, then its callback; answers the callback. */
  async function signInWith(
    provider: 'github' | 'gitlab',
    jar: Jar,
    stateId: string,
    beforeCallback?: () => void
  ) {
    const callbackURL = `/lti/link?state=${stateId}`;
    const started = await h.postJson(jar, '/sign-in/social', {
      provider,
      callbackURL,
      errorCallbackURL: callbackURL,
    });
    expect(started.status).toBe(200);
    const { url } = (await started.json()) as { url: string };
    const oauthState = new URL(url).searchParams.get('state');
    expect(oauthState).toBeTruthy();
    beforeCallback?.();
    return h.follow(jar, `/api/auth/callback/${provider}?code=stub-code&state=${oauthState}`);
  }

  function lastCodeTo(to: string) {
    const call = trigger.mock.calls
      .filter(c => c[0] === 'send_email' && (c[1] as { to: string }).to === to)
      .at(-1);
    const html = (call?.[1] as { html?: string } | undefined)?.html ?? '';
    return /letter-spacing:6px;">(\d{8})</.exec(html)?.[1] ?? null;
  }

  const json = async (response: Response) => (await response.json()) as Record<string, unknown>;
  const setCookies = (response: Response) => response.headers.getSetCookie();

  it.each(['github', 'gitlab'] as const)(
    '%s: the callback makes the link session, and the account links',
    async provider => {
      const id = 100_000 + Math.floor(Math.random() * 1_000_000);
      const login = `${provider}-${randomBytes(3).toString('hex')}`;
      const user = await providerAccount(provider, String(id), login);
      if (provider === 'github')
        profiles.github = { ...profiles.github, id, login, email: user.email! };
      else profiles.gitlab = { ...profiles.gitlab, id, username: login, email: user.email! };

      const { jar, stateId, nonce, sub } = await linkScreen();
      const callback = await signInWith(provider, jar, stateId);
      expect(where(callback)).toBe(`/lti/link?state=${stateId}`);
      const row = await db.session.findUniqueOrThrow({ where: { token: jar.sessionToken()! } });
      expect(row.user_id).toBe(user.id);
      expect(row.lti_link_nonce).toBe(ltiLink.linkSessionMark(nonce));
      expect(row.lti_classroom_id).toBe(classroom.id);

      const sent = await json(await h.postJson(jar, '/lti/link/code/send', { state: stateId }));
      expect(sent.sent).toBe(true);
      const verified = await json(
        await h.postJson(jar, '/lti/link/code/verify', {
          state: stateId,
          code: lastCodeTo(user.email!),
        })
      );
      expect(verified).toEqual({ verified: true });
      const opened = await json(await h.postJson(jar, '/lti/link/confirm', { state: stateId }));
      expect(String(opened.redirect)).toMatch(/^\/student\//);
      const key = await h.userKey(install.platform, sub);
      expect(
        await db.ltiClassroomIdentity.count({
          where: { classroom_id: classroom.id, user_key: key, user_id: user.id },
        })
      ).toBe(1);
    }
  );

  it.each(['github', 'gitlab'] as const)(
    '%s: a launch whose login names another LMS user links once its name is typed',
    async provider => {
      const id = 100_000 + Math.floor(Math.random() * 1_000_000);
      const login = `${provider}-${randomBytes(3).toString('hex')}`;
      const user = await providerAccount(provider, String(id), login);
      if (provider === 'github')
        profiles.github = { ...profiles.github, id, login, email: user.email! };
      else profiles.gitlab = { ...profiles.gitlab, id, username: login, email: user.email! };
      const { jar, stateId } = await linkScreen({ legacyUserId: 'someone-else' });
      await signInWith(provider, jar, stateId);
      await h.postJson(jar, '/lti/link/code/send', { state: stateId });
      await h.postJson(jar, '/lti/link/code/verify', {
        state: stateId,
        code: lastCodeTo(user.email!),
      });
      expect(await json(await h.postJson(jar, '/lti/link/confirm', { state: stateId }))).toEqual(
        expect.objectContaining({ refused: 'wrong_name', final: false })
      );
      expect(await db.ltiClassroomIdentity.count({ where: { user_id: user.id } })).toBe(0);
      const opened = await json(
        await h.postJson(jar, '/lti/link/confirm', { state: stateId, lmsName: 'ada learner' })
      );
      expect(String(opened.redirect)).toMatch(/^\/student\//);
      expect(await db.ltiClassroomIdentity.count({ where: { user_id: user.id } })).toBe(1);
    }
  );

  it('a callback in a browser whose cookie holds no link state makes no session', async () => {
    const id = 100_000 + Math.floor(Math.random() * 1_000_000);
    const login = `gh-${randomBytes(3).toString('hex')}`;
    const user = await providerAccount('github', String(id), login);
    profiles.github = { ...profiles.github, id, login, email: user.email! };
    const { jar, stateId } = await linkScreen();
    // The link cookie gone before the callback (another browser, or cleared).
    const callback = await signInWith('github', jar, stateId, () =>
      jar.set('classmoji.lti_link', '')
    );
    // Back to the link screen with the refusal's code; no cookie at all.
    expect(callback.status).toBe(302);
    expect(where(callback)).toBe(
      `/lti/link?state=${stateId}&error=${hooks.LINK_CALLBACK_ERRORS.expired}`
    );
    expect(setCookies(callback)).toEqual([]);
    expect(jar.sessionToken()).toBeNull();
    expect(await db.session.count({ where: { user_id: user.id } })).toBe(0);
  });

  it('a provider account that belongs to no one makes no new account', async () => {
    const id = 100_000 + Math.floor(Math.random() * 1_000_000);
    const email = `nobody-${randomBytes(3).toString('hex')}@example.test`;
    profiles.github = { ...profiles.github, id, login: `nobody-${id}`, email };
    const { jar, stateId } = await linkScreen();
    const callback = await signInWith('github', jar, stateId);
    expect(callback.status).toBe(302);
    expect(where(callback)).toBe(
      `/lti/link?state=${stateId}&error=${hooks.LINK_CALLBACK_ERRORS.no_sign_up}`
    );
    expect(setCookies(callback)).toEqual([]);
    expect(jar.sessionToken()).toBeNull();
    expect(await db.user.count({ where: { email } })).toBe(0);
    expect(
      await db.account.count({ where: { provider_id: 'github', account_id: String(id) } })
    ).toBe(0);

    // The same browser signs in again with an account that has this sign-in.
    const otherId = id + 1;
    const login = `gh-${randomBytes(3).toString('hex')}`;
    const user = await providerAccount('github', String(otherId), login);
    profiles.github = { ...profiles.github, id: otherId, login, email: user.email! };
    const retried = await signInWith('github', jar, stateId);
    expect(where(retried)).toBe(`/lti/link?state=${stateId}`);
    const session = await db.session.findUniqueOrThrow({ where: { token: jar.sessionToken()! } });
    expect(session.user_id).toBe(user.id);
  });
});
