## What changed?

Unifies every chip/pill/badge-like status treatment in the webapp (and the admin app's own
duplicate) onto one shared, token-driven color and shape system in `packages/ui-components`:

- **Three shared visual styles**, all reading the same 7-hue-plus-Teal token set
  (`packages/ui-components/styles/tokens.css`, `components.css`):
  - `.chip` + `.chip-<hue>` — bordered, UPPERCASE, for fixed categorical labels (content kind,
    role badges, submission mode).
  - `.pill` + `.pill-<hue>` — bordered, lowercase, for **the thing's own entity-level state**: a
    staff list of the things themselves (Assignments/Quizzes/Forms/Repos/Pages/Modules), one row
    per item, the same value for every viewer — Published/Draft/Open/Closed/Scheduled,
    Public/Private, Archived — plus a person's own membership state (Active/Pending/No account).
  - `.pill.pill-capsule.pill-<hue>` — borderless, fully rounded, for **one student's or one
    submission's own coursework status**, wherever it shows: the student Assignments table and
    single-assignment page, the gradebook and student report, a quiz attempt's own state,
    autograding pass/fail, a token transaction, team capacity, a stale-data badge. Decided by this
    category alone, never by whether a sibling pill happens to render alongside it.
- New hues: Honey (not submitted/pending/draft), Indigo (informational/scheduled/regrade
  requested), Orchid renamed from Lilac (special/Pro/adjusted/late-waived); `--peach-*`/`--sky-*`
  retired entirely, absorbed into Amber/Indigo.
- Migrated every real call site found in the Chip Catalog review (role badges, Pro/Maintainer
  markers, content-kind chips, status/workflow pills, draft/preview pills, the admin activity
  log's `ACTION_CHIP` map, every calendar `EventChip` kind) plus a second pass of antd `<Tag>`
  call sites the first sweep missed (`AutogradingResultCard`/`AutogradingResultPill`, the quiz
  focus-time cluster, `StudentsTable`, `TokensLog`, `SubmissionPanel`, and the gradebook's and
  student report's own locally-duplicated Tailwind-literal `Pill`/`Chip` wrapper components,
  which are now deleted).
- "Not submitted" is Honey everywhere it shows, a cross-cutting consistency rule applied to every
  call site found across the app.
- Mint's own hex is matched exactly to antd's real "Published" green preset; every other hue's
  light-mode fill was flattened to the same opaque recipe for visual consistency (dark mode is
  untouched, still alpha-blended). The capsule shape's Mint fill is a touch darker than the
  bordered Pill/Tag's, since the shared token reads almost white at that small borderless size.
- Fixed a regression the `EventChip` migration itself introduced: `calendar/utils.ts` built its
  Tailwind classes at runtime from a lookup table (e.g. `` `bg-[${EVENT_TYPE_INK[eventType]}]` ``),
  which Tailwind's JIT scanner can never see as a literal in the source, so none of those classes
  matched any generated CSS — every calendar event (the legend dots, the event cards' fill/border/
  text, month-view badges) rendered with no color at all. Replaced with real
  `.event-ink-/-dot-/-border-/-bg-<hue>` classes in `components.css`, still reading the same
  `tokens.css` vars from one place.

## Why?

A background sweep for a different fix (why the same "Published" tag kept showing the old antd
look in two different places) turned up 50+ distinct chip/pill/badge treatments across the
webapp and admin app — duplicated color maps, inconsistent shapes for the same semantic state,
and several outright reinventions of logic a shared component already had (a `LateCell` that
copy-pasted `LateChip`'s classes instead of importing it, three independent pass/fail-badge
implementations for autograding, two different "Not submitted" hues on the same person's
submission). Each one is a tiny design or maintenance smell on its own; together they meant no
single place controlled what a status indicator looked like. This PR is that single place.

## Related Issue

Fixes #

## Depends on

Branched directly off `main`, independent of `chore/ui-cleanup-misc` (its sibling PR covering the
unrelated small fixes that used to share a branch with this work before the split).

## Screenshots (if UI changes)

<!-- 📸 To follow, once this draft is reviewed: light + dark mode shots per migrated surface,
pushed to the fork's `pr-screenshots` branch per the established workflow. -->

**Light mode:**

**Dark mode:**

## How to test

1. `npm run dev` in a devport on this branch, read the actual ports from `.dev-context`.
2. Staff pages: Staff list and a staff member's drawer (role chips + Active/Pending), Students
   list (Active/No account/Pending), the Assignments list and a single assignment's roster table
   (Published/Draft bordered vs. Not submitted/Late/Missing capsule side by side), Forms (Access
   pill), a repo's Linked Pages card (Draft/Published).
3. Gradebook (`/admin/:class/grades`): repo cells (Not submitted/To grade/Missing/Submitted),
   quiz cells (Completed/In progress/Not attempted/Opens .../adjusted/late/waived/regrade), the
   "N to grade · Start" column header chip.
4. A student's report page (`/admin/:class/students/:login`): same states, plus the Total tile's
   letter-grade pill and the Teams card.
5. Student-facing: Assignments list and a single assignment's detail page (status + Late cluster,
   all capsule), Modules, a quiz's sandbox submit state, the student Quizzes list (Closed/Practice
   bordered, focus-% capsule), a repo team's member-count pill.
6. Extension Tokens ledger (`/admin/:class/tokens`): gain/purchase/removal/refund pills and their
   icon/amount color.
7. Calendar (`/admin/:class/calendar`): the type-filter legend's dots, an Office Hours/Lecture/
   Lab/Assessment/Deadline event's fill + left border + title text (week view), and the month
   view's event badges — all should show real color, not plain white/transparent.
8. Toggle dark mode (OS-level `prefers-color-scheme`, not the DevTools `.dark` class override) on
   each of the above.

## Checklist

- [ ] Tests added/updated (if applicable)
- [x] Dark mode support added (if UI changes)
- [ ] Documentation updated (if needed) — `packages/ui-components/DESIGN.md` on
      `docs/ui-design-language` still needs this system's final hue/shape table
- [ ] For a new feature or action (see "Every new feature must" in `AGENTS.md`):
  - [ ] Each action and read checks who may do it
  - [ ] No data crosses users or classrooms, and students see nothing unreleased
  - [ ] Changes and staff reads are audit-logged
  - [ ] The MCP server offers the same thing, under the same rules
- [ ] Ready for review

---

💡 **First-time contributor?** Welcome! Don't worry if you're not sure about something - we're here to help. Feel free to ask questions in the comments!
