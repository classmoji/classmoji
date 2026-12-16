/**
 * blocknote-overrides.css hand-copies ten names from the shared design
 * tokens (packages/ui-components/styles/tokens.css) under its own names,
 * with its own values -- apps/pages cannot import that package (Service
 * Isolation, AGENTS.md), so the few values it shares with the rest of the
 * app are stated once, here, instead of hand-typed at every use site.
 *
 * Nothing keeps that copy in sync with tokens.css automatically, so this is
 * the guard: it checks that both files still declare the exact value
 * recorded below, in each mode, and fails the moment either one changes
 * without the other -- in either direction. A tokens.css edit that drifts
 * apps/pages' copy out of sync fails here with a message naming the fix
 * (update blocknote-overrides.css to match, or the test if the divergence
 * is intentional); an edit to the copy itself that no longer matches
 * tokens.css fails with the matching message the other way.
 *
 * Deliberately NOT covered here: --page-surface, --marker-dot,
 * --list-marker-bg/-fg, --check-box-edge. Those are apps/pages' own closed
 * palette (see blocknote-overrides.css's own comments on each) -- not a
 * copy of any tokens.css value, so there is nothing here for this guard to
 * keep in sync.
 */
import * as fs from 'fs';

import { test, expect } from '@playwright/test';

const tokensCss = fs.readFileSync(
  new URL('../../../../packages/ui-components/styles/tokens.css', import.meta.url),
  'utf-8'
);
const blocknoteCss = fs.readFileSync(
  new URL('../../app/styles/blocknote-overrides.css', import.meta.url),
  'utf-8'
);

// The value each shared name is declared with, in each mode, as copied into
// blocknote-overrides.css from tokens.css.
const SHARED_TOKENS = {
  light: {
    '--ink-0': '#14151a',
    '--ink-1': '#2b2d35',
    '--ink-2': '#5b5f69',
    '--ink-3': '#6d707b',
    '--ink-4': '#8a8d97',
    '--line': '#dfe4ee',
    '--line-2': '#c9d0de',
    '--line-strong': '#a7afbf',
    '--line-cool': '#e5e7ef',
    '--panel-tint': '#f4f6ff',
  },
  dark: {
    '--ink-0': '#f1f2f6',
    '--ink-1': '#d9dbe3',
    '--ink-2': '#a4a9b8',
    '--ink-3': '#9398a6',
    '--ink-4': '#767c8c',
    '--line': '#262a38',
    '--line-2': '#323648',
    '--line-strong': '#474c62',
    '--line-cool': '#262a38',
    '--panel-tint': '#1c2030',
  },
} as const;

test.describe("apps/pages' hand-copied design tokens stay in sync with tokens.css", () => {
  for (const [mode, tokens] of Object.entries(SHARED_TOKENS)) {
    for (const [name, value] of Object.entries(tokens)) {
      const declaration = `${name}: ${value};`;

      test(`tokens.css still declares ${mode} ${name} as ${value}`, () => {
        expect(
          tokensCss.includes(`  ${declaration}`),
          `tokens.css's ${mode} ${name} is no longer ${value} -- apps/pages' ` +
            `blocknote-overrides.css hand-copies this value (it cannot import ` +
            `packages/ui-components, Service Isolation, AGENTS.md) and needs the same ` +
            `change there, then this test updated to match, or marked deliberately ` +
            `divergent if that is the call.`
        ).toBe(true);
      });

      test(`blocknote-overrides.css still copies ${mode} ${name} as ${value}`, () => {
        expect(
          blocknoteCss.includes(`  ${declaration}`),
          `blocknote-overrides.css's hand-copied ${mode} ${name} no longer matches ` +
            `tokens.css's ${value} -- sync its value back to tokens.css's, or update this ` +
            `test if the divergence is intentional.`
        ).toBe(true);
      });
    }
  }
});
