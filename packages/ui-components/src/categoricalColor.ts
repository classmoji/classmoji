import { CATEGORICAL_HUES, type CategoricalHue } from '@classmoji/utils';

export { CATEGORICAL_HUES } from '@classmoji/utils';

/** `bg-cat-<hue>`, for a solid-filled identity color (an avatar, a
 * contributor's dot or bar segment): one per hue, see tokens.css. */
export const CATEGORICAL_FILL_BG: Record<CategoricalHue, string> = {
  mint: 'bg-cat-mint',
  honey: 'bg-cat-honey',
  amber: 'bg-cat-amber',
  rose: 'bg-cat-rose',
  indigo: 'bg-cat-indigo',
  orchid: 'bg-cat-orchid',
};

/** `.pill-<hue>` (background + text only, no shape): for a tinted identity
 * badge (the TA grading leaderboard's initials). */
export const CATEGORICAL_TINT_CLASS: Record<CategoricalHue, string> = {
  mint: 'pill-mint',
  honey: 'pill-honey',
  amber: 'pill-amber',
  rose: 'pill-rose',
  indigo: 'pill-indigo',
  orchid: 'pill-orchid',
};

/** The i-th hue in the fixed order, wrapping — for a list of identities
 * assigned colors by position (a contributor's rank) rather than by hash. */
export function categoricalHueAt(i: number): CategoricalHue {
  return CATEGORICAL_HUES[i % CATEGORICAL_HUES.length];
}
