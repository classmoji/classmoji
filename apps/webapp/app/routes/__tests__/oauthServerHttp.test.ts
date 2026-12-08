/**
 * The authorization server as the webapp serves it over HTTP:
 *   - api.auth.$ hands the better-auth 1.4 MCP paths (`/api/auth/mcp/*`) to
 *     better-auth as they came, which serves nothing there (404; the real
 *     router's answer is pinned in packages/auth's disabledPaths.test.ts);
 *   - the guard refuses a redirect URI the consent page would not follow,
 *     and lets native app schemes through;
 *   - token, registration, revocation and the signing keys answer any origin
 *     (CORS, no credentials), errors included, and a preflight is answered
 *     without reaching better-auth; nothing else gets the headers;
 *   - the four discovery routes answer any origin too, preflight included,
 *     and leave out every DPoP key, back-channel logout claim and turned-off
 *     endpoint oauth-provider writes (#919);
 *   - a registration over the size limits is refused before better-auth;
 *   - a form body over the size or field limit is refused before better-auth.
 * better-auth itself is stood in (auth.handler, and the two endpoints the
 * discovery helpers read); the helpers are oauth-provider's own.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handler: vi.fn<(request: Request) => Promise<Response>>(),
  // What oauth-provider writes: DPoP keys, back-channel logout, and endpoints
  // the router turns off (with their details), beside one it serves.
  serverConfig: vi.fn(async () => ({
    issuer: 'http://localhost:3000',
    token_endpoint: 'x',
    dpop_signing_alg_values_supported: ['EdDSA', 'ES256'],
    dpop_bound_access_tokens_required: false,
    backchannel_logout_supported: true,
    backchannel_logout_session_supported: true,
    userinfo_endpoint: 'http://localhost:3000/api/auth/oauth2/userinfo',
    end_session_endpoint: 'http://localhost:3000/api/auth/oauth2/end-session',
    introspection_endpoint: 'http://localhost:3000/api/auth/oauth2/introspect',
    introspection_endpoint_auth_methods_supported: ['client_secret_basic'],
  })),
}));

vi.mock('@classmoji/auth/server', async () => {
  const provider = await import('@better-auth/oauth-provider');
  return {
    auth: {
      handler: (request: Request) => mocks.handler(request),
      api: { getOAuthServerConfig: mocks.serverConfig, getOpenIdConfig: mocks.serverConfig },
    },
    oauthProviderAuthServerMetadata: provider.oauthProviderAuthServerMetadata,
    oauthProviderOpenIdConfigMetadata: provider.oauthProviderOpenIdConfigMetadata,
  };
});

const authRoute = await import('../api.auth.$.ts');
const discoveryRoutes = [
  [
    '/.well-known/oauth-authorization-server',
    await import('../[.]well-known.oauth-authorization-server/route.ts'),
  ],
  [
    '/.well-known/oauth-authorization-server/api/auth',
    await import('../[.]well-known.oauth-authorization-server.api.auth/route.ts'),
  ],
  [
    '/.well-known/openid-configuration',
    await import('../[.]well-known.openid-configuration/route.ts'),
  ],
  [
    '/.well-known/openid-configuration/api/auth',
    await import('../[.]well-known.openid-configuration.api.auth/route.ts'),
  ],
] as const;

const ORIGIN = 'http://localhost:3000';

/** A request as the route gets it: GET, HEAD and OPTIONS to the loader, the rest to the action. */
function send(path: string, init: RequestInit = {}): Promise<Response> {
  const request = new Request(`${ORIGIN}${path}`, init);
  const method = request.method;
  const run =
    method === 'GET' || method === 'HEAD' || method === 'OPTIONS'
      ? authRoute.loader
      : authRoute.action;
  return run({ request } as never) as Promise<Response>;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const registration = (redirectUris: unknown[]) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ client_name: 'Some client', redirect_uris: redirectUris }),
});

beforeEach(() => {
  mocks.handler.mockReset();
  mocks.handler.mockResolvedValue(json({ ok: true }));
});

