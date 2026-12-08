<!--
Running PR description draft for chore/ui-cleanup, filled in per-fix as we go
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

## What changed?

<!-- One bullet per fix, added as each lands. -->

- Comment bubble no longer blocks the block drag-handle menu (see Screenshots).
- Unified the brand green to `#21883d` (`packages/ui-components`'s `--accent`) everywhere: fixed
  `config/theme.ts`'s drifted `PRIMARY_*`/`BRAND_*` constants, the root `ErrorBoundary`'s own
  hardcoded `#1f883d`, and removed seven redundant inline-style overrides that pinned some primary
  buttons to the stale hex and silently broke their hover/active states (no screenshot: the color
  difference is 2/255 in one channel, invisible in a static image — see How to test).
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
  Replaced with `var(--amber-bg)`, the same warm token family already used for amber chips/banners.
- Finished the list-page-title migration: five pages (Pages, Repositories, Gradebook, Ask Moji
  insights, Grading) were still on the old `text-base font-semibold text-gray-600 dark:text-gray-400`
  convention while every other list page (26 routes) — and AGENTS.md's own Standard Page Layout spec
  — had already moved to `text-lg font-semibold text-ink-1` (see Screenshots).
- Implemented the finished chip/pill/badge color-system redesign (a separate, longer design-iteration
  session, not part of this branch's own fix-by-fix history): 7 hues (Neutral, Honey, Mint, Amber,
  Rose, Indigo, Orchid) plus Teal (calendar-only), each a literal light/dark `oklch()` pair in
  `tokens.css`. `--peach-*` and `--sky-*` are retired (merged into Amber and Indigo respectively,
  every reference migrated, the token families deleted); `--lilac-*` is renamed to `--orchid-*`
  everywhere. `.chip`/`.chip-*` (`components.css`) drops its forced `uppercase`/letter-spacing (Tag
  shape is Title Case now) and gets new role (`chip-owner`/`-teacher`/`-assistant`/`-student`/
  `-pending`), Pro/Form (`chip-pro`/`-form`) and danger (`chip-danger`, replacing the misleadingly
  named `chip-late` — it was never actually about lateness) variants. New shared components:
  `StatusPill` (the Pill shape — borderless, fully rounded, sentence case) replaces the `Chip`
  component (deleted: confirmed zero real call sites, same as the design review found); `RoleTag`
  (the Tag shape for membership roles) is used by the webapp's landing cards, with admin's `RoleChip`
  and pages' comment `RoleBadge` reaching the same colors through `.chip`/direct token reads instead
  (cross-app component sharing isn't practical there). Migrated real call sites across all four apps:
  role badges, Pro/Maintainer badges, content-kind chips (`SlideKindChip`'s pdf/pptx/link split
  included), coursework status/type pills, quiz grading pills (Adjusted/Late/Late waived/Regrade
  requested), the feedback board's status pills, draft/preview-state pills (including both apps'
  `PreviewControls` merge-conflict badge), admin's activity-log `ACTION_CHIP` map (relabeled by
  meaning: read→Neutral, approve→Mint, decline/delete→Rose, toggle→Indigo), and the calendar's
  `EventChip` (all 9 event-kind entries, including the two kinds no modal can create today). See
  `packages/ui-components/DESIGN.md` on `docs/ui-design-language` for the hue/token/meaning reference
  table (not on this branch — this branch doesn't carry that file).

## Why?

<!-- One line per fix, or a shared rationale if they're all the same kind of cleanup. -->

Small UI bugs and polish items, each independent of the others.

## Related Issue

Fixes #

## Depends on

This branch merged in #1159 (`feat/owner-assignments-tab`, base `staging`) so the cleanup items
also apply to the owner Assignments tab's new screens. The stated commit/file count includes that
PR's content until it lands and this branch rebases off `staging`.

## Screenshots (if UI changes)

### Comment bubble blocked the block menu's "Step" item

Selecting a heading's text raised the "Comment" bubble; opening that same block's drag-handle
menu (the six dots) then rendered the menu partly underneath the bubble, with no way to click
"Step" (or whatever else fell under it). The bubble's `z-[60]` outranked BlockNote's own floating
UI, which reserves `z-index: 20` for its menus/toolbars. Lowered it to `z-10`, below that floor, so
BlockNote's menu always stays on top and dismisses normally on an outside click. (After merging
#1159, the bubble is positioned `absolute` in-tree rather than portaled to `document.body` — that
positioning change is unrelated to this fix; the `z-10` value carried over unchanged.)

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

`#ffebc2` showed as a stark pale-yellow pill on a dark page; `var(--amber-bg)` has a real dark value.
The light-mode difference is imperceptible (`#ffebc2` vs. the token's `#fbf1dc`), so only the dark
before/after is shown.

| Before (dark) | After (light) | After (dark) |
| --- | --- | --- |
| <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/emoji-grade-selected-fill/before-dark.png" width="200"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/emoji-grade-selected-fill/after-light.png" width="200"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/emoji-grade-selected-fill/after-dark.png" width="200"> |

### List-page titles finished migrating to the token-based look

One representative page (Gradebook) shown; the other four (Pages, Repositories, Ask Moji insights,
Grading) are the identical one-line change.

| Before | After |
| --- | --- |
| <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/list-page-title-migration/before.png" width="320"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/list-page-title-migration/after.png" width="320"> |

### Chip color system

No before/after pairs pushed to the `pr-screenshots` fork branch for this one — it touches 30+
call sites across all four apps, well outside the size this convention was built for. Verified live
instead (devport 6, `npm run dev`, chrome-devtools, light and dark via `emulate(colorScheme)` +
reload, never by forcing the `.dark` class): the landing page's role badges (Owner=Rose,
Assistant=Indigo, Student=Mint, all Tag-shaped, Title Case, legible both themes); the student
Assignments list ("Not submitted"=Honey, "Being set up"=Indigo, both Pill-shaped); the calendar's
Office Hours (Orchid), Lecture (Indigo), Assessment (Honey) and Deadline (Rose) event chips, created
live via "Add Event" and deleted again afterward. Not reachable in this devport's seed data: the
quiz grading screen's Adjusted/Late/Late-waived/Regrade-requested pills (no quiz exists to attempt)
and a real Pro subscription's Active/Ending `ProBadge` states (this account's Pro is a complimentary
grant, not a subscription, so it shows a different banner entirely) — reviewed by type-check, lint,
and the existing unit-test suites instead (all green; see How to test).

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
6. Open a classroom's landing card (`/select-organization`) in light and dark — the role badge should
   be bordered, Title Case (not ALL CAPS), Owner pink/rose, Teacher purple/orchid, Assistant
   blue-violet/indigo, Student green/mint, Pending invite gold/honey. Open a quiz with a late,
   adjusted, and regrade-requested attempt (gradebook or the quiz results page) and confirm Adjusted
   and Late waived are both the same purple/orchid, Late is amber/orange, and Regrade requested is
   blue-violet/indigo. On the admin calendar, add one event of each kind (Office Hours, Lecture, Lab,
   Assessment) and confirm Office Hours is purple/orchid, Lecture is blue-violet/indigo, Lab is teal,
   Assessment is gold/honey, and an existing deadline is pink/rose.

## Checklist

- [ ] Tests added/updated (if applicable)
- [ ] Dark mode support added (if UI changes)
- [ ] Documentation updated (if needed)
- [ ] Ready for review
