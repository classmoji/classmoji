/**
 * The link screen's better-auth rules (./lti/linkHooks.ts) on the provider
 * path, which the real-database suite can't drive (Github and Gitlab): the
 * sign-in carries the state in the OAuth state's server context only when the
 * cookie holds it; the callback is stamped only when that server context and
 * the cookie agree, and makes no new account.
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';

const oauth = vi.hoisted(() => ({
  added: [] as Record<string, unknown>[],
  state: null as null | { serverContext?: Record<string, unknown> },
}));
vi.mock('better-auth/api', async importOriginal => ({
  ...(await importOriginal<typeof import('better-auth/api')>()),
  addOAuthServerContext: vi.fn(async (values: Record<string, unknown>) => {
    oauth.added.push(values);
  }),
  getOAuthState: vi.fn(async () => oauth.state),
}));

const STATE = 'S'.repeat(32);
const NONCE = 'N'.repeat(43);
const live = vi.hoisted(() => ({ ok: true }));
const typed = vi.hoisted(() => [] as unknown[]);
vi.mock('@classmoji/services/lti-link', () => ({
  parseLinkCookie: (value: string | null) => {
    const [stateId, nonce] = (value ?? '').split('.');
    return stateId && nonce ? { stateId, nonce } : null;
  },
  readLink: vi.fn(async () => (live.ok ? { classroomId: 'c' } : null)),
  noteTypedAddress: vi.fn(async (_s: string, _n: string, address: unknown) => {
    typed.push(address);
    return live.ok ? 'noted' : 'gone';
  }),
  linkStamp: vi.fn(async () =>
    live.ok
      ? {
          lti_classroom_id: 'c',
          lti_course_link_id: 'l',
          lti_user_key: 'k',
          lti_link_nonce: 'mark',
          expiresAt: new Date(),
        }
      : null
  ),
}));

const { linkSignInRule, linkStampFor, linkStateOfCallback, refusesNewLinkUser } =
  await import('../lti/linkHooks.ts');

const withCookie = (value: string) => new Headers({ cookie: `classmoji.lti_link=${value}` });
const callbackURL = `/lti/link?state=${STATE}`;

describe('link screen rules', () => {
  beforeEach(() => {
    oauth.added = [];
    oauth.state = null;
    live.ok = true;
  });

  it('reads the link state of a callbackURL, on any origin and spelling', () => {
    expect(linkStateOfCallback(callbackURL)).toBe(STATE);
    expect(linkStateOfCallback(`https://elsewhere.example/LTI/link/?state=${STATE}`)).toBe(STATE);
    expect(linkStateOfCallback('/lti/link')).toBe('');
    expect(linkStateOfCallback('/student/x')).toBeNull();
    expect(linkStateOfCallback(undefined)).toBeNull();
  });

  it('a Github sign-in naming the cookie’s state carries it in the server context', async () => {
    await linkSignInRule({
      path: '/sign-in/social',
      headers: withCookie(`${STATE}.${NONCE}`),
      body: { provider: 'github', callbackURL },
    });
    expect(oauth.added).toEqual([{ ltiLink: STATE }]);
  });

  it('an email sign-up naming the cookie’s state records the address it typed', async () => {
    typed.length = 0;
    await linkSignInRule({
      path: '/sign-up/email',
      headers: withCookie(`${STATE}.${NONCE}`),
      body: { email: 'New@School.example', callbackURL },
    });
    expect(typed).toEqual(['New@School.example']);
    expect(oauth.added).toEqual([]);
  });

  it('refuses a sign-in naming another state, no cookie, a gone state, and any sign-up', async () => {
    const other = 'T'.repeat(32);
    await expect(
      linkSignInRule({
        path: '/sign-in/social',
        headers: withCookie(`${other}.${NONCE}`),
        body: { callbackURL },
      })
    ).rejects.toThrow(/expired/);
    await expect(
      linkSignInRule({
        path: '/gitlab-instance/sign-in',
        headers: new Headers(),
        body: { callbackURL },
      })
    ).rejects.toThrow(/expired/);
    live.ok = false;
    await expect(
      linkSignInRule({
        path: '/sign-in/email',
        headers: withCookie(`${STATE}.${NONCE}`),
        body: { callbackURL },
      })
    ).rejects.toThrow(/expired/);
    await expect(
      linkSignInRule({
        path: '/sign-up/email',
        headers: withCookie(`${STATE}.${NONCE}`),
        body: { email: 'a@b.example', callbackURL },
      })
    ).rejects.toThrow(/expired/);
    expect(oauth.added).toEqual([]);
  });

  it('a sign-in that names no link screen is left alone', async () => {
    await linkSignInRule({ path: '/sign-in/social', headers: new Headers(), body: {} });
    expect(oauth.added).toEqual([]);
  });

  it('stamps a provider callback only when its server context and the cookie agree', async () => {
    oauth.state = { serverContext: { ltiLink: STATE } };
    const stamp = await linkStampFor(
      { path: '/callback/:id', headers: withCookie(`${STATE}.${NONCE}`) },
      { impersonated: false }
    );
    expect(stamp?.lti_link_nonce).toBe('mark');
    // The cookie names another state: refused, never a full session.
    await expect(
      linkStampFor(
        { path: '/callback/:id', headers: withCookie(`${'T'.repeat(32)}.${NONCE}`) },
        { impersonated: false }
      )
    ).rejects.toThrow(/expired/);
    // No link in the server context: an ordinary sign-in.
    oauth.state = { serverContext: {} };
    expect(
      await linkStampFor(
        { path: '/callback/:id', headers: withCookie(`${STATE}.${NONCE}`) },
        { impersonated: false }
      )
    ).toBeNull();
    // View as is never stamped.
    oauth.state = { serverContext: { ltiLink: STATE } };
    expect(
      await linkStampFor(
        { path: '/callback/:id', headers: withCookie(`${STATE}.${NONCE}`) },
        { impersonated: true }
      )
    ).toBeNull();
  });

  it('a link-screen provider sign-in makes no new account', async () => {
    oauth.state = { serverContext: { ltiLink: STATE } };
    expect(await refusesNewLinkUser({ path: '/callback/:id' })).toBe(true);
    expect(await refusesNewLinkUser({ path: '/gitlab-instance/callback' })).toBe(true);
    oauth.state = { serverContext: {} };
    expect(await refusesNewLinkUser({ path: '/callback/:id' })).toBe(false);
    // The email sign-up is the create path: it makes one.
    expect(await refusesNewLinkUser({ path: '/sign-up/email', body: { callbackURL } })).toBe(false);
    expect(await refusesNewLinkUser({ path: '/sign-in/email', body: { callbackURL } })).toBe(true);
  });
});