describe('the 1.4 MCP paths', () => {
  // The stand-in answers these paths as better-auth's router does: 404.
  beforeEach(() => {
    mocks.handler.mockImplementation(async request =>
      new URL(request.url).pathname.startsWith('/api/auth/mcp/')
        ? new Response(null, { status: 404 })
        : json({ ok: true })
    );
  });

  it.each([
    ['/api/auth/mcp/token', 'POST'],
    ['/api/auth/mcp/register', 'POST'],
    ['/api/auth/mcp/authorize?client_id=c1', 'GET'],
  ])(
    '%s answers 404: handed to better-auth at that path, not an oauth2 one',
    async (path, method) => {
      const res = await send(path, {
        method,
        ...(method === 'POST'
          ? {
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ redirect_uris: ['http://127.0.0.1:1/cb'] }),
            }
          : {}),
      });

      expect(res.status).toBe(404);
      expect(mocks.handler).toHaveBeenCalledOnce();
      const handed = mocks.handler.mock.calls[0]![0];
      expect(handed.url).toBe(`${ORIGIN}${path}`);
      expect(handed.method).toBe(method);
      // Not one of the endpoints browser-based clients call.
      expect(res.headers.get('access-control-allow-origin')).toBeNull();
    }
  );

  it('a registration at /api/auth/mcp/register is not one: the guard leaves it to the 404', async () => {
    const res = await send('/api/auth/mcp/register', registration(['javascript:alert(1)']));

    expect(res.status).toBe(404);
    expect(mocks.handler).toHaveBeenCalledOnce();
    expect(mocks.handler.mock.calls[0]![0].url).toBe(`${ORIGIN}/api/auth/mcp/register`);
  });
});

describe('client registration', () => {
  it.each([['blob:https://x.example/1'], ['data:text/html,x'], ['file:///x']])(
    'refuses %s before better-auth',
    async uri => {
      const res = await send(
        '/api/auth/oauth2/register',
        registration(['https://ok.example/cb', uri])
      );
      expect(res.status).toBe(400);
      expect(mocks.handler).not.toHaveBeenCalled();
    }
  );

  it('refuses one whose client_name is over the size limit before better-auth', async () => {
    const res = await send('/api/auth/oauth2/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'N'.repeat(201),
        redirect_uris: ['https://ok.example/cb'],
      }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'invalid_client_metadata' });
    expect(mocks.handler).not.toHaveBeenCalled();
  });

  it('hands a native app scheme on to better-auth', async () => {
    mocks.handler.mockResolvedValue(json({ client_id: 'new' }, 201));
    const res = await send(
      '/api/auth/oauth2/register',
      registration(['cursor://anysphere.cursor-retrieval/oauth/callback'])
    );
    expect(res.status).toBe(201);
    expect(mocks.handler).toHaveBeenCalledOnce();
  });
});

