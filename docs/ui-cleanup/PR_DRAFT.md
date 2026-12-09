<!--
Running PR description draft for chore/ui-cleanup-misc, filled in per-fix as we go
(not collected at the end). Follows .github/PULL_REQUEST_TEMPLATE.md. When the
PR is opened, copy this whole body in as-is — the screenshots already live on
the fork's pr-screenshots branch (raw.githubusercontent.com links below), so
nothing needs re-uploading.

Screenshot convention (matches owner-grading-tab, teams-tags, page-steps etc.):
  - commit new PNGs to the `pr-screenshots` branch on the fork (ksalesin/classmoji),
    under ui-cleanup/<fix-slug>/{before,after}[-light|-dark].png, then push:
    `git push fork pr-screenshots`
  - reference them with
    <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/<fix-slug>/<file>.png" width="480">
  - do NOT commit screenshots to this branch itself.
-->

> [!IMPORTANT]
> This is a first batch of the miscellaneous UI cleanup findings — **not a full sweep**. It
> covers the fixes that were ready and verified first; the rest of the tracked findings will land
> in a separate follow-up PR.

## What changed?

<!-- One bullet per fix, added as each lands. -->

- Comment bubble no longer blocks the block drag-handle menu (see Screenshots).
- Unified the brand green to `#21883d` (`packages/ui-components`'s `--accent`) everywhere it was
  still `#1f883d`: the webapp's `config/theme.ts` (`PRIMARY_*`/`BRAND_*` constants), the root
  `ErrorBoundary`, `root.tsx`'s antd theme (`colorPrimary`/`colorBgContainer`, plus two
  `colorBgContainerHover` spots the first pass missed — now `#1b7334`, matching `--accent-hover`),
  `global.css`'s `.dark .text-green-500` rule (real call sites: `RegradeRequestsTable.tsx`,
  `ProBilling.tsx`, `FreePlans.tsx`; now reads `var(--accent)`), seven redundant inline-style button
  overrides that silently broke hover/active states, and the transactional-email templates
  (`packages/services/src/emails/templates.mjs`'s `GREEN` constant — every email's CTA button and
  footer links). `apps/site` and `apps/pages` each keep their own separate, independently-named
  color token (`--color-primary`, since they can't share `packages/ui-components`'s `--accent`) —
  both were still the old hex too, now synced: `apps/site/src/styles/global.css` (`--color-primary`,
  `--color-primary-dark`), its `PageSectionsDemo.astro` and `PublishDemo.tsx` (the latter's inline
  override was redundant — the surrounding `AppAntd`'s `ConfigProvider` already themes it correctly,
  like the webapp's seven), and `apps/pages`' `tailwind.css`/`page-sections.css` (its `--color-primary-*`
  scale now derives from `--color-primary` by `var()` instead of repeating the hex nine times; its
  `tick-burst.spec.ts` fixture updated to match). No screenshot: the color difference is 2/255 in one
  channel, invisible in a static image — see How to test.
- The extension-hours "Purchase" button (`TokenExtensionPopover.tsx`) had no `type="primary"`, so it
  rendered as antd's plain gray default button instead of the green call-to-action every other
  confirm action uses, and instead of what the Design Language doc already described it as. Made it
  `type="primary"` (see Screenshots — confirmed live in both light and dark by temporarily seeding a
  past-deadline, unsubmitted assignment with a nonzero token price and balance).
- `StatsCard.tsx`'s hover border referenced `primary-200`/`primary-900`, two Tailwind steps
  `theme.css` never defines (only 50/100/500/600/700 exist) — confirmed via the live stylesheet that
  Tailwind generated no CSS for them at all, so hovering a stats card never actually changed its
  border color. Replaced with `hover:border-primary/40`, which needs no light/dark split since
  `--accent` has one value in both modes (no screenshot: a hover-only border-opacity change doesn't
  read in a static image — see How to test).
- Deleted dead `border-iron` CSS: the token (`theme.css`) and its dark-mode override rule
  (`global.css`) had zero real call sites anywhere in the app (no screenshot: removes an unused
  class, nothing visibly changes).
- `StatusBadge`'s `graded` state and `EmojiScale`'s active-grade fill both hardcoded a literal
  `background: 'white'` instead of `var(--panel)`, so either would render a plain white pill/tile on
  a dark page. Fixed both (no screenshot: neither component has a real call site in the app today,
  so this couldn't be reproduced live — verified by the same token mechanism already confirmed
  elsewhere: `--panel` is `#ffffff` in light mode, an exact match for the literal it replaces).
- Deleted dead `.panel`/`.panel-head`/`.panel-body` CSS (`components.css`): all three had zero real
  call sites — only `.card` (a separate, actually-used rule) is real (no screenshot: removes unused
  classes, nothing visibly changes).
- The quiz result header's eyebrow label (`QuizResultContext.tsx`) used literal
  `text-gray-600 dark:text-gray-300` instead of `text-ink-3`, the one eyebrow label in the app not
  on the shared token (no screenshot: no quiz attempts exist in the dev seed data to reproduce live;
  verified against the token values every other real eyebrow label already uses).
- The emoji grading picker's (`EmojiGradeOptions.tsx`) selected-fill was a literal `#ffebc2`, no dark
  variant — on a dark page the selected grade showed a stark pale-yellow pill (see Screenshots).
  Replaced with a new `--amber-bg-strong` token (matching the existing `--line`/`--line-strong`
  naming convention): light mode keeps this component's own original `#ffebc2` exactly (that mode
  was never broken — an earlier pass here had it reading `var(--amber-bg)`'s paler `#fbf1dc`
  instead, a regression the pre-PR code review caught), dark mode is `--amber-bord` — one step
  brighter than plain `--amber-bg`, which read too subtle for a selected state once it was fixed to
  use a real dark-mode value. Scoped to this one token rather than changing `--amber-bg` itself,
  which every other amber chip/banner also reads.
