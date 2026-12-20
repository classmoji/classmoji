/**
 * Brand/primary seed, mirroring tokens.css's --accent (#21883d — the same
 * hex in both light and dark mode, so defined once here; antdDark.ts
 * imports these rather than redefining them, the same cross-file pattern
 * ANTD_V5_BOX_SHADOW_TERTIARY below already uses). Literal, not
 * var(--accent): colorPrimary/colorSuccess are two of the "status/seed
 * colors" antd always runs through its own color-ramp derivation (see the
 * colorLink comment below) — a var() string there fails silently and
 * renders near-black, confirmed live. Guarded against tokens.css drift by
 * antdSeedColors.test.ts, the same as colorWarning/colorError/colorInfo
 * below. BRAND_LIGHT/BRAND_BG collapse to the same flat value as PRIMARY
 * today (there's no real tint ramp behind the names) — unchanged here, a
 * separate design question from this consolidation.
 */
export const PRIMARY = '#21883d'; // --accent
export const BRAND = PRIMARY;
export const BRAND_LIGHT = PRIMARY;
export const BRAND_BG = PRIMARY;
// Button's `algorithm: true` derives --ant-color-primary-hover/-active
// straight from colorPrimary with antd's own lighten/darken, ignoring this
// key entirely (confirmed live below) — kept only for parity with PRIMARY
// above, not load-bearing.
export const PRIMARY_600 = PRIMARY;

// Keep in sync with --font-sans in styles/tailwind.css & global.css. Ant Design
// components don't inherit the body font; without this token they fall back to
// Ant's default system stack (-apple-system, ...), so the UI renders in the OS
// font instead of Mona Sans.
const FONT_SANS =
  "'Mona Sans Variable', 'Mona Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif";

/**
 * antd 5's shadows. antd 6 deepened boxShadowTertiary (both modes), and its
 * dark algorithm derives every shadow from a white `colorShadow`, a faint
 * glow; with `colorShadow: '#000'` (antdDark.ts) the rest come out exactly as
 * antd 5's. Popover and tooltip shapes are restored in
 * @classmoji/ui-components/styles/antd.css.
 */
export const ANTD_V5_BOX_SHADOW_TERTIARY =
  '0 1px 2px 0 rgba(0, 0, 0, 0.03), 0 1px 6px -1px rgba(0, 0, 0, 0.02), 0 2px 4px 0 rgba(0, 0, 0, 0.02)';

/**
 * antd 6 draws Tags filled (no border) and without the trailing 8px margin
 * antd 5 gave them. Neither is a theme token, so this is the root
 * ConfigProvider's `tag` config: outlined by default (a Tag that asks for
 * `variant="filled"` stays filled) and antd 5's margin back.
 */
export const TAG_CONFIG = {
  variant: 'outlined',
  styles: { root: { marginInlineEnd: 8 } },
} as const;

/**
 * The root App's message config. antd 6 draws toasts 8px higher than antd 5
 * (its list sits at `top - 16px` inside 24px of padding); top 16 is antd 5's.
 */
export const MESSAGE_CONFIG = { top: 16 } as const;

