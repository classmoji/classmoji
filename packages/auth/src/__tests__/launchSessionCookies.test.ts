/**
 * A launch session's cookies are cross-site: `SameSite=None; Secure` with
 * better-auth's Domain, on the LTI helper's set and on the after-hook's re-set
 * (`fixConfinedCookies`). Every other session keeps better-auth's attributes:
 * a full session (a sign-in, a refresh, View as) and a link session (the LTI
 * link screen's sign-in). On plain http (a local webapp) nothing is
 * `SameSite=None`, since browsers refuse it without Secure. Inside the LMS
 * frame a launch session has its own cookie (`lti_frame_token`, Partitioned),
 * and a request carrying it gets its session cookies written to that cookie
 * only.
 */
import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

const rows = vi.hoisted(
  () =>
    new Map<
      string,
      { lti_classroom_id: string | null; lti_link_nonce: string | null; impersonatedBy?: string }
    >()
);
vi.mock('@classmoji/database', () => ({
  default: () => ({
    session: {
      findUnique: async ({ where }: { where: { token: string } }) => rows.get(where.token) ?? null,
      findMany: async ({ where }: { where: { token: { in: string[] } } }) =>
        where.token.in.filter(token => rows.get(token)?.lti_classroom_id).map(token => ({ token })),
    },
  }),
}));

const { fixConfinedCookies } = await import('../lti/confinedHooks.ts');
const { launchSessionCookieAttributes, setConfinedSessionCookies } =
  await import('../lti/plugin.ts');

const SECRET = 'launch-session-cookies-test-secret-32chars!';
const DOMAIN = '.classmoji.example';
const LAUNCH = 'LaunchSessionTokenAbcdef12';
const LINK = 'LinkSessionTokenAbcdefgh12';
const FULL = 'FullSessionTokenAbcdefgh12';
const VIEW_AS = 'ViewAsSessionTokenAbcdef12';
rows.set(LAUNCH, { lti_classroom_id: 'class-1', lti_link_nonce: null });
rows.set(LINK, { lti_classroom_id: 'class-1', lti_link_nonce: 'mark' });
rows.set(FULL, { lti_classroom_id: null, lti_link_nonce: null });
rows.set(VIEW_AS, { lti_classroom_id: null, lti_link_nonce: null, impersonatedBy: 'admin-1' });

/** better-auth's attributes for a deployment, Secure or not. */
function authCookies(secure: boolean) {
  const base = { path: '/', httpOnly: true, sameSite: 'lax', secure, domain: DOMAIN };
  const prefix = secure ? '__Secure-' : '';
  return {
    sessionToken: {
      name: `${prefix}classmoji.session_token`,
      attributes: { ...base, maxAge: 604800 },
    },
    sessionData: { name: `${prefix}classmoji.session_data`, attributes: { ...base, maxAge: 300 } },
    dontRememberToken: { name: `${prefix}classmoji.dont_remember`, attributes: { ...base } },
  };
}

/** A serialized Set-Cookie entry, as better-call writes it. */
function serialize(name: string, value: string, attributes: Record<string, unknown>) {
  const parts = [`${name}=${value}`];
  if (attributes.maxAge !== undefined) parts.push(`Max-Age=${attributes.maxAge}`);
  if (attributes.domain) parts.push(`Domain=${attributes.domain}`);
  if (attributes.path) parts.push(`Path=${attributes.path}`);
  if (attributes.httpOnly) parts.push('HttpOnly');
  if (attributes.secure) parts.push('Secure');
  if (attributes.sameSite) {
    const s = String(attributes.sameSite);
    parts.push(`SameSite=${s.charAt(0).toUpperCase()}${s.slice(1)}`);
  }
  if (attributes.partitioned) parts.push('Partitioned');
  return parts.join('; ');
}

/** A hook or endpoint context whose response already carries `entries`; `cookie` is the request's. */
function context(secure: boolean, entries: string[] = [], cookie?: string) {
  const responseHeaders = new Headers();
  for (const entry of entries) responseHeaders.append('set-cookie', entry);
  const cookies = authCookies(secure);
  const set = (name: string, value: string, attributes: Record<string, unknown> = {}) => {
    responseHeaders.append('set-cookie', serialize(name, value, attributes));
  };
  return {
    responseHeaders,
    ctx: {
      path: '/some-path',
      headers: new Headers(cookie ? { cookie } : {}),
      context: { responseHeaders, secret: SECRET, authCookies: cookies },
      setCookie: set,
      setSignedCookie: async (
        name: string,
        value: string,
        _s: string,
        a?: Record<string, unknown>
      ) => set(name, `${value}.sig`, a ?? {}),
      json: (body: unknown) => body,
    },
  };
}

