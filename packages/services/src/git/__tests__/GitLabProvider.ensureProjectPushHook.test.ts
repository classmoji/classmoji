import { describe, it, expect, vi, afterEach } from 'vitest';
import { GitLabProvider } from '../GitLabProvider.ts';

const URL_NOW = 'https://hooks.classmoji.io/webhooks/callback/gitlab';

function res(status: number, body?: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
    headers: new Headers(),
  };
}

/** fetch mock: GET returns `hooks`, everything else succeeds. */
function mockHooks(hooks: Array<{ id: number; url: string; name?: string }>) {
  const fetchMock = vi.fn(async (_url: string, init?: { method?: string }) =>
    (init?.method ?? 'GET') === 'GET' ? res(200, hooks) : res(200, {})
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const calls = (fetchMock: ReturnType<typeof mockHooks>) =>
  fetchMock.mock.calls.map(([url, init]) => ({
    method: (init as { method?: string } | undefined)?.method ?? 'GET',
    url: String(url),
    body: (init as { body?: string } | undefined)?.body
      ? JSON.parse((init as { body: string }).body)
      : undefined,
  }));

afterEach(() => vi.unstubAllGlobals());

describe('GitLabProvider.ensureProjectPushHook', () => {
  const provider = () => new GitLabProvider('1', 'g', 'tok', 'https://gitlab.school.edu');

  it('creates a named hook when the project has none', async () => {
    const fetchMock = mockHooks([]);
    await expect(
      provider().ensureProjectPushHook('cs/c1', 'hw1-alice', URL_NOW, 's3')
    ).resolves.toBe('created');
    const post = calls(fetchMock).find(c => c.method === 'POST');
    expect(post?.body).toMatchObject({
      url: URL_NOW,
      token: 's3',
      name: 'Classmoji',
      push_events: true,
      issues_events: true,
    });
  });

  it('always re-sets the token on an existing hook (GitLab never returns it)', async () => {
    const fetchMock = mockHooks([{ id: 7, url: URL_NOW }]);
    await expect(
      provider().ensureProjectPushHook('cs/c1', 'hw1-alice', URL_NOW, 's3')
    ).resolves.toBe('updated');
    const put = calls(fetchMock).find(c => c.method === 'PUT');
    expect(put?.url).toContain('/hooks/7');
    expect(put?.body).toMatchObject({ url: URL_NOW, token: 's3' });
  });

  it('repoints a hook left on an old Classmoji URL instead of adding another', async () => {
    const fetchMock = mockHooks([
      { id: 3, url: 'https://smee.io/oldchannel' },
      { id: 4, url: 'https://ci.example.com/build' },
    ]);
    await provider().ensureProjectPushHook('cs/c1', 'hw1-alice', URL_NOW, 's3');
    const c = calls(fetchMock);
    expect(c.find(x => x.method === 'POST')).toBeUndefined();
    expect(c.find(x => x.method === 'PUT')?.url).toContain('/hooks/3');
    // Someone else's hook is left alone.
    expect(c.some(x => x.url.includes('/hooks/4'))).toBe(false);
  });

  it('keeps the hook on the current URL and deletes duplicates', async () => {
    const fetchMock = mockHooks([
      {
        id: 1,
        url: 'https://old.classmoji.io/webhooks/callback/gitlab/3f1c2b9e-8a7d-4c1e-9b2a-5d6e7f8a9b0c',
      },
      { id: 2, url: URL_NOW },
      { id: 5, url: 'https://elsewhere.example.com/x', name: 'Classmoji' },
    ]);
    await provider().ensureProjectPushHook('cs/c1', 'hw1-alice', URL_NOW, 's3');
    const c = calls(fetchMock);
    expect(c.find(x => x.method === 'PUT')?.url).toContain('/hooks/2');
    const deleted = c.filter(x => x.method === 'DELETE').map(x => x.url.split('/hooks/')[1]);
    expect(deleted.sort()).toEqual(['1', '5']);
  });

  const SIGNING_TOKEN = `whsec_${Buffer.alloc(32, 7).toString('base64')}`;

  it('sends the signing token as `signing_token` when creating a hook with one', async () => {
    const fetchMock = mockHooks([]);
    await expect(
      provider().ensureProjectPushHook('cs/c1', 'hw1-alice', URL_NOW, 's3', SIGNING_TOKEN)
    ).resolves.toBe('created');
    const post = calls(fetchMock).find(c => c.method === 'POST');
    expect(post?.body).toMatchObject({ url: URL_NOW, token: 's3', signing_token: SIGNING_TOKEN });
  });

  it('re-sets the signing token on an existing hook (one created before hooks signed)', async () => {
    const fetchMock = mockHooks([{ id: 7, url: URL_NOW }]);
    await expect(
      provider().ensureProjectPushHook('cs/c1', 'hw1-alice', URL_NOW, 's3', SIGNING_TOKEN)
    ).resolves.toBe('updated');
    const put = calls(fetchMock).find(c => c.method === 'PUT');
    expect(put?.url).toContain('/hooks/7');
    expect(put?.body).toMatchObject({ token: 's3', signing_token: SIGNING_TOKEN });
  });

  it.each([
    ['none is given', undefined],
    ['it is null (a Trigger.dev endpoint, which checks the token only)', null],
    ['it is empty', ''],
  ])('sends no `signing_token` field at all when %s', async (_label, signingToken) => {
    for (const existing of [[], [{ id: 7, url: URL_NOW }]]) {
      const fetchMock = mockHooks(existing);
      await provider().ensureProjectPushHook(
        'cs/c1',
        'hw1-alice',
        URL_NOW,
        's3',
        ...(signingToken === undefined ? [] : [signingToken])
      );
      const write = calls(fetchMock).find(c => c.method === 'POST' || c.method === 'PUT');
      expect(write?.body).toMatchObject({ url: URL_NOW, token: 's3' });
      // Not even as null: Gitlab would take that for "clear it".
      expect(Object.keys(write?.body ?? {})).not.toContain('signing_token');
    }
  });

  it('never sends the signing token as the token, or the token as the signing token', async () => {
    const fetchMock = mockHooks([]);
    await provider().ensureProjectPushHook('cs/c1', 'hw1-alice', URL_NOW, 's3', SIGNING_TOKEN);
    const post = calls(fetchMock).find(c => c.method === 'POST');
    expect(post?.body.token).toBe('s3');
    expect(post?.body.signing_token).toBe(SIGNING_TOKEN);
  });
});

describe('GitLabProvider.signsWebhooks', () => {
  const provider = () => new GitLabProvider('1', 'g', 'tok', 'https://gitlab.school.edu');

  /** fetch mock: the version endpoint answers `body` with `status`. */
  function mockVersion(body: unknown, status = 200) {
    const fetchMock = vi.fn(async (_url: string, _init?: { method?: string }) => res(status, body));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('asks the instance for its version', async () => {
    const fetchMock = mockVersion({ version: '19.1.0-ee', revision: 'abc' });
    await provider().signsWebhooks();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://gitlab.school.edu/api/v4/version');
    expect(init?.method ?? 'GET').toBe('GET');
  });

  it.each([
    ['19.1.0-ee', true],
    ['19.1.0', true],
    ['19.1', true],
    ['19.2.3-ee', true],
    ['19.10.0', true],
    ['20.0', true],
    ['20.0.0-pre', true],
    ['21.4.1', true],
    ['19.0', false],
    ['19.0.5-ee', false],
    ['18.11', false],
    ['18.11.2-ee', false],
    ['17.4.0', false],
    ['9.19.1', false],
    ['1.19.1', false],
  ])('version %s: %s', async (version, signs) => {
    mockVersion({ version });
    await expect(provider().signsWebhooks()).resolves.toBe(signs);
  });

  it.each([
    ['garbage', 'garbage'],
    ['an empty version', ''],
    ['a major with no minor', '19'],
    ['a minor that is not a number', '19.x'],
    ['a major that is not a number', 'v19.1'],
    ['a version that is a number', 19.1],
    ['a null version', null],
  ])('is false for %s', async (_label, version) => {
    mockVersion({ version });
    await expect(provider().signsWebhooks()).resolves.toBe(false);
  });

  it('is false when the answer has no version', async () => {
    mockVersion({});
    await expect(provider().signsWebhooks()).resolves.toBe(false);
  });

  it.each([[401], [403], [404], [500]])(
    'is false, not a throw, when the request fails with %i',
    async status => {
      mockVersion({ message: 'nope' }, status);
      await expect(provider().signsWebhooks()).resolves.toBe(false);
    }
  );

  it('is false, not a throw, when the instance cannot be reached', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed');
      })
    );
    await expect(provider().signsWebhooks()).resolves.toBe(false);
  });
});
