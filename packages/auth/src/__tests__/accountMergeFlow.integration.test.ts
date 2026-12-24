/**
 * The account merge's requests (../accountMergeFlow.ts) on a REAL Postgres,
 * end to end: start, Github's answer on better-auth's callback address,
 * preview, confirm. Only the session read and Github itself are stood in.
 *
 * The proof is bound to the session that started it; nothing is asked of
 * Github for a state that is not that session's; a "View as" session starts,
 * proves and merges nothing.
 *
 * SAFETY: fixtures are namespaced with a fresh uuid and deleted in afterAll.
 * Skipped unless DATABASE_URL names a LOCAL, non-shared database.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import getPrisma from '@classmoji/database';

type StoodInSession = { userId: string; sessionId: string; impersonatedBy?: string } | null;
const signedIn = vi.hoisted(() => ({
  // What the cookie cache says, and what the session's row says.
  cached: null as StoodInSession,
  stored: null as StoodInSession,
}));
vi.mock('better-auth', () => ({
  betterAuth: () => ({
    api: {
      getSession: async ({ query }: { query?: { disableCookieCache?: boolean } }) => {
        const read = query?.disableCookieCache ? signedIn.stored : signedIn.cached;
        return read
          ? {
              user: { id: read.userId },
              session: {
                id: read.sessionId,
                userId: read.userId,
                impersonatedBy: read.impersonatedBy,
              },
            }
          : null;
      },
    },
  }),
}));

/** Stands in for the merge itself, when a test needs it to fail. */
const hooks = vi.hoisted(() => ({ applyMerge: null as null | (() => never) }));
vi.mock('../accountMerge.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../accountMerge.ts')>();
  return {
    ...actual,
    applyMerge: (...args: Parameters<typeof actual.applyMerge>) =>
      hooks.applyMerge ? hooks.applyMerge() : actual.applyMerge(...args),
  };
});

const { confirmGithubMerge, finishGithubMergeProof, previewGithubMerge, startGithubMergeProof } =
  await import('../accountMergeFlow.ts');
const { githubAccountForCode } = await import('../accountMerge.ts');

const DATABASE_URL = process.env.DATABASE_URL ?? '';
const RUN =
  /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL) && !/\/classmoji(\?|$)/.test(DATABASE_URL);

const ORIGIN = 'https://app.merge.test';
const CALLBACK = `${ORIGIN}/api/auth/callback/github`;

/** Github, answering a code with the account it was issued for. */
const githubAnswering = (accounts: Record<string, number | null>) =>
  vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === 'https://github.com/login/oauth/access_token') {
      const { code } = JSON.parse(String(init?.body)) as { code: string };
      return Response.json(
        code in accounts
          ? { access_token: `token-for-${code}` }
          : { error: 'bad_verification_code' }
      );
    }
    if (url === 'https://api.github.com/user') {
      const code = String(new Headers(init?.headers).get('authorization')).replace(
        'Bearer token-for-',
        ''
      );
      const id = accounts[code];
      return id ? Response.json({ id, login: 'whoever' }) : new Response('{}', { status: 401 });
    }
    throw new Error(`unexpected request to ${url}`);
  });

