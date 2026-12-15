/**
 * antd always runs colorLink and the five status colors (colorPrimary,
 * colorSuccess, colorWarning, colorError, colorInfo) through its own
 * color-ramp derivation — confirmed live, a var(--token) string there
 * renders near-black (see config/antd.ts, config/antdDark.ts). So those
 * fields stay literal hex, each one mirroring a real design token resolved
 * once by hand (two of them, --amber-ink and --indigo-ink, from oklch() —
 * resolved live via getComputedStyle + a canvas pixel readback, not
 * hand-converted, since oklch math is easy to get subtly wrong).
 *
 * Nothing keeps that literal in sync with tokens.css automatically, so this
 * is the guard: it reads tokens.css's own declared value for each of the
 * five names and fails the moment it no longer matches what was true when
 * the antd literal was last set — a token change can't silently drift out
 * of sync with antd's colors.
 */
import { readFileSync } from 'fs';
import { describe, expect, it } from 'vitest';
import antdDarkTheme from '../antdDark';
import antdTheme from '../antd';

const tokens = readFileSync(
  new URL('../../../../../packages/ui-components/styles/tokens.css', import.meta.url),
  'utf8'
);
const lightBlock = tokens.slice(tokens.indexOf(':root'), tokens.indexOf('html.dark'));
const darkBlock = tokens.slice(tokens.indexOf('html.dark'));

function declaredValue(block: string, name: string): string | null {
  const match = block.match(new RegExp(`${name}:\\s*([^;]+);`));
  return match ? match[1].trim() : null;
}

// CSS variables undeclared under html.dark keep their :root value (both
// selectors match the same <html> element) — --danger is exactly that case
// (tokens.css: "Same value in both modes, like --accent"), so dark mode
// falls back to the light declaration when there is no override.
function tokenValue(name: string, mode: 'light' | 'dark'): string {
  const value = mode === 'dark' ? (declaredValue(darkBlock, name) ?? declaredValue(lightBlock, name)) : declaredValue(lightBlock, name);
  if (!value) throw new Error(`${name} not found in tokens.css`);
  return value;
}

// The exact tokens.css value for each name as of the last time antd.ts /
// antdDark.ts's literal was set (`declared`), and the literal hex that
// mirrors it (`literal`).
const SEED_COLORS = {
  light: {
    '--ink-0': { declared: '#14151a', literal: '#14151a' },
    '--ink-1': { declared: '#2b2d35', literal: '#2b2d35' },
    '--danger': { declared: '#ff4d4f', literal: '#ff4d4f' },
    '--amber-ink': { declared: 'oklch(55.3% 0.195 38.402)', literal: '#ca3500' },
    '--indigo-ink': { declared: 'oklch(45.7% 0.24 277.023)', literal: '#432dd7' },
  },
  dark: {
    '--ink-0': { declared: '#f1f2f6', literal: '#f1f2f6' },
    '--ink-1': { declared: '#d9dbe3', literal: '#d9dbe3' },
    '--danger': { declared: '#ff4d4f', literal: '#ff4d4f' },
    '--amber-ink': { declared: 'oklch(83.7% 0.128 66.29)', literal: '#ffb86a' },
    '--indigo-ink': { declared: 'oklch(78.5% 0.115 274.713)', literal: '#a3b3ff' },
  },
} as const;

describe('antd seed colors stay in sync with tokens.css', () => {
  it.each(Object.entries(SEED_COLORS.light))('light %s has not changed in tokens.css', (name, { declared }) => {
    expect(tokenValue(name, 'light')).toBe(declared);
  });

  it.each(Object.entries(SEED_COLORS.dark))('dark %s has not changed in tokens.css', (name, { declared }) => {
    expect(tokenValue(name, 'dark')).toBe(declared);
  });

  it('antd.ts (light) carries the literals that mirror those tokens', () => {
    const l = SEED_COLORS.light;
    expect(antdTheme.token.colorLink).toBe(l['--ink-1'].literal);
    expect(antdTheme.token.colorLinkHover).toBe(l['--ink-0'].literal);
    expect(antdTheme.token.colorLinkActive).toBe(l['--ink-0'].literal);
    expect(antdTheme.token.colorWarning).toBe(l['--amber-ink'].literal);
    expect(antdTheme.token.colorError).toBe(l['--danger'].literal);
    expect(antdTheme.token.colorInfo).toBe(l['--indigo-ink'].literal);

    expect(antdTheme.components.Button.colorLink).toBe(l['--ink-1'].literal);
    expect(antdTheme.components.Button.colorLinkHover).toBe(l['--ink-0'].literal);
    expect(antdTheme.components.Button.colorLinkActive).toBe(l['--ink-0'].literal);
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
  });
});
