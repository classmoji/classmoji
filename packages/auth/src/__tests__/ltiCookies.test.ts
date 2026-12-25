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
  heldBinding,
  MAX_TICKET_COOKIES,
  renewedTicketCookies,
  staleTicketCookies,
  stateCookieName,
  ticketCookieName,
  ticketCookies,
  ticketPerson,
} from '../lti/cookies.ts';
import { bindingMark } from '@classmoji/services/lti-launch';

const STATE = 'a'.repeat(40);
const BINDING = 'b'.repeat(43);
const ADA = ticketPerson({ platformId: 'p', sub: 'ada' });
const BEN = ticketPerson({ platformId: 'p', sub: 'ben' });
/** The ticket cookie a launch in an empty browser sets. */
const ticketCookie = (mode?: { framed?: boolean }) =>
  ticketCookies(null, { binding: BINDING, person: ADA }, mode).at(-1)!;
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
    const cookie = ticketCookie();
    expect(cookie.split('=')[0]).toBe(ticketCookieName(BINDING));
    expect(cookie.startsWith('__Host-')).toBe(true);
    expect(attrs(cookie)).toEqual(expect.arrayContaining(['HttpOnly', 'Max-Age=600', 'Path=/']));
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
    expect(attrs(ticketCookie())).not.toContain('Secure');
  });
});

