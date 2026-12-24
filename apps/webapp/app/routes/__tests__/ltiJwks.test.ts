/**
 * GET /lti/jwks.json serves the LTI tool key set (`publishedJwks`), readable
 * from any origin, and nothing from the OAuth server's `jwks` table.
 */

import { describe, expect, it, vi } from 'vitest';

const publishedJwks = vi.hoisted(() =>
  vi.fn(async () => ({
    keys: [{ kty: 'RSA', n: 'modulus', e: 'AQAB', kid: 'tool-1', alg: 'RS256', use: 'sig' }],
  }))
);
vi.mock('@classmoji/auth/lti-tool-key', () => ({ publishedJwks }));

const { loader } = await import('../lti.jwks[.]json/route.ts');

describe('GET /lti/jwks.json', () => {
  it('answers the tool key set, public and cacheable', async () => {
    const res = await loader();
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('cache-control')).toMatch(/^public/);
    expect(await res.json()).toEqual(await publishedJwks.mock.results[0]!.value);
  });
});
