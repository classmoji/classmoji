import { describe, expect, it } from 'vitest';
import { handInObjectKey, handInPrefix } from '../storedFileKeys.ts';

const CLASSROOM = '0b4c1f2e-8d7a-4c3b-9e6f-1a2b3c4d5e6f';
const SUBMISSION = '11111111-2222-4333-8444-555555555555';
const FILE = '66666666-7777-4888-9999-aaaaaaaaaaaa';

describe('stored file keys', () => {
  it('builds the hand-in keys under the classroom', () => {
    expect(handInPrefix(CLASSROOM)).toBe(`h/${CLASSROOM}/`);
    expect(handInObjectKey(CLASSROOM, SUBMISSION, FILE)).toBe(
      `h/${CLASSROOM}/${SUBMISSION}/${FILE}`
    );
  });

  it('refuses an id that is not whole, so no key reaches a neighbour’s prefix', () => {
    for (const bad of ['', CLASSROOM.slice(0, 8), `${CLASSROOM}/..`, CLASSROOM.toUpperCase()]) {
      expect(() => handInPrefix(bad)).toThrow(TypeError);
    }
    expect(() => handInObjectKey(CLASSROOM, '../x', FILE)).toThrow(TypeError);
    expect(() => handInObjectKey(CLASSROOM, SUBMISSION, '')).toThrow(TypeError);
  });
});