describe('asking Github which account a code is for', () => {
  const ask = (fetch: typeof globalThis.fetch) =>
    githubAccountForCode({
      code: 'c',
      clientId: 'id',
      clientSecret: 'secret',
      redirectUri: CALLBACK,
      fetch,
    });

  it('returns the id Github names, sending the secret only to Github', async () => {
    const fetch = githubAnswering({ c: 4242 });
    expect(await ask(fetch as never)).toBe('4242');
    expect(fetch.mock.calls.map(call => String(call[0]))).toEqual([
      'https://github.com/login/oauth/access_token',
      'https://api.github.com/user',
    ]);
    expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).toEqual({
      client_id: 'id',
      client_secret: 'secret',
      code: 'c',
      redirect_uri: CALLBACK,
    });
  });

  it.each([
    ['a code Github refuses', async () => Response.json({ error: 'bad_verification_code' })],
    ['an error answer', async () => new Response('no', { status: 500 })],
    ['no answer', async () => Promise.reject(new Error('network'))],
    [
      'an account with no number for an id',
      async (url: unknown) =>
        Response.json(
          String(url).includes('access_token') ? { access_token: 't' } : { id: '4242' }
        ),
    ],
    [
      'a login without an id',
      async (url: unknown) =>
        Response.json(
          String(url).includes('access_token') ? { access_token: 't' } : { login: 'x' }
        ),
    ],
  ])('names no account for %s', async (_label, answer) => {
    expect(await ask(answer as never)).toBeNull();
  });
});

