import { CATEGORICAL_HEX, CATEGORICAL_HUES, categoricalHash } from '@classmoji/utils';

/**
 * Cursor/avatar colours: the app's own identity-color hues (`CATEGORICAL_HEX`
 * in `@classmoji/utils` — the same ones an `Avatar` or a contributor's bar
 * segment use), in their fixed order. One hex per hue, not light/dark aware
 * on purpose: a cursor label must read against whatever client each peer
 * happens to have open, not just its own author's theme.
 */
export const USER_COLORS = CATEGORICAL_HUES.map(hue => CATEGORICAL_HEX[hue]);

/** The 31-hash both colour pickers start from. */
export const colorHash = categoricalHash;

/**
 * A deterministic cursor/avatar colour for a user id, so every client shows
 * the same person in the same colour without coordinating.
 */
export function userColor(userId: string): string {
  const hash = colorHash(userId);
  return USER_COLORS[hash % USER_COLORS.length];
}
