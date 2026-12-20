/**
 * `apps/pages` and `packages/collab` can't use the Tailwind-class version of
 * the categorical palette (`bg-cat-*`, `packages/ui-components/src/
 * categoricalColor.ts`, backed by `tokens.css`'s `--cat-*` custom
 * properties) — Service Isolation keeps `apps/pages` out of
 * `packages/ui-components` entirely, and `packages/collab`'s cursor code
 * isn't a Tailwind/CSS-var context at all. So `CATEGORICAL_HEX` here
 * hand-copies the same six hex values as a plain object.
 *
 * Nothing keeps that copy in sync with `tokens.css` automatically, so this
 * is the guard, the same shape as `antdSeedColors.test.ts`: it checks
 * `tokens.css`'s own file text still contains the exact declaration each
 * `CATEGORICAL_HEX` value was copied from, and fails the moment it
 * doesn't — a token change can't silently drift out of sync with the
 * non-Tailwind consumers.
 */
import { readFileSync } from 'fs';
import { describe, expect, it } from 'vitest';
import { CATEGORICAL_HEX } from '../categoricalColor';

const tokens = readFileSync(
  new URL('../../../../packages/ui-components/styles/tokens.css', import.meta.url),
  'utf8'
);

// The exact tokens.css declaration line for each --cat-* token, as of the
// last time CATEGORICAL_HEX was set.
const CAT_DECLARATIONS: Record<keyof typeof CATEGORICAL_HEX, string> = {
  mint: '--cat-mint: #287e01;',
  honey: '--cat-honey: #b26a00;',
  amber: '--cat-amber: #ca3500;',
  rose: '--cat-rose: #c70036;',
  indigo: '--cat-indigo: #432dd7;',
  orchid: '--cat-orchid: #8500e3;',
};

describe('CATEGORICAL_HEX stays in sync with tokens.css', () => {
  it.each(Object.entries(CAT_DECLARATIONS))(
    '--cat-%s has not changed in tokens.css',
    (_hue, declaration) => {
      expect(tokens).toContain(declaration);
    }
  );

  it.each(Object.entries(CAT_DECLARATIONS))(
    'CATEGORICAL_HEX.%s carries the literal that mirrors --cat-%s',
    (hue, declaration) => {
      const hex = declaration.match(/#[0-9a-f]+/i)?.[0];
      expect(CATEGORICAL_HEX[hue as keyof typeof CATEGORICAL_HEX]).toBe(hex);
    }
  );
});
