/**
 * The labels and conflict picks an audit row records: bounded, without control
 * characters, the same on every surface (`auditLabel.ts`).
 */
import { describe, it, expect } from 'vitest';

import {
  AUDIT_RESOLUTIONS_MAX,
  AUDIT_RESOLUTION_ID_MAX,
  auditLabel,
  auditResolutions,
} from '../auditLabel.ts';

describe('auditLabel', () => {
  it('drops control characters and keeps at most `max` code points', () => {
    expect(auditLabel('a\u0000b\u007fc\u0085d', 10)).toBe('abcd');
    expect(auditLabel('😀😀😀', 2)).toBe('😀😀');
  });
});

describe('auditResolutions', () => {
  it('lists the picks with their count', () => {
    expect(
      auditResolutions([
        { id: 'a', choose: 'ours' },
        { id: '__order__', choose: 'theirs' },
      ])
    ).toEqual({
      resolutions: [
        { id: 'a', choose: 'ours' },
        { id: '__order__', choose: 'theirs' },
      ],
      resolutions_count: 2,
    });
  });

  it(`lists at most ${AUDIT_RESOLUTIONS_MAX} picks, and counts every one`, () => {
    const picks = Array.from({ length: 250 }, (_, i) => ({
      id: `unit-${i}`,
      choose: i % 2 ? ('ours' as const) : ('theirs' as const),
    }));
    const recorded = auditResolutions(picks);
    expect(recorded.resolutions).toHaveLength(AUDIT_RESOLUTIONS_MAX);
    expect(recorded.resolutions[0]).toEqual({ id: 'unit-0', choose: 'theirs' });
    expect(recorded.resolutions_count).toBe(250);
  });

  it('bounds each id and drops its control characters', () => {
    const [pick] = auditResolutions([
      { id: `x\n${'y'.repeat(AUDIT_RESOLUTION_ID_MAX * 3)}`, choose: 'ours' },
    ]).resolutions;
    expect(pick.id).toBe(`x${'y'.repeat(AUDIT_RESOLUTION_ID_MAX - 1)}`);
  });
});
