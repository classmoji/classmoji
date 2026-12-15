<!--
Running PR description draft for chore/ui-color-theme-prep's first batch of
findings and fixes (the color-theme readiness audit, plus everything that
came out of it as a zero-risk quick fix). Follows .github/PULL_REQUEST_TEMPLATE.md.
Copy this whole body in as-is to open or update the PR.

STATUS: open as PR #1226. Branch: `chore/ui-color-theme-prep`, based on
`chore/ui-cleanup-misc-batch3` (PR #1225, itself based on
`feat/dashboard-daybook-redesign`) — stacked, not against `staging` directly.

Remaining color-theme-prep work (apps/pages' own palette, the categorical
hash-color palettes, the quiz-chat subsystem, antd's hand-synced config) is
intentionally NOT in this PR — see `docs/plans/2026-12-15-color-theme-prep.md`
Section G for why each is its own later branch.
-->

## What changed?

**Step 1 of several toward full color-theme readiness** — the audit itself,
plus the zero-risk quick fixes it turned up. Later steps (apps/pages' own
palette, the hash-color palettes, quiz-chat's inline styles, antd's
hand-synced config) are separate, sequenced branches, not in this PR.

### Color-theme readiness audit

Added `docs/plans/2026-12-15-color-theme-prep.md`: a full inventory of every
color-definition source across webapp/admin/slides/pages, ahead of a
possible future swappable color-theme system (today the app has only one
accent-color knob, in the Tweaks panel). Counted **49 true base colors**
inside `tokens.css` itself (not the ~9 hues the DESIGN.md hue table suggests
at a glance). Found literal (non-token) Tailwind color usage across **334
files**, too large to migrate in one pass — this PR is the "bundle the
obvious quick fixes into the audit branch" half; the rest is sequenced as
several follow-on branches.

### Admin: two real token dedupes

- 6 admin files reinvented `tokens.css`'s existing `--danger` token with a
  byte-identical `text-red-600 dark:text-red-400` (11 occurrences) — it had
  no Tailwind utility to point to. Exposed `--color-danger`/`-danger-hover`
  and migrated all 11 onto `text-danger`.
- `_shell.ops.gitlab`'s amber warning (2 occurrences) already had a real
  token available (`text-amber-ink`) that admin's gray reskin doesn't
  override. Migrated.

### Webapp: the neutral gray/stone → ink/line convergence

Decided live: converge literal `gray`/`stone`/`neutral`/`slate` classes onto
the existing `ink-0…4`/`line`/`line-strong` tokens as they stand (a
warm/stone brand shift is separate future work). Mapping checked against
Tailwind's real OKLCH lightness values, not guessed.

- **Batch 1** (74 files): the 9 dominant text/border pairings, one token
  class instead of a literal + `dark:` pair. One file's `ring-stone-200`
  swap was reverted after a follow-up check split it from its own
  still-literal fill — left whole for a later pass.
- **New token, `--bg-page-over`**: a recessed surface echoing `--bg-page`'s
  own warmth (`SegmentedControl`'s track, nested info boxes, inline
  code/badge backgrounds) — a real, liked effect, not drift. Dark value
  chosen live against 3 vetted candidates, not invented. 10 files/17
  occurrences.
- **Two roles reused existing tokens instead**: progress-bar tracks onto
  `--bar-track` (now `bg-bar-track`); icon-button hovers and a row-link
  onto `hover:bg-nav-hover`/the existing `.row-hover` class.
- **`TeamThumbnailView`'s fallback circle**: onto `--chip-neutral-*` (now
  exposed as utilities), not `bg-page-over` — a plain badge, not a "warm
  surface." Adopting the shared `Avatar` was considered and rejected (it
  would hash-color the circle, a real behavior change).
- **Component adoption found along the way**: `RepositoryAssignmentsTable`'s
  filter tabs hand-rolled `SegmentedControl`'s exact markup — migrated onto
  the shared component, which gained an optional `dataTestId`.
- **Bare-literal sweep** (24 files): files with a literal gray/stone class
  and *no* `dark:` variant at all, so dark mode silently used the light
  literal. Same mapping as batch 1. Found `GradeLabel.tsx` is dead code
  (flagged, not deleted).