describe.skipIf(!RUN)('account merge requests (integration)', () => {
  const prisma = RUN ? getPrisma() : (undefined as never);
  const suite = randomUUID().slice(0, 8);
  const userIds: string[] = [];
  let githubSeq = 880_000_000 + Math.floor(Math.random() * 9_000_000);
  const env = { ...process.env };

  beforeEach(() => {
    process.env.WEBAPP_URL = ORIGIN;
    process.env.GITHUB_CLIENT_ID = 'client-id';
    process.env.GITHUB_CLIENT_SECRET = 'client-secret';
  });
  afterEach(() => {
    process.env = { ...env };
    vi.unstubAllGlobals();
    signedIn.cached = signedIn.stored = null;
  });
  afterAll(async () => {
    await prisma.platformAuditLog.deleteMany({ where: { target_id: { in: userIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  const person = async (label: string) => {
    const user = await prisma.user.create({
      data: {
        email: `${label}-${randomUUID().slice(0, 6)}-${suite}@mergeflow.test`,
        emailVerified: true,
        sessions: { create: { token: randomUUID(), expires_at: new Date(Date.now() + 3_600_000) } },
      },
      include: { sessions: true },
    });
    userIds.push(user.id);
    return { userId: user.id, sessionId: user.sessions[0]!.id };
  };
  const withGithub = async (label: string) => {
    const who = await person(label);
    const github = githubSeq++;
    await prisma.account.create({
      data: {
        user_id: who.userId,
        provider_id: 'github',
        account_id: String(github),
        username: `gh-${github}`,
      },
    });
    return { ...who, github };
  };
  const signIn = (who: StoodInSession) => {
    signedIn.cached = signedIn.stored = who;
  };
  const get = (path: string) => new Request(`${ORIGIN}${path}`);
  const STATE_COOKIE = '__Host-classmoji.merge_state';
  const start = async (returnTo: 'settings' | 'picker' = 'settings') => {
    const started = await startGithubMergeProof(get('/api/account-merge'), returnTo);
    if (!('url' in started)) throw new Error('not started');
    return new URL(started.url);
  };
  /** The browser that started holds the state in a host-only cookie; `held` is what this one holds. */
  const answer = (state: string, code: string | null = 'code', held: string | null = state) =>
    finishGithubMergeProof(
      new Request(
        `${ORIGIN}/api/auth/callback/github?state=${encodeURIComponent(state)}${code ? `&code=${code}` : '&error=access_denied'}`,
        { headers: held === null ? {} : { cookie: `other=1; ${STATE_COOKIE}=${held}` } }
      )
    );
  const location = (response: Response | null) => response?.headers.get('location');

  it('sends the person to Github with a state of ours and the registered callback', async () => {
    signIn(await person('me'));
    const url = await start();
    expect(url.origin + url.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(url.searchParams.get('client_id')).toBe('client-id');
    expect(url.searchParams.get('redirect_uri')).toBe(CALLBACK);
    expect(url.searchParams.get('state')).toMatch(/^cmerge\.[\w-]{43}$/);
    // Github asks which account each time.
    expect(url.searchParams.get('prompt')).toBe('select_account');
    expect(url.toString()).not.toContain('client-secret');
  });

  it("leaves better-auth's own callbacks and every other request alone", async () => {
    signIn(await person('me'));
    const fetch = githubAnswering({});
    vi.stubGlobal('fetch', fetch);
    const state = (await start()).searchParams.get('state')!;

    expect(await answer('a-state-of-better-auths')).toBeNull();
    expect(await finishGithubMergeProof(get('/api/auth/callback/github?code=code'))).toBeNull();
    expect(
      await finishGithubMergeProof(get(`/api/auth/callback/gitlab?state=${state}&code=code`))
    ).toBeNull();
    expect(await finishGithubMergeProof(get(`/api/auth/sign-in/social?state=${state}`))).toBeNull();
    expect(
      await finishGithubMergeProof(
        new Request(`${ORIGIN}/api/auth/callback/github?state=${state}&code=code`, {
          method: 'POST',
        })
      )
    ).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('merges an empty old account through the whole round trip, once', async () => {
    const me = await person('me');
    const old = await withGithub('old');
    signIn(me);
    vi.stubGlobal('fetch', githubAnswering({ code: old.github }));

    const state = (await start('picker')).searchParams.get('state')!;
    expect(location(await answer(state))).toBe('/select-organization?merge=ready');
    // The same answer again is not taken.
    expect(location(await answer(state))).toBe('/settings/connections?merge=expired');

    expect(await previewGithubMerge(get('/api/account-merge'))).toMatchObject({
      status: 'ready',
      github: `gh-${old.github}`,
    });
    expect(await confirmGithubMerge(get('/api/account-merge'), '/api/account-merge')).toEqual({
      merged: true,
      github: `gh-${old.github}`,
    });
    expect(await prisma.user.findUnique({ where: { id: old.userId } })).toBeNull();
    expect(
      await prisma.account.count({ where: { user_id: me.userId, account_id: String(old.github) } })
    ).toBe(1);
    expect(await confirmGithubMerge(get('/api/account-merge'), '/api/account-merge')).toEqual({
      merged: false,
      reason: 'no_proof',
    });
  });

  it("takes no answer in another person's session, and asks Github nothing for it", async () => {
    const me = await person('me');
    const old = await withGithub('old');
    const intruder = await person('intruder');
    const fetch = githubAnswering({ code: old.github });
    vi.stubGlobal('fetch', fetch);

    signIn(me);
    const state = (await start()).searchParams.get('state')!;
    // The address Github would send the person to, opened in another session.
    signIn(intruder);
    expect(location(await answer(state))).toBe('/settings/connections?merge=expired');
    expect(fetch).not.toHaveBeenCalled();
    expect(await previewGithubMerge(get('/api/account-merge'))).toEqual({
      status: 'refused',
      reason: 'no_proof',
    });
    signIn(null);
    expect(location(await answer(state))).toBe('/settings/connections?merge=expired');
    expect(fetch).not.toHaveBeenCalled();

    // The session that started it still can.
    signIn(me);
    expect(location(await answer(state))).toBe('/settings/connections?merge=ready');
  });

  it('takes an answer only in the browser that started it', async () => {
    const me = await person('me');
    const old = await withGithub('old');
    signIn(me);
    const fetch = githubAnswering({ code: old.github });
    vi.stubGlobal('fetch', fetch);

    const started = await startGithubMergeProof(get('/api/account-merge'), 'settings');
    if (!('url' in started)) throw new Error('not started');
    const state = new URL(started.url).searchParams.get('state')!;
    expect(started.cookie).toBe(
      `${STATE_COOKIE}=${state}; Path=/; Max-Age=600; HttpOnly; SameSite=Lax; Secure`
    );

    // The same session's cookie in a browser that did not start it: no state
    // cookie, or one for another sign-in.
    for (const held of [null, 'cmerge.another', `${state}x`]) {
      const refused = await answer(state, 'code', held);
      expect(location(refused)).toBe('/settings/connections?merge=expired');
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(await previewGithubMerge(get('/api/account-merge'))).toEqual({
      status: 'refused',
      reason: 'no_proof',
    });

    // The state was not spent by them, and the cookie is cleared once it is.
    const taken = await answer(state);
    expect(location(taken)).toBe('/settings/connections?merge=ready');
    expect(taken?.headers.get('set-cookie')).toContain(`${STATE_COOKIE}=; Path=/; Max-Age=0`);
  });

  it('keeps no proof when Github names no account or the person cancels', async () => {
    const me = await person('me');
    signIn(me);
    vi.stubGlobal('fetch', githubAnswering({}));

    expect(location(await answer((await start()).searchParams.get('state')!))).toBe(
      '/settings/connections?merge=failed'
    );
    expect(location(await answer((await start('picker')).searchParams.get('state')!, null))).toBe(
      '/select-organization?merge=cancelled'
    );
    expect(await prisma.accountMergeProof.count({ where: { user_id: me.userId } })).toBe(0);
  });

  it.each([
    ['both reads', true, true],
    ['the cookie cache only', true, false],
    ['the session row only', false, true],
  ])('does nothing while viewing as someone, by %s', async (_label, cached, stored) => {
    const me = await person('me');
    const old = await withGithub('old');
    const fetch = githubAnswering({ code: old.github });
    vi.stubGlobal('fetch', fetch);

    const viewAs = () => {
      signedIn.cached = { ...me, ...(cached ? { impersonatedBy: 'an-admin' } : {}) };
      signedIn.stored = { ...me, ...(stored ? { impersonatedBy: 'an-admin' } : {}) };
    };

    // A sign-in the person began themselves, before an admin viewed as them.
    signIn(me);
    const pending = (await start()).searchParams.get('state')!;
    viewAs();
    expect(await startGithubMergeProof(get('/api/account-merge'), 'settings')).toEqual({
      refused: 'viewing_as',
    });
    expect(location(await answer(pending))).toBe('/settings/connections?merge=expired');
    expect(fetch).not.toHaveBeenCalled();

    // The person finishes it: a ready proof. Viewing as them cannot use it.
    signIn(me);
    expect(location(await answer(pending))).toBe('/settings/connections?merge=ready');
    viewAs();
    expect(await previewGithubMerge(get('/api/account-merge'))).toEqual({
      status: 'refused',
      reason: 'viewing_as',
    });
    expect(await confirmGithubMerge(get('/api/account-merge'), '/api/account-merge')).toEqual({
      merged: false,
      reason: 'viewing_as',
    });
    expect(await prisma.user.count({ where: { id: old.userId } })).toBe(1);
  });

  it('tells the person nothing was changed when the merge fails, and changes nothing', async () => {
    const me = await person('me');
    const old = await withGithub('old');
    signIn(me);
    vi.stubGlobal('fetch', githubAnswering({ code: old.github }));
    await answer((await start()).searchParams.get('state')!);

    hooks.applyMerge = () => {
      throw new Error('deadlock detected');
    };
    expect(await confirmGithubMerge(get('/api/account-merge'), '/api/account-merge')).toEqual({
      merged: false,
      reason: 'error',
    });
    hooks.applyMerge = null;
    expect(await prisma.user.count({ where: { id: old.userId } })).toBe(1);
    // The proof was not used up.
    expect(await previewGithubMerge(get('/api/account-merge'))).toMatchObject({ status: 'ready' });
  });

  it('does nothing for a signed-out request', async () => {
    expect(await startGithubMergeProof(get('/api/account-merge'), 'settings')).toEqual({
      refused: 'signed_out',
    });
    expect(await confirmGithubMerge(get('/api/account-merge'), '/api/account-merge')).toEqual({
      merged: false,
      reason: 'signed_out',
    });
  });
});
