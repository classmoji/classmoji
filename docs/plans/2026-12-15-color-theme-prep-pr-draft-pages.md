<!--
Running PR description draft for chore/ui-color-pages (items 3 and 7 of the
color-theme-prep audit backlog, bundled onto one branch since both are
apps/pages work). Follows .github/PULL_REQUEST_TEMPLATE.md. Copy this whole
body in as-is to open or update the PR.

STATUS: not yet opened. Branch: `chore/ui-color-pages`, based on
`chore/ui-color-antd-sync` (PR #1229, open) — stacked, not against `staging`
directly.
-->

## What changed?

Items 3 and 7 of the `chore/ui-color-theme-prep` audit backlog, bundled onto one branch since both are `apps/pages` work.

### Item 3: `apps/pages`' Notion palette onto shared tokens

- `tailwind.css`'s Notion-styled neutral vars (`--color-bg-default/-subtle`, `--color-border-default/-medium`, `--color-text-default/-subtle`) now alias `blocknote-overrides.css`'s own copy of `tokens.css`'s ink/line/panel scale (itself gaining `--panel`/`--panel-tint`) instead of hand-duplicating a second set of values, collapsing the redundant `.dark` overrides.
- Page-content-body inline links (`.bn-editor a`) now match the webapp's `TextLink` exactly: `--color-primary` at rest, underline only on hover.
- The dark-mode page surface was a literal `#191919` hand-typed in 15 places (two duplicate `html.dark body` rules, 7 layout-chrome components, 3 "blend into the page" rings, Ask Moji's launcher-dot halo and panel) — converged onto one token, `--panel` (`#171a25`), exposed as a real Tailwind utility via `--color-panel`. Updated the comments and one test fixture whose literal/contrast math cited the old value.
- Left alone on purpose: `lexicon.css`'s own `--lx-bg` (a separate, self-contained closed palette) and a tooltip's literal text color (same hex, unrelated role).

### Item 7: pages' remaining literal-blue-link families

- The page-comments subsystem (`LinkedText`'s auto-linked URLs, `CommentsPanel`'s "Show all") and the Forms feature (admin list and teams list row/icon links, `fill.tsx`'s 4 text links) hand-typed `blue-600`/`blue-400` instead of `text-primary` (already used elsewhere in this app, `PagesSidebar`'s hover state). Converted all of them.
- Fixed `fill.tsx`'s verification-email banner onto the already-defined (previously unused) `--alert-info-*` tokens.
- Left alone, not actually links: the comment composer's active-state ring, the "my reaction" toggle state, a focus ring in `forms/admin/list.tsx`.

### Flagged, not fixed: list/bullet/checkbox marker colors

`blocknote-overrides.css`'s bullet dot, numbered-circle fill/digit, and checkbox fill/edge/tick are their own closed literal palette, not tokens — looked like drift at first glance (the hex values are close to `--line`/`--ink-3`/`--ink-4`). They were tokenized once (`f6666ad56`), then explicitly reverted back to literals in `8a4a555d0` ("go back to the colours of the approved restyle... the app's ink tokens stay on the steps"), after a merge that had briefly carried both. Left untouched here — a decision already made twice, not an oversight.

## Why?

Section G items 3 and 7 of the color-theme-prep audit (`docs/plans/2026-12-15-color-theme-prep.md`).

## Related Issue

Fixes #

## Depends on

Based on `chore/ui-color-antd-sync` (PR #1229) — stacked, not against `staging` directly.

## Dark mode

Live-verified in the devport (`/classmoji-dev-winter-2025/<page>`), light and dark (`emulate` + reload). Confirmed via computed styles: `document.body` background is exactly `rgb(23, 26, 37)` (`--panel` dark) / `rgb(255, 255, 255)` (light); the page-content link's color and `text-decoration` match `TextLink`'s exactly in both modes.

## Screenshots

Can add on request — no screenshots attached to this draft.

## How to test

1. `cd apps/pages && npx playwright test --project=unit` — 2028/2029 pass; the 1 failure (`block-matrix.spec.ts`'s "widens its marker" test) reproduces identically against `origin/staging` (verified in a clean worktree there), not caused by this branch.
2. `npm run typecheck`, `npm run lint` — clean on every touched file.
3. Open any page with a link in its body, light and dark — reads as accent-green, underline only on hover.
4. Open a form's response list or the comments panel — row/icon links and "Show all" read as accent-green.

## Checklist

- [x] Tests added/updated — `block-matrix.spec.ts`'s page-background assertion updated for the deliberate `#191919` → `#171a25` change
- [x] Dark mode support added — see "Dark mode" above
- [x] Documentation updated — `docs/plans/2026-12-15-color-theme-prep.md`'s items 3/7 marked done
- [x] Ready for review
