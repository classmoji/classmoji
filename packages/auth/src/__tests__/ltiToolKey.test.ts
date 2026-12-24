/**
 * Sealing LTI tool keys: the private JWK opens only under the secret it was
 * sealed with, and the public development secret is never used outside
 * development and tests. The key lifecycle on a real database is in
 * ./ltiToolKey.integration.test.ts.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { openPrivateJwk, sealPrivateJwk } from '../ltiToolKey.ts';

const JWK = { kty: 'RSA', n: 'modulus', e: 'AQAB', d: 'private-exponent', kid: 'k1' };
const saved = { ...process.env };

afterEach(() => {
  process.env = { ...saved };
});

describe('sealPrivateJwk / openPrivateJwk', () => {
  it('opens what it sealed, and the sealed text holds no key material', () => {
    process.env.BETTER_AUTH_SECRET = 'secret-one-that-is-at-least-32-chars!!';
    const sealed = sealPrivateJwk(JWK);
    expect(sealed).toMatch(/^v1\./);
    expect(sealed).not.toContain('private-exponent');
    expect(openPrivateJwk(sealed)).toEqual(JWK);
  });

  it('refuses to open under another secret', () => {
    process.env.BETTER_AUTH_SECRET = 'secret-one-that-is-at-least-32-chars!!';
    const sealed = sealPrivateJwk(JWK);
    process.env.BETTER_AUTH_SECRET = 'secret-two-that-is-at-least-32-chars!!';
    expect(() => openPrivateJwk(sealed)).toThrow();
  });

  it('refuses a sealed key whose ciphertext was changed', () => {
    process.env.BETTER_AUTH_SECRET = 'secret-one-that-is-at-least-32-chars!!';
    const sealed = sealPrivateJwk(JWK);
    const tampered = sealed.replace(/\.([^.]+)$/, (_m, data: string) => `.${data.slice(0, -2)}AA`);
    expect(() => openPrivateJwk(tampered)).toThrow();
  });

  it('never seals under the development secret outside development and tests', () => {
    delete process.env.BETTER_AUTH_SECRET;
    process.env.NODE_ENV = 'production';
    expect(() => sealPrivateJwk(JWK)).toThrow(/BETTER_AUTH_SECRET/);
    process.env.NODE_ENV = 'test';
    expect(() => sealPrivateJwk(JWK)).not.toThrow();
  });
});