const theme = {
  token: {
    colorPrimary: PRIMARY,
    // Near-black base so antd content (tables, lists, cards) matches the crisp
    // body ink (--ink-0). The previous gray-700 (#374151) made the main section
    // read washed-out/gray. antd derives colorText at ~88% opacity, so rendered
    // body text lands around ink-1 rather than pure black.
    // Literal, not var(--ink-0): a seed token. antd derives its text and fill
    // tokens from it and cannot parse a var(), so it would derive from black.
    colorTextBase: '#14151a', // --ink-0
    colorBgSolidActive: BRAND,
    // Links read as ink, not as the brand green. antd derives colorLink from
    // colorPrimary, which paints every <a>, Typography.Link and
    // `Button type="link"` green — including plain text that only happens to be
    // a link. Green stays for what it means: primary actions.
    // colorLink and colorWarning/-Error/-Info stay literal, not var(--token):
    // confirmed live (getComputedStyle on --ant-color-link/-warning/-error/
    // -info) that antd always runs these five through its own color-ramp
    // derivation, even with no `algorithm` flag set — a var() string fails
    // that math silently and renders near-black (#030303). Every other
    // token/component override in this file passed the same live check fine.
    colorLink: '#2b2d35', // --ink-1
    colorLinkHover: '#14151a', // --ink-0
    colorLinkActive: '#14151a',
    fontFamily: FONT_SANS,
    boxShadowTertiary: ANTD_V5_BOX_SHADOW_TERTIARY,
    // Mapped onto the hue system's own documented roles (DESIGN.md: Amber =
    // warning, Rose/--danger = danger/error, Indigo = informational), not
    // antd's stock defaults, so Badge/Alert/Result/etc. read consistently
    // with the rest of the app. Literal hex, not var(--amber-ink) etc. (see
    // comment above colorLink) — resolved live from each token's current
    // value; --danger is already the same literal in both modes.
    colorWarning: '#ca3500', // --amber-ink, light
    colorError: '#ff4d4f', // --danger
    colorInfo: '#432dd7', // --indigo-ink, light
  },
  components: {
    Button: {
      algorithm: true,
      // `algorithm: true` re-derives this component's palette from the
      // overrides below, so Button's link colour comes from its own
      // colorPrimary — green — and ignores the global colorLink. Set it here
      // too, or `type="link"` stays green whatever the token says.
      colorLink: '#2b2d35', // --ink-1 (literal: see token.colorLink above)
      colorLinkHover: '#14151a', // --ink-0
      colorLinkActive: '#14151a',
      // Primary button styling (green background, white text)
      colorPrimary: PRIMARY,
      // Button's `algorithm: true` derives --ant-color-primary-hover/-active
      // straight from colorPrimary with antd's own lighten/darken, ignoring
      // this key entirely (confirmed live: it never changed the rendered
      // value, flat PRIMARY_600 or not) — the real fix is antd.css's CSS
      // variable override below, not a token here.
      colorPrimaryHover: PRIMARY_600,
      colorTextLightSolid: 'var(--btn-primary-text)',
      // Default button styling. White rather than a gray tint — clashed
      // with the page's own background (see .btn's --btn-bg in
      // packages/ui-components/styles/tokens.css, kept in sync with this).
      defaultBg: 'var(--btn-bg)',
      defaultColor: 'var(--btn-text)',
      defaultBorderColor: 'var(--btn-border)',
      // Remove box shadow
      primaryShadow: 'none',
      defaultShadow: 'none',
      dangerShadow: 'none',
    },
    Table: {
      headerBg: 'var(--panel)',
      rowSelectedBg: BRAND_BG,
      rowSelectedHoverBg: BRAND_LIGHT,
      // Close to --bg-page (#fafaf9), not byte-identical — a one-unit,
      // invisible rounding difference, the closest real token.
      rowHoverBg: 'var(--bg-page)',
    },
    Tabs: {
      inkBarColor: PRIMARY,
      itemSelectedColor: PRIMARY,
      itemHoverColor: PRIMARY,
    },
    Progress: {
      defaultColor: BRAND_LIGHT,
      colorSuccess: BRAND,
    },
    Tag: {
      // antd 6 derives the default Tag fill from colorFillTertiary (#f6f6f6);
      // antd 5's was #fafafa. Close to --bg-page, not byte-identical — see
      // Table.rowHoverBg above.
      defaultBg: 'var(--bg-page)',
    },
    Select: {
      optionSelectedBg: 'var(--cm-antd-gray-100)',
      optionActiveBg: 'var(--cm-antd-gray-50)',
      // antd 6 paints a selected option under the pointer with this token
      // (antd 5 kept optionSelectedBg there).
      controlItemBgActiveHover: 'var(--cm-antd-gray-100)',
      optionSelectedFontWeight: 600,
    },
    // antd 6 rings a keyboard-focused borderless control and a focused clear
    // (×) button, which antd 5 did not. Kept on purpose: they are keyboard
    // focus indicators (no lineWidthFocus pin here).
    Input: {
      hoverBorderColor: 'var(--cm-antd-gray-300)',
      activeBorderColor: 'var(--cm-antd-gray-400)',
      activeShadow: 'none',
    },
    // Space.Addon, antd 6's replacement for input addons: antd 5's 11px
    // padding and 14px text, small size included. Its background is set back
    // in ui-components/styles/antd.css.
    Addon: {
      paddingSM: 11,
      paddingXS: 11,
      fontSizeSM: 14,
    },
    FloatButton: {
      colorPrimary: BRAND,
      colorBgElevated: BRAND,
      colorText: 'var(--btn-text)',
      colorTextLightSolid: 'var(--btn-text)',
    },
  },
};

export default theme;
