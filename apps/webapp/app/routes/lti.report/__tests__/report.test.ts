/**
 * POST /lti/report, the learner's "This isn't my account":
 *   - only a POST from this site (its Origin, or Sec-Fetch-Site: same-origin);
 *   - only a confined launch session whose user is a regular account, and only
 *     its own pairing: the classroom, key and session are the session's,
 *     whatever the body says;
 *   - refused under View as and for an account an LMS launch made;
 *   - refused without the confirm word the person typed (any case, spaces
 *     around it allowed);
 *   - GET opens only from a link made for this launch (`t`), so a page that
 *     frames it on its own is refused, embedded or not;
 *   - signs the browser out and lands on the notice: inside the LMS page's
 *     frame (the frame's own post, which carries its session cookie), the
 *     notice page framed by the session's platform.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getAuthSession: vi.fn(),
  signOut: vi.fn(),
  requestImpersonator: vi.fn(),
  reportPairing: vi.fn(),
  launchAccountView: vi.fn(),
}));

vi.mock('@classmoji/auth/server', () => ({
  getAuthSession: (...a: unknown[]) => mocks.getAuthSession(...a),
  auth: { api: { signOut: (...a: unknown[]) => mocks.signOut(...a) } },
}));
vi.mock('@classmoji/auth/request-impersonator', () => ({
  requestImpersonator: (...a: unknown[]) => mocks.requestImpersonator(...a),
}));
vi.mock('@classmoji/services/lti-pairing', () => {
  class LtiPairingRefusal extends Error {
    constructor(readonly code: string) {
      super(`refused: ${code}`);
    }
  }
  return {
    LtiPairingRefusal,
    reportPairing: (...a: unknown[]) => mocks.reportPairing(...a),
    launchAccountView: (...a: unknown[]) => mocks.launchAccountView(...a),
  };
});

const { action, loader, headers } = await import('../route.ts');
const { reportToken } = await import('@classmoji/auth/lti-report');
const { LtiPairingRefusal } = await import('@classmoji/services/lti-pairing');

const ORIGIN = 'https://app.example.test';
const CONFINED = {
  sessionId: 'session-1',
  launchId: 'launch-1',
  userId: 'user-1',
  classroomId: 'class-x',
  classroomSlug: 'x',
  courseLinkId: 'link-x',
  userKey: 'platform-1|sub-1',
  embedded: true,
  launchOnly: false,
  frameOrigins: ['https://canvas.example.test'],
};

const post = (
  body: Record<string, string> = {
    confirm: 'unlink',
    classroomId: 'class-y',
    userKey: 'someone-else',
    sessionId: 'other',
  },
  headersIn: Record<string, string> = { origin: ORIGIN }
) =>
  action({
    request: new Request(`${ORIGIN}/lti/report`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...headersIn },
      body: new URLSearchParams(body).toString(),
    }),
  } as never) as Promise<Response>;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getAuthSession.mockResolvedValue({ userId: 'user-1', session: {}, confined: CONFINED });
  mocks.requestImpersonator.mockResolvedValue(null);
  mocks.reportPairing.mockResolvedValue({ endedSessions: 1, linkedAccount: true });
  mocks.launchAccountView.mockResolvedValue({ launchOnly: false, masked: 'ti…@example.edu' });
  const out = new Headers();
  out.append('Set-Cookie', 'classmoji.session_token=; Max-Age=0; Path=/');
  out.append('Set-Cookie', 'classmoji.dont_remember=; Max-Age=0; Path=/');
  mocks.signOut.mockResolvedValue({ headers: out });
});

describe('POST /lti/report', () => {
  it("reports the session's own pairing, whatever the body names, then signs out", async () => {
    const response = await post();

    expect(mocks.getAuthSession).toHaveBeenCalledWith(expect.any(Request), {
      allowConfined: true,
    });
    expect(mocks.reportPairing).toHaveBeenCalledWith({
      classroomId: 'class-x',
      userId: 'user-1',
      userKey: 'platform-1|sub-1',
      sessionId: 'session-1',
    });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/lti/notice?reason=reported');
    expect(response.headers.getSetCookie()).toHaveLength(2);
  });

  it('refuses a POST from another site, reading nothing', async () => {
    const cases: Record<string, string>[] = [
      { origin: 'https://evil.example' },
      { 'sec-fetch-site': 'cross-site', origin: ORIGIN },
      {},
    ];
    for (const h of cases) {
      const response = await post(undefined, h);
      expect(response.status).toBe(403);
    }
    expect(mocks.getAuthSession).not.toHaveBeenCalled();
    expect(mocks.reportPairing).not.toHaveBeenCalled();
  });

  it("takes the browser's origin behind the proxy (WEBAPP_URL)", async () => {
    vi.stubEnv('WEBAPP_URL', 'https://classmoji.example');
    try {
      const response = await post(undefined, { origin: 'https://classmoji.example' });
      expect(response.status).toBe(302);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('takes a same-origin fetch with no Origin header', async () => {
    const response = await post(undefined, { 'sec-fetch-site': 'same-origin' });
    expect(response.status).toBe(302);
  });

  it('refuses a session that is not a launch session, or names no LMS user', async () => {
    mocks.getAuthSession.mockResolvedValueOnce({ userId: 'user-1', session: {}, confined: null });
    expect((await post()).status).toBe(403);
    mocks.getAuthSession.mockResolvedValueOnce(null);
    expect((await post()).status).toBe(403);
    mocks.getAuthSession.mockResolvedValueOnce({
      userId: 'user-1',
      session: {},
      confined: { ...CONFINED, userKey: null },
    });
    expect((await post()).status).toBe(403);
    expect(mocks.reportPairing).not.toHaveBeenCalled();
  });

  it('refuses View as and an account an LMS launch made', async () => {
    mocks.requestImpersonator.mockResolvedValueOnce('admin-1');
    expect((await post()).status).toBe(403);
    mocks.getAuthSession.mockResolvedValueOnce({
      userId: 'user-1',
      session: {},
      confined: { ...CONFINED, launchOnly: true },
    });
    expect((await post()).status).toBe(403);
    expect(mocks.reportPairing).not.toHaveBeenCalled();
  });

  it('refuses a post without the confirm word, reporting nothing', async () => {
    for (const confirm of [null, '', 'yes', 'unlinked', 'un link']) {
      const body: Record<string, string> = confirm === null ? {} : { confirm };
      const response = await post(body);
      expect(response.status).toBe(400);
      expect(await response.text()).toBe('Type unlink to confirm.');
    }
    expect(mocks.reportPairing).not.toHaveBeenCalled();
    expect(mocks.signOut).not.toHaveBeenCalled();
    // Any case, and spaces around it, are the word.
    expect((await post({ confirm: '  Unlink ' })).status).toBe(302);
  });

  it("answers the service's refusal without signing out", async () => {
    mocks.reportPairing.mockRejectedValueOnce(new LtiPairingRefusal('not_paired' as never));
    const response = await post();
    expect(response.status).toBe(403);
    expect(mocks.signOut).not.toHaveBeenCalled();
  });

  it("answers a post from inside the LMS page's frame with the notice framed by the session's platform", async () => {
    const response = await post(undefined, {
      origin: ORIGIN,
      'sec-fetch-dest': 'iframe',
      'sec-fetch-mode': 'navigate',
    });

    expect(mocks.reportPairing).toHaveBeenCalledWith({
      classroomId: 'class-x',
      userId: 'user-1',
      userKey: 'platform-1|sub-1',
      sessionId: 'session-1',
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('location')).toBeNull();
    const csp = response.headers.get('content-security-policy') ?? '';
    expect(csp).toContain('frame-ancestors https://canvas.example.test');
    expect(response.headers.get('x-frame-options')).toBeNull();
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.getSetCookie()).toHaveLength(2);
    expect(await response.text()).toContain('Account unlinked');
  });

  const TOKEN = reportToken('launch-1');
  /** The page as the deck's link opens it: its token, then `query`'s other params. */
  const get = (
    query = '',
    headersIn: Record<string, string> = {},
    token: string | null = TOKEN
  ) => {
    const url = new URL(`${ORIGIN}/lti/report${query}`);
    if (token !== null) url.searchParams.set('t', token);
    return loader({
      request: new Request(url, { headers: headersIn }),
      url,
    } as never) as Promise<Response>;
  };

  it('GET asks first: the masked account and a form that posts here, changing nothing', async () => {
    const response = await get();
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('ti…@example.edu');
    expect(html).toContain('<form method="post" action="/lti/report">');
    // The button works once the word is typed, in any case.
    // The word set apart, and the input's own hint for a wrong value.
    expect(html).toContain('To confirm, type <code>unlink</code>');
    expect(html).toContain(
      '<input name="confirm" required autocomplete="off" title="Type unlink to confirm" pattern="\\s*[uU][nN][lL][iI][nN][kK]\\s*">'
    );
    expect(html).not.toContain('Keep this account');
    expect(mocks.launchAccountView).toHaveBeenCalledWith('user-1');
    expect(mocks.reportPairing).not.toHaveBeenCalled();
    expect(mocks.signOut).not.toHaveBeenCalled();
    expect(response.headers.get('cache-control')).toBe('no-store');
    // Its form post keeps its Origin.
    expect(response.headers.get('referrer-policy')).toBe('same-origin');
    // In a tab of its own nothing frames it.
    expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  });

  it("GET inside the LMS page's frame is framed by the session's platform alone", async () => {
    const response = await get('', { 'sec-fetch-dest': 'iframe' });
    const csp = response.headers.get('content-security-policy') ?? '';
    expect(csp).toContain('frame-ancestors https://canvas.example.test');
    expect(csp).toContain("form-action 'self'");
  });

  it('GET goes back only to an address on our own hosts', async () => {
    vi.stubEnv('SLIDES_URL', 'https://slides.example.test');
    try {
      const deck = 'https://slides.example.test/deck-1?lti_item=1';
      const kept = await (await get(`?return=${encodeURIComponent(deck)}`)).text();
      expect(kept).toContain(`href="${deck.replace('&', '&#38;')}"`);
      for (const other of ['https://evil.example/x', 'javascript:alert(1)', '/relative']) {
        const html = await (await get(`?return=${encodeURIComponent(other)}`)).text();
        expect(html).not.toContain('Keep this account');
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('GET refuses a link not made for this launch, framed or not', async () => {
    for (const token of [null, '', 'x', reportToken('launch-2'), `${TOKEN}x`]) {
      const framings: Record<string, string>[] = [
        {},
        { 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'cross-site' },
      ];
      for (const h of framings) {
        const response = await get('', h, token);
        expect(response.status).toBe(403);
        expect(await response.text()).toBe('Open this from your course again.');
        // A plain refusal: nothing to frame.
        expect(response.headers.get('content-security-policy')).toBeNull();
      }
    }
    expect(mocks.launchAccountView).not.toHaveBeenCalled();
  });

  it('the page made for this launch, then the word typed, reports and signs out', async () => {
    const page = await get('', { 'sec-fetch-dest': 'iframe' });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('name="confirm"');
    const response = await post(
      { confirm: 'unlink' },
      {
        origin: ORIGIN,
        'sec-fetch-dest': 'iframe',
        'sec-fetch-mode': 'navigate',
      }
    );
    expect(response.status).toBe(200);
    expect(mocks.reportPairing).toHaveBeenCalledTimes(1);
    expect(await response.text()).toContain('Account unlinked');
  });

  it('GET refuses what the POST refuses: no launch session, View as, an LMS-made account', async () => {
    mocks.getAuthSession.mockResolvedValueOnce(null);
    expect((await get()).status).toBe(403);
    mocks.requestImpersonator.mockResolvedValueOnce('admin-1');
    expect((await get()).status).toBe(403);
    mocks.getAuthSession.mockResolvedValueOnce({
      userId: 'user-1',
      session: {},
      confined: { ...CONFINED, launchOnly: true },
    });
    expect((await get()).status).toBe(403);
    expect(mocks.launchAccountView).not.toHaveBeenCalled();
  });

  it('is never cached', () => {
    expect((headers as () => Record<string, string>)()['Cache-Control']).toBe('no-store');
  });
});
