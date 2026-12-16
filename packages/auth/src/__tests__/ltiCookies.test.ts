/**
 * The launch's own cookies over https (the production shape, and a tunnel in
 * development): `__Host-` names, Secure, no Domain, the login state
 * `SameSite=None` so the platform's cross-site form post carries it back, the
 * ticket binding `SameSite=Lax`. Over plain http (local tests only) both fall
 * back to Lax with no prefix, since a browser refuses None without Secure.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  expiredStateCookie,
  isFramedRequest,
  stateCookie,
  stateCookieName,
  ticketCookie,
  ticketCookieName,
} from '../lti/cookies.ts';

const STATE = 'a'.repeat(40);
const before = process.env.WEBAPP_URL;
afterEach(() => {
  process.env.WEBAPP_URL = before;
});

const attrs = (cookie: string) => cookie.split('; ').slice(1);

describe('LTI cookies over https', () => {
  it('the login state: __Host-, Secure, SameSite=None, HttpOnly, Path=/, no Domain, 10 minutes', () => {
    process.env.WEBAPP_URL = 'https://app.example.test';
    const cookie = stateCookie(STATE, 'signed');
    expect(cookie.startsWith(`__Host-`)).toBe(true);
    expect(cookie.split('=')[0]).toBe(stateCookieName(STATE));
    expect(attrs(cookie).sort()).toEqual(
      ['HttpOnly', 'Max-Age=600', 'Path=/', 'SameSite=None', 'Secure'].sort()
    );
  });

  it('the ticket binding: __Host-, Secure, SameSite=Lax', () => {
    process.env.WEBAPP_URL = 'https://app.example.test';
    const cookie = ticketCookie('b'.repeat(40));
    expect(cookie.split('=')[0]).toBe(ticketCookieName());
    expect(ticketCookieName().startsWith('__Host-')).toBe(true);
    expect(attrs(cookie)).toContain('SameSite=Lax');
    expect(attrs(cookie)).toContain('Secure');
    expect(cookie).not.toMatch(/Domain=/i);
  });

  it('an expired state keeps the attributes a browser needs to match and drop it', () => {
    process.env.WEBAPP_URL = 'https://app.example.test';
    const cookie = expiredStateCookie(stateCookieName(STATE));
    expect(attrs(cookie)).toEqual(
      expect.arrayContaining(['Max-Age=0', 'Path=/', 'SameSite=None', 'Secure'])
    );
  });
});

describe('LTI cookies over plain http', () => {
  it('no prefix, no Secure, Lax for both', () => {
    process.env.WEBAPP_URL = 'http://localhost:3000';
    const state = stateCookie(STATE, 'signed');
    expect(state.startsWith('__Host-')).toBe(false);
    expect(attrs(state)).toContain('SameSite=Lax');
    expect(attrs(state)).not.toContain('Secure');
    expect(attrs(ticketCookie('b'.repeat(40)))).not.toContain('Secure');
  });
});

describe('LTI cookies inside the LMS page (framed)', () => {
  it('the login state, its expiry and the ticket binding: SameSite=None; Secure; Partitioned', () => {
    process.env.WEBAPP_URL = 'https://app.example.test';
    for (const cookie of [
      stateCookie(STATE, 'signed', { framed: true }),
      expiredStateCookie(stateCookieName(STATE), { framed: true }),
      ticketCookie('b'.repeat(40), { framed: true }),
    ]) {
      expect(attrs(cookie)).toEqual(
        expect.arrayContaining(['SameSite=None', 'Secure', 'Partitioned'])
      );
    }
    expect(attrs(ticketCookie('b'.repeat(40)))).not.toContain('Partitioned');
    expect(attrs(stateCookie(STATE, 'signed'))).not.toContain('Partitioned');
  });

  it('over plain http a framed cookie stays Lax, never Partitioned', () => {
    process.env.WEBAPP_URL = 'http://localhost:3000';
    const cookie = ticketCookie('b'.repeat(40), { framed: true });
    expect(attrs(cookie)).toContain('SameSite=Lax');
    expect(attrs(cookie)).not.toContain('Partitioned');
  });

  it('isFramedRequest reads Sec-Fetch-Dest: iframe or frame only', () => {
    const dest = (value?: string) =>
      isFramedRequest(new Headers(value ? { 'sec-fetch-dest': value } : {}));
    expect(dest('iframe')).toBe(true);
    expect(dest('frame')).toBe(true);
    expect(dest('document')).toBe(false);
    expect(dest('empty')).toBe(false);
    expect(dest()).toBe(false);
    expect(isFramedRequest(null)).toBe(false);
  });
});
