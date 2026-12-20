/**
 * A seed string → one of a small fixed set of hues, for anything that needs
 * a stable "pick a color for this identity" look: an avatar, a contributor's
 * share of a bar, a live cursor. The hues are the app's own badge palette
 * (`PillHue` in `@classmoji/ui-components`, minus `neutral` and `teal` —
 * teal is Lab/Section's alone, never offered elsewhere). One fixed hex per
 * hue below, not light/dark aware on purpose: a solid fill needs to read
 * against whatever is behind it without tracking the viewer's theme. Values
 * are `packages/ui-components/styles/tokens.css`'s light-mode `--<hue>-ink`,
 * each rendered to sRGB by the browser (its own CSS Color 4 gamut mapping,
 * not hand-computed) — change both together.
 */
export const CATEGORICAL_HUES = ['mint', 'honey', 'amber', 'rose', 'indigo', 'orchid'] as const;

export type CategoricalHue = (typeof CATEGORICAL_HUES)[number];

export const CATEGORICAL_HEX: Record<CategoricalHue, string> = {
  mint: '#287e01',
  honey: '#b26a00',
  amber: '#ca3500',
  rose: '#c70036',
  indigo: '#432dd7',
  orchid: '#8500e3',
};

/** The 31-hash every categorical picker starts from. */
export function categoricalHash(seed: string): number {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  return hash >>> 0;
}

/** A stable index in `[0, length)` for `seed`, for picking among `length`
 * positional options (e.g. the i-th hue in a fixed order). */
export function categoricalIndex(seed: string, length: number): number {
  return categoricalHash(seed) % length;
}

/** A stable hue for `seed`. */
export function categoricalHue(seed: string): CategoricalHue {
  return CATEGORICAL_HUES[categoricalIndex(seed, CATEGORICAL_HUES.length)];
}