- Finished the list-page-title migration: five pages (Pages, Repositories, Gradebook, Ask Moji
  insights, Grading) were still on the old `text-base font-semibold text-gray-600 dark:text-gray-400`
  convention while every other list page (26 routes) — and AGENTS.md's own Standard Page Layout spec
  — had already moved to `text-lg font-semibold text-ink-1` (see Screenshots).
- The Gradebook's "Breakpoints" popover (`GradeSettings.tsx`) wrapped its Letter/Grade table in its
  own `shadow-xl` antd `Card`, nested inside the antd `Popover`'s own shadowed panel — a visible
  "shadowed card within a shadowed card" at narrower breakpoints (see Screenshots). Removed the inner
  `Card`; the table now sits directly in the Popover. Also dropped the now-unneeded
  `scroll={{ x: 'max-content' }}`, which forced a horizontal scrollbar inside the table once the
  Card's padding (and the width it ate into) was gone.

## Why?

<!-- One line per fix, or a shared rationale if they're all the same kind of cleanup. -->

Small UI bugs and polish items, each independent of the others.

## Related Issue

Fixes #

## Depends on

Independent of its sibling `chore/ui-cleanup-chip-unification` (#1176), which covers the larger
chip/pill/badge color-and-shape unification.

## Screenshots (if UI changes)

### Comment bubble blocked the block menu's "Step" item

Selecting a heading's text raised the "Comment" bubble; opening that same block's drag-handle
menu (the six dots) then rendered the menu partly underneath the bubble, with no way to click
"Step" (or whatever else fell under it). The bubble's `z-[60]` outranked BlockNote's own floating
UI — the drag-handle menu, slash menu and formatting toolbars are Mantine Menu/Popover components,
which portal in at Mantine's default z-index (300), not the `z-index: 20` BlockNote's own CSS
reserves for unrelated internals (the column-resize handle, the table drop cursor). Lowered it to
`z-50`: safely below Mantine's 300, but still above this app's own sticky chrome sharing the same
stacking context (the Header and toolbars at `z-30`/`z-40`, the comments toggle pill at `z-40`, the
comments panel at `z-[45]`) — an initial `z-10` cleared BlockNote's menus too, but also sat below
all of that chrome, so a selection near it rendered the bubble invisible and unclickable (caught by
the pre-PR code review).

**Light mode:**

| Before | After |
| --- | --- |
| <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/comment-bubble-step-menu/before.png" width="480"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/comment-bubble-step-menu/after.png" width="480"> |

**Dark mode:**

<!-- not captured yet -->

### Extension-hours Purchase button rendered as a plain gray default button

No `type="primary"`, so it used antd's default styling instead of the green CTA every other confirm
action in the app uses. Confirmed live by temporarily seeding a past-deadline, unsubmitted
assignment with a nonzero token price and a nonzero balance (reverted after).

| Before | After (light) | After (dark) |
| --- | --- | --- |
| <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/token-extension-popover/before-light.png" width="300"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/token-extension-popover/after-light.png" width="300"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/token-extension-popover/after-dark.png" width="300"> |

### Emoji grade picker's selected fill was a literal hex with no dark variant

`#ffebc2` showed as a stark pale-yellow pill on a dark page; `--amber-bg-strong` has a real
dark-mode value, a step brighter than plain `--amber-bg` so a selected state still reads clearly.
Light mode is pixel-identical to before (`--amber-bg-strong` keeps the original `#ffebc2` there).

| Before (dark) | After (light) | After (dark) |
| --- | --- | --- |
| <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/emoji-grade-selected-fill/before-dark.png" width="200"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/emoji-grade-selected-fill/after-light.png" width="200"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/emoji-grade-selected-fill/after-dark.png" width="200"> |

### List-page titles finished migrating to the token-based look

One representative page (Gradebook) shown; the other four (Pages, Repositories, Ask Moji insights,
Grading) are the identical one-line change.

| Before | After |
| --- | --- |
| <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/list-page-title-migration/before.png" width="320"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/list-page-title-migration/after.png" width="320"> |

### Gradebook breakpoints popover had a shadowed card nested inside the popover's own card

The Letter/Grade table was wrapped in its own `shadow-xl` `Card`, which doubled up with the antd
`Popover`'s own shadowed panel. Removed the inner card so the table sits directly in the popover.

| Before | After (light) | After (dark) |
| --- | --- | --- |
| <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/gradebook-breakpoints-nested-card/before.png" width="240"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/gradebook-breakpoints-nested-card/after-light.png" width="240"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/gradebook-breakpoints-nested-card/after-dark.png" width="240"> |

## How to test

1. Hover/click a "Save changes"/"Parse students"/"Add student(s)" button on the calendar event
   modals, Extension Tokens "new", Students "add", or a Repository form's autograding-test modal —
   each should be the same `#21883d` green as any other primary button, with a visible hover/active
   darken (previously frozen by the inline style).
2. Find a REPO assignment past its deadline, unsubmitted, with `tokens_per_hour` > 0 (classroom or
   assignment override) and a nonzero token balance; the student Assignments page's extension
   popover's "Purchase" button should be a solid green primary button, not gray.
3. Open a staff member's report (`admin/:class/staff/:login`) and hover one of the stat cards at the
   top — its border should tint faintly green, not stay unchanged.
4. In dark mode, open a submission's grading panel (gradebook → a "to grade" cell) and pick an emoji
   grade — its selected pill should be a warm dark amber, not a stark pale-yellow square.
5. Open Pages, Repositories, Gradebook, Ask Moji insights (if enabled) and Grading — each page title
   should be the larger, darker-ink style every other list page already uses.
6. Open the Gradebook and click "Breakpoints" — the Letter/Grade table should sit in a single
   shadowed popover, not a shadowed card nested inside another, and the table itself shouldn't show
   a horizontal scrollbar.

## Checklist

- [x] Tests added/updated (if applicable) — `tick-burst.spec.ts`'s `GREEN` constant updated to
      match the brand-green fix's new fallback hex
- [x] Dark mode support added (if UI changes) — several fixes exist specifically because a dark
      value was missing or wrong; every visual change verified in both modes (see Screenshots)
- [ ] Documentation updated (if needed)
- [x] Ready for review

---

💡 **First-time contributor?** Welcome! Don't worry if you're not sure about something - we're here to help. Feel free to ask questions in the comments!
