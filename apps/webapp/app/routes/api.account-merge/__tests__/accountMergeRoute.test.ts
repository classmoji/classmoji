import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * /api/account-merge — the web side of merging an empty old account.
 *
 * The route is for the signed-in person only, takes nothing that names an
 * account from the request, limits how often one person may try, and passes
 * the auth package's refusals on (viewing as someone, no proof, not empty).
 * The rule itself: packages/auth/src/__tests__/accountMerge*.test.ts.
 */

const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  start: vi.fn(),
  preview: vi.fn(),
  confirm: vi.fn(),
  allow: vi.fn(),
}));

vi.mock('~/utils/confinedSession.server', () => ({
  requireAccountSession: (...a: unknown[]) => mocks.requireAuth(...a),
}));
vi.mock('@classmoji/auth/account-merge', () => ({
  startGithubMergeProof: (...a: unknown[]) => mocks.start(...a),
  previewGithubMerge: (...a: unknown[]) => mocks.preview(...a),
  confirmGithubMerge: (...a: unknown[]) => mocks.confirm(...a),
  isMergeReturnTo: (value: unknown) => value === 'settings' || value === 'picker',
  MERGE_RETURN_PATHS: { settings: '/settings/connections', picker: '/select-organization' },
}));
vi.mock('~/utils/accountMergeRate.server', () => ({
  allowAccountMergeAttempt: (...a: unknown[]) => mocks.allow(...a),
}));

const { loader, action, headers } = await import('../route');
const { ACCOUNT_MERGE_RATE_LIMIT, allowAccountMergeAttempt } = await vi.importActual<
  typeof import('~/utils/accountMergeRate.server')
>('~/utils/accountMergeRate.server');

type Args = Parameters<typeof action>[0];
const post = (fields: Record<string, string>) => {
  const request = new Request('https://app.test/api/account-merge', {
    method: 'POST',
    body: new URLSearchParams(fields),
  });
  return { request, args: { request, params: {}, context: {} } as unknown as Args };
};
/** A redirect is returned or thrown, by React Router's version. */
const settle = async (run: Promise<unknown>) => run.catch(thrown => thrown);
const answerOf = (result: unknown) => {
  if (result instanceof Response)
    return { status: result.status, location: result.headers.get('location') };
  const { data, init } = result as { data: unknown; init?: { status?: number } };
  return { status: init?.status ?? 200, data };
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireAuth.mockResolvedValue({ userId: 'me' });
  mocks.allow.mockReturnValue(true);
});

describe('GET /api/account-merge', () => {
  it('is never cached: the preview names the other account', () => {
    expect(headers()).toEqual({ 'Cache-Control': 'no-store' });
  });

  it('answers a signed-in person with what a confirm would do', async () => {
    mocks.preview.mockResolvedValue({ status: 'refused', reason: 'no_proof' });
    const request = new Request('https://app.test/api/account-merge?user=someone-else');
    const result = await loader({ request, params: {}, context: {} } as never);
    expect(answerOf(result).data).toEqual({ status: 'refused', reason: 'no_proof' });
    expect(mocks.preview).toHaveBeenCalledWith(request);
  });

  it('answers nothing past its own limit', async () => {
    mocks.allow.mockReturnValue(false);
    const request = new Request('https://app.test/api/account-merge');
    const result = await loader({ request, params: {}, context: {} } as never);
    expect(answerOf(result)).toEqual({ status: 429, data: { status: 'refused', reason: 'slow' } });
    expect(mocks.allow).toHaveBeenCalledWith('me', expect.any(Number), 'preview');
    expect(mocks.preview).not.toHaveBeenCalled();
  });

  it('answers nobody else', async () => {
    mocks.requireAuth.mockRejectedValue(new Response(null, { status: 401 }));
    const request = new Request('https://app.test/api/account-merge');
    await expect(loader({ request, params: {}, context: {} } as never)).rejects.toMatchObject({
      status: 401,
    });
    expect(mocks.preview).not.toHaveBeenCalled();
  });
});

describe('a POST from another site', () => {
  it.each([
    ['another site', { origin: 'https://evil.test' }],
    ['a sibling classmoji.io host', { origin: 'https://someone.app.test' }],
    ['a sandboxed frame', { origin: 'null' }],
    ['a cross-site fetch with no Origin', { 'sec-fetch-site': 'cross-site' }],
  ])('is refused before anything is read: %s', async (_name, headers) => {
    for (const intent of ['start', 'confirm']) {
      const request = new Request('https://app.test/api/account-merge', {
        method: 'POST',
        headers,
        body: new URLSearchParams({ intent }),
      });
      const result = await settle(action({ request, params: {}, context: {} } as unknown as Args));
      expect(answerOf(result).status).toBe(403);
    }
    expect(mocks.requireAuth).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
  });

  it("takes the app's own pages", async () => {
    mocks.confirm.mockResolvedValue({ merged: false, reason: 'no_proof' });
    const request = new Request('https://app.test/api/account-merge', {
      method: 'POST',
      headers: { origin: 'https://app.test' },
      body: new URLSearchParams({ intent: 'confirm' }),
    });
    const result = await settle(action({ request, params: {}, context: {} } as unknown as Args));
    expect(answerOf(result).status).toBe(409);
  });
});

