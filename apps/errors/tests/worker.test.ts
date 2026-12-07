import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_BODY_BYTES } from '../src/envelope.ts';
import * as entry from '../src/index.ts';
import worker from '../src/index.ts';
import { TUNNEL_PATH, UPSTREAM_TIMEOUT_MS } from '../src/relay.ts';
import {
  DSN,
  INGEST_URL,
  ORIGIN,
  TUNNEL,
  browserPost,
  envelope,
  envelopeWithoutDsn,
  fakeEnv,
  limiter,
  stubUpstream,
} from './helpers.ts';

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const call = (request: Request, env = fakeEnv()) => worker.fetch(request, env);

/** Every response, refusals included, carries these. */
function expectCommonHeaders(response: Response) {
  expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
  expect(response.headers.get('Access-Control-Allow-Credentials')).toBeNull();
  expect(response.headers.get('Access-Control-Expose-Headers')).toBe(
    'X-Sentry-Rate-Limits, Retry-After'
  );
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(response.headers.get('Set-Cookie')).toBeNull();
}

/** A stream that would yield `total` bytes, counting what was actually pulled. */
function countingStream(total: number, chunk = 64 * 1024) {
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= total) return controller.close();
      const size = Math.min(chunk, total - sent);
      sent += size;
      controller.enqueue(new Uint8Array(size).fill(0x61));
    },
  });
  return { stream, pulled: () => sent };
}

describe('the entry module', () => {
  it('exports the handler only (workerd reads every named export as a handler)', () => {
    expect(Object.keys(entry)).toEqual(['default']);
  });
});

describe('routing', () => {
  it('serves only POST on the tunnel path', async () => {
    expect(TUNNEL_PATH).toBe('/e');
    stubUpstream();
    expect((await call(new Request(`${ORIGIN}/`))).status).toBe(404);
    expect(
      (await call(new Request(`${ORIGIN}/envelope`, { method: 'POST', body: envelope() }))).status
    ).toBe(404);
    expect(
      (await call(new Request(`${ORIGIN}/e/`, { method: 'POST', body: envelope() }))).status
    ).toBe(404);
    const get = await call(new Request(TUNNEL));
    expect(get.status).toBe(405);
    expect(get.headers.get('Allow')).toBe('POST, OPTIONS');
    for (const method of ['PUT', 'DELETE', 'PATCH', 'HEAD']) {
      expect((await call(new Request(TUNNEL, { method }))).status).toBe(405);
    }
  });

  it('never answers with HTML or echoes the request', async () => {
    stubUpstream();
    const response = await call(new Request(`${ORIGIN}/<script>alert(1)</script>`));
    expect(response.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
    expect(await response.text()).toBe('not found\n');
  });

  it('answers a CORS preflight on the tunnel path', async () => {
    const response = await call(
      new Request(TUNNEL, {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://app.example.test',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'content-type',
        },
      })
    );
    expect(response.status).toBe(204);
    expect(response.headers.get('Access-Control-Allow-Methods')).toBe('POST, OPTIONS');
    expect(response.headers.get('Access-Control-Allow-Headers')).toBe('Content-Type');
    expect(response.headers.get('Access-Control-Max-Age')).toBe('86400');
    expectCommonHeaders(response);
  });

  it('ignores a query string on the tunnel path', async () => {
    const calls = stubUpstream();
    const response = await call(new Request(`${TUNNEL}?x=1`, { method: 'POST', body: envelope() }));
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
  });

  it('names the version answering', async () => {
    const response = await call(new Request(`${ORIGIN}/`));
    expect(response.headers.get('X-Worker-Version')).toBe('version-1');
    const bare = await call(new Request(`${ORIGIN}/`), fakeEnv({ CF_VERSION_METADATA: undefined }));
    expect(bare.headers.get('X-Worker-Version')).toBeNull();
  });
});

describe('configuration', () => {
  it.each([
    ['unset', undefined],
    ['blank', '  '],
    ['not a DSN', 'not-a-dsn'],
    ['a DSN without a key', 'https://o1.ingest.sentry.io/2'],
    ['plain http to a real host', 'http://key@o1.ingest.sentry.io/2'],
  ])('answers 503 to everything and forwards nothing when the DSN is %s', async (_, value) => {
    const calls = stubUpstream();
    const env = fakeEnv({ SENTRY_DSN: value });
    for (const request of [
      browserPost(envelope()),
      new Request(TUNNEL, { method: 'OPTIONS' }),
      new Request(`${ORIGIN}/`),
    ]) {
      const response = await call(request, env);
      expect(response.status).toBe(503);
      expectCommonHeaders(response);
    }
    expect(calls).toHaveLength(0);
  });

  it('accepts plain http only for a local ingest', async () => {
    const calls = stubUpstream();
    const local = 'http://key@127.0.0.1:18931/7';
    const response = await call(browserPost(envelope(local)), fakeEnv({ SENTRY_DSN: local }));
    expect(response.status).toBe(200);
    expect(calls[0].url).toBe(
      'http://127.0.0.1:18931/api/7/envelope/?sentry_version=7&sentry_key=key'
    );
  });
});

