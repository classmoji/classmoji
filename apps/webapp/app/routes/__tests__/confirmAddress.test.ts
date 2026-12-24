/**
 * The support confirmation page (`/confirm-address`), its server half:
 *
 *   - it has no loader, so opening the link (a GET, a mail scanner's fetch)
 *     changes nothing;
 *   - `describe` and `confirm` hand the service only the link's user id and
 *     token and the request's IP; a session cookie for another user, or none,
 *     makes no difference;
 *   - any other intent, or a body that is not JSON, is refused and calls nothing;
 *   - each refusal reason reaches the person as a line of its own;
 *   - the page cannot be framed and is never cached or indexed.
 *
 * What the service decides (the link, its refusals, the audit row) is tested
 * against a real database in addressCode.integration.test.ts.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  describe: vi.fn(),
  confirm: vi.fn(),
  requestIp: vi.fn((_request: Request) => '203.0.113.9'),
}));

vi.mock('@classmoji/services', () => ({
  ClassmojiService: {
    addressCode: {
      describeSupportChange: (...a: unknown[]) => mocks.describe(...a),
      confirmSupportChange: (...a: unknown[]) => mocks.confirm(...a),
    },
  },
}));
vi.mock('@classmoji/services/address-code', () => ({
  requestIp: (request: Request) => mocks.requestIp(request),
}));

const route = await import('../confirm-address/route');

const post = (body: unknown, cookie?: string) =>
  route.action({
    request: new Request('http://localhost/confirm-address', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(cookie && { cookie }) },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    params: {},
    context: {},
  } as never);

const LINK = { u: 'user-1', t: 'token-abc' };

beforeEach(() => {
  mocks.describe.mockReset();
  mocks.confirm.mockReset();
  mocks.describe.mockResolvedValue({ ok: true, newAddress: 'new@school.edu' });
  mocks.confirm.mockResolvedValue({ ok: true, newAddress: 'new@school.edu' });
});

describe('confirm-address', () => {
  it('has no loader: a GET of the link changes nothing', () => {
    expect('loader' in route).toBe(false);
  });

  it('describe peeks through the service with the link and the IP', async () => {
    expect(await post({ intent: 'describe', ...LINK })).toEqual({
      state: 'describe',
      newAddress: 'new@school.edu',
    });
    expect(mocks.describe).toHaveBeenCalledExactlyOnceWith({
      userId: 'user-1',
      token: 'token-abc',
      ip: '203.0.113.9',
    });
    expect(mocks.confirm).not.toHaveBeenCalled();
  });

  it('confirm changes the address through the service with the link and the IP', async () => {
    expect(await post({ intent: 'confirm', ...LINK })).toEqual({
      state: 'confirmed',
      newAddress: 'new@school.edu',
    });
    expect(mocks.confirm).toHaveBeenCalledExactlyOnceWith({
      userId: 'user-1',
      token: 'token-abc',
      ip: '203.0.113.9',
    });
    expect(mocks.describe).not.toHaveBeenCalled();
  });

  it('works the same signed in as another user or not signed in', async () => {
    await post({ intent: 'confirm', ...LINK });
    await post({ intent: 'confirm', ...LINK }, 'better-auth.session_token=someone-else');
    expect(mocks.confirm.mock.calls[0]).toEqual(mocks.confirm.mock.calls[1]);
  });

  it.each([[{ intent: 'other', ...LINK }], [{ ...LINK }], ['not json']])(
    'refuses %j and calls nothing',
    async body => {
      expect(await post(body)).toEqual({
        state: 'refused',
        message: 'This link has expired or was already used.',
      });
      expect(mocks.describe).not.toHaveBeenCalled();
      expect(mocks.confirm).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['invalid', /expired or was already used/],
    ['too_many_tries', /Too many tries/],
    ['address_taken', /Another account now uses this address/],
    ['staff_powers', /Write to Classmoji support/],
    ['launch_only', /Write to Classmoji support/],
  ])('answers a %s refusal with its line', async (reason, line) => {
    mocks.confirm.mockResolvedValue({ ok: false, reason });
    mocks.describe.mockResolvedValue({ ok: false, reason });
    for (const intent of ['describe', 'confirm']) {
      const answer = (await post({ intent, ...LINK })) as { state: string; message: string };
      expect(answer.state).toBe('refused');
      expect(answer.message).toMatch(line);
    }
  });

  it('cannot be framed and is never cached, indexed or sent as a referrer', () => {
    const headers = route.headers() as Record<string, string>;
    expect(headers['Content-Security-Policy']).toBe("frame-ancestors 'none'");
    expect(headers['X-Frame-Options']).toBe('DENY');
    expect(headers['Cache-Control']).toBe('no-store');
    expect(headers['X-Robots-Tag']).toBe('noindex');
    expect(headers['Referrer-Policy']).toBe('no-referrer');
  });
});
