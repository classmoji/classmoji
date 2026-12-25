/**
 * The launch's own cookies, set without better-auth (no cross-subdomain
 * Domain): `__Host-` and Secure whenever the webapp is served over https, a
 * plain name on a plain-http local webapp (where only the fake-platform test
 * drives a launch: browsers refuse `SameSite=None` without Secure).
 *
 *  - The login state, one cookie per login named for its state (at most five),
 *    `SameSite=None` so the platform's cross-site form post carries it back;
 *    10 minutes. Its value is signed with the LTI key.
 *  - The ticket binding, one cookie per launch, `SameSite=Lax`: a random value
 *    whose HMAC every ticket and screen state of that launch stores; 10
 *    minutes. Those states' ids start with the binding's public mark
 *    (`bindingMark`), so a request finds the cookie its state is bound to, and
 *    launches opened at the same moment each keep their own. A browser keeps
 *    at most ten, all of one LMS user (`staleTicketCookies`).
 *
 * A launch inside the LMS page's frame (`isFramedRequest`) sets both
 * `SameSite=None; Secure; Partitioned`: a cross-site frame neither stores nor
 * sends a Lax cookie, and a partitioned one lives only under the LMS's site.
 */

import { bindingMark, ltiHmac, stateMark } from '@classmoji/services/lti-launch';
import { COOKIE_PREFIX } from '../secret.ts';

export const LTI_STATE_TTL_S = 10 * 60;
export const LTI_TICKET_COOKIE_TTL_S = 10 * 60;
export const MAX_LOGIN_STATES = 5;
/** More than the login states: a ticket is small, and no platform storage stands in for a lost one. */
export const MAX_TICKET_COOKIES = 10;
/** A ticket binding, a login state id or a launch step's state id: base64url of 24–32 random bytes. */
export const LTI_BINDING_RE = /^[A-Za-z0-9_-]{32,43}$/;

const secure = () => (process.env.WEBAPP_URL ?? '').startsWith('https://');
const prefix = () => (secure() ? '__Host-' : '');

/** The login state cookie's name stem; each state adds its id. */
export const stateCookieStem = () => `${prefix()}${COOKIE_PREFIX}.lti_state.`;
export const stateCookieName = (state: string) => `${stateCookieStem()}${state}`;
/** The ticket cookies' name stem, and the whole name of the single cookie a launch once set. */
const ticketCookieStem = () => `${prefix()}${COOKIE_PREFIX}.lti_ticket`;
/**
 * A launch's ticket cookie, named for its binding's mark. The launch post is
 * cross-site, so unframed it sees none of the Lax ones a browser holds; the
 * continue step it leads to does, and trims them. A launch that leads to a
 * page first (`waits`: "Continue as <name>?", the picker) may never get there,
 * so its name is one of only sixteen.
 */
export const ticketCookieName = (binding: string, { waits = false }: { waits?: boolean } = {}) =>
  `${ticketCookieStem()}.${bindingMark(binding).slice(0, waits ? 1 : undefined)}`;

/** Every cookie of a Cookie header, in order. */
export function parseCookieHeader(header: string | null | undefined): [string, string][] {
  const out: [string, string][] = [];
  for (const pair of (header ?? '').split(';')) {
    const at = pair.indexOf('=');
    if (at < 0) continue;
    out.push([pair.slice(0, at).trim(), pair.slice(at + 1).trim()]);
  }
  return out;
}

