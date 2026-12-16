# Color-theme prep: audit & base-color inventory

**What this document is:** an audit, following the same comprehensive-sweep
methodology as
[`2026-12-10-ui-component-layer-cleanup-plan.md`](./2026-12-10-ui-component-layer-cleanup-plan.md)
(chip-unification → button-unification → component-unification), but for
colors instead of components. It exists to answer two questions before a
real swappable color-theme system (the way a code IDE lets you pick a
theme, not just today's single accent-color knob) gets designed:

1. How many *independent* base colors does the app actually have today?
2. How much of the app's real color usage actually flows through the token
   layer — the precondition for a theme swap to work at all?

This doubles as the dark-mode color cleanup already tracked in the UI
Cleanup Tracker artifact's "Color tokens" section (mostly closed out, not
fully) — same literal-color problem, audited now for theme-readiness
specifically.

**Branch:** `chore/ui-color-theme-prep`, off `chore/ui-cleanup-misc-batch3`.

**Scope:** `apps/webapp`, `apps/admin`, `apps/slides`, `apps/pages`. Not
`apps/site` (marketing, separate design system).

## Today's actual customization surface

The Tweaks panel (`apps/webapp/app/components/features/tweaks/TweaksSection.tsx`)
is the *entire* current theme system: light/dark/system appearance, plus one
user-chosen accent color (swatches or a custom hex, stored per classroom).
Nothing else is swappable. A "true color theme" means promoting this from
"one accent knob" to "a named palette of everything" — which is a much
bigger surface than it looks from the Tweaks UI alone.

## A. Base color inventory

Counted directly against `packages/ui-components/styles/tokens.css`
(the canonical source; `theme.css` only maps these onto Tailwind utility
names, adding no new values; `apps/admin`'s `tailwind.css` overrides values
of existing tokens, adding no new tokens). A **base** color is one nothing
else derives mechanically; a **derived** one is a `-hover`/`-soft`/`-ink`
step of a base, a plain alias, or (most commonly) just that base's own
dark-mode value — light/dark pairs of the *same* token are **one** base
color, not two.

**49 true base colors in `tokens.css` itself:**

| Category | Tokens | Count |
| --- | --- | --- |
| Brand/status | `--accent`, `--danger` | 2 |
| Non-palette | `--cm-logo-ink` (Logo wordmark, deliberately off-system) | 1 |
| Neutral surfaces | `--paper`, `--paper-2`, `--panel`, `--panel-tint`, `--panel-hover`, `--sidebar` | 6 |
| Neutral lines | `--line`, `--line-2`, `--line-strong`, `--line-cool` | 4 |
| Button chrome | `--btn-bg`, `--btn-border`, `--btn-text` | 3 |
| Ink scale | `--ink-0` … `--ink-4` | 5 |
| Misc surfaces | `--nav-hover`, `--bar-track`, `--bg-page` | 3 |
| Neutral chip hue | `--chip-neutral-bg/-border/-ink` | 3 |
| 7 semantic hues + Teal | `--{mint,honey,amber,rose,indigo,orchid,teal}-{bg,bord,ink}` | 21 |
| Amber's emphasized fill | `--amber-bg-strong` (light-only literal; dark is an alias — deliberately, see below) | 1 |
| **Total** | | **49** |

**Explicitly not counted as base** (derived): `--accent-hover/-soft/-soft-2/-ink`,
`--danger-hover`, `--burst-color` (aliases `--accent`), `--sidebar-hover`
(an alpha wash of `--ink-0`'s own RGB), the 6 legacy aliases
(`--mint`/`--mint-soft`/`--rose`/`--rose-soft`/`--amber`/`--amber-soft`),
the 5 `--bg-0…3/-ink` surface aliases, `--shadow-sm/-md/-lg` (alias
`--shadow-card`/`--shadow-float` — not colors anyway).

**Genuinely ambiguous, flagged rather than silently bucketed:**
- `.btn-primary`/`.btn-danger`'s own `--burst-color` overrides (4 literal
  hex values, one pair per mode) are hand-tuned specifically so click-burst
  rays read against the button's own fill — arguably their own small base
  set, arguably a derived accommodation of accent/danger. Either reading
  only moves the final count by a few.