describe('the DSN check', () => {
  it('forwards an envelope for our project, unchanged, to its ingest', async () => {
    const calls = stubUpstream();
    const body = envelope();
    const response = await call(browserPost(body));
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(INGEST_URL);
    expect(calls[0].init.method).toBe('POST');
    expect(new TextDecoder().decode(calls[0].body)).toBe(body);
    expect(calls[0].init.headers).toEqual({
      'Content-Type': 'application/x-sentry-envelope',
      Origin: 'https://app.example.test',
    });
    expectCommonHeaders(response);
  });

  it('keeps a DSN path prefix (self-hosted Sentry behind a path)', async () => {
    const calls = stubUpstream();
    const prefixed = 'https://key@sentry.example.test/sentry/42';
    await call(browserPost(envelope(prefixed)), fakeEnv({ SENTRY_DSN: prefixed }));
    expect(calls[0].url).toBe(
      'https://sentry.example.test/sentry/api/42/envelope/?sentry_version=7&sentry_key=key'
    );
  });

  it.each([
    ['another project on the same ingest', DSN.replace(/\d+$/, '4500000000002')],
    ['another key for our project', DSN.replace('abc123public', 'otherkey')],
    ['another ingest host', DSN.replace('o4500000000000.ingest.us.sentry.io', 'evil.example.test')],
    ['another port', DSN.replace('sentry.io/', 'sentry.io:8443/')],
    ['plain http', DSN.replace('https:', 'http:')],
    ['a path prefix', DSN.replace('.io/', '.io/x/')],
    ['a secret key', DSN.replace('abc123public', 'abc123public:secret')],
    ['not a DSN', 'nope'],
    [
      'a malformed escape in the key',
      'https://%E0%A4%A@o4500000000000.ingest.us.sentry.io/4500000000001',
    ],
    ['a number', 42],
    ['an object', { host: 'o4500000000000.ingest.us.sentry.io' }],
    ['null', null],
  ])('refuses an envelope naming %s, forwarding nothing', async (_, dsn) => {
    const calls = stubUpstream();
    const response = await call(browserPost(envelope(dsn)));
    expect(response.status).toBe(403);
    expect(await response.text()).toBe('dsn not allowed\n');
    expect(calls).toHaveLength(0);
    expectCommonHeaders(response);
  });

  it('compares the host without regard to case', async () => {
    const calls = stubUpstream();
    const response = await call(browserPost(envelope(DSN.replace('ingest', 'INGEST'))));
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
  });

  it.each([
    ['an empty body', ''],
    ['a header that is not JSON', 'hello\n{}'],
    ['a header that is an array', '[1]\n{}'],
    ['a header that is a string', '"x"\n{}'],
    ['a header that is null', 'null\n{}'],
    ['a header with no dsn', envelopeWithoutDsn()],
    ['invalid UTF-8', new Uint8Array([0xff, 0xfe, 0x0a])],
  ])('answers 400 for %s', async (_, body) => {
    const calls = stubUpstream();
    const response = await call(browserPost(body));
    expect(response.status).toBe(400);
    expect(calls).toHaveLength(0);
    expectCommonHeaders(response);
  });

  it('refuses a first line longer than 64 KiB', async () => {
    const calls = stubUpstream();
    const header = JSON.stringify({ dsn: DSN, pad: 'x'.repeat(64 * 1024) });
    const response = await call(browserPost(`${header}\n{}`));
    expect(response.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it('accepts a header-only envelope with no trailing newline', async () => {
    const calls = stubUpstream();
    const response = await call(browserPost(JSON.stringify({ dsn: DSN })));
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
  });
});

describe('the body cap', () => {
  it('refuses a declared length over the cap before reading anything', async () => {
    const calls = stubUpstream();
    const { stream, pulled } = countingStream(MAX_BODY_BYTES + 1);
    const request = new Request(TUNNEL, {
      method: 'POST',
      body: stream,
      headers: { 'Content-Length': String(MAX_BODY_BYTES + 1) },
      // @ts-expect-error Node's fetch needs `duplex` for a stream body.
      duplex: 'half',
    });
    const response = await call(request);
    expect(response.status).toBe(413);
    expect(pulled()).toBeLessThanOrEqual(64 * 1024);
    expect(calls).toHaveLength(0);
    expectCommonHeaders(response);
  });

  it('stops reading a body with no length at the cap', async () => {
    const calls = stubUpstream();
    const { stream, pulled } = countingStream(8 * MAX_BODY_BYTES);
    const request = new Request(TUNNEL, {
      method: 'POST',
      body: stream,
      // @ts-expect-error Node's fetch needs `duplex` for a stream body.
      duplex: 'half',
    });
    expect(request.headers.get('content-length')).toBeNull();
    const response = await call(request);
    expect(response.status).toBe(413);
    expect(pulled()).toBeLessThan(MAX_BODY_BYTES + 3 * 64 * 1024);
    expect(calls).toHaveLength(0);
  });

  it('does not trust a declared length smaller than the body', async () => {
    const calls = stubUpstream();
    const { stream } = countingStream(MAX_BODY_BYTES + 10);
    const request = new Request(TUNNEL, {
      method: 'POST',
      body: stream,
      headers: { 'Content-Length': '100' },
      // @ts-expect-error Node's fetch needs `duplex` for a stream body.
      duplex: 'half',
    });
    expect((await call(request)).status).toBe(413);
    expect(calls).toHaveLength(0);
  });

  it('forwards an envelope exactly at the cap', async () => {
    const calls = stubUpstream();
    const head = `${JSON.stringify({ dsn: DSN })}\n${JSON.stringify({ type: 'span' })}\n`;
    const body = head + 'x'.repeat(MAX_BODY_BYTES - head.length);
    expect(new TextEncoder().encode(body).byteLength).toBe(MAX_BODY_BYTES);
    expect((await call(browserPost(body))).status).toBe(200);
    expect(calls[0].body.byteLength).toBe(MAX_BODY_BYTES);
    expect((await call(browserPost(body + 'x'))).status).toBe(413);
  });
});

describe('privacy', () => {
  it('forwards only the content type and the Origin, none of the visitor’s headers', async () => {
    const calls = stubUpstream();
    await call(browserPost(envelope()));
    const sent = new Headers(calls[0].init.headers);
    expect([...sent.keys()].sort()).toEqual(['content-type', 'origin']);
    expect(sent.get('content-type')).toBe('application/x-sentry-envelope');
    // The site's origin (Sentry's "Allowed Domains" filter reads it), not the visitor.
    expect(sent.get('origin')).toBe('https://app.example.test');
    for (const name of [
      'cf-connecting-ip',
      'x-forwarded-for',
      'x-real-ip',
      'x-sentry-forwarded-for',
      'cookie',
      'referer',
      'user-agent',
    ]) {
      expect(sent.get(name)).toBeNull();
    }
    expect(Object.keys(calls[0].init).sort()).toEqual(['body', 'headers', 'method', 'signal']);
  });

  it('sends no Origin when the request had none', async () => {
    const calls = stubUpstream();
    const request = browserPost(envelope());
    request.headers.delete('Origin');
    await call(request);
    expect([...new Headers(calls[0].init.headers).keys()]).toEqual(['content-type']);
  });

  it('logs no address, User-Agent, DSN or body, even for unexpected errors', async () => {
    const logged = [
      vi.spyOn(console, 'log'),
      vi.spyOn(console, 'info'),
      vi.spyOn(console, 'warn'),
      vi.spyOn(console, 'error'),
    ];
    const secretish = `failed on ${INGEST_URL} for 203.0.113.7 boom`;
    const throwing = {
      limit: async () => {
        throw new Error(secretish);
      },
    };
    stubUpstream(() => {
      throw new TypeError(secretish);
    });
    await call(browserPost(envelope()));
    await call(browserPost(envelope()), fakeEnv({ ERRORS_RATE_LIMIT: throwing }));
    await call(browserPost(envelope(DSN.replace('abc123public', 'otherkey'))));
    await call(browserPost(envelope()), fakeEnv({ ERRORS_RATE_LIMIT: limiter(false) }));
    await call(browserPost('not an envelope'));
    // A body that fails mid-read reaches the handler's catch-all.
    const broken = new ReadableStream({
      pull(controller) {
        controller.error(new Error(secretish));
      },
    });
    const failing = await call(
      new Request(TUNNEL, {
        method: 'POST',
        body: broken,
        headers: { 'cf-connecting-ip': '203.0.113.7' },
        // @ts-expect-error Node's fetch needs `duplex` for a stream body.
        duplex: 'half',
      })
    );
    expect(failing.status).toBe(500);

    const lines = logged.flatMap(spy => spy.mock.calls.map(args => args.map(String).join(' ')));
    expect(lines.length).toBeGreaterThanOrEqual(6);
    for (const line of lines) {
      for (const leak of ['203.0.113.7', 'Mozilla', 'abc123public', 'otherkey', 'ingest', 'boom']) {
        expect(line).not.toContain(leak);
      }
    }
  });
});

describe('rate limiting', () => {
  it('limits per client address, IPv6 by its /64', async () => {
    stubUpstream();
    const binding = limiter(true);
    const env = fakeEnv({ ERRORS_RATE_LIMIT: binding });
    await call(browserPost(envelope(), { 'cf-connecting-ip': '2001:db8:1:2:3:4:5:6' }), env);
    await call(browserPost(envelope(), { 'cf-connecting-ip': '198.51.100.4' }), env);
    expect(binding.keys).toEqual(['2001:db8:1:2::/64', '198.51.100.4']);
  });

  it('answers 429 with Retry-After over the limit, reading and forwarding nothing', async () => {
    const calls = stubUpstream();
    const response = await call(
      browserPost(envelope()),
      fakeEnv({ ERRORS_RATE_LIMIT: limiter(false) })
    );
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('60');
    expect(calls).toHaveLength(0);
    expectCommonHeaders(response);
  });

  it('does not count preflights', async () => {
    const binding = limiter(false);
    const response = await call(
      new Request(TUNNEL, { method: 'OPTIONS' }),
      fakeEnv({ ERRORS_RATE_LIMIT: binding })
    );
    expect(response.status).toBe(204);
    expect(binding.keys).toEqual([]);
  });

  it('has no limit without the binding, and lets requests through when it throws', async () => {
    const calls = stubUpstream();
    expect(
      (await call(browserPost(envelope()), fakeEnv({ ERRORS_RATE_LIMIT: undefined }))).status
    ).toBe(200);
    const broken = {
      limit: async () => {
        throw new Error('binding down');
      },
    };
    expect(
      (await call(browserPost(envelope()), fakeEnv({ ERRORS_RATE_LIMIT: broken }))).status
    ).toBe(200);
    expect(calls).toHaveLength(2);
  });
});

describe('the reply', () => {
  it('mirrors the upstream status and passes the back-off headers through', async () => {
    stubUpstream(
      () =>
        new Response('{"detail":"rate limited"}', {
          status: 429,
          headers: {
            'Retry-After': '17',
            'X-Sentry-Rate-Limits': '60:error;transaction:key',
            'Set-Cookie': 'upstream=1',
            'Content-Type': 'application/json',
          },
        })
    );
    const response = await call(browserPost(envelope()));
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('17');
    expect(response.headers.get('X-Sentry-Rate-Limits')).toBe('60:error;transaction:key');
    expect(response.headers.get('Set-Cookie')).toBeNull();
    expect(await response.text()).toBe('');
    expectCommonHeaders(response);
  });

  it.each([200, 400, 403, 413, 500])('mirrors an upstream %i', async status => {
    stubUpstream(() => new Response(null, { status }));
    expect((await call(browserPost(envelope()))).status).toBe(status);
  });

  it('answers 502 when the ingest cannot be reached', async () => {
    stubUpstream(() => {
      throw new TypeError('fetch failed');
    });
    const response = await call(browserPost(envelope()));
    expect(response.status).toBe(502);
    expectCommonHeaders(response);
  });

  it('bounds the upstream wait and answers 502 on timeout, never hanging', async () => {
    let signal: AbortSignal | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_, reject) => {
            signal = init.signal ?? undefined;
            signal?.addEventListener('abort', () => reject(signal?.reason));
          })
      )
    );
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const controller = new AbortController();
    timeout.mockReturnValue(controller.signal);
    const pending = call(browserPost(envelope()));
    await vi.waitFor(() => expect(signal).toBeDefined());
    expect(timeout).toHaveBeenCalledWith(UPSTREAM_TIMEOUT_MS);
    controller.abort(new DOMException('timed out', 'TimeoutError'));
    const response = await pending;
    expect(response.status).toBe(502);
  });
});
