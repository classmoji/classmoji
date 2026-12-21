/**
 * apps/pages hand-copies names from the shared design tokens
 * (packages/ui-components/styles/tokens.css) under its own names, with its
 * own values -- it cannot import that package (Service Isolation,
 * AGENTS.md), so the few values it shares with the rest of the app are
 * stated once, in blocknote-overrides.css or tailwind.css, instead of
 * hand-typed at every use site.
 *
 * Nothing keeps a copy in sync with tokens.css automatically, so this is the
 * guard: it checks that both tokens.css and the copying file still declare
 * the exact value recorded below, in each mode, and fails the moment either
 * one changes without the other -- in either direction. A tokens.css edit
 * that drifts apps/pages' copy out of sync fails here with a message naming
 * the fix (update the copying file to match, or this test if the divergence
 * is intentional); an edit to the copy itself that no longer matches
 * tokens.css fails with the matching message the other way.
 *
 * Deliberately NOT covered here: --page-surface, --marker-dot,
 * --list-marker-bg/-fg, --check-box-edge. Those are apps/pages' own closed
 * palette (see blocknote-overrides.css's own comments on each) -- not a
 * copy of any tokens.css value, so there is nothing here for this guard to
 * keep in sync. Also not covered: --line-cool, which both files now alias
 * to their own --line (tokens.css's --line-cool had drifted to an
 * imperceptibly-close separate value, since consolidated) -- an alias has
 * no literal value for this guard to compare, and both files' --line is
 * already covered below.
 */
import * as fs from 'fs';

import { test, expect } from '@playwright/test';

const tokensCss = fs.readFileSync(
  new URL('../../../../packages/ui-components/styles/tokens.css', import.meta.url),
  'utf-8'
);

// One entry per file that hand-copies shared tokens, each with the value its
// own copy declares for a name, in each mode, as copied from tokens.css.
// Add a new file here (rather than a parallel test file) when another one
// starts hand-copying a shared token.
const COPY_TARGETS = [
  {
    label: 'blocknote-overrides.css',
    path: '../../app/styles/blocknote-overrides.css',
    tokens: {
      light: {
        '--ink-0': '#14151a',
        '--ink-1': '#2b2d35',
        '--ink-2': '#5b5f69',
        '--ink-3': '#6d707b',
        '--ink-4': '#8a8d97',
        '--line': '#dfe4ee',
        '--line-2': '#c9d0de',
        '--line-strong': '#a7afbf',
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
        '--panel-tint': '#1c2030',
      },
    },
  },
  {
    label: 'tailwind.css',
    path: '../../app/styles/tailwind.css',
    tokens: {
      light: {
        '--indigo-bg': 'oklch(96.49% 0.017 286.1)',
        '--indigo-bord': 'oklch(82.79% 0.089 285)',
        '--indigo-ink': 'oklch(45.7% 0.24 277.023)',
      },
      dark: {
        '--indigo-bg': 'oklch(67.3% 0.182 276.935 / 13%)',
        '--indigo-bord': 'oklch(67.3% 0.182 276.935 / 45%)',
        '--indigo-ink': 'oklch(78.5% 0.115 274.713)',
      },
    },
  },
] as const;

test.describe("apps/pages' hand-copied design tokens stay in sync with tokens.css", () => {
  for (const target of COPY_TARGETS) {
    const copyCss = fs.readFileSync(new URL(target.path, import.meta.url), 'utf-8');

    for (const [mode, tokens] of Object.entries(target.tokens)) {
      for (const [name, value] of Object.entries(tokens)) {
        const declaration = `${name}: ${value};`;

        test(`tokens.css still declares ${mode} ${name} as ${value} (${target.label}'s copy)`, () => {
          expect(
            tokensCss.includes(`  ${declaration}`),
            `tokens.css's ${mode} ${name} is no longer ${value} -- apps/pages' ` +
              `${target.label} hand-copies this value (it cannot import ` +
              `packages/ui-components, Service Isolation, AGENTS.md) and needs the same ` +
              `change there, then this test updated to match, or marked deliberately ` +
              `divergent if that is the call.`
          ).toBe(true);
        });

        test(`${target.label} still copies ${mode} ${name} as ${value}`, () => {
          expect(
            copyCss.includes(`  ${declaration}`),
            `${target.label}'s hand-copied ${mode} ${name} no longer matches ` +
              `tokens.css's ${value} -- sync its value back to tokens.css's, or update this ` +
              `test if the divergence is intentional.`
          ).toBe(true);
        });
      }
    }
  }
});