describe('CORS', () => {
  const CORS_PATHS = [
    ['/api/auth/oauth2/token', 'POST'],
    ['/api/auth/oauth2/register', 'POST'],
    ['/api/auth/oauth2/revoke', 'POST'],
    ['/api/auth/jwks', 'GET'],
  ] as const;

  it.each(CORS_PATHS)('%s answers any origin, without credentials', async (path, method) => {
    const res = await send(path, {
      method,
      headers: { origin: 'https://inspector.example' },
      ...(method === 'POST' ? { body: 'grant_type=x' } : {}),
    });
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('access-control-allow-credentials')).toBeNull();
  });

  it.each([
    [400, { error: 'invalid_grant' }],
    [429, { message: 'Too many requests' }],
  ])('carries the headers on a %s from better-auth, unchanged otherwise', async (status, body) => {
    mocks.handler.mockResolvedValue(json(body, status));
    const res = await send('/api/auth/oauth2/token', { method: 'POST', body: 'grant_type=x' });
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual(body);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
  });

  it.each(CORS_PATHS)('answers a preflight for %s itself', async path => {
    const res = await send(path, {
      method: 'OPTIONS',
      headers: {
        origin: 'https://inspector.example',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization, content-type',
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('access-control-allow-headers')).toMatch(/Authorization/);
    expect(mocks.handler).not.toHaveBeenCalled();
  });

  it.each([
    ['/api/auth/oauth2/authorize?client_id=c1', 'GET'],
    ['/api/auth/oauth2/consent', 'POST'],
    ['/api/auth/get-session', 'GET'],
    ['/api/auth/sign-in/email', 'POST'],
  ])('is not on %s', async (path, method) => {
    const res = await send(path, { method, ...(method === 'POST' ? { body: '{}' } : {}) });
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('leaves a preflight elsewhere to better-auth', async () => {
    mocks.handler.mockResolvedValue(new Response(null, { status: 404 }));
    const res = await send('/api/auth/oauth2/consent', { method: 'OPTIONS' });
    expect(mocks.handler).toHaveBeenCalledOnce();
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('a form body', () => {
  const URLENCODED = 'application/x-www-form-urlencoded';
  const fieldsOf = (count: number) => Array.from({ length: count }, () => 'a=1').join('&');

  it('of a token request reaches better-auth as it was sent', async () => {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: 'c'.repeat(64),
      redirect_uri: 'http://localhost:54321/callback',
      client_id: 'https://client.example/oauth/client-metadata.json',
      code_verifier: 'v'.repeat(128),
      resource: 'https://mcp.example/mcp',
    }).toString();
    await send('/api/auth/oauth2/token', {
      method: 'POST',
      headers: { 'content-type': URLENCODED },
      body,
    });

    expect(mocks.handler).toHaveBeenCalledOnce();
    const handed = mocks.handler.mock.calls[0]![0];
    expect(handed.headers.get('content-type')).toBe(URLENCODED);
    expect(await handed.text()).toBe(body);
  });

  it('with more than 10,000 fields is refused on a token request before better-auth, readable by a browser client', async () => {
    const res = await send('/api/auth/oauth2/token', {
      method: 'POST',
      headers: { 'content-type': URLENCODED },
      body: fieldsOf(10_001),
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ error: 'invalid_request' });
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(mocks.handler).not.toHaveBeenCalled();
  });

  it('with more than 10,000 fields is refused on a 1.4 MCP path too, with no CORS header', async () => {
    const res = await send('/api/auth/mcp/token', {
      method: 'POST',
      headers: { 'content-type': URLENCODED },
      body: fieldsOf(10_001),
    });
    expect(res.status).toBe(413);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(mocks.handler).not.toHaveBeenCalled();
  });

  it('over the size limit is refused on a sign-in before better-auth', async () => {
    const res = await send('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'content-type': URLENCODED },
      body: 'email='.padEnd(64 * 1024 + 1, 'x'),
    });
    expect(res.status).toBe(413);
    expect(mocks.handler).not.toHaveBeenCalled();
  });
});

describe('the discovery documents', () => {
  it.each(discoveryRoutes)('%s answers any origin', async (path, route) => {
    const res = (await route.loader({
      request: new Request(`${ORIGIN}${path}`, {
        headers: { origin: 'https://inspector.example' },
      }),
    } as never)) as Response;

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ issuer: 'http://localhost:3000', token_endpoint: 'x' });
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('access-control-allow-credentials')).toBeNull();
    // oauth-provider's own caching header stays.
    expect(res.headers.get('cache-control')).toBeTruthy();
  });

  it.each(discoveryRoutes)('%s answers a preflight', async (path, route) => {
    mocks.serverConfig.mockClear();
    const res = (await route.loader({
      request: new Request(`${ORIGIN}${path}`, { method: 'OPTIONS' }),
    } as never)) as Response;

    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-headers')).toMatch(/MCP-Protocol-Version/);
    expect(mocks.serverConfig).not.toHaveBeenCalled();
  });
});
