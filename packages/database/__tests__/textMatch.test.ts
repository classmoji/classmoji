import { describe, expect, it } from 'vitest';
import { equalsIgnoringCase } from '../textMatch.ts';
import { whereGitUsername } from '../gitIdentity.ts';

describe('equalsIgnoringCase', () => {
  it('leaves an ordinary value as it is', () => {
    expect(equalsIgnoringCase('Ada.Lovelace@school.edu')).toEqual({
      equals: 'Ada.Lovelace@school.edu',
      mode: 'insensitive',
    });
  });

  it('escapes _, % and \\ so each matches only itself', () => {
    expect(equalsIgnoringCase('a_b%c\\d').equals).toBe('a\\_b\\%c\\\\d');
    expect(equalsIgnoringCase('ab\\').equals).toBe('ab\\\\');
  });

  it('is what whereGitUsername matches a username with', () => {
    expect(whereGitUsername('a_b', 'GITLAB')).toEqual({
      accounts: { some: { provider_id: 'gitlab', username: equalsIgnoringCase('a_b') } },
    });
  });
});
