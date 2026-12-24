/**
 * `authSecret`: the configured secret wherever it is set; the public
 * development secret only in development and tests; a throw anywhere else.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { authSecret } from '../authSecret.ts';

const saved = { ...process.env };

afterEach(() => {
  process.env = { ...saved };
});

describe('authSecret', () => {
  it('answers the configured secret', () => {
    process.env.BETTER_AUTH_SECRET = 'configured-secret-at-least-32-characters';
    process.env.NODE_ENV = 'production';
    expect(authSecret('a test')).toBe('configured-secret-at-least-32-characters');
  });

  it('stands in the development secret only in development and tests', () => {
    delete process.env.BETTER_AUTH_SECRET;
    for (const env of ['development', 'test']) {
      process.env.NODE_ENV = env;
      expect(authSecret('a test')).toMatch(/^dev-secret/);
    }
    for (const env of ['production', 'staging', '']) {
      process.env.NODE_ENV = env;
      expect(() => authSecret('a test')).toThrow(/BETTER_AUTH_SECRET is not set: a test/);
    }
  });
});
