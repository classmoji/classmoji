<!--
Running PR description draft for chore/ui-cleanup-button-unification. Follows
.github/PULL_REQUEST_TEMPLATE.md. Copy this whole body in as-is to open the PR.

This is a SEPARATE file from docs/ui-cleanup/PR_DRAFT.md (that one is
ui-cleanup-misc's own PR). Keep this branch's writeup here instead.

Screenshot convention: commit PNGs to the `pr-screenshots` branch on the fork
(ksalesin/classmoji), under ui-cleanup/<fix-slug>/, push, then reference with
<img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/<fix-slug>/<file>.png" width="480">.
Do NOT commit screenshots to this branch itself.

STATUS: ready for review. Opened as PR #1213 against staging.
-->

> [!IMPORTANT]
> This is the sibling of `chore/ui-cleanup-chip-unification` (#1176) and
> `chore/ui-cleanup-misc`, scoped to buttons, icon-buttons, toggles and links. Also
> **not a full sweep** - several cataloged items remain (see "Left open" below).

## What changed?

### In short

Two systems were drawing buttons - antd's own `<Button>` and the shared
`Button`/`.btn` - and they'd drifted apart: different metrics, different click
feedback, no shared rule for when a row gets a visible action versus an icon,
no shared word for deleting something versus detaching it. This PR reconciles
all of it into one set of rules.

**Which `Button` a surface gets**

| Surface | Gets | Example |
| --- | --- | --- |
| A genuine antd surface - a `Modal`, `Form`, `Drawer`, a `Popconfirm`/`Popover` trigger, a Table `render` cell, a Select `popupRender` footer | antd's own `<Button>` | A modal's Save, a Popconfirm's Cancel/OK |
| Everywhere else | the shared `Button` / `.btn` | "New quiz", "Save settings" |
| Needs `href`, `loading`, `size="large"`, or an outlined danger look (none of which the shared component supports yet) | stays on antd, as an accepted exception | "Leave Team" (needs `loading`) |

`.btn`/`.btn-primary`'s computed metrics now match antd's real `<Button>`
exactly, verified live via `getComputedStyle`.

- **Row actions always show an icon and a visible label**, never icon-only -
  one rule, in `TableActionButtons`/`RowActionButton`. Delete is the only red
  action, and the only one with a real confirm. A third non-delete action
  moves into an `IconMore` overflow menu.
- **A row's own name is the View action** wherever nothing else claims the
  click, as a shared `RowTitleLink` - the explicit View button next to it
  goes away.
- **Link color is one rule: accent at rest, underline on hover** (`TextLink`),
  replacing four previously-unreconciled families. Two exceptions: a warning-
  banner link stays ink (accent would clash), and breadcrumb chevrons keep
  their own convention.
- **"Delete" versus "Remove."** Remove is for a person, or an entity detached
  without being destroyed. Delete is for an entity actually destroyed.
- **Every `Popconfirm` wraps narrowly** now, with shared `.btn`/`.btn-sm`/
  `.btn-danger` classes instead of antd's own bare small buttons.
- **One click "wave,"** tuned closer to antd's real, subtler ripple, now
  shared by every secondary `.btn` and a search bar's own focus state.
- **A family of small shared icon-only components** - `BackButton`,
  `ModalCloseButton`, `IconMore`, `IconButtonSquare`, `DisclosureChevronButton`,
  `BannerDismissButton`, `RowActionAnchor` - replacing hand-rolled duplicates.

### The full migration

- **Reserved antd's own `<Button>` for genuine antd surfaces**; moved every
  other standalone antd button onto the shared `Button` - 136 call sites, 65
  files. Matched `.btn`'s metrics to antd's, restored the click wave, and made
  antd's own `Button`/`Input` read our CSS variables.
- **Settled Delete vs. Remove** (~60 sites inspected, 14 fixed) and rolled
  `TableActionButtons`/`RowActionButton` out across every hand-rolled
  row-action column. Two safety fixes rode along: deleting an emoji/letter-
  grade mapping and cancelling a token purchase now confirm instead of firing
  immediately. A busy row action now takes a real `disabled` prop, blocking
  both clicks and keyboard activation.
- **Made a row's own name the View action**, extracted as `RowTitleLink`,
  across Students, Staff, Teams, Quizzes, Pages and Repositories. Left
  unchanged where stated (regrade requests, the slides route, one dead
  component).
- **Extracted `TextLink`**, unifying link color app-wide (~30 call sites, plus
  a full grep sweep for leftover `sky-*`/`blue-*` text). Consolidated
  `FormActionLink`/`SlideActionLink` into one `RowActionAnchor`.
- **Popconfirm width/button-class sweep**, 30+ sites app-wide. Fixed two
  antd-collision hover bugs along the way (a destructive button going green,
  then not darkening, on hover).
- **Redesigned the grading cells** (`RepositoryAssignmentsTable.tsx`,
  `SubmissionsTable.tsx`): an ungraded Grade cell is a plain ghost icon under
  a tooltip; unassigned Grader is a gray circle + "none assigned." Split Sync
  from Publish. Regrade was moved into its own row action, then found to
  overlap Grader's content on a real row - pulled from both tables for now
  (see "Left open").
- **Extracted six new shared components** for patterns each hand-rolled 2-6
  times: `SegmentedControl`, `NavIconButton`/`ProfilePillTrigger`, `IconMore`,
  `IconButtonSquare`, `ModalCloseButton`, `BackButton`. Replaced three
  hand-rolled toggles with antd's own `Switch`.
- **Tuned the click wave**, extended it to search bars, added the `danger`
  variant and migrated every standalone antd danger button. Fixed a real
  antd dark-mode bug: the primary button rendered black text on green.
- **`useEvenColumnSpacing`** (`apps/webapp/app/hooks/`), asked for live: a
  uniform pixel gap between columns still didn't look evenly spaced, since an
  oversized column leaves visible slack after small content. Measures real
  content width via a hidden `tableLayout="auto"` render, then sets explicit
  widths/`scroll.x` so antd's stretch-to-fill scales real sizes, not guessed
  ones. Applied to both grading tables' submission rosters.
- **Re-ran `/code-review`, fixed its 10 findings**: ref/props forwarding gaps
  in `ProfilePillTrigger`/`IconMore`; `RowActionButton`'s keyboard handler now
  dispatches a real `.click()` so it reaches antd's cloned `Popconfirm`
  trigger; two row actions use `disabled` instead of `pointer-events-none`.
- A fresh-eyes code review caught three further regressions, all fixed:
  `ProfilePillTrigger` not forwarding ref/props (antd's `Popover` clone
  silently dropped its hover handlers); `ModuleCard.tsx` rendering its old
  Sync/Publish button alongside the new one; the `disabled`-prop gap above.
- Along the way: deleted dead components found during the sweep (`ButtonIcon`,
  `ButtonFilter`, `StatCard`, `SlideActionLink`/`SlideKindChip`); fixed stale
  test mocks; matched a few smaller buttons to the app's conventions.

## Why?

A concurrent, sibling effort to `chore/ui-cleanup-chip-unification`: the same
"reinvented three times instead of reused" problem, scoped to buttons,
icon-buttons, toggles and links, following the Button & Link Catalog and the
UI Cleanup Tracker's own findings.

## Related Issue

Fixes #

## Depends on

Independent of its siblings `chore/ui-cleanup-misc` and
`chore/ui-cleanup-chip-unification` (#1176); this branch separately merged in
`chore/ui-cleanup-misc`'s brand-green token fix (needed before this branch's
own antd-metrics-matching work could be verified against real computed
values).

## Left open

Each of these is a real, specific finding from the same sweeps - left here
deliberately rather than guessed at:

> **Needs a real fix, not a token swap** - Regrade's row action overlapped the
> Grader column's own content on a graded row with an open regrade request.
> Pulled from both grading tables for now; tracked for a future UI cleanup PR
> once there's room for it that doesn't collide.

> **A real tradeoff of the new column-spacing hook** - a team assignment's
> Contributions column now reads tight next to "Not calculated," since it
> measures what's rendered right now, not the column's eventual content.

> **Needs a decision, not a token swap** - the feedback board's own "pill"
> button language (7 call sites) is a deliberate sub-brand-or-not question
> for whoever reviews this PR.

> **Confirmed dead, not deleted** - the rich-text `TextEditor.tsx` toolbar has
> zero real call sites. Delete it, or confirm there's near-term use for it.

> **Still open elsewhere** - general label capitalization (sentence case vs.
> Title Case vs. lowercase) is unreconciled beyond the one example this
> effort already resolved.

> **Out of this branch's scope, on purpose** - apps/admin's, apps/slides', and
> apps/pages' own button/link surfaces are largely untouched (each has its own
> one-off buttons/icons/links; apps/pages additionally can't import the shared
> `Button` at all, per Service Isolation). A fuller pass on each is its own
> separate effort.

## Screenshots

*Representative shots from a dev classroom, light mode.*

| | |
| --- | --- |
| **Grading queue - ungraded row.** Ghost-icon Grade trigger, gray-circle unassigned Grader, no Regrade button. | **Grading queue - graded row.** Column widths measured from real content (`useEvenColumnSpacing`), not a guessed number. |
| <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/button-unification/02a-grading-queue-cell-states.png" width="400"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/button-unification/02c-grading-queue-graded-state.png" width="400"> |
| **Students list - row name is the View action.** No separate View button beside it. | **Settings -> General - `TextLink`.** Accent at rest, underline on hover. |
| <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/button-unification/03b-students-list-row-name-hover.png" width="400"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/button-unification/04-textlink-candidate-timezone.png" width="400"> |
| **Assignments list - `RowActionButton`.** Edit + Publish, replacing the old raw blue Sync link. | **Module page - per-item Remove `Popconfirm`.** Narrow width, shared button classes. |
| <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/button-unification/10-assignments-list-rowactionbutton.png" width="400"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/button-unification/12-module-item-remove-popconfirm.png" width="400"> |

## How to test

1. Open any admin page with a toolbar or form. The shared `Button`/`.btn` and
   any remaining real antd `Button` should read as one system at rest and on
   hover, in both light and dark mode.
2. Try deleting a classroom, a team, a module, and a FORM assignment - each
   should say "Delete." Removing a student from a team should still say
   "Remove."
3. Open any table with row actions. View/Edit/Delete should show icon plus
   visible label; deleting an emoji/letter-grade mapping should ask for
   confirmation instead of firing immediately.
4. Click a row's own name in Students, Staff, Teams, Quizzes, Pages, and
   Repositories - it should navigate, with no separate View button beside it.
5. On the flat Assignments list and inside a module, a published assignment
   should offer Edit + Publish only, no Sync.
6. On the Grading tab and a per-assignment submissions table: an ungraded
   row's Grade cell is a plain ghost icon under a tooltip; no Regrade action;
   all columns should read as evenly spaced.
7. Spot-check plain text links across the app - all accent-green at rest,
   underline only on hover.
8. Open a Popconfirm delete/remove confirmation - narrow, shared small-button
   classes, darkens (never turns green) on hover.
9. Check the dashboard, Select Organization, and feedback-board banner
   dismiss "X"s - same shape and icon, each its own tint.
10. Check the gradebook's and the module tree's expand/collapse chevrons -
    both point right when collapsed, down when expanded.
11. In dark mode, open any page with an antd primary button - label text
    should be white, not black.

## Checklist

- [x] Tests added/updated - full suite passes, `tsc` clean, lint and format
      clean, confirmed per-commit throughout.
- [x] Dark mode support added - every visual change was checked in both
      themes as it landed.
- [x] Documentation updated - `packages/ui-components/DESIGN.md` (on
      `docs/ui-design-language`) carries this branch's button and link rules.
- [x] Ready for review.

---

💡 **First-time contributor?** Welcome! Don't worry if you're not sure about something - we're here to help. Feel free to ask questions in the comments!
