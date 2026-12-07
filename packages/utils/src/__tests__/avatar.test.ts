import { describe, expect, it } from 'vitest';
import { DEFAULT_AVATAR_URL, isPlaceholderAvatar } from '../avatar.ts';

describe('isPlaceholderAvatar', () => {
  // The default is Github's mark: the sidebar shows an email-only account's
  // initial instead, so this must recognise it.
  it('is true for no picture and for the default one', () => {
    expect(isPlaceholderAvatar(null)).toBe(true);
    expect(isPlaceholderAvatar(undefined)).toBe(true);
    expect(isPlaceholderAvatar('')).toBe(true);
    expect(isPlaceholderAvatar(DEFAULT_AVATAR_URL)).toBe(true);
  });

  it('is false for a real picture', () => {
    expect(isPlaceholderAvatar('https://avatars.githubusercontent.com/u/1?v=4')).toBe(false);
  });
});
