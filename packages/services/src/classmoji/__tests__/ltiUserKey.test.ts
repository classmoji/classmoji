/**
 * `ltiUserKey`: one key per LMS user. The tenant joins it only on a
 * multi-tenant platform, and a part holding the separator is refused, so
 * tenant `a|b` with sub `c` never shares a key with tenant `a` and sub `b|c`.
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
  });

  it('refuses an empty sub, or a sub or tenant holding the separator', () => {
    expect(() => ltiUserKey(single, '')).toThrow();
    expect(() => ltiUserKey(multi, 'c', 'a|b')).toThrow();
    expect(() => ltiUserKey(multi, 'b|c', 'a')).toThrow();
  });
});
