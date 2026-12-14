/**
 * How the confined path rule reads session token cookies: as better-auth does
 * (one pair of surrounding quotes dropped, URL-decoded), and only with a
 * signature of this deployment's secret.
 */
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { requestSessionTokens, tokenOfSignedValue } from '../lti/confinedHooks.ts';
import { AUTH_SECRET, COOKIE_PREFIX } from '../secret.ts';

const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWx';
const sign = (token: string, secret = AUTH_SECRET) =>
  encodeURIComponent(`${token}.${createHmac('sha256', secret).update(token).digest('base64')}`);

describe('tokenOfSignedValue', () => {
  it('reads a signed value, quoted or not', () => {
    expect(tokenOfSignedValue(sign(TOKEN), AUTH_SECRET)).toBe(TOKEN);
    expect(tokenOfSignedValue(`"${sign(TOKEN)}"`, AUTH_SECRET)).toBe(TOKEN);
  });

  it('refuses a value signed with another secret, or not signed', () => {
    expect(tokenOfSignedValue(sign(TOKEN, 'another-secret'), AUTH_SECRET)).toBeNull();
    expect(tokenOfSignedValue(`${TOKEN}.junk`, AUTH_SECRET)).toBeNull();
    expect(tokenOfSignedValue(TOKEN, AUTH_SECRET)).toBeNull();
  });

  it('reads the shape alone without a secret', () => {
    expect(tokenOfSignedValue(`${TOKEN}.junk`)).toBe(TOKEN);
  });
});

describe('requestSessionTokens', () => {
  it('reads both cookie names, signed ones only, in header order', () => {
    const other = 'ZyXwVuTsRqPoNmLkJiHgFeDc';
    const headers = new Headers({
      cookie: [
        `__Secure-${COOKIE_PREFIX}.session_token=${TOKEN}.forged`,
        `__Secure-${COOKIE_PREFIX}.session_token="${sign(other)}"`,
        `${COOKIE_PREFIX}.session_token=${sign(TOKEN)}`,
      ].join('; '),
    });
    expect(requestSessionTokens(headers, AUTH_SECRET)).toEqual([other, TOKEN]);
    // Under another secret (the one better-auth signs with, if rotated) none count.
    expect(requestSessionTokens(headers, 'rotated-secret')).toEqual([]);
  });
});