/** One cookie's value from request headers, or null. */
export function readCookie(headers: Headers | undefined | null, name: string): string | null {
  for (const [key, value] of parseCookieHeader(headers?.get('cookie'))) {
    if (key === name) {
      try {
        return decodeURIComponent(value);
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * Whether a request is a navigation inside a frame (`Sec-Fetch-Dest`, which
 * browsers set and a page cannot). It only picks cookie attributes and which
 * screen a launch answers with; it never decides who gets in.
 */
export function isFramedRequest(headers: Headers | null | undefined): boolean {
  const dest = headers?.get('sec-fetch-dest');
  return dest === 'iframe' || dest === 'frame';
}

/** How a launch cookie is set: framed ones are cross-site and partitioned. */
export interface LaunchCookieMode {
  framed?: boolean;
}

function serialize(
  name: string,
  value: string,
  maxAge: number,
  sameSite: 'None' | 'Lax',
  { framed = false }: LaunchCookieMode = {}
) {
  const isSecure = secure();
  const partitioned = isSecure && framed;
  return [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    `Max-Age=${maxAge}`,
    'HttpOnly',
    // SameSite=None needs Secure; a plain-http local webapp falls back to Lax.
    `SameSite=${isSecure ? (partitioned ? 'None' : sameSite) : 'Lax'}`,
    ...(isSecure ? ['Secure'] : []),
    ...(partitioned ? ['Partitioned'] : []),
  ].join('; ');
}

export const stateCookie = (state: string, value: string, mode?: LaunchCookieMode) =>
  serialize(stateCookieName(state), value, LTI_STATE_TTL_S, 'None', mode);
export const expiredStateCookie = (name: string, mode?: LaunchCookieMode) =>
  serialize(name, '', 0, 'None', mode);
const ticketCookie = (name: string, value: string, mode?: LaunchCookieMode) =>
  serialize(name, value, value ? LTI_TICKET_COOKIE_TTL_S : 0, 'Lax', mode);

/** The ticket cookies a request carries: name and value (`<binding>.<person>`), oldest first. */
const ticketCookiesOf = (headers: Headers | undefined | null) =>
  parseCookieHeader(headers?.get('cookie')).filter(
    ([name]) => name === ticketCookieStem() || name.startsWith(`${ticketCookieStem()}.`)
  );

/** Whether a request carries any ticket cookie. */
export const holdsTicketCookie = (headers: Headers | undefined | null) =>
  ticketCookiesOf(headers).length > 0;

/** The LMS user a ticket cookie was set for, as it says it: a keyed hash, never the id. */
export const ticketPerson = (launch: { platformId: string; sub: string }) =>
  ltiHmac('ticket-person', launch.platformId, launch.sub).slice(0, 16);

/**
 * The Set-Cookie entries that end the ticket cookies a launch by `person`
 * (`ticketPerson`) leaves no room for: every one of another person, so the
 * tickets and screens a browser's last LMS user left open end with the next
 * one's launch, and the oldest past `max`. Never the one held for `stateId`,
 * the state the request is about.
 */
export function staleTicketCookies(
  headers: Headers | undefined | null,
  { person, stateId, max = MAX_TICKET_COOKIES }: { person: string; stateId?: string; max?: number },
  mode?: LaunchCookieMode
): string[] {
  const inUse = heldTicket(headers, stateId)?.name;
  const others = ticketCookiesOf(headers).filter(([name]) => name !== inUse);
  const kept = others
    .filter(([, value]) => value.split('.')[1] === person)
    .slice(-(max - (inUse ? 1 : 0)));
  return others
    .filter(cookie => !kept.includes(cookie))
    .map(([name]) => ticketCookie(name, '', mode));
}

/**
 * The Set-Cookie entries of a launch's ticket cookie: `binding` and whose it
 * is, and the expiry of the ones it leaves no room for (`staleTicketCookies`).
 */
export const ticketCookies = (
  headers: Headers | undefined | null,
  { binding, person, waits }: { binding: string; person: string; waits?: boolean },
  mode?: LaunchCookieMode
): string[] => [
  ...staleTicketCookies(headers, { person, max: MAX_TICKET_COOKIES - 1 }, mode),
  ticketCookie(ticketCookieName(binding, { waits }), `${binding}.${person}`, mode),
];

/**
 * The ticket cookie a request holds for the state `stateId` names: the one
 * whose binding makes the id's mark, else the single unmarked cookie. Its
 * binding still has to match the state's (`readState`).
 */
function heldTicket(headers: Headers | undefined | null, stateId: string | null | undefined) {
  if (!stateId) return null;
  const held = ticketCookiesOf(headers).flatMap(([name, value]) => {
    const binding = value.split('.')[0]!;
    return LTI_BINDING_RE.test(binding) ? [{ name, value, binding }] : [];
  });
  return (
    held.find(({ binding }) => bindingMark(binding) === stateMark(stateId)) ??
    held.find(({ name }) => name === ticketCookieStem()) ??
    null
  );
}

/** The binding a request's ticket cookie holds for the state `stateId` names, or null. */
export const heldBinding = (
  headers: Headers | undefined | null,
  stateId: string | null | undefined
): string | null => heldTicket(headers, stateId)?.binding ?? null;

/** The ticket cookie held for `stateId`, set again as it is with its full ten minutes. */
export function renewedTicketCookies(headers: Headers, stateId: string): string[] {
  const held = heldTicket(headers, stateId);
  return held ? [ticketCookie(held.name, held.value)] : [];
}

/**
 * The link state's cookie (Classmoji accounts): `<state id>.<nonce>`, Lax so
 * it survives the Github or Gitlab round trip; 30 minutes, as the state.
 */
export const LTI_LINK_COOKIE_TTL_S = 30 * 60;
export const linkCookieName = () => `${prefix()}${COOKIE_PREFIX}.lti_link`;
/** The link cookie's attributes, for better-call's `setCookie` (as `serialize` writes them). */
export const linkCookieAttributes = (maxAge: number) => ({
  path: '/',
  maxAge,
  httpOnly: true,
  sameSite: 'lax' as const,
  secure: secure(),
});

/**
 * The deep linking picker's state id while its instructor signs in (Lax: the
 * sign-in comes back to this site's own page), so the sign-in's return
 * address names only the picker, never the state; 10 minutes, as the state.
 * A state id alone opens nothing: the state is bound to the ticket cookie.
 */
export const pickerStateCookieName = () => `${prefix()}${COOKIE_PREFIX}.lti_picker`;
export const pickerStateCookie = (stateId: string) =>
  serialize(pickerStateCookieName(), stateId, LTI_STATE_TTL_S, 'Lax');
export const expiredPickerStateCookie = () => serialize(pickerStateCookieName(), '', 0, 'Lax');

/** The login state cookies a request carries: name and value. */
export const stateCookiesOf = (headers: Headers) =>
  parseCookieHeader(headers.get('cookie')).filter(([name]) => name.startsWith(stateCookieStem()));

/**
 * A launch session's cookie attributes, from better-auth's own (its
 * cross-subdomain Domain kept): no Max-Age, and `SameSite=None` whenever they
 * are Secure, so the session reaches Classmoji framed inside the LMS page. A
 * plain-http local webapp keeps better-auth's Lax: browsers refuse
 * `SameSite=None` without Secure. The frame session cookie (`partitioned`)
 * adds `Partitioned`, so it lives only under the LMS's site. Every other
 * session keeps better-auth's attributes as they are.
 */
export function launchSessionCookieAttributes(
  attributes: Record<string, unknown>,
  { partitioned = false }: { partitioned?: boolean } = {}
): Record<string, unknown> {
  const { maxAge: _maxAge, partitioned: _partitioned, ...rest } = attributes;
  if (!rest.secure) return rest;
  return { ...rest, sameSite: 'none', ...(partitioned ? { partitioned: true } : {}) };
}