describe('LTI cookies inside the LMS page (framed)', () => {
  it('the login state, its expiry and the ticket binding: SameSite=None; Secure; Partitioned', () => {
    process.env.WEBAPP_URL = 'https://app.example.test';
    for (const cookie of [
      stateCookie(STATE, 'signed', { framed: true }),
      expiredStateCookie(stateCookieName(STATE), { framed: true }),
      ticketCookie({ framed: true }),
    ]) {
      expect(attrs(cookie)).toEqual(
        expect.arrayContaining(['SameSite=None', 'Secure', 'Partitioned'])
      );
    }
    expect(attrs(ticketCookie())).not.toContain('Partitioned');
    expect(attrs(stateCookie(STATE, 'signed'))).not.toContain('Partitioned');
  });

  it('over plain http a framed cookie stays Lax, never Partitioned', () => {
    process.env.WEBAPP_URL = 'http://localhost:3000';
    const cookie = ticketCookie({ framed: true });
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

describe('the ticket cookies a browser holds', () => {
  /** A binding of its own for each number. */
  const bindingNo = (n: number) => `binding-${String(n).padStart(2, '0')}-`.padEnd(43, 'x');
  const idOf = (binding: string) => bindingMark(binding).padEnd(32, 'i');
  const nameOf = (entry: string) => entry.split('=')[0]!;
  const ended = (entries: string[]) => entries.filter(e => /; Max-Age=0;/.test(e)).map(nameOf);
  /** The request of a browser holding those cookies. */
  const holding = (cookies: [string, string][]) =>
    new Headers({
      cookie: cookies.map(([name, value]) => `${name}=${value}`).join('; '),
    });
  const ticket = (n: number, person = ADA): [string, string] => [
    ticketCookieName(bindingNo(n)),
    `${bindingNo(n)}.${person}`,
  ];
  const first = (count: number) => Array.from({ length: count }, (_, n) => ticket(n));

  it('each launch has its own, and a state id finds the one its binding made', () => {
    process.env.WEBAPP_URL = 'https://app.example.test';
    const headers = holding(first(3));
    for (const n of [0, 1, 2]) expect(heldBinding(headers, idOf(bindingNo(n)))).toBe(bindingNo(n));
    expect(heldBinding(headers, idOf(bindingNo(9)))).toBeNull();
    expect(heldBinding(headers, null)).toBeNull();
    // A cookie renamed for another launch's state still answers for its own only.
    const renamed = holding([[ticketCookieName(bindingNo(5)), `${bindingNo(4)}.${ADA}`]]);
    expect(heldBinding(renamed, idOf(bindingNo(5)))).toBeNull();
  });

  it('the single unmarked cookie answers for any state no other cookie was made for', () => {
    process.env.WEBAPP_URL = 'https://app.example.test';
    const unmarked: [string, string] = ['__Host-classmoji.lti_ticket', BINDING];
    const headers = holding([unmarked, ticket(1)]);
    expect(heldBinding(headers, 'z'.repeat(32))).toBe(BINDING);
    expect(heldBinding(headers, idOf(bindingNo(1)))).toBe(bindingNo(1));
  });

  // MUTATION: keep every cookie, or skip the person → a browser gathers them.
  it('a launch keeps at most ten of the same person, and ends every one of another', () => {
    process.env.WEBAPP_URL = 'https://app.example.test';
    const full = ticketCookies(holding(first(MAX_TICKET_COOKIES + 2)), {
      binding: BINDING,
      person: ADA,
    });
    // Twelve held: the three oldest go, and nine and the new one stay.
    expect(ended(full)).toEqual([0, 1, 2].map(n => ticket(n)[0]));
    expect(full).toHaveLength(4);

    const next = ticketCookies(holding([ticket(0), ticket(1, BEN)]), {
      binding: BINDING,
      person: BEN,
    });
    expect(ended(next)).toEqual([ticket(0)[0]]);
    // Unmarked, it says no person: it goes too.
    const unmarked = ticketCookies(holding([['__Host-classmoji.lti_ticket', BINDING]]), {
      binding: bindingNo(1),
      person: ADA,
    });
    expect(ended(unmarked)).toEqual(['__Host-classmoji.lti_ticket']);
  });

  it('the continue step ends the same ones, and never the one it was reached with', () => {
    process.env.WEBAPP_URL = 'https://app.example.test';
    const many = holding(first(MAX_TICKET_COOKIES + 3));
    // The oldest is the one in use: it stays, with the nine newest.
    expect(staleTicketCookies(many, { person: ADA, stateId: idOf(bindingNo(0)) })).toHaveLength(3);
    expect(
      ended(staleTicketCookies(many, { person: ADA, stateId: idOf(bindingNo(0)) }))
    ).not.toContain(ticket(0)[0]);
    expect(
      ended(
        staleTicketCookies(holding([ticket(0), ticket(1, BEN)]), {
          person: BEN,
          stateId: idOf(bindingNo(1)),
        })
      )
    ).toEqual([ticket(0)[0]]);
    expect(
      staleTicketCookies(holding([['__Host-classmoji.lti_ticket', BINDING]]), {
        person: ADA,
        stateId: 'z'.repeat(32),
      })
    ).toEqual([]);
    // An expiry matches the cookie it ends, in the frame's jar and out of it.
    const [framed] = staleTicketCookies(holding([ticket(0)]), { person: BEN }, { framed: true });
    expect(attrs(framed!)).toEqual(expect.arrayContaining(['Max-Age=0', 'Partitioned', 'Path=/']));
  });

  it('a launch that waits on a page takes one of sixteen names', () => {
    process.env.WEBAPP_URL = 'https://app.example.test';
    const names = new Set(
      Array.from({ length: 500 }, (_, n) =>
        nameOf(
          ticketCookies(null, {
            binding: `${n}`.padEnd(43, 'w'),
            person: ADA,
            waits: true,
          }).at(-1)!
        )
      )
    );
    expect(names.size).toBeLessThanOrEqual(16);
    const waiting = holding([
      [ticketCookieName(BINDING, { waits: true }), `${BINDING}.${ADA}`],
      ticket(1),
    ]);
    expect(heldBinding(waiting, idOf(BINDING))).toBe(BINDING);
    // Renewed as it is: the same name and value.
    expect(renewedTicketCookies(waiting, idOf(BINDING))[0]).toMatch(
      new RegExp(
        `^${ticketCookieName(BINDING, { waits: true })}=${BINDING}\\.${ADA}; .*Max-Age=600`
      )
    );
  });

  it('a full set fits a request header', () => {
    process.env.WEBAPP_URL = 'https://app.example.test';
    const size = holding(first(MAX_TICKET_COOKIES)).get('cookie')!.length;
    expect(size).toBeLessThan(1200);
  });
});
