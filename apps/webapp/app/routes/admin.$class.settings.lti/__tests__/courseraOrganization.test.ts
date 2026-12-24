/** When Settings → LTI says a Coursera course needs an organization of its own. */

import { describe, expect, it } from 'vitest';
import { courseraInPlay } from '../courseraOrganization';

const row = (kind: string) => ({ platform: { kind } });

describe('courseraInPlay', () => {
  it('is false with no Coursera platform picked, install or course link', () => {
    expect(courseraInPlay({ installs: [], courseLinks: [] })).toBe(false);
    expect(
      courseraInPlay({
        pickedKind: 'canvas',
        installs: [row('canvas')],
        courseLinks: [row('canvas')],
      })
    ).toBe(false);
  });

  it('is true for each of the three alone', () => {
    const none = { installs: [row('canvas')], courseLinks: [row('canvas')] };
    expect(courseraInPlay({ ...none, pickedKind: 'coursera' })).toBe(true);
    expect(courseraInPlay({ ...none, installs: [row('canvas'), row('coursera')] })).toBe(true);
    expect(courseraInPlay({ ...none, courseLinks: [row('coursera')] })).toBe(true);
  });
});