- `--amber-bg-strong` is a real literal in light mode, a plain alias
  (`var(--amber-bord)`) in dark — same token, two different "kinds" of
  value depending on mode. Counted once above. **Resolved, 2026-12-16**:
  not drift — there is no existing light-mode value this could alias onto
  without changing the pixel (confirmed: `#ffebc2` matches nothing else in
  `tokens.css`, and the light comment already states it's deliberately
  kept distinct from `--amber-bg`'s paler value), so the asymmetry is
  correct as-is. Documented with a comment next to the dark alias
  (`tokens.css`) rather than changed.

**Outside `tokens.css` entirely** (not counted in the 49, because they
aren't part of the documented token system at all):
- antd's own `colorWarning`/`colorError`/`colorInfo` (`antdDark.ts`) — **3
  more bases**, untethered to any `tokens.css` value, a wholly separate
  status-color set a future theme would currently miss entirely.
- 6 independent "hash an identity string → pick a color from my own fixed
  array" implementations (Section D) — **~43 more raw hex/Tailwind-class
  values**, decorative/identifying rather than status-communicating, each
  its own closed palette.

**Headline number:** **49 true base colors inside the documented token
system**, not the "9ish hues + accent" the DESIGN.md hue table suggests at
a glance — the neutral ink/surface/line scale alone is 21 of those 49. Add
3 more if antd's untethered status colors are brought into scope, and the
count climbs past 90 raw values if every hash-palette system is included
too (see Section D) — though those shouldn't be read as "a theme needs 90
curated values": most of that is decorative variety, not semantic color,
and doesn't need per-theme curation the way the 49 documented tokens would.

## B. Duplication across source files (double-maintenance risk)

A future second palette multiplies every one of these by the number of
themes — each is worth resolving *before* that multiplication happens, not
after.

1. **`apps/webapp/app/config/theme.ts`** hand-copies `--accent`'s hex
   (`#21883d`) as a literal across `PRIMARY_100`–`_900`/`BRAND_*`. Its own
   comment names this as required workflow ("update BOTH: this file...
   and tailwind.css"), not an oversight — but it's a second sync point a
   theme mechanism would need to know about. **Also found**: almost the
   entire rest of this file (`SECONDARY_*`, most of `PRIMARY_200`–`_900`)
   has **zero live call sites** — only `CommitTimeline.tsx` reads
   `theme.PRIMARY` from the whole default export. Likely safe to shrink
   drastically in a later pass; flagged, not touched here (bigger than a
   zero-risk delete without re-confirming every import path).

   **Resolved, 2026-12-16**: `theme.ts` deleted outright, not shrunk — a
   full live-import trace (every named export, not just "is the file
   imported") found exactly 3 real consumers: `antd.ts`, `antdDark.ts`, and
   `CommitTimeline.tsx`. `CommitTimeline.tsx`'s `theme.PRIMARY` wasn't a
   seed color at all (a plain SVG/recharts `stroke`/`stopColor` prop, not
   fed through antd's ramp derivation) — confirmed live that a bare SVG
   attribute resolves `var(--accent)` correctly in this browser (three
   isolated DOM cases: a `stroke` attribute, a `style.stroke`, and a
   `stop-color` attribute all resolved to the same `rgb(33, 136, 61)`), so
   it now reads `var(--accent)` directly, dropping the config import
   entirely. `antd.ts`/`antdDark.ts`'s own `PRIMARY`/`BRAND`/`BRAND_LIGHT`/
   `BRAND_BG` *do* need to stay literal hex, not `var()` — `colorPrimary`/
   `colorSuccess` are two more of antd's own ramp-derived "seed" colors
   (same failure mode as `colorLink`/`colorWarning`/`colorError`/
   `colorInfo`, already documented in `antd.ts`) — so rather than shrink
   `theme.ts`, its live subset moved directly into `antd.ts` (the one
   value, `#21883d`, defined once; `antdDark.ts` imports it from `antd.ts`,
   the same cross-file pattern `ANTD_V5_BOX_SHADOW_TERTIARY` already used),
   consolidating onto the one hand-copy site item 2 below already is and
   already guards. `antdSeedColors.test.ts` extended to cover `colorPrimary`/
   `colorSuccess` against `tokens.css`'s `--accent` line, the same way it
   already guarded the other four — closing the one genuine duplication gap
   this doc flagged without a guard. Verified live (`--ant-color-primary`
   via `getComputedStyle`, light and dark) and via the extended test suite
   (14/14 pass): the rendered color is unchanged, confirmed identical
   before and after on the unmodified code too.
2. **`antdDark.ts`** (497 lines) hand-copies dozens of `tokens.css`'s dark
   values as literals, many with a comment naming the token they match
   (`'#d9dbe3', // --ink-1 (dark)`). The single largest duplication surface
   in the codebase — every dark neutral antd needs is a hand-synced
   literal, not a `var()`. `antd.ts`'s light-mode neutrals carry the same
   duplicate-literal pattern, uncommented (easier to silently drift).
3. **`apps/pages/app/styles/tailwind.css`** (lines ~367–439) is a
   byte-for-byte `oklch()` copy of 6 of the 7 pill hues (Teal excluded,
   calendar-only), in both modes, because `apps/pages` can't import
   `packages/ui-components` (Service Isolation, AGENTS.md). Its own
   comment: "change both together." A real, structural second source of
   truth — not a bug, but a drift risk a lint/test guard could close.
4. **`apps/admin/app/styles/tailwind.css`**'s neutral-gray override (6
   tokens, both modes) is correctly self-documented as deliberate, not
   drift — and it's also a working precedent: structurally, it's already
   "a block that overrides a known token subset," which is roughly the
   shape a real theme mechanism would need. Worth treating as a template,
   not just an exception (see Decisions).

## C. Literal (non-token) color sweep

**Scope correction from the first pass**: a first grep (`bg-` only) found
216 files; the full sweep (`bg-`/`text-`/`border-`/`ring-`/`fill-` × every
Tailwind default-palette name) found **334 files** — webapp 199, admin 7,
slides 41, pages 87 — and the *occurrence* volume dwarfs the file count:
`text-gray-400` alone appears 605 times, `text-gray-500` 499×,
`text-gray-900` 225×, spread thin across 150–200 files each. This is an
order of magnitude bigger than anything the chip/button/component sweeps
found (chips: ~50 treatments total). **Per-file classification of all 334
files isn't feasible in one pass** — it needs to become its own sequence of
follow-on branches (Section F), not one sweep this doc finishes.

**What is classifiable now:**

- **Deliberately non-themeable, confirmed not drift**: `apps/slides`'
  presenter-mode surfaces (`SpeakerView.tsx`, `SlideOverview`/`DropZone`/
  `NewStackDropZone`) are fixed-dark by design (`bg-gray-900 text-white`
  hardcoded, no light variant needed). `apps/admin/app/components/ui.tsx`'s
  one `text-gray-500` sits inside admin's already-documented gray reskin.
- **Cleanest "3+ reinvention, adopt an existing token" finding, fixed this
  branch**: all 6 of admin's *other* files (`CommandPalette.tsx`,
  `ViewAsButton.tsx`, `_shell.ops.delivery`, `_shell.classrooms_.$slug`,
  `_shell.feedback`, `_shell.ops.gitlab`) shared the byte-identical
  `text-red-600 dark:text-red-400` for error/danger text — 11 occurrences,
  reinventing `tokens.css`'s existing `--danger` token, which had no
  Tailwind utility to point to. **Done**: exposed `--color-danger`/
  `-danger-hover` in `theme.css` (mirroring how `--accent` is exposed) and
  migrated all 11 onto `text-danger` (single class — `--danger` is the same
  value in both modes, so no `dark:` pair is needed). Commit `1b0fa375c`.
- **Correction, 2026-12-15**: `_shell.ops.gitlab`'s own
  `text-amber-400`/`text-amber-700` warning state was first classified here
  as a REAL_GAP ("no admin-reachable warning token today"). That was wrong —
  admin's gray override only touches `--bg-page`/`--paper`/`--nav-hover`/
  `--line`/`--line-cool`/`--line-strong`; the hue system itself (including
  `--amber-ink`, DESIGN.md's own "warning" hue) is untouched and already
  available to admin via `theme.css`. **Done**: migrated both occurrences
  onto `text-amber-ink` — a real existing-token adoption, not a new token.
  Commit `96c6b83e1`.
- **Already known, re-confirmed still open**: `apps/pages`' own literal-blue
  link family (`forms/admin/list.tsx`, `forms/admin/teams/list.tsx`,
  `forms/fill/fill.tsx`) and its comments subsystem (`LinkedText.tsx`/
  `CommentsPanel.tsx`/`CommentItem.tsx`) — both already named in the
  Tracker's "apps/admin, apps/slides & apps/pages gaps" callout as
  button-unification's scope boundary, still untouched.
- **Likely-clean mappings, not yet migrated** (volume too large to migrate
  wholesale here): the bulk of `gray-*`/`neutral-*`/`stone-*` usage across
  webapp/pages/slides almost certainly maps to the existing `ink-0…4`/
  `line`/`line-2` neutral scale; `amber-*` occurrences likely map to
  `--amber-*`. `blue-*`/`sky-*` and `ring-blue-500` (a ~30-occurrence
  focus-ring/selected-state convention) have no clean existing-hue match —
  lean real gap or a case for extending Indigo, not decided here.
- **A large, previously-unswept area**: 55 of 69 inline
  `style={{ color }}`/`style={{ backgroundColor }}` usages across the app
  are literal hex, not `var(--...)`, concentrated almost entirely in the
  **quiz-chat subsystem** (`QuizEvaluation.tsx`, `QuizResults.tsx`,
  `QuizMessageList.tsx`, `StepList.tsx`, `ProgressDivider.tsx`,
  `QuizChat.tsx`) — manual `isDarkMode ? '#374151' : '#9ca3af'` branching,
  duplicated per call site, never touched by the chip/button/component
  work (out of that work's scope, never this one's problem until now).

## D. JS-side theme-breaking patterns

Distinct from Section C: a color chosen by *JS logic* rather than a static
className. These silently keep their current colors under a theme swap even
if every other literal-color rule gets fixed, because the color choice is
baked into data/logic, not CSS.

**Good news first**: every documented role/status/content-type lookup
(`PillHue`-typed, `AssignmentsTable.tsx`, `CourseworkTags.tsx`,
`feedback.ts`, admin's `_shell.ops.activity` `ACTION_CHIP` map, admin's
`ui.tsx` `RolePill`) resolves through the shared `Pill`/token system —
theme-safe already. Chip-unification's work holds. `landing/ClassMark.tsx`'s
unused `hue: number` prop is dead weight, not a live issue.

**The real finding**: **6 independent "hash an identity string → index into
my own fixed color array" implementations**, each its own small closed
palette, none sharing logic or a token with any other:

| File | Keys on | Palette | Theme-safe? |
| --- | --- | --- | --- |
| `packages/ui-components/src/Avatar/Avatar.tsx` | login/name/seed | 8 literal Tailwind classes (pink/orange/teal/indigo/fuchsia/green/blue/rose-500) | No — no dark variant, no CSS var |
| `apps/webapp/.../ContributionsCell.tsx` | contributor index | 5 literal Tailwind classes + `dark:` pairs, + gray "other" | Has dark pairs, still literal |
| `apps/webapp/.../TAGradingLeaderboard.tsx` | index | 5 literal 100/700 tint pairs, each with `dark:` | Has dark pairs, still literal |
| `apps/slides/app/routes/_index/route.tsx` | seed hash | 6 literal 100/900 pairs | Landing-page only, still literal |
| `apps/pages/.../SectionActivityChip.tsx` | char-sum hash | 8 raw hex values | No dark variant at all |
| `packages/collab/src/color.ts` | hash | 10 raw hex, deliberately "readable on both backgrounds" | Mode-agnostic by design, not theme-driven |

(`apps/webapp/.../ContributorBreakdown.tsx`'s `loginToColor` uses a
continuous HSL hash, not a discrete palette — a different shape of
problem, not counted among the 6.)

**Judgment call, not yet acted on**: these are decorative/identifying, not
status-communicating — getting them consistent across light/dark matters
more than per-theme curation. Worth consolidating into one shared
`categoricalColorFor(seed, n)` utility using CSS-var-backed classes, rather
than curating all 6 per future theme. Flagged for its own future branch.

**antd's competing color system**: fully migrated, nothing left. Zero
`<Tag color="...">` call sites, zero `type="danger"` usages — the
Tracker's claim of full migration holds up under re-verification.

## E. Decisions needed before any theme mechanism gets built

Flagged for Kate, not resolved solo — same discipline as the
component-unification plan's own "Decisions needed before code" table:

| Decision | Why it needs a human call |
| --- | --- |
| **What a theme actually swaps** — accent + neutrals only (today's Tweaks panel, widened), or the full 21-value hue system too? | Changes what "base color count" needs to mean for an eventual theme-file shape, and how much of Section C's migration backlog is actually in scope. |
| **Is `apps/admin`'s gray override the *mechanism*?** | Structurally it's already "a `:root`/`html.dark` block overriding a named token subset" — arguably a working preview of what a theme file would look like, not just an admin-specific exception. Worth deciding whether to build on that shape directly. |

**Resolved, 2026-12-16** (correctness sweep against current code — these
three rows had either already been decided by a later branch without this
table catching up, or were never an accurate premise to begin with):

- **`antd.ts`/`antdDark.ts` generated from `tokens.css`, or hand-synced?**
  Already decided, in PR #1229 (Section G item 6): hand-synced stays,
  rejected a build-time generator "for this scope" (real tooling exists for
  parts of it, but it's a lot of new machinery for 5 rarely-changing
  values). Not open.
- **antd's `colorWarning`/`colorError`/`colorInfo`**: already brought into
  the token system, also in PR #1229. `apps/webapp/app/config/antd.ts` and
  `antdDark.ts` set them to literal hex annotated as mirroring
  `--amber-ink`/`--danger`/`--indigo-ink` (literal, not `var()`, because
  antd's internal color-ramp derivation silently breaks on a CSS variable
  string — confirmed live and in antd's own RFC), drift-guarded against
  `tokens.css` by `antdSeedColors.test.ts`. Not outside the token system.
- **`apps/pages`' "duplicate hue copy"**: the premise doesn't hold up.
  Checked directly: `apps/pages` has no hue-copy at all —
  `SectionActivityChip.tsx` imports `CATEGORICAL_HEX`/`categoricalHue`
  straight from `@classmoji/utils`, no local literals. The actual "own
  literal values" case `chore/ui-color-categorical-palette` (Section G item
  4) describes is `apps/slides`' `PLACEHOLDER_ACCENTS`
  (`app/routes/_index/route.tsx`) — and that's a *deliberately distinct*
  Tailwind-class palette for classroom-card placeholders (its own comment
  explains why), reusing only the shared hash function
  (`categoricalIndex`), not a drifting copy of the categorical hues. A
  theme swap not reaching it isn't a bug; it was never meant to track the
  hue system. No guard needed — this was a mix-up between two different
  hand-copy surfaces (this one, and `shared-token-copy.spec.ts`'s actual
  target: the `blocknote-overrides.css`/`tailwind.css` ink/line/indigo
  copy, which that test does guard).

**Resolved, 2026-12-16**: `--amber-bg-strong`'s mode inconsistency (was in
this table) — not drift, see Section A's entry for the reasoning. No code
change needed beyond a comment explaining the asymmetry
(`tokens.css`).

## F. What this branch actually changed

- Exposed `--color-danger`/`--color-danger-hover` as Tailwind utilities in
  `theme.css` (an existing token, not a new color) and migrated admin's
  6-file, 11-occurrence `text-red-600 dark:text-red-400` reinvention onto
  `text-danger`. Commit `1b0fa375c`.
- **Follow-up, 2026-12-15**: re-swept `apps/admin` after the above and found
  only 2 files left with any literal color: `ui.tsx`'s one `text-gray-500`
  (confirmed to be AGENTS.md's own documented, intentional, app-wide
  empty-state convention — already matching 25+ other files on purpose per
  the Tracker — not admin-specific drift, left alone) and
  `_shell.ops.gitlab`'s 2-occurrence amber warning (corrected above from
  REAL_GAP to an existing-token adoption, `text-amber-ink`, commit
  `96c6b83e1`). **This retires `chore/ui-color-admin-neutral` from Section
  G's sequencing below** — there was no admin-specific neutral-gray cleanup
  left to do once the danger-token fix landed; what looked like "admin's
  smallest surface" was actually two already-resolved findings.

- **`chore/ui-color-neutral-sweep`, batch 1 (webapp), 2026-12-15**: a
  mapping table (Tailwind's real OKLCH lightness values against
  `tokens.css`'s own ink/line ladder), shared for sign-off before applying.
  9 dominant literal gray/stone text and border pairings migrated onto
  `ink-0…3`/`border-line`/`ring-line` — a single token class, not a
  literal+`dark:` pair, since the CSS variable already switches per mode.
  74 files, pure class swaps. One real test regression (`UngradedChoice`'s
  test asserted the literal `dark:` class by name) fixed in the same pass.
  Three other pre-existing, unrelated test failures confirmed present on
  the clean base commit too (`pagesAudit.test.ts`, `quizVisibility.test.ts`,
  the student-dashboard `loader.test.ts`'s date-boundary assertion) — not
  caused by this work.

  **Correction, caught live**: asked whether any of the 9 pairings should
  have gone onto `--bg-page-over` instead of `ink`/`line` — the 7 text
  pairings don't apply (`bg-page-over` is a background token, a different
  CSS property entirely) and `border-gray-200` was clean (none paired with
  a stone fill), but `ring-stone-200 dark:ring-neutral-700/800` (7 files)
  needed a real check: is the ring the border of the *same* nested warm
  box its fill belongs to? 6 of 7 were fine (ring sat on `bg-panel`/
  `bg-white`, or no background nearby). One wasn't:
  `ResolveQuizRegradeModal.tsx`'s ring was the border of its own
  `bg-stone-50` box — already on the 36-file "needs individual review"
  list, left with its fill unmigrated. Converting only the ring split a
  previously-consistent warm pair into an inconsistent one. Reverted
  (commit `4f3f5cb6d`) — stays on that list, whole, pending the broader
  review.
- **New token, `--bg-page-over`, 2026-12-15**: `SegmentedControl`'s track
  (`bg-stone-100 dark:bg-neutral-800/900`) turned out, live, to be a real,
  liked effect — a recessed surface echoing `--bg-page`'s own established
  warmth (light mode) — not incidental stone/gray drift like the rest of
  Section C. Rather than erase it into the cool `ink`/`line` scale or leave
  it an unlinked literal, gave it a token explicitly tied to the `--bg-page`
  family: light value pixel-identical to today's `stone-100` look; dark
  value (`#1c2030`) eyeballed live against two other already-vetted
  candidates (`--sidebar` dark, `--panel-hover` dark) before picking
  `--panel-tint`'s dark value — not invented math. Exposed as `bg-page-over`
  in `theme.css`. `SegmentedControl.tsx` migrated (both variants now share
  one track color, previously inconsistent between them); its one other
  stray literal (`hover:text-gray-900 dark:hover:text-gray-100`, never
  updated when the sibling `tabs` variant's hover already moved to
  `hover:text-ink-1`) fixed in the same commit.

- **The "~35 other files" question, answered, 2026-12-15**: went through
  every file sharing `SegmentedControl`'s pattern individually rather than
  assuming they all share its idiom. They didn't — six distinct roles:
  - **Modal header/footer bars** (6 files, byte-identical markup) and
    **nested content/info boxes** (4 files) really are the same
    "echoes page warmth" idiom → `bg-page-over`. 17 occurrences, 10 files.
  - **Progress-bar tracks** (`ContributionsCell`, admin's `ask-moji`
    route) are a different thing — migrated onto the already-existing
    `--bar-track` token instead (now exposed as `bg-bar-track`; also
    unified `OperationPanel`'s own `bg-[var(--bar-track)]` onto the same
    utility, so all three real progress bars share one mechanism).
  - **Inline code/badge backgrounds** (`StepReview`, `StepBasicInfo`,
    one spot in `SubmissionFeedback`) → `bg-page-over` too, reusing what's
    established rather than inventing a third neutral token.
  - **Icon-button hovers** (`SubmissionFeedback` ×3) → `hover:bg-nav-hover`,
    matching `NavIconButton`'s existing convention. A row-link hover and
    its sibling `divide-stone-100` (admin's `ask-moji` route) turned out
    to already have a real home neither had adopted: the existing
    `.row-hover` CSS class (itself documented as "stone-50/80"/
    "neutral-800/40" — the exact values being hand-duplicated) and
    `border-line`.
  - **`TeamThumbnailView`'s initials-fallback circle**: flagged rather
    than silently decided — adopting the shared `Avatar` component would
    visibly change every team's circle from neutral to hash-colored
    (`Avatar`'s "no image" state picks from 8 rotating colors). Kept as a
    plain neutral circle per instruction; recolored onto
    `--chip-neutral-bg/-border/-ink` (DESIGN.md's own "not active/
    default" meaning) rather than `bg-page-over`, which doesn't fit an
    avatar badge's role — exposed as Tailwind utilities for the first
    time, since nothing used them outside the raw `.chip-neutral` CSS
    class before.
  - **A likely-missed component adoption, found along the way**:
    `RepositoryAssignmentsTable.tsx`'s own filter tabs hand-rolled the
    *exact* markup shape of `SegmentedControl`'s `tabs` variant — same
    `role="tablist"`/`"tab"`, same count-badge layout, same literal track
    color. Migrated onto the shared component instead of color-matching
    the duplicate; extended `SegmentedControlItem` with an optional
    `dataTestId` (same precedent as `FolderTabBar`'s per-tab `dataTour`)
    since the Playwright specs (`tests/assistant/grading*.spec.ts`)
    depend on it. **Not verified against those E2E specs themselves** —
    this worktree's dev server was started directly rather than through
    `npm run dev`, so its OAuth redirect lands on the wrong port; verified
    instead by comparing the rendered output against the original markup
    line-by-line (`vitest`/`tsc` both clean).
  - **One real mistake caught and reverted mid-pass**: batch 1's
    `ring-stone-200 dark:ring-neutral-700/800 → ring-line` swap (7 files)
    hadn't checked whether each ring was paired with a stone fill in the
    same element. 6 of 7 were fine; `ResolveQuizRegradeModal.tsx` wasn't —
    its ring was the border of its own `bg-stone-50` box, left unmigrated.
    Reverted that one file's ring back to literal stone, restoring
    consistency; it stays whole on this review, not half-done.
  - **Left alone, flagged for later**: `AssignmentFormModal`'s nested
    `<code>` chip (`bg-stone-200/70`), deliberately a shade darker than
    the box it now sits inside (`bg-page-over`) — needs its own contrast
    decision, not a blind extension of this fix. `Avatar.tsx`'s own
    default `ringClassName` (`'ring-1 ring-gray-200 dark:ring-gray-700'`)
    is itself a literal, affecting every image-avatar app-wide — flagged,
    not fixed: `gray-700`'s dark-mode lightness doesn't track `--line`'s
    dark value cleanly, so this needs a live visual check before any
    swap, the same lesson as `--bg-page`/`--paper`.

  Webapp's literal gray/stone footprint: ~897 occurrences at the start of
  this branch → 553 now.

- **"Bare literal, no `dark:` pair" sweep, 2026-12-15**: the other half of
  batch 1's original flag — files using a literal gray/stone class with
  *zero* `dark:` variant anywhere in the file, meaning dark mode silently
  fell back to the light-mode literal rather than just being an unmigrated
  pair. Grepped fresh (39 files matched); excluded 14 already covered by
  AGENTS.md's own documented `text-center py-12 text-gray-500` empty-state
  convention (resolved above, a deliberate literal, not drift) and
  `ChatEditor.tsx` (quiz-chat subsystem, already out of scope — item 5 in
  Section G). **One more exclusion found along the way**: `GradeLabel.tsx`
  turned out to have zero real call sites anywhere in the app (only
  barrel-exported, nothing imports it) — dead code, not worth recoloring;
  flagged, not deleted (deletion is a separate decision from this sweep).
  Remaining 24 files migrated with the exact same mapping as batch 1
  (`text-gray-400/500` → `text-ink-3`, `text-gray-600` → `text-ink-2`,
  `text-gray-700/800` → `text-ink-1`, `border-gray-300`/
  `hover:border-gray-400` → `border-line`/`hover:border-line-strong`,
  one `bg-gray-50 hover:bg-gray-100` → `bg-panel hover:bg-panel-hover`, one
  `hover:text-red-600` → `hover:text-danger`). `BatchImportTab.tsx` and
  `ImportTab.tsx`'s dropzone blue/green/red active/success/error states left
  untouched — a different, semantic category, not plain gray drift.
  `quizImportVisibility.test.tsx`'s literal HTML-string assertion updated to
  match. Commit `f2f840773`.

  Verification: `oxlint --disable-nested-config` clean (only pre-existing
  warnings — non-null assertions, exhaustive-deps, a duplicate import — none
  at a touched line); `oxfmt --check` clean after one auto-fix pass; `tsc
  --noEmit -p apps/webapp/tsconfig.json` clean; full `vitest run` showed the
  same 3 known pre-existing failures (`pagesAudit.test.ts`,
  `quizVisibility.test.ts`, the student-dashboard loader's date-boundary
  assertion) plus one new-looking failure in `QuizChat.begin.test.tsx` that
  turned out to be a timing-sensitive flake under full-suite parallelism,
  not a regression — confirmed by running that file alone, which passed
  both before and after this change.

  Webapp's literal gray/stone footprint: 553 → 495 now.

- **"Inverted pairings" category, resolved, 2026-12-15**: 5 files flagged by
  the original audit as `text-gray-300 dark:text-gray-600`-shaped (a lighter
  shade in light mode, a darker one in dark — the opposite of the dominant
  pattern, worth individual review rather than blind migration). All 5
  turned out to share one deliberate pattern, not drift: a "ghost" treatment
  for decorative/barely-visible icons — `EmojiGrader.tsx`'s `IconGhost`
  trigger, `ModuleCard.tsx`'s drag handle, two tables' "no grader assigned"
  placeholder icon, and a decorative dot separator in
  `ClassroomsLandingScreen.tsx`. Confirmed via direct OKLCH lightness math
  (not guessed): `gray-300` is ~87% lightness, far paler than even `ink-4`
  (~55–60% in both modes) — migrating onto the ink scale would have made
  every one of these elements much more visible, a real regression, not a
  cleanup. `tokens.css`'s own comment confirms this is deliberate: `ink-3`/
  `ink-4` were already darkened/lightened once, specifically because their
  original, paler values fell below readable-text contrast — this "ghost"
  tier sits intentionally below that floor, valid only for decoration, never
  real text.

  **New token, `--ink-ghost`/`--ink-ghost-hover`**: asked live rather than
  silently left as a literal exception or silently migrated — the call was
  to give it a real token. Light/dark values are Tailwind's own `gray-300`/
  `-400`/`-500`/`-600` OKLCH values converted to hex directly (no new color
  invented), matching 4 of the 5 call sites exactly; the 5th
  (`ModuleCard.tsx`'s `dark:text-neutral-600`) was a one-off naming slip —
  same lightness as `gray-600`, now reads the identical token instead of a
  near-but-not-quite-matching literal. Exposed as `text-ink-ghost`/
  `hover:text-ink-ghost-hover` in `theme.css`. Commit `5557b097e`.

- **Correction, caught live during PR prep, 2026-12-15**: the "Modal
  header/footer bars" line item above (6 files) carried the pre-existing
  stone coloring forward onto `bg-page-over` without questioning whether a
  header/footer should have its own background color at all. A live check
  against every other modal in the app (antd's own `Modal`/`Drawer`,
  `NewPostDialog`'s hand-rolled one) found none of them do — one flat
  background throughout, a `border-b`/`border-t` the only separator.
  Flattened all 6 (`EditEventModal`, `AddEventModal`,
  `admin.$class.tokens.new`, `admin.$class.students.add`,
  `admin.$class.pages.new`, `admin.$class.repos_.form/FormModule`): removed
  `bg-page-over` from the 6 header and 6 footer bars, keeping it only on
  the 2 nested "preview" info boxes inside `EditEventModal`/`AddEventModal`
  (a different idiom — an inset box within the body, not chrome). Verified
  live in both modes against the running dev server. Commit `988da6be1`.

Everything else in Sections C and D is **logged, not executed** — the
volume (334 files, thousands of occurrences; 6 separate hash-palette
systems; a 497-line antd duplication surface) is well past what "bundle
obvious quick fixes into an audit branch" should attempt. Forcing a
wholesale migration here risks exactly the kind of half-finished,
undiscriminated change the component-unification plan's own methodology
warns against ("classify before touching code").

## G. Suggested follow-on sequencing

Mirroring the proven chip → button → component lineage, this audit's
backlog is sized for several independent future branches, not one:

1. ~~`chore/ui-color-admin-neutral`~~ — **retired, 2026-12-15** (see Section
   F): nothing admin-specific was left once the danger-token fix landed.
2. `chore/ui-color-neutral-sweep` — the dominant `gray-*`/`neutral-*`/
   `stone-*` → `ink-*`/`line-*` migration. **Scope corrected, 2026-12-15,
   caught before any file was touched**: this was wrongly framed as
   spanning webapp/slides/pages. It only ever applies cleanly to
   **webapp** (and the already-done admin): `apps/slides`' own
   `tailwind.css` states, in its own words, that it deliberately imports
   neither `theme.css` nor `fonts.css` ("Slides is built on stock Tailwind
   utilities... adding those would restyle the whole app") — confirmed,
   zero `ink-*`/`line-*`/`panel`/`paper` utility usage anywhere in that
   app. Its gray/stone usage (670 occurrences) is the app's own documented
   house style, not token-bypassing drift — **left out of this sweep
   entirely**, on purpose. `apps/pages` turned out to have its own,
   separate, Notion-styled neutral/surface palette (`--color-bg-default`,
   `--color-text-default: #37352f`, warm by its own design) — not the
   `ink`/`line` system at all, and not just the already-known pill/hue
   copy. **Batch 1 is webapp only.** See the new pages item below for what
   happens there instead.

   Decide first whether AGENTS.md's own `text-center py-12 text-gray-500`
   empty-state convention (25+ intentional call sites) becomes a real
   token here, or stays a documented literal exception — it's the one
   deliberate, house-style literal this audit found, not drift, so it
   needs its own call rather than being swept in by default.
   **Resolved, 2026-12-15**: stone (185 occurrences, 71 files) is NOT a
   deliberate warm/cool split against gray (3,583 occurrences, 287 files)
   — confirmed incidental drift: 36 of 51 webapp files using `stone` also
   use `gray`, often on different utility types of the *same* component
   (`SegmentedControl.tsx`: `bg-stone-100` for the track, `text-gray-500`
   for the label) with no semantic logic separating them. Separately,
   `tokens.css`'s own `--line`/`--ink-0…4` scale (what literal gray/stone
   text and border utilities actually migrate onto) is cool/blue-toned in
   both modes. Asked live: **converge every literal gray/stone/neutral/
   slate family onto `ink-*`/`line-*` as they currently stand.** A
   warm/stone brand shift is separate, bigger, deliberate future work.

   **Correction, 2026-12-15, caught live**: my first pass at this claimed
   *no* part of the existing system is warm — wrong, and the exact
   conflation DESIGN.md itself warns against ("`--paper` is not the page
   background despite the name"). The real `<body>` background,
   `--bg-page`, is genuinely **warm** in light mode (`#fafaf9`, hue 60°) —
   a subtle warm cream, not neutral. It flips to **cool** in dark mode
   (`#0a0d17`, hue 226°, 39% saturation — not subtle). `--paper`/`--line`/
   `--ink-0` are cool in both modes, confirmed. **Logged as a notable
   exception, not fixed**: `--bg-page` is internally inconsistent across
   its own light/dark pair (warm → cool), independent of the gray/stone
   migration decision above, which still stands on its own terms since
   literal gray utilities map onto `ink`/`line`, not `--bg-page` directly.
3. `chore/ui-color-pages-tokens` — **done, as `chore/ui-color-pages`, PR
   #1230, open, 2026-12-16** (bundled with item 7 below, both apps/pages
   work). Scope grew live, bigger than this audit originally proposed: Kate opted to
   finally bring `apps/pages`' own Notion-styled palette in line with
   classmoji's shared `ink`/`line`/`paper` values — same numbers, copied
   into pages' own `tailwind.css`/`blocknote-overrides.css`, the same
   "copy the values, never the import" pattern chip-unification already
   used for the hue/pill tokens (AGENTS.md's Service Isolation rule stays
   intact: no import of `packages/ui-components`). The page content
   body's own inline links (what a teacher/student writes into a page,
   rendered by `PageReader`) now get the same look as webapp's `TextLink`
   (accent-green at rest, underline on hover). Also found along the way:
   a dark-mode page-surface literal (`#191919`, hand-typed 19 times across
   10 files). Commit `54d8d33fb` converged it onto the shared `--panel`
   (`#171a25`) — **caught live, a session later, as a real, unintended
   visible color change, not a side effect of removing the duplication;
   corrected** in `f15f5427a` onto its own token, `--page-surface`,
   keeping `#191919` exactly. Pointing it at the shared `--panel` value
   stays a later, separate decision; `--panel` itself, now unused in this
   app, was removed. The same commit also tokenized the list/bullet/
   checkbox marker colors (`--marker-dot`, joining the existing
   `--list-marker-bg`/`-fg`/`--check-box-edge`) without remapping them
   onto `--ink`/`--line` — that was tried once before (`f6666ad56`) and
   reverted (`8a4a555d0`), not reopened here.

   New test, `shared-token-copy.spec.ts` (`e79acd345`): the same
   tokens.css-drift guard `chore/ui-color-antd-sync` added for antd's
   hand-copied seed colors, for `blocknote-overrides.css`'s ten-name copy
   — checks both directions (a `tokens.css` change this copy mirrors, or
   the copy itself drifting without one), each failure naming the fix.

   **Review fan-out finding (Simplicity lens), fixed, `bd151da93`**: the
   pre-existing `--color-bg-default` (outside `tailwind.css`'s `@theme`
   block, so it generated no Tailwind utility) and the new
   `--color-page-surface` were two names for one thing. Checking
   `--color-bg-default`'s own 5 call sites (`page-reader.css`,
   `page-sections.css`: a nav-grid item's hover, a checklist box's fill,
   a locked section's stage, the hold-to-unlock button, a badge)
   confirmed they all want the same "blend into the page" surface the
   chrome does — not a distinct role, despite an initial claim otherwise
   that didn't hold up once the call sites were actually read. Repointed
   all 5 at `--color-page-surface`, removed `--color-bg-default`.

   PR #1230, open, 2026-12-16; stacked on `chore/ui-color-antd-sync`
   (PR #1229).
4. `chore/ui-color-categorical-palette` — **done, PR #1227, open.** The 6
   hash-to-color implementations (Section D) onto one shared,
   token-driven utility: `packages/utils/src/categoricalColor.ts` (one
   hue list and hash/index/hue picker), new `--cat-*` tokens in
   `ui-components` (deliberately no dark-mode override — solid fills,
   not surfaces), consumed by `Avatar`/`ContributionsCell`/
   `TAGradingLeaderboard`; `packages/collab`'s live-cursor palette now
   sources the same hues too (10 colors → 6). `apps/pages`/`apps/slides`
   (Service Isolation) dedupe only the hash function via
   `@classmoji/utils`, keeping their own literal values. **Known issue,
   not yet resolved**: `packages/collab/package.json`'s new
   `@classmoji/utils` dependency isn't reflected in `package-lock.json`
   — this environment has no access to the private `ai-agent`
   submodule, so the lockfile can't be regenerated here without
   stripping its entries (see AGENTS.md's "Dependencies and lockfile").
   Needs a maintainer to regenerate it before merge, or `pr-lockfile-
   check`/`npm ci` fails. This PR's own checklist left "Documentation
   updated" and "Ready for review" unticked/n/a, by its own stated
   precedent of not touching this plan doc from a stacked branch —
   this entry backfills that gap live, 2026-12-16, since the plan doc
   is meant to track real state regardless of which branch wrote it.
5. `chore/ui-color-quiz-chat` — **done, PR #1228, open.** The quiz-chat
   subsystem (`QuizChat`, `QuizMessageList`, `QuizResults`,
   `QuizEvaluation`, `StepList`, `ChatEditor`) off hand-copied inline
   hex and manual `isDarkMode ? … : …` branching onto tokens: a new
   shared `QuizBanner` (built on the existing `.cm-banner` primitive,
   replacing 3 near-duplicate antd `Alert` call sites painted from
   antd's own un-themed palette), message bubbles onto `bg-chip-
   neutral-bg`/`bg-panel`, a new `--chip-neutral-bg-strong` token,
   icon colors mapped onto real hues where there's one stable meaning
   (the rest of the tool-icon rainbow stays literal, no natural
   category). **Found along the way**: antd's `.anticon` and this
   app's own `.cm-banner` each carry an unlayered CSS rule that beats a
   plain Tailwind utility regardless of specificity — the same root
   cause `TextLink`'s hover-underline bug had; fixed with `!important`
   on every affected className. Also left "Documentation updated" n/a
   by the same stated precedent as #1227 — backfilled here, 2026-12-16.
6. `chore/ui-color-antd-sync` — **done, PR #1229, open, 2026-12-15**.
   Decided live: point every genuine duplicate at its real token
   (`--btn-bg`/`-border`/`-text` covers the bulk), name antd's own two
   independent gray scales (light and dark) instead of retheming them, and
   map `colorWarning`/`colorError`/`colorInfo` onto the hue system's
   documented roles — not a build-time generator from `tokens.css`
   (considered, rejected for this scope: real tooling exists for parts of
   it, but it's a lot of new machinery for 5 values that rarely change).
   **Real finding along the way**: antd always runs `colorLink` and its
   five status/seed colors through internal color-ramp derivation, which
   fails silently on a `var(--token)` string (renders near-black, no
   error) — confirmed both live and in antd's own RFC. Those fields stay
   literal hex, guarded by a new test against `tokens.css` drift instead.
   antd's own `cssVar` ConfigProvider mode (emit antd's variables, override
   their values per theme in CSS) and a Style-Dictionary-style rework (one
   token source generating both `tokens.css` and a resolved-JS output) were
   both discussed as the architecturally "correct" longer-term directions
   — neither pursued here; noted in the PR for a future look, not this
   backlog's problem to solve.
7. `chore/ui-color-pages-remaining-links` — **done, as `chore/ui-color-pages`,
   PR #1230, open, 2026-12-16** (bundled with item 3 above). `apps/pages`'
   *other* two literal-blue-link families — the comments subsystem (`LinkedText.tsx`'s
   auto-linked URLs, `CommentsPanel.tsx`'s "Show all") and the Forms
   feature (admin list and teams list row/icon links, `fill.tsx`'s 4 text
   links) — hand-typed `blue-600`/`blue-400` instead of `text-primary`,
   already used elsewhere in this app (`PagesSidebar`'s hover state).
   Converted all of them; also fixed `fill.tsx`'s verification-email
   banner onto the already-defined (previously unused) `--alert-info-*`
   tokens, found adjacent while in that file. Left alone, not actually
   links: the comment composer's active-state ring, the "my reaction"
   toggle state, a focus ring in `forms/admin/list.tsx`. Commit
   `559b74e6c`.

   **Found while in this code, tokenized in a follow-up commit without
   reopening the color decision**: `blocknote-overrides.css`'s bullet dot,
   numbered-circle fill/digit, and checkbox edge were their own closed
   literal palette — looked like drift at first glance, but mapping them
   onto `--ink`/`--line` was already tried once (`f6666ad56`) and
   explicitly reverted (`8a4a555d0`, "go back to the colours of the
   approved restyle... the app's ink tokens stay on the steps"). Rather
   than leave the bullet dot a bare literal with no token at all, named
   it `--marker-dot`, alongside the existing `--list-marker-bg`/`-fg`/
   `--check-box-edge` — same values, not remapped. The checked-tick's SVG
   data URI can't read a CSS variable, so its literal stays, now commented
   to say it must track `--list-marker-fg` by hand.

Only once that backlog converges does a real "second palette" branch make
sense: design the swap mechanism (very likely reusing admin's override-block
shape as the template, per the Decisions table), build a second theme,
wire a picker into the Tweaks panel.

## H. Wrap-up (`chore/ui-color-theme-prep-wrapup`, step 6, stacked on #1230)

- Ran a fresh 4-lens review sweep (full-context, fresh-eyes-only,
  simplicity, consolidation — AGENTS.md's review fan-out) against the whole
  stack's combined current state, not just this branch's own diff, then
  fixed everything actionable that came out of it: 3 dead tokens, a dead
  696-line file, 5 dead-code/no-longer-live `isDarkMode` branches, the Forms
  feature's ~57 stray blue/sky occurrences (29 files), 5 duplicated
  warning-banner color combos, 3 duplicated wordmark-ink literals, 3
  unreconciled quiz "elevated surface" backgrounds, 3 `apps/pages` one-off
  surface/border colors, 4 of 5 slides `prefers-color-scheme` blocks that
  had drifted from the app's actual `.dark`-class mechanism, and
  `root.tsx`'s duplicated Tweaks bootstrap script. Full breakdown in the
  PR body (`chore/ui-color-theme-prep-wrapup`).
- Left alone, confirmed on purpose, not oversights: the `--lx-*` lexicon
  tokens' duplication with the shared hue scale; one low-severity
  drift-guard-test duplication; Forms' broader button-style parity gap
  (corner radius, black-vs-accent primary buttons — sized, deferred to a
  later session); the page-comments subsystem's own separate literal-blue
  surface (found along the way, not yet touched).
- **This closes out Section G's backlog.** Every item in 1–7 is now `done`
  or explicitly deferred with a reason; nothing is still open as
  unaddressed drift. The stack as a whole (#1226–#1230 plus this wrap-up)
  is prep only — it converges literal/duplicated colors onto the existing
  token layer; it does not build a theme-swap mechanism. The
  Decisions-needed table (Section E) blocks that next phase, apart from
  three rows resolved below; so does PR #1227's `package-lock.json` gap
  (needs a maintainer to regenerate it before the stack can merge).
- **Follow-up correctness sweep, 2026-12-16**: re-checked this doc's own
  claims against the current code rather than assuming they're still
  accurate, since multiple branches' worth of later work had resolved
  three of Section E's five rows without this table catching up:
  `--amber-bg-strong`'s mode inconsistency (not drift, see Section A),
  the antd generator-vs-hand-sync decision (already made, PR #1229), and
  antd's `colorWarning`/`colorError`/`colorInfo` (already brought into the
  token system, same PR). A fourth row's premise was simply wrong —
  `apps/pages` has no "duplicate hue copy" at all; the actual case
  (`apps/slides`' `PLACEHOLDER_ACCENTS`) is a deliberately separate
  palette, not a drifting copy of anything. All four corrected in Section
  E; only two rows are now genuinely open.
- **Also found by the claim-against-code review lens**: this branch's own
  PR description overclaimed in two places, now fixed in the PR body (not
  this doc, since the PR body isn't duplicated here). The "3 unreconciled
  quiz 'elevated surface' backgrounds" item had actually missed 2 sibling
  instances of the identical pattern
  (`admin.$class.quizzes.form/route.tsx`,
  `admin.$class.quizzes_.$quizId.attempt.$attemptId/route.tsx`) —
  converted those too, so the real, now-complete count is 5. The "5
  hand-typed copies" of the amber warning-banner combo was a miscount: 4
  full bg/border/text copies plus 1 separate bare-text occurrence, all
  already converted — the work was complete, only the description's
  count was off.
- **Found after PR #1231 opened, 2026-12-16, not yet fixed**: the "334
  files" literal-color scope note (Section G's framing) was never actually
  closed, only its *sequenced branches* were — PR #1226's own body always
  scoped the webapp gray/stone work to two narrow slices (the 9 dominant
  pairings, and files with zero `dark:` pair at all), explicitly leaving
  "the remaining ~100 files... not each individually screenshot-checked."
  Re-measured, 2026-12-16: 109 webapp files / 442 occurrences of literal
  `gray`/`stone`/`neutral`/`slate` utility classes remain, plus 33 still-
  literal `isDarkMode` branches in the quiz-chat subsystem. Real,
  acknowledged-by-its-own-PR remaining work, not a false alarm. Full
  counts, the already-decided exceptions not to re-litigate, and how to
  pick it up: `docs/plans/2026-12-16-color-theme-residual-handoff.md`.
- **Both residuals closed, 2026-12-16**, on `chore/ui-color-theme-prep-wrapup`
  (PR #1231) itself — the handoff doc above was picked up the same session
  it was written, not spun off into its own branch as it suggested.
  - **Webapp gray/stone/neutral/slate**: 109 files / 442 occurrences → one
    file, two occurrences — `root.tsx`'s own documented dev-only
    stack-trace box, the one confirmed genuine exception. Every other file
    was classified the same way as the earlier batches (clean mapping onto
    an existing token, or ask before touching anything that looked
    deliberate) and migrated across several commits (large batches of 6,
    19 and 35 files, plus individual fixes for files that needed their own
    read: `TweaksSection.tsx`'s selection ring/border, `root.tsx`'s
    body/error-page backgrounds, the row-action-link idiom across 7 files,
    admin's staff drawer, the Gitlab setup page, `ContributorBreakdown.tsx`,
    `FeedbackAvatar.tsx`, `IconButtonSquare.tsx`, AI settings' Pro-upsell
    boxes, `PageViewPanel.tsx`, `StepBasicInfo.tsx`/`StepReview.tsx`, the
    student assignment page, `QuizAttemptGradePanel.tsx`, Ask Moji's
    feedback review, the registration page). Two findings worth recording
    on their own:
    - `ResolveQuizRegradeModal.tsx`'s ring, reverted earlier this stack
      (see the `ring-stone-200` correction above) specifically because
      migrating only the ring split it from its own still-unmigrated
      `bg-stone-50` fill — fixed in full this time, onto `bg-page-over`
      with no separate ring at all (the same "nested recessed box" idiom
      `ask-moji.$feedbackId`'s quoted-content box already uses), closing
      the half-fix the revert had deliberately left open.
    - The AGENTS.md `text-center py-12 text-gray-500` empty-state
      convention, named throughout this stack as a *deliberate, documented*
      exception, turned out on a fresh read of AGENTS.md's actual text to
      never have been one — it only ever mandated the empty state's
      *layout* (centred, `py-12`, a `font-medium` line over a `text-sm`
      line), never its color. A direct computed-color comparison (light:
      `text-gray-500`'s `rgb(106,114,130)` vs. `text-ink-3`'s
      `rgb(109,112,123)`; dark: `rgb(156,163,175)` vs. `rgb(147,152,166)`)
      confirmed migrating it is visually silent, not a risk — so the 25
      files sharing it (the original 14 plus this residual's own fresh
      count) are now `text-ink-3` too, and AGENTS.md's own Standard Page
      Layout bullet states the token directly rather than leaving color
      unsaid. The "documented exception" framing is corrected in this
      doc's own earlier entries and in AGENTS.md itself — a genuine
      exception needs the color itself mandated, not just the shape
      around it.
    - `GradeLabel.tsx` and `TableOfContents.tsx` (already-confirmed dead
      code, previously flagged rather than fixed — see the bare-literal
      sweep above) and a third, newly-found dead file,
      `$class.pages.$pageId/Logo.tsx` (a wordmark SVG with zero live call
      sites, `fill-gray-900 dark:fill-white` where every other wordmark
      already reads `--cm-logo-ink`), all fixed outright rather than left
      flagged — cheap, and keeps them off every future grep.
    - AGENTS.md itself gained a real mapping table (mechanical ink-scale
      steps; card chrome; the nested/recessed-box idiom; page backdrop;
      modal/drawer scrims; progress-bar tracks; translucent sticky
      headers; the row-action-link idiom; neutral "not a real identity"
      fills; decorative "fake text" skeleton elements) under "Light and
      dark mode," so a future pass doesn't need to re-derive any of it
      from this stack's commit history.
  - **Quiz-chat `isDarkMode`**: 33 → 18 occurrences, every one of the 18
    confirmed legitimate, not unconverted drift — `QuizSandbox.tsx`'s
    Sandpack editor `theme` prop (3) and the highlight.js stylesheet-swap
    effect read from `useDarkMode()` in `QuizChat.tsx`/
    `LegacyQuizTranscript.tsx` (the rest): neither is a CSS color a token
    can replace, the same distinction this stack already drew for
    `QuestionCard.tsx`. The two real duplicates among the 33 are fixed, the
    same way `QuestionCard.tsx` was: `QuizMessageList.tsx`'s inline-code
    text color (`isDarkMode ? INLINE_CODE_TEXT_COLOR.dark : .light`) onto a
    new token, `--code-quote-inline-ink` (same hexes, `#eb5757`/`#f87171`,
    placed beside the existing `--code-quote-*` family); and a user-bubble
    background ternary (`isDarkMode ? '--chip-neutral-bg-strong' :
    '--chip-neutral-bg'`) that turned out to be fully redundant —
    `--chip-neutral-bg-strong` already resolves to plain `--chip-neutral-bg`
    in light mode and the stronger fill in dark, so the ternary was
    manually re-implementing what the token already does on its own.
    `QuizChat.tsx`'s own `PartContext` also carried an `isDarkMode` field
    no renderer anywhere read — dead weight, removed. `QuizChat.tsx`'s
    matching `INLINE_CODE_TEXT_CLASS` usage converted the same way, onto
    `text-[var(--code-quote-inline-ink)]`; both now-unused exports
    (`INLINE_CODE_TEXT_COLOR`/`_CLASS`) dropped from `quizChatColors.tsx`.
    **Caught along the way**: `QuizChat.parts.test.tsx` had 3 assertions
    still pinned to `QuestionCard.tsx`'s literal pre-tokenization hexes
    from an earlier commit this same branch (`91d8f1276`) — confirmed
    pre-existing by stashing this batch's changes and re-running against
    the prior commit, then fixed to assert the CSS-var reference instead
    of a hardcoded hex per theme (the markup is now identical in both
    modes, so the per-theme branching in the test itself was stale too).
  - **Why `QuizSandbox.tsx`'s and `QuizChat`/`LegacyQuizTranscript`'s
    survivors are correctly out of scope, not just undertouched**: traced
    every real call site of both libraries app-wide, not just the quiz's
    own usage. Both are genuinely code-only, nowhere else: Sandpack
    (`packages/ui-components/src/Sandpack/`, wrapping
    `@codesandbox/sandpack-react`) backs exactly two real surfaces, the
    quiz's live coding questions (`QuizSandbox.tsx`) and `apps/slides`'
    embedded code blocks (3 routes) — a real editor, bundler and preview
    for code the student or slide author actually runs, not a color
    choice from classmoji's own palette; its 8-theme `THEME_MAP`
    (`light`/`dark` plus 6 `@codesandbox/sandpack-themes` vendor presets)
    is a third-party editor's own theming, keyed to the *deck's*
    presentation theme in slides, unrelated to `isDarkMode` there.
    highlight.js (a real dependency of `apps/webapp` and `apps/slides`)
    backs exactly one job everywhere it appears — syntax-coloring
    *already-written, read-only* code inside rendered markdown (quiz
    chat, Ask Moji) or a slide's code block — never anything else in the
    UI; the dynamic `github`/`github-dark` stylesheet swap it needs is a
    third-party theme file, not a token. Neither library is under-swept
    drift: a color-token sweep has nothing to fix in either, since the
    colors in question were never classmoji's to choose.
  - This closes the "334 files" item for real, not just its sequenced
    follow-on branches — which is what "done" had quietly come to mean in
    Section G before this pass. The UI Cleanup Tracker artifact's "Color
    theme readiness" section and this doc are both updated to say so.

## Verification performed this branch

- `npx oxlint --disable-nested-config` on all 7 changed files: clean (one
  pre-existing, unrelated warning in `_shell.classrooms_.$slug/route.tsx`
  at a line untouched by this change).
- `npx oxfmt --check`: one formatting fix applied and re-verified clean.
- `npx tsc --noEmit -p apps/admin/tsconfig.json`: clean.
- Grepped for test coverage of the literal class being removed
  (`text-red-600` in any `apps/admin` test file): none found.
- Visual QA (light/dark, devport) **not yet done** for the danger-color
  swap — `--danger` (`#ff4d4f`) is close to but not identical to the
  replaced `red-600`/`red-400` pair; offering to seed/trigger each of the 6
  error states live before this is considered fully verified.
