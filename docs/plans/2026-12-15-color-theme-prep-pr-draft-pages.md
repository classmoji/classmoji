<!--
Running PR description draft for chore/ui-color-pages (items 3 and 7 of the
color-theme-prep audit backlog, bundled onto one branch since both are
apps/pages work). Follows .github/PULL_REQUEST_TEMPLATE.md. Copy this whole
body in as-is to open or update the PR.

STATUS: open, PR #1230, 2026-12-16. Branch: `chore/ui-color-pages`, based on
`chore/ui-color-antd-sync` (PR #1229, open) — stacked, not against `staging`
directly.
-->

## What changed?

Items 3 and 7 of the `chore/ui-color-theme-prep` audit backlog, bundled onto one branch since both are `apps/pages` work.

### Item 3: `apps/pages`' Notion palette onto shared tokens

- `tailwind.css`'s Notion-styled neutral vars (`--color-border-default/-medium`, `--color-text-default/-subtle`) now alias `blocknote-overrides.css`'s own copy of `tokens.css`'s ink/line scale (`--color-bg-subtle` aliases its `--panel-tint`) instead of hand-duplicating a second set of values, collapsing the redundant `.dark` overrides.
- Page-content-body inline links (`.bn-editor a`) now match the webapp's `TextLink` exactly: `--color-primary` at rest, underline only on hover.
- The dark-mode page surface was a literal `#191919` hand-typed 19 times across 10 files (`tailwind.css`'s two `html.dark body` rules, 7 layout-chrome components' JSX, Ask Moji's launcher-dot halo and panel, 3 "blend into the page" rings) — converged onto one real token, `--page-surface` (`blocknote-overrides.css`), exposed as a Tailwind utility via `--color-page-surface`. **Correction, caught live**: first converged it onto the shared `tokens.css` `--panel` instead (`#171a25`) — a real, unintended visible color change, not a side effect of removing the duplication. `--page-surface` is its own token, keeping `#191919` exactly; pointing it at the shared `--panel` value is a later, separate decision. `--panel` itself is now unused in this app and removed; `--panel-tint` stays (still used by `--color-bg-subtle`).
- **Review fan-out finding, fixed**: the pre-existing `--color-bg-default` (outside `@theme`, so it generated no Tailwind utility) and the new `--color-page-surface` were two names for one thing — checked `--color-bg-default`'s own 5 call sites (`page-reader.css`, `page-sections.css`: a nav-grid item's hover, a checklist box's fill, a locked section's stage, the hold-to-unlock button, a badge) and confirmed they all want the same "blend into the page" surface the chrome does. Repointed all 5 at `--color-page-surface`, removed `--color-bg-default`.
- Also tokenized the list/bullet/checkbox marker colors (see below).
- **New test, `tests/unit/shared-token-copy.spec.ts`**: the same drift guard `chore/ui-color-antd-sync` (PR #1229) added for antd's hand-copied seed colors, for `blocknote-overrides.css`'s ten-name copy of `tokens.css`'s ink/line/panel-tint scale — apps/pages can't import `packages/ui-components` (Service Isolation), so this is a second hand-sync surface with the same silent-drift risk antd's had. Checks both directions: if `tokens.css` changes a value this copy mirrors, the failure names the value and says to update `blocknote-overrides.css` (or mark the divergence intentional); if the copy itself drifts from `tokens.css` without a `tokens.css` change, the failure says to sync it back. Deliberately excludes `--page-surface`/`--marker-dot`/`--list-marker-bg`/`-fg`/`--check-box-edge` — apps/pages' own closed palette, not copies of anything in `tokens.css`.
- Left alone on purpose: `lexicon.css`'s own `--lx-bg` (a separate, self-contained closed palette) and a tooltip's literal text color (same hex, unrelated role).

### Item 7: pages' remaining literal-blue-link families

- The page-comments subsystem (`LinkedText`'s auto-linked URLs, `CommentsPanel`'s "Show all") and the Forms feature (admin list and teams list row/icon links, `fill.tsx`'s 4 text links) hand-typed `blue-600`/`blue-400` instead of `text-primary` (already used elsewhere in this app, `PagesSidebar`'s hover state). Converted all of them.
- Fixed `fill.tsx`'s verification-email banner onto the already-defined (previously unused) `--alert-info-*` tokens.
- Left alone, not actually links: the comment composer's active-state ring, the "my reaction" toggle state, a focus ring in `forms/admin/list.tsx`.

### List/bullet/checkbox marker colors, tokenized without changing them

`blocknote-overrides.css`'s bullet dot, numbered-circle fill/digit, and checkbox edge were their own closed literal palette — looked like drift at first glance (the hex values are close to `--line`/`--ink-3`/`--ink-4`), but mapping them onto that shared scale was already tried once (`f6666ad56`) and explicitly reverted (`8a4a555d0`, "go back to the colours of the approved restyle... the app's ink tokens stay on the steps"). Rather than reopen that color decision, named the bullet dot's fill as its own token (`--marker-dot`, previously a bare literal with no variable at all) alongside the existing `--list-marker-bg`/`-fg`/`--check-box-edge` — same values, just not scattered bare hexes. The checked-tick's SVG data URI can't read a CSS variable, so its literal stays, now commented to say it must track `--list-marker-fg` by hand.

## Why?

Section G items 3 and 7 of the color-theme-prep audit (`docs/plans/2026-12-15-color-theme-prep.md`).

## Related Issue

Fixes #

## Depends on

Based on `chore/ui-color-antd-sync` (PR #1229) — stacked, not against `staging` directly.

## Dark mode

Live-verified in the devport (`/classmoji-dev-winter-2025/<page>`), light and dark (`emulate` + reload). Confirmed via computed styles: `document.body` background is exactly `rgb(25, 25, 25)` (`--page-surface` dark, unchanged from before this branch) / `rgb(255, 255, 255)` (light); the page-content link's color and `text-decoration` match `TextLink`'s exactly in both modes.

## Screenshots

Can add on request — no screenshots attached to this draft.

## How to test

1. `cd apps/pages && npx playwright test --project=unit` — 2068/2069 pass; the 1 failure (`block-matrix.spec.ts`'s "widens its marker" test) reproduces identically against `origin/staging` (verified in a clean worktree there), not caused by this branch.
2. `npm run typecheck`, `npm run lint` — clean on every touched file.
3. Open any page with a link in its body, light and dark — reads as accent-green, underline only on hover.
4. Open a form's response list or the comments panel — row/icon links and "Show all" read as accent-green.

## Checklist

- [x] Tests added/updated — `block-matrix.spec.ts`'s page-background assertion stays `rgb(25, 25, 25)` (`#191919`, unchanged); new `shared-token-copy.spec.ts` guards the hand-copied tokens against `tokens.css` drift
- [x] Dark mode support added — see "Dark mode" above
- [x] Documentation updated — `docs/plans/2026-12-15-color-theme-prep.md`'s items 3/7 marked done
- [ ] For a new feature or action — n/a, no new user-facing action, role, or surface
- [x] Ready for review