- **New token, `--ink-ghost`/`--ink-ghost-hover`**: 5 files share a
  deliberate "ghost" treatment (barely-visible icons) genuinely fainter
  than even `ink-4` — confirmed by OKLCH math, not drift. Values are
  Tailwind's own OKLCH converted to hex, nothing invented.
- **Correction after a live check**: the "Gmail-style" modal header/footer
  bars (6 files) were first migrated onto `--bg-page-over`, matching their
  own pre-existing (if inconsistent) stone coloring. A live comparison
  against every other modal in the app (antd's own, `NewPostDialog`) found
  none of them give a header/footer its own background — flattened all 6
  to match (border-only separator), keeping `--bg-page-over` only for the
  2 nested info boxes inside them.

Webapp's literal gray/stone/neutral/slate footprint: ~897 occurrences at
the start of this branch → 495 now.

### Flagged, not fixed (logged for a later pass)

- `AssignmentFormModal`'s nested `<code>` chip needs its own contrast call.
- `Avatar.tsx`'s own literal default ring affects every image-avatar
  app-wide — needs a live check before any swap.
- Two dropzone files' blue/green/red active/success/error states are a
  different, semantic category from plain gray drift — left untouched.
- `--bg-page` is internally inconsistent across its own light/dark pair
  (warm in light, cool in dark) — a real finding, not fixed here.

## Why?

Prep for a future swappable color-theme system (today: one accent-color
knob). Doubles as the dark-mode color cleanup already tracked in the UI
Cleanup Tracker — same literal-color problem, audited now for
theme-readiness specifically. Full reasoning and the "why not fix
everything here" calls: `docs/plans/2026-12-15-color-theme-prep.md`.

## Related Issue

Fixes #

## Depends on

Based on `chore/ui-cleanup-misc-batch3` (PR #1225), which is itself based
on `feat/dashboard-daybook-redesign`.

## Dark mode

Spot-checked live in the devport (real `prefers-color-scheme` emulation +
reload, not a forced `.dark` class), light and dark: the Staff list page
(batch-1 ink/line tokens), the assistant Grading tab (`SegmentedControl`
adoption and the `--ink-ghost` "None assigned" icon), and the calendar's
"New event" modal (both its original `--bg-page-over` bars and the
flattened version after the correction). All rendered correctly in both
modes.

The remaining ~100 files were not each individually screenshot-checked —
verified instead by token math (every new/reused token's light and dark
value computed and compared against the literal it replaces) plus
`oxlint`/`oxfmt`/`tsc`/`vitest` across the whole diff. Flagged above:
`Avatar.tsx`'s own ring and the `<code>` chip still need a live check
before their own future fix.

## Screenshots

Taken during review (Staff page, Grading tab, New-event modal before and
after the header/footer correction, light and dark) — not attached to this
draft; can add on request when the PR opens.

## How to test

1. `/admin/:class/staff` — Role/Grader-role/Status columns read ink text
   and line borders, light and dark.
2. `/assistant/:class/grading`, "All" tab, toggle "My assigned only" off —
   filter tabs use the shared `SegmentedControl` look; an unassigned
   submission's Grader icon reads as a faint, barely-visible outline in
   both modes (not a solid, clearly-visible gray).
3. Calendar → "Add Event" — the modal's header and footer are flush with
   the body (one flat background, border-only separator), matching every
   other modal in the app.
4. `grep -rEo '\b(bg|text|border|ring|fill|divide)-(gray|neutral|stone|slate|zinc)-[0-9]+' apps/webapp/app --include='*.tsx' --include='*.ts' | wc -l`
   should read ~495, down from ~897 at the branch's start.
5. Full `npx vitest run` in `apps/webapp` (via devport) should show only
   the 3 known pre-existing failures (`pagesAudit.test.ts`,
   `quizVisibility.test.ts`, the student-dashboard loader's date-boundary
   assertion) — confirmed present on the clean base commit too.

## Checklist

- [ ] Tests added/updated (if applicable) — `UngradedChoice`'s test and
  `quizImportVisibility.test.tsx`'s HTML-string assertion both updated to
  match; no new tests added (pure token/class migrations)
- [x] Dark mode support added (if UI changes) — see "Dark mode" above
- [x] Documentation updated (if needed) — `docs/plans/2026-12-15-color-theme-prep.md`
- [x] Ready for review

---

💡 **First-time contributor?** Welcome! Don't worry if you're not sure about something - we're here to help. Feel free to ask questions in the comments!
