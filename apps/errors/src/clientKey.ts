/**
 * The rate-limit key for a request: the client address Cloudflare reports
 * (`cf-connecting-ip`, which Cloudflare sets on every request and overwrites if
 * the client sent one), IPv4 as is, IPv6 by its /64 (one subscriber usually
 * holds a whole /64, so per-address keys would let them rotate past the limit).
 * IPv4-mapped IPv6 counts as the IPv4 address. Missing: one shared `unknown`
 * bucket.
 *
 * The same rule as the site's contact form (`limiterKey` in
 * apps/site/src/lib/contactGuard.ts). Copied rather than imported, so the
 * Worker depends on no workspace package. The key is only ever handed to the
 * rate-limit binding: our code never logs it and never forwards it.
 */
export function clientKey(headers: Headers): string {
  return limiterKey(headers.get('cf-connecting-ip')?.trim() || 'unknown');
}

export function limiterKey(ip: string): string {
  const address = ip
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/%.*$/, '');
  if (!address.includes(':')) return address || 'unknown';

  const groups = expandIpv6(address);
  if (!groups) return address;
  if (groups.slice(0, 5).every(g => g === '0') && groups[5] === 'ffff') {
    const [high, low] = [parseInt(groups[6], 16), parseInt(groups[7], 16)];
    return [high >> 8, high & 255, low >> 8, low & 255].join('.');
  }
  return `${groups.slice(0, 4).join(':')}::/64`;
}

/** The eight groups of an IPv6 address, each without leading zeros; null if it is not one. */
function expandIpv6(address: string): string[] | null {
  let text = address;
  // A trailing dotted IPv4 part counts as the last two groups.
  const dotted = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number);
    if ([a, b, c, d].some(n => n > 255)) return null;
    text =
      text.slice(0, dotted.index) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string) => (part === '' ? [] : part.split(':'));
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  if (groups.some(g => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map(g => parseInt(g, 16).toString(16));
}
