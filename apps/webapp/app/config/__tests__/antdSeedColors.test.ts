/**
 * antd always runs its status/link/primary colors through its own
 * color-ramp derivation — confirmed live, a var(--token) string there
 * renders near-black (see config/antd.ts, config/antdDark.ts). So
 * colorLink (and its hover/active variants), colorWarning/colorError/
 * colorInfo, and colorPrimary/colorSuccess (antd.ts's PRIMARY/BRAND
 * constants) all stay literal hex, each one mirroring a real design token
 * resolved once by hand (two of them, --amber-ink and --indigo-ink, from
 * oklch() — resolved live via getComputedStyle + a canvas pixel readback,
 * not hand-converted, since oklch math is easy to get subtly wrong).
 *
 * Nothing keeps that literal in sync with tokens.css automatically, so this
 * is the guard: it checks tokens.css's own file text still contains the
 * exact declaration each antd literal was resolved from, and fails the
 * moment it doesn't — a token change can't silently drift out of sync with
 * antd's colors.
 */
import { readFileSync } from 'fs';
import { describe, expect, it } from 'vitest';
import antdDarkTheme from '../antdDark';
import antdTheme from '../antd';

const tokens = readFileSync(
  new URL('../../../../../packages/ui-components/styles/tokens.css', import.meta.url),
  'utf8'
);

// The exact tokens.css declaration line for each name, in each mode, as of
// the last time antd.ts / antdDark.ts's literal was set (`declaration`),
// and the literal hex that mirrors it (`literal`).
const SEED_COLORS = {
  light: {
    '--ink-0': { declaration: '--ink-0: #14151a;', literal: '#14151a' },
    '--ink-1': { declaration: '--ink-1: #2b2d35;', literal: '#2b2d35' },
    '--accent': { declaration: '--accent: #21883d;', literal: '#21883d' },
    '--danger': { declaration: '--danger: #ff4d4f;', literal: '#ff4d4f' },
    '--amber-ink': { declaration: '--amber-ink: oklch(55.3% 0.195 38.402);', literal: '#ca3500' },
    '--indigo-ink': { declaration: '--indigo-ink: oklch(45.7% 0.24 277.023);', literal: '#432dd7' },
  },
  dark: {
    '--ink-0': { declaration: '--ink-0: #f1f2f6;', literal: '#f1f2f6' },
    '--ink-1': { declaration: '--ink-1: #d9dbe3;', literal: '#d9dbe3' },
    // --accent and --danger are not redeclared under html.dark (tokens.css:
    // "Same value in both modes"), so dark mode keeps the :root declaration.
    '--accent': { declaration: '--accent: #21883d;', literal: '#21883d' },
    '--danger': { declaration: '--danger: #ff4d4f;', literal: '#ff4d4f' },
    '--amber-ink': { declaration: '--amber-ink: oklch(83.7% 0.128 66.29);', literal: '#ffb86a' },
    '--indigo-ink': {
      declaration: '--indigo-ink: oklch(78.5% 0.115 274.713);',
      literal: '#a3b3ff',
    },
  },
} as const;

describe('antd seed colors stay in sync with tokens.css', () => {
  it.each(Object.entries(SEED_COLORS.light))(
    'light %s has not changed in tokens.css',
    (_name, { declaration }) => {
      expect(tokens).toContain(declaration);
    }
  );

  it.each(Object.entries(SEED_COLORS.dark))(
    'dark %s has not changed in tokens.css',
    (_name, { declaration }) => {
      expect(tokens).toContain(declaration);
    }
  );

  it('antd.ts (light) carries the literals that mirror those tokens', () => {
    const l = SEED_COLORS.light;
    expect(antdTheme.token.colorLink).toBe(l['--ink-1'].literal);
    expect(antdTheme.token.colorLinkHover).toBe(l['--ink-0'].literal);
    expect(antdTheme.token.colorLinkActive).toBe(l['--ink-0'].literal);
    expect(antdTheme.token.colorWarning).toBe(l['--amber-ink'].literal);
    expect(antdTheme.token.colorError).toBe(l['--danger'].literal);
    expect(antdTheme.token.colorInfo).toBe(l['--indigo-ink'].literal);
    expect(antdTheme.token.colorPrimary).toBe(l['--accent'].literal);

    expect(antdTheme.components.Button.colorLink).toBe(l['--ink-1'].literal);
    expect(antdTheme.components.Button.colorLinkHover).toBe(l['--ink-0'].literal);
    expect(antdTheme.components.Button.colorLinkActive).toBe(l['--ink-0'].literal);
    expect(antdTheme.components.Button.colorPrimary).toBe(l['--accent'].literal);
    expect(antdTheme.components.Tabs.inkBarColor).toBe(l['--accent'].literal);
    expect(antdTheme.components.Progress.colorSuccess).toBe(l['--accent'].literal);
  });

  it('antdDark.ts carries the literals that mirror those tokens', () => {
    const d = SEED_COLORS.dark;
    expect(antdDarkTheme.token.colorLink).toBe(d['--ink-1'].literal);
    expect(antdDarkTheme.token.colorLinkHover).toBe(d['--ink-0'].literal);
    expect(antdDarkTheme.token.colorLinkActive).toBe(d['--ink-0'].literal);
    expect(antdDarkTheme.token.colorWarning).toBe(d['--amber-ink'].literal);
    expect(antdDarkTheme.token.colorError).toBe(d['--danger'].literal);
    expect(antdDarkTheme.token.colorInfo).toBe(d['--indigo-ink'].literal);

    expect(antdDarkTheme.components.Button.colorLink).toBe(d['--ink-1'].literal);
    expect(antdDarkTheme.components.Button.colorLinkHover).toBe(d['--ink-0'].literal);
    expect(antdDarkTheme.components.Button.colorLinkActive).toBe(d['--ink-0'].literal);

    expect(antdDarkTheme.components.Typography.colorLink).toBe(d['--ink-1'].literal);
    expect(antdDarkTheme.components.Typography.colorLinkHover).toBe(d['--ink-0'].literal);
    expect(antdDarkTheme.components.Typography.colorLinkActive).toBe(d['--ink-0'].literal);

    expect(antdDarkTheme.components.Badge.colorError).toBe(d['--danger'].literal);
    expect(antdDarkTheme.components.Badge.colorWarning).toBe(d['--amber-ink'].literal);
    expect(antdDarkTheme.components.Badge.colorInfo).toBe(d['--indigo-ink'].literal);

    expect(antdDarkTheme.components.Result.colorError).toBe(d['--danger'].literal);
    expect(antdDarkTheme.components.Result.colorWarning).toBe(d['--amber-ink'].literal);
    expect(antdDarkTheme.components.Result.colorInfo).toBe(d['--indigo-ink'].literal);

    expect(antdDarkTheme.token.colorPrimary).toBe(d['--accent'].literal);
    expect(antdDarkTheme.token.colorSuccess).toBe(d['--accent'].literal);
    expect(antdDarkTheme.components.Button.colorBgContainer).toBe(d['--accent'].literal);
    expect(antdDarkTheme.components.Tabs.colorPrimary).toBe(d['--accent'].literal);
  });
});
