/**
 * POST /lti/report, the learner's "This isn't my account":
 *   - only a POST from this site (its Origin, or Sec-Fetch-Site: same-origin);
 *   - only a confined launch session whose user is a regular account, and only
 *     its own pairing: the classroom, key and session are the session's,
 *     whatever the body says;
 *   - refused under View as and for an account an LMS launch made;
 *   - signs the browser out and lands on the notice; never framed.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getAuthSession: vi.fn(),
  signOut: vi.fn(),
  requestImpersonator: vi.fn(),
  userFindUnique: vi.fn(),
  reportPairing: vi.fn(),
}));

vi.mock('@classmoji/auth/server', () => ({
  getAuthSession: (...a: unknown[]) => mocks.getAuthSession(...a),
  auth: { api: { signOut: (...a: unknown[]) => mocks.signOut(...a) } },
}));
vi.mock('@classmoji/auth/request-impersonator', () => ({
  requestImpersonator: (...a: unknown[]) => mocks.requestImpersonator(...a),
}));
vi.mock('@classmoji/database', () => ({
  default: () => ({ user: { findUnique: (...a: unknown[]) => mocks.userFindUnique(...a) } }),
}));
vi.mock('@classmoji/services/lti-pairing', () => {
  class LtiPairingRefusal extends Error {
    constructor(readonly code: string) {
      super(`refused: ${code}`);
    }
  }
  return { LtiPairingRefusal, reportPairing: (...a: unknown[]) => mocks.reportPairing(...a) };
});

const { action, loader, headers } = await import('../route.ts');
const { LtiPairingRefusal } = await import('@classmoji/services/lti-pairing');

const ORIGIN = 'https://app.example.test';
const CONFINED = {
  sessionId: 'session-1',
  userId: 'user-1',
  classroomId: 'class-x',
  classroomSlug: 'x',
  courseLinkId: 'link-x',
  userKey: 'platform-1|sub-1',
  embedded: true,
};

const post = (
  body: unknown = { classroomId: 'class-y', userKey: 'someone-else', sessionId: 'other' },
  headersIn: Record<string, string> = { origin: ORIGIN }
) =>
  action({
    request: new Request(`${ORIGIN}/lti/report`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headersIn },
      body: JSON.stringify(body),
    }),
  } as never) as Promise<Response>;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getAuthSession.mockResolvedValue({ userId: 'user-1', session: {}, confined: CONFINED });
  mocks.requestImpersonator.mockResolvedValue(null);
  mocks.userFindUnique.mockResolvedValue({ lti_created_at: null });
  mocks.reportPairing.mockResolvedValue({ endedSessions: 1, linkedAccount: true });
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
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('content-security-policy')).toBe("frame-ancestors 'none'");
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
    mocks.userFindUnique.mockResolvedValueOnce({ lti_created_at: new Date() });
    expect((await post()).status).toBe(403);
    expect(mocks.reportPairing).not.toHaveBeenCalled();
  });

  it("answers the service's refusal without signing out", async () => {
    mocks.reportPairing.mockRejectedValueOnce(new LtiPairingRefusal('not_paired' as never));
    const response = await post();
    expect(response.status).toBe(403);
    expect(mocks.signOut).not.toHaveBeenCalled();
  });

  it('does nothing on GET, and is never framed', async () => {
    const response = await loader();
    expect(response.status).toBe(405);
    expect((headers as () => Record<string, string>)()['X-Frame-Options']).toBe('DENY');
  });
});
