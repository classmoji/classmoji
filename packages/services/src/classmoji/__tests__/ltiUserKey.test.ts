/**
 * `ltiUserKey`: one key per LMS user. The tenant joins it only on a
 * multi-tenant platform, and each part is encoded, so tenant `a|b` with sub
 * `c` never shares a key with tenant `a` and sub `b|c`, and a sub holding the
 * separator (`auth0|123`) still gets a key.
 */

import { describe, expect, it } from 'vitest';
import { ltiUserKey } from '../lti.service.ts';

const single = { id: 'p1', multi_tenant: false };
const multi = { id: 'p2', multi_tenant: true };

describe('ltiUserKey', () => {
  it('names the platform and the sub, and the tenant on a multi-tenant platform', () => {
    expect(ltiUserKey(single, 'sub-1')).toBe('p1|sub-1');
    expect(ltiUserKey(single, 'sub-1', 'ignored')).toBe('p1|sub-1');
    expect(ltiUserKey(multi, 'sub-1', 'tenant-1')).toBe('p2|tenant-1|sub-1');
    expect(() => ltiUserKey(multi, 'sub-1')).toThrow();
    expect(() => ltiUserKey(single, '')).toThrow();
  });

  it('encodes the separator, `%` and whitespace, so different users never share a key', () => {
    expect(ltiUserKey(single, 'auth0|123')).toBe('p1|auth0%7C123');
    expect(ltiUserKey(multi, 'c', 'a|b')).not.toBe(ltiUserKey(multi, 'b|c', 'a'));
    expect(ltiUserKey(single, '%7C')).not.toBe(ltiUserKey(single, '|'));
    expect(ltiUserKey(single, 'a b')).toBe('p1|a%20b');
    expect(ltiUserKey(single, 'a\u2028')).not.toBe(ltiUserKey(single, 'a%E2%80%A8'));
    for (const key of [ltiUserKey(multi, 'x y|z', 't|1'), ltiUserKey(single, 'a\tb')]) {
      expect(key).toMatch(/^[^\s]+$/);
    }
  });
});