const tokenEntry = (secure: boolean, token: string) =>
  serialize(
    authCookies(secure).sessionToken.name,
    `${token}.sig`,
    authCookies(secure).sessionToken.attributes
  );

const entriesNamed = (headers: Headers, stem: string) =>
  headers.getSetCookie().filter(entry => entry.split('=')[0]!.endsWith(stem));

describe('launchSessionCookieAttributes', () => {
  it('drops Max-Age and makes a Secure cookie SameSite=None, keeping its Domain', () => {
    expect(launchSessionCookieAttributes({ ...authCookies(true).sessionToken.attributes })).toEqual(
      { path: '/', httpOnly: true, sameSite: 'none', secure: true, domain: DOMAIN }
    );
  });

  it('keeps Lax on plain http', () => {
    expect(
      launchSessionCookieAttributes({ ...authCookies(false).sessionToken.attributes })
    ).toEqual({ path: '/', httpOnly: true, sameSite: 'lax', secure: false, domain: DOMAIN });
  });
});

describe('the LTI helper (setConfinedSessionCookies)', () => {
  it('sets the token and dont_remember cookies SameSite=None; Secure, with the Domain', async () => {
    const { ctx, responseHeaders } = context(true);
    await setConfinedSessionCookies(ctx as never, LAUNCH);
    for (const stem of ['session_token', 'dont_remember']) {
      const [entry] = entriesNamed(responseHeaders, stem);
      expect(entry).toMatch(/; SameSite=None/);
      expect(entry).toMatch(/; Secure/);
      expect(entry).toContain(`Domain=${DOMAIN}`);
      expect(entry).not.toMatch(/Max-Age/i);
    }
  });

  it('keeps Lax on plain http', async () => {
    const { ctx, responseHeaders } = context(false);
    await setConfinedSessionCookies(ctx as never, LAUNCH);
    for (const stem of ['session_token', 'dont_remember']) {
      expect(entriesNamed(responseHeaders, stem)[0]).toMatch(/; SameSite=Lax/);
    }
  });
});

describe('the after-hook (fixConfinedCookies)', () => {
  it("re-sets a launch session's token and dont_remember SameSite=None; Secure, with the Domain", async () => {
    const { ctx, responseHeaders } = context(true, [tokenEntry(true, LAUNCH)]);
    await fixConfinedCookies(ctx as never);
    for (const stem of ['session_token', 'dont_remember']) {
      const entries = entriesNamed(responseHeaders, stem);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatch(/; SameSite=None/);
      expect(entries[0]).toMatch(/; Secure/);
      expect(entries[0]).toContain(`Domain=${DOMAIN}`);
      expect(entries[0]).not.toMatch(/Max-Age/i);
    }
  });

  it('keeps a link session at Lax', async () => {
    const { ctx, responseHeaders } = context(true, [tokenEntry(true, LINK)]);
    await fixConfinedCookies(ctx as never);
    for (const stem of ['session_token', 'dont_remember']) {
      const entries = entriesNamed(responseHeaders, stem);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatch(/; SameSite=Lax/);
    }
  });

  it.each([
    ['a sign-in', FULL],
    ['a refresh', FULL],
    ['View as', VIEW_AS],
  ])("leaves a full session's cookies as better-auth wrote them (%s)", async (_label, token) => {
    const data = serialize(
      authCookies(true).sessionData.name,
      'cache',
      authCookies(true).sessionData.attributes
    );
    const written = [tokenEntry(true, token), data];
    const { ctx, responseHeaders } = context(true, written);
    await fixConfinedCookies(ctx as never);
    expect(responseHeaders.getSetCookie()).toEqual(written);
    expect(responseHeaders.getSetCookie().join('\n')).not.toMatch(/SameSite=None/);
  });
});

