/**
 * ltiFetch: the one way Classmoji calls an LMS server. On Node through the
 * test seams (a resolver and a sender standing in for DNS and the socket); on
 * Cloudflare Workers through a stubbed fetch().
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LTI_KEYS_MAX_BYTES,
  LTI_KEYS_MAX_COUNT,
  LtiFetchError,
  ltiFetch,
  ltiFetchJson,
  ltiSigningKeys,
  type RawResponse,
} from '../ltiFetch.ts';

const PUBLIC = [{ address: '93.184.216.34', family: 4 as const }];

function answer(
  status: number,
  body: string | string[] = '',
  headers: Record<string, string> = {}
): RawResponse {
  const parts = Array.isArray(body) ? body : [body];
  return {
    status,
    headers,
    chunks: (async function* () {
      for (const part of parts) yield part;
    })(),
    destroy: () => {},
  };
}

function seams(response: RawResponse | (() => RawResponse), records = PUBLIC) {
  const send = vi.fn(async () => (typeof response === 'function' ? response() : response));
  const resolveAll = vi.fn(async () => records);
  return { send, resolveAll, opts: { __testOnly: { send, resolveAll } } };
}

const KEYS = { maxBytes: LTI_KEYS_MAX_BYTES };

afterEach(() => {
  vi.unstubAllGlobals();
});

it('names Classmoji and its address on every request, on Node and on Workers', async () => {
  const agent = 'Classmoji-LTI/1.0 (+https://classmoji.io)';
  const s = seams(answer(200, '{}'));
  await ltiFetch('https://lms.example.edu/keys', { ...KEYS, ...s.opts });
  const [, , sent] = s.send.mock.calls[0] as unknown as [
    URL,
    unknown,
    { headers: Record<string, string> },
  ];
  expect(sent.headers['user-agent']).toBe(agent);

  vi.stubGlobal('navigator', { userAgent: 'Cloudflare-Workers' });
  const fetched = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response('{}'));
  vi.stubGlobal('fetch', fetched);
  await ltiFetch('https://lms.example.edu/keys', KEYS);
  expect(new Headers(fetched.mock.calls[0][1]?.headers).get('user-agent')).toBe(agent);
});

describe('on Node', () => {
  it('answers the body of a 2xx over the address it checked', async () => {
    const s = seams(answer(200, '{"keys":[]}'));
    await expect(
      ltiFetchJson('https://lms.example.edu/keys', { ...KEYS, ...s.opts })
    ).resolves.toEqual({ keys: [] });
    expect(s.resolveAll).toHaveBeenCalledWith('lms.example.edu');
    const [url, pinned] = s.send.mock.calls[0] as unknown as [URL, { address: string }];
    expect(String(url)).toBe('https://lms.example.edu/keys');
    expect(pinned.address).toBe('93.184.216.34');
  });

  it.each([
    'http://lms.example.edu/keys',
    'https://lms.example.edu:8443/keys',
    'https://user:pass@lms.example.edu/keys',
    'not a url',
  ])('refuses %s before any lookup', async url => {
    const s = seams(answer(200));
    await expect(ltiFetch(url, { ...KEYS, ...s.opts })).rejects.toMatchObject({ code: 'BAD_URL' });
    expect(s.resolveAll).not.toHaveBeenCalled();
    expect(s.send).not.toHaveBeenCalled();
  });

  it.each(['https://10.0.0.5/keys', 'https://[::1]/keys', 'https://169.254.169.254/keys'])(
    'refuses the private literal %s',
    async url => {
      const s = seams(answer(200));
      await expect(ltiFetch(url, { ...KEYS, ...s.opts })).rejects.toMatchObject({
        code: 'BLOCKED_ADDRESS',
      });
      expect(s.send).not.toHaveBeenCalled();
    }
  );

  it('refuses a name with any private address among its records', async () => {
    const s = seams(answer(200), [
      { address: '93.184.216.34', family: 4 },
      { address: '10.1.2.3', family: 4 },
    ]);
    await expect(
      ltiFetch('https://lms.example.edu/keys', { ...KEYS, ...s.opts })
    ).rejects.toMatchObject({ code: 'BLOCKED_ADDRESS' });
    expect(s.send).not.toHaveBeenCalled();
  });

  it('refuses a redirect instead of following it', async () => {
    const s = seams(answer(302, '', { location: 'https://10.0.0.5/keys' }));
    await expect(
      ltiFetch('https://lms.example.edu/keys', { ...KEYS, ...s.opts })
    ).rejects.toMatchObject({ code: 'REDIRECT_REFUSED', status: 302 });
    expect(s.send).toHaveBeenCalledTimes(1);
  });

  it('refuses a non-2xx status', async () => {
    const s = seams(answer(500, 'secret body'));
    const error = await ltiFetch('https://lms.example.edu/keys', { ...KEYS, ...s.opts }).catch(
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(LtiFetchError);
    expect(error).toMatchObject({ code: 'HTTP_ERROR', status: 500 });
    expect(String((error as Error).message)).not.toContain('secret body');
    expect((error as LtiFetchError).body).toBeUndefined();
  });

  it('keeps the start of a refusal’s body only when asked, cut at the bytes asked for', async () => {
    const s = seams(answer(422, ['abcdef', 'ghij', 'never read']));
    const error = await ltiFetch('https://lms.example.edu/keys', {
      ...KEYS,
      ...s.opts,
      errorBodyMaxBytes: 8,
    }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'HTTP_ERROR', status: 422 });
    expect((error as LtiFetchError).body).toBe('abcdefgh');
    // Kept off the error's own properties, so a logged or serialized error never carries it.
    expect(Object.keys(error as object)).not.toContain('body');
    expect(JSON.stringify(error)).not.toContain('abc');
    expect(String((error as Error).message)).not.toContain('abc');
    const zipped = seams(answer(422, 'abc', { 'content-encoding': 'gzip' }));
    const unread = await ltiFetch('https://lms.example.edu/keys', {
      ...KEYS,
      ...zipped.opts,
      errorBodyMaxBytes: 8,
    }).catch((e: unknown) => e);
    expect((unread as LtiFetchError).body).toBeUndefined();
  });

  it('refuses a body over its cap, declared or streamed', async () => {
    const declared = seams(answer(200, 'x', { 'content-length': String(LTI_KEYS_MAX_BYTES + 1) }));
    await expect(
      ltiFetch('https://lms.example.edu/keys', { ...KEYS, ...declared.opts })
    ).rejects.toMatchObject({ code: 'TOO_LARGE' });
    const chunk = 'x'.repeat(16 * 1024);
    const streamed = seams(answer(200, [chunk, chunk, chunk, chunk, 'y']));
    await expect(
      ltiFetch('https://lms.example.edu/keys', { ...KEYS, ...streamed.opts })
    ).rejects.toMatchObject({ code: 'TOO_LARGE' });
  });

  it('sends a bearer to its own origin only', async () => {
    const s = seams(answer(200, '{}'));
    await expect(
      ltiFetch('https://other.example.org/scores', {
        ...KEYS,
        ...s.opts,
        bearer: { token: 'tok', origin: 'https://lms.example.edu' },
      })
    ).rejects.toMatchObject({ code: 'BEARER_ORIGIN_REFUSED' });
    expect(s.send).not.toHaveBeenCalled();

    await ltiFetch('https://lms.example.edu/scores', {
      ...KEYS,
      ...s.opts,
      bearer: { token: 'tok', origin: 'https://lms.example.edu' },
    });
    const init = (s.send.mock.calls[0] as unknown[])[2] as { headers: Record<string, string> };
    expect(init.headers.authorization).toBe('Bearer tok');
  });

  it('cuts off a lookup or a body that outlasts its deadline', async () => {
    const stalledLookup = {
      __testOnly: {
        send: vi.fn(async () => answer(200)),
        resolveAll: vi.fn(() => new Promise<never>(() => {})),
      },
    };
    await expect(
      ltiFetch('https://lms.example.edu/keys', { ...KEYS, ...stalledLookup, timeoutMs: 20 })
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(stalledLookup.__testOnly.send).not.toHaveBeenCalled();

    // A server that sends a first chunk, then nothing: the socket closes at the deadline.
    const stalledBody = seams(answer(200));
    stalledBody.send.mockImplementation(async (...args: unknown[]) => {
      const { signal } = args[2] as { signal: AbortSignal };
      return {
        ...answer(200),
        chunks: (async function* () {
          yield '{';
          await new Promise((_, reject) =>
            signal.addEventListener('abort', () => reject(new Error('closed')), { once: true })
          );
        })(),
      };
    });
    await expect(
      ltiFetch('https://lms.example.edu/keys', { ...KEYS, ...stalledBody.opts, timeoutMs: 20 })
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
  });

  it('has a connect timeout to the answer’s headers, and a body timeout from them', async () => {
    const wait = (ms: number, signal: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, ms);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(new Error('closed'));
          },
          { once: true }
        );
      });
    const slow = (connectMs: number, bodyMs: number) => {
      const s = seams(answer(200));
      s.send.mockImplementation(async (...args: unknown[]) => {
        const { signal } = args[2] as { signal: AbortSignal };
        await wait(connectMs, signal);
        return {
          ...answer(200),
          chunks: (async function* () {
            yield '{';
            await wait(bodyMs, signal);
            yield '}';
          })(),
        };
      });
      return s.opts;
    };
    // A server that never answers: cut off at the connect timeout.
    await expect(
      ltiFetch('https://lms.example.edu/keys', {
        ...KEYS,
        ...slow(10_000, 0),
        connectTimeoutMs: 20,
        bodyTimeoutMs: 10_000,
      })
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
    // Headers in time, then a body that stalls: cut off at the body timeout.
    await expect(
      ltiFetch('https://lms.example.edu/keys', {
        ...KEYS,
        ...slow(0, 10_000),
        connectTimeoutMs: 10_000,
        bodyTimeoutMs: 20,
      })
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
    // Each phase within its own timeout, together longer than either: read.
    const read = await ltiFetch('https://lms.example.edu/keys', {
      ...KEYS,
      ...slow(40, 40),
      connectTimeoutMs: 60,
      bodyTimeoutMs: 60,
    });
    expect(read.body).toBe('{}');
  });

  it('never takes an authorization or cookie header', async () => {
    const s = seams(answer(200));
    await expect(
      ltiFetch('https://lms.example.edu/keys', {
        ...KEYS,
        ...s.opts,
        headers: { Authorization: 'Bearer x' },
      })
    ).rejects.toThrow(TypeError);
  });
});

describe('on Workers', () => {
  const workers = (response: Response) => {
    vi.stubGlobal('navigator', { userAgent: 'Cloudflare-Workers' });
    const fetchMock = vi.fn(async () => response);
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };

  it('makes one fetch() with redirects returned, not followed', async () => {
    const fetchMock = workers(new Response('{"keys":[]}', { status: 200 }));
    await expect(ltiFetchJson('https://lms.example.edu/keys', KEYS)).resolves.toEqual({
      keys: [],
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(url)).toBe('https://lms.example.edu/keys');
    expect(init.redirect).toBe('manual');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('refuses the redirect it is answered with', async () => {
    workers(new Response(null, { status: 301, headers: { location: 'https://x.example/' } }));
    await expect(ltiFetch('https://lms.example.edu/keys', KEYS)).rejects.toMatchObject({
      code: 'REDIRECT_REFUSED',
    });
  });

  it.each(['https://10.0.0.5/keys', 'https://[::1]/keys', 'http://lms.example.edu/keys'])(
    'refuses %s without fetching',
    async url => {
      const fetchMock = workers(new Response('{}'));
      await expect(ltiFetch(url, KEYS)).rejects.toBeInstanceOf(LtiFetchError);
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it('counts the bytes it receives against the cap', async () => {
    workers(new Response('x'.repeat(LTI_KEYS_MAX_BYTES + 1), { status: 200 }));
    await expect(ltiFetch('https://lms.example.edu/keys', KEYS)).rejects.toMatchObject({
      code: 'TOO_LARGE',
    });
  });
});

describe('ltiSigningKeys: the one key-set check (save probe and launch)', () => {
  const rsa = (kid: string, over: Record<string, unknown> = {}) => ({
    kty: 'RSA',
    n: 'n',
    e: 'AQAB',
    kid,
    ...over,
  });

  it('answers the RSA signing keys, leaving out other kinds, encryption and private keys', () => {
    const keys = ltiSigningKeys({
      keys: [
        rsa('sig', { use: 'sig' }),
        rsa('bare'),
        rsa('enc', { use: 'enc' }),
        rsa('private', { d: 'secret' }),
        { kty: 'EC', crv: 'P-256', x: 'x', y: 'y', kid: 'ec' },
      ],
    });
    expect(keys?.map(k => k.kid)).toEqual(['sig', 'bare']);
  });

  it('refuses no key set, an empty one, one with no RSA signing key, and one over the cap', () => {
    expect(ltiSigningKeys(null)).toBeNull();
    expect(ltiSigningKeys({ nokeys: true })).toBeNull();
    expect(ltiSigningKeys({ keys: [] })).toBeNull();
    expect(ltiSigningKeys({ keys: [rsa('enc', { use: 'enc' })] })).toBeNull();
    const many = Array.from({ length: LTI_KEYS_MAX_COUNT + 1 }, (_, i) => rsa(`k${i}`));
    expect(ltiSigningKeys({ keys: many })).toBeNull();
    expect(ltiSigningKeys({ keys: many.slice(0, LTI_KEYS_MAX_COUNT) })).toHaveLength(
      LTI_KEYS_MAX_COUNT
    );
  });
});