describe('POST start', () => {
  it('sends the person to Github, and back to the page they started on', async () => {
    mocks.start.mockResolvedValue({
      url: 'https://github.com/login/oauth/authorize?state=cmerge.x',
      cookie: 'state-cookie=cmerge.x; Path=/',
    });
    const { request, args } = post({ intent: 'start', from: 'picker' });
    const result = await settle(action(args));
    expect(answerOf(result)).toEqual({
      status: 302,
      location: 'https://github.com/login/oauth/authorize?state=cmerge.x',
    });
    // The browser that starts holds the state.
    expect((result as Response).headers.get('set-cookie')).toBe('state-cookie=cmerge.x; Path=/');
    expect(mocks.start).toHaveBeenCalledWith(request, 'picker');
  });

  it('takes no address to come back to from the request', async () => {
    mocks.start.mockResolvedValue({ refused: 'viewing_as' });
    const { request, args } = post({ intent: 'start', from: 'https://evil.test/' });
    expect(answerOf(await settle(action(args)))).toEqual({
      status: 302,
      location: '/settings/connections?merge=viewing_as',
    });
    expect(mocks.start).toHaveBeenCalledWith(request, 'settings');
  });

  it('starts nothing past the limit', async () => {
    mocks.allow.mockReturnValue(false);
    const { args } = post({ intent: 'start', from: 'picker' });
    expect(answerOf(await settle(action(args)))).toEqual({
      status: 302,
      location: '/select-organization?merge=slow',
    });
    expect(mocks.allow).toHaveBeenCalledWith('me');
    expect(mocks.start).not.toHaveBeenCalled();
  });
});

describe('POST confirm', () => {
  it('merges for the session alone: nothing the request names reaches the merge', async () => {
    mocks.confirm.mockResolvedValue({ merged: true, github: 'octo' });
    const { request, args } = post({
      intent: 'confirm',
      github: 'someone-elses-login',
      user_id: 'someone-else',
      email: 'someone@else.test',
      account_id: '1',
    });
    expect(answerOf(await action(args))).toEqual({
      status: 200,
      data: { merged: true, github: 'octo' },
    });
    expect(mocks.confirm).toHaveBeenCalledTimes(1);
    expect(mocks.confirm).toHaveBeenCalledWith(request, '/api/account-merge');
  });

  it.each(['no_proof', 'not_empty', 'current_has_github', 'viewing_as', 'unavailable'])(
    'passes on the refusal %s',
    async reason => {
      mocks.confirm.mockResolvedValue({ merged: false, reason });
      const { args } = post({ intent: 'confirm' });
      expect(answerOf(await action(args))).toEqual({
        status: 409,
        data: { merged: false, reason },
      });
    }
  );

  it('merges nothing past the limit', async () => {
    mocks.allow.mockReturnValue(false);
    const { args } = post({ intent: 'confirm' });
    expect(answerOf(await action(args))).toEqual({
      status: 429,
      data: { merged: false, reason: 'slow' },
    });
    expect(mocks.confirm).not.toHaveBeenCalled();
  });

  it('is refused signed out, before anything else', async () => {
    mocks.requireAuth.mockRejectedValue(new Response(null, { status: 401 }));
    const { args } = post({ intent: 'confirm' });
    await expect(action(args)).rejects.toMatchObject({ status: 401 });
    expect(mocks.allow).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
  });
});

it('refuses an intent it does not know', async () => {
  const { args } = post({ intent: 'merge-by-email', email: 'a@b.test' });
  expect(answerOf(await action(args)).status).toBe(400);
  expect(mocks.start).not.toHaveBeenCalled();
  expect(mocks.confirm).not.toHaveBeenCalled();
});

describe('the limit', () => {
  it('allows a burst, then refills by the hour, per person', () => {
    const { capacity, perHour } = ACCOUNT_MERGE_RATE_LIMIT;
    const t0 = 1_800_000_000_000;
    for (let i = 0; i < capacity; i++) expect(allowAccountMergeAttempt('limit-a', t0)).toBe(true);
    expect(allowAccountMergeAttempt('limit-a', t0)).toBe(false);
    expect(allowAccountMergeAttempt('limit-b', t0)).toBe(true);
    const oneMore = t0 + 3_600_000 / perHour;
    expect(allowAccountMergeAttempt('limit-a', oneMore)).toBe(true);
    expect(allowAccountMergeAttempt('limit-a', oneMore)).toBe(false);
    // The preview has its own allowance, which attempts do not use up.
    expect(allowAccountMergeAttempt('limit-a', oneMore, 'preview')).toBe(true);
  });
});