describe('inside the LMS page (partitioned)', () => {
  it('launchSessionCookieAttributes adds Partitioned only when asked, and only when Secure', () => {
    const secure = { ...authCookies(true).sessionToken.attributes, partitioned: true };
    expect(launchSessionCookieAttributes(secure, { partitioned: true })).toEqual({
      path: '/',
      httpOnly: true,
      sameSite: 'none',
      secure: true,
      domain: DOMAIN,
      partitioned: true,
    });
    expect(launchSessionCookieAttributes(secure)).not.toHaveProperty('partitioned');
    expect(
      launchSessionCookieAttributes(
        { ...authCookies(false).sessionToken.attributes },
        { partitioned: true }
      )
    ).not.toHaveProperty('partitioned');
  });

  const FRAME = '__Secure-classmoji.lti_frame_token';
  /** A cookie value signed as better-auth signs it. */
  const signed = (value: string) =>
    encodeURIComponent(`${value}.${createHmac('sha256', SECRET).update(value).digest('base64')}`);
  const fromFrame = `${FRAME}=${LAUNCH}.sig`;
  const firstParty = (headers: Headers) =>
    headers
      .getSetCookie()
      .filter(entry =>
        /classmoji\.(session_token|session_data|dont_remember)/.test(entry.split('=')[0]!)
      );

  it('the LTI helper sets only the frame cookie, Partitioned, for a framed launch; a new tab gets the first-party pair', async () => {
    const framed = context(true);
    await setConfinedSessionCookies(framed.ctx as never, LAUNCH, { framed: true });
    expect(framed.responseHeaders.getSetCookie()).toEqual([
      `${FRAME}=${signed(LAUNCH)}; Domain=${DOMAIN}; Path=/; HttpOnly; Secure; SameSite=None; Partitioned`,
    ]);
    const tab = context(true);
    await setConfinedSessionCookies(tab.ctx as never, LAUNCH);
    for (const stem of ['session_token', 'dont_remember']) {
      expect(entriesNamed(tab.responseHeaders, stem)[0]).not.toMatch(/Partitioned/);
    }
    expect(entriesNamed(tab.responseHeaders, 'lti_frame_token')).toEqual([]);
  });

  it("a frame request's token write goes to the frame cookie, Partitioned, and nowhere else", async () => {
    const cookies = authCookies(true);
    const entries = [
      tokenEntry(true, LAUNCH),
      serialize(cookies.dontRememberToken.name, 'true.sig', cookies.dontRememberToken.attributes),
      serialize(cookies.sessionData.name, 'data', cookies.sessionData.attributes),
    ];
    const { ctx, responseHeaders } = context(true, entries, fromFrame);
    await fixConfinedCookies(ctx as never);
    expect(firstParty(responseHeaders)).toEqual([]);
    const frame = entriesNamed(responseHeaders, 'lti_frame_token');
    expect(frame).toHaveLength(1);
    expect(frame[0]!.startsWith(`${FRAME}=${signed(LAUNCH)};`)).toBe(true);
    expect(frame[0]).toMatch(/; SameSite=None; Partitioned/);
  });

  // MUTATION: carry any token to the frame cookie → a full or link session lands there; this fails.
  it("a frame request's write of any other session's token sets nothing at all", async () => {
    for (const token of [FULL, LINK]) {
      const { ctx, responseHeaders } = context(true, [tokenEntry(true, token)], fromFrame);
      await fixConfinedCookies(ctx as never);
      expect(firstParty(responseHeaders)).toEqual([]);
      expect(entriesNamed(responseHeaders, 'lti_frame_token')).toEqual([]);
    }
  });

  it("a frame request's expiry (a sign-out) expires the frame cookie only, in every variant", async () => {
    const cookies = authCookies(true);
    const expired = [cookies.sessionToken, cookies.sessionData, cookies.dontRememberToken].map(
      cookie => serialize(cookie.name, '', { ...cookie.attributes, maxAge: 0 })
    );
    const { ctx, responseHeaders } = context(true, expired, fromFrame);
    await fixConfinedCookies(ctx as never);
    expect(firstParty(responseHeaders)).toEqual([]);
    // Domain and host-only, each Partitioned and not: a copy a browser kept
    // unpartitioned, or host-only, goes too.
    expect(entriesNamed(responseHeaders, 'lti_frame_token')).toEqual([
      `${FRAME}=; Max-Age=0; Domain=${DOMAIN}; Path=/; HttpOnly; Secure; SameSite=None; Partitioned`,
      `${FRAME}=; Max-Age=0; Domain=${DOMAIN}; Path=/; HttpOnly; Secure; SameSite=None`,
      `${FRAME}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=None; Partitioned`,
      `${FRAME}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=None`,
    ]);
  });

  it("a first-party request's expiry stays first-party: no frame cookie, nothing Partitioned", async () => {
    const cookies = authCookies(true);
    const expired = [cookies.sessionToken, cookies.dontRememberToken].map(cookie =>
      serialize(cookie.name, '', { ...cookie.attributes, maxAge: 0 })
    );
    const { ctx, responseHeaders } = context(
      true,
      expired,
      `${cookies.sessionToken.name}=${LAUNCH}.sig`
    );
    await fixConfinedCookies(ctx as never);
    expect(responseHeaders.getSetCookie()).toEqual(expired);
  });
});
