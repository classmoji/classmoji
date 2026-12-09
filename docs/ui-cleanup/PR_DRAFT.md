## What changed?

Unifies every chip/pill/badge-like status treatment in the webapp (and the admin app's own
duplicate) onto one shared, token-driven color and shape system in `packages/ui-components`:

- **Three shared visual styles**, all reading the same 7-hue token set
  (`packages/ui-components/styles/tokens.css`, `components.css`) — plus Teal, a calendar-only 8th
  hue scoped to `EventChip` (Lab/Section), never offered for Tag/Role/Status use:
  - `.chip` + `.chip-<hue>` — bordered, Title Case, weight 500 — the same box as `.pill` (only
    `.pill`'s forced lowercase still tells the two apart), 1px less bottom padding than before, for
    fixed categorical labels (content kind, role badges, submission mode). An earlier
    UPPERCASE/bold/tracked version read too heavy next to the two Pill styles; dropping the forced
    case exposed every real call site that had relied on it to normalize a lowercase or raw-enum
    literal ("issue"/"push"/"archived"/"draft"/"banned"/"team"/"failing", a raw REPO/QUIZ/FORM
    enum, `SlideKindChip`'s deck/pdf/pptx/etc.) — all Title-Cased at the source instead.
  - `.pill` + `.pill-<hue>` — bordered, lowercase, for **the thing's own entity-level state**: a
    staff list of the things themselves (Assignments/Quizzes/Forms/Repos/Pages/Modules), one row
    per item, the same value for every viewer — Published/Draft/Open/Closed/Scheduled,
    Public/Private, Archived — plus a person's own membership state (Active/Pending/No account)
    and a token transaction's fixed Type (Gain/Purchase/Removal/Refund).
  - `.pill.pill-capsule.pill-<hue>` — borderless, fully rounded, for **one student's or one
    submission's own coursework status**, wherever it shows: the student Assignments table and
    single-assignment page, the gradebook and student report, a quiz attempt's own state,
    autograding pass/fail, team capacity, a stale-data badge. Decided by this category alone,
    never by whether a sibling pill happens to render alongside it.
- New hues: Honey (not submitted/pending/draft), Indigo (informational/scheduled/regrade
  requested), Orchid renamed from Lilac (special/Pro/adjusted); Neutral also covers late-waived
  (reverted from Orchid after review — a waiver isn't that kind of state); `--peach-*`/`--sky-*`
  retired entirely, absorbed into Amber/Indigo.
- Migrated every real chip/pill/badge call site the Chip Catalog review found — role badges,
  Pro/Maintainer markers, content-kind chips, status/workflow and draft/preview pills, the admin
  activity log, every calendar `EventChip` kind, a second sweep's antd `<Tag>` holdouts
  (autograding, quiz focus-time, students table, tokens ledger, regrade requests, team tags), and
  the forms app's own duplicated pill styles (`apps/pages`, which can't share `components.css`).
  Replaces several already-drifted reimplementations of the same states along the way (a
  hand-copied `LateChip`, three separate pass/fail-badge implementations, a second status-badge
  map duplicating `RegradeRequestsTable`'s). "Not submitted" is Honey everywhere it shows, applied
  as one cross-cutting rule. Full surface-by-surface list: see "How to test" below.
- Light-mode hue fills are now flat/opaque (matched to antd's real "Published" green) instead of
  alpha tints; dark mode is unchanged.
- Fixed two real bugs found along the way: the calendar's event colors (legend, event cards,
  month view) were silently rendering with no color at all, because `calendar/utils.ts` built its
  Tailwind classes at runtime from a lookup table — a pattern Tailwind's JIT scanner can never see
  as a literal, so none of it ever matched generated CSS; and the Tokens ledger's Purchase type
  shared Amber with Removal despite meaning something different (moved to Honey).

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

*A representative subset of migrated surfaces — the full list in "How to test" below has many
more; "before" shots are the actual current `main` code, captured by temporarily checking out each
changed file at its merge-base and reverting afterward, matching the convention from the
`owner-assignments-tab` PR (#1159).*

**Teaching Staff — Role (Chip) and Status (Pill):**

| Before | After |
| --- | --- |
| <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/staff/role-status-before-light.png" width="480"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/staff/role-status-after-light.png" width="480"> |

**Modules — a published assignment's status pill:**

| Before | After |
| --- | --- |
| <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/modules/published-before-light.png" width="480"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/modules/published-after-light.png" width="480"> |

**Grading — a late submission's pill:**

| Before | After |
| --- | --- |
| <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/grading/late-before-light.png" width="480"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/grading/late-after-light.png" width="480"> |

**A quiz's Student Attempts table — Late / Regrade requested / Missing:**

| Before | After |
| --- | --- |
| <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/quiz-detail/late-regrade-before-light.png" width="480"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/quiz-detail/late-regrade-after-light.png" width="480"> |

**Student Assignments — Submitted / Not submitted / Not started / Late / Missing / Being set up:**

| Before | After |
| --- | --- |
| <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/student-assignments/status-before-light.png" width="480"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/student-assignments/status-after-light.png" width="480"> |

**Owner Assignments list — Scheduled / Open / Closed, and the Grades column's hidden/released pill:**

| Before | After |
| --- | --- |
| <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/owner-assignments/status-before-light.png" width="480"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/owner-assignments/status-after-light.png" width="480"> |

**Dark mode:**

| Surface | Before | After |
| --- | --- | --- |
| Teaching Staff | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/staff/role-status-before-dark.png" width="320"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/staff/role-status-after-dark.png" width="320"> |
| Modules | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/modules/published-before-dark.png" width="320"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/modules/published-after-dark.png" width="320"> |
| Grading | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/grading/late-before-dark.png" width="320"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/grading/late-after-dark.png" width="320"> |
| Quiz attempts | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/quiz-detail/late-regrade-before-dark.png" width="320"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/quiz-detail/late-regrade-after-dark.png" width="320"> |
| Student Assignments | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/student-assignments/status-before-dark.png" width="320"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/student-assignments/status-after-dark.png" width="320"> |
| Owner Assignments | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/owner-assignments/status-before-dark.png" width="320"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/owner-assignments/status-after-dark.png" width="320"> |

## How to test

1. `npm run dev` in a devport on this branch, read the actual ports from `.dev-context`.
2. Staff pages: Staff list and a staff member's drawer (role chips + Active/Pending), Students
   list (Active/No account/Pending), the Assignments list and a single assignment's roster table
   (Published/Draft bordered vs. Not submitted/Late/Missing capsule side by side), Forms (Access
   pill and Status pill — a form's edit page and its list, both served by `apps/pages` on its own
   origin), a repo's Linked Pages card (Draft/Published), the Teams page's per-team `#tag`s.
3. Gradebook (`/admin/:class/grades`): repo cells (Not submitted/To grade/Missing/Submitted),
   quiz cells (Completed/In progress/Not attempted/Opens .../adjusted/late/waived/regrade), the
   "N to grade · Start" column header chip.
4. A student's report page (`/admin/:class/students/:login`): same states, plus the Total tile's
   letter-grade pill and the Teams card.
5. Student-facing: Assignments list and a single assignment's detail page (status + Late cluster,
   all capsule), Modules, a quiz's sandbox submit state, the student Quizzes list (Closed/Practice
   bordered, focus-% capsule), a repo team's member-count pill.
6. Extension Tokens ledger (`/admin/:class/tokens`): gain/purchase/removal/refund pills (Purchase
   is Honey, not Amber) and their icon/amount color.
7. Calendar (`/admin/:class/calendar`): the type-filter legend's pills, an Office Hours/Lecture/
   Lab/Assessment/Deadline event's fill + left border + title text (week view), the month view's
   event badges, and the Add/Edit Event modals' type picker and icon alignment.
8. Regrade/Resubmit (`/admin/:class/regrade-requests`): the Assignment column's type icons and the
   Status column's pill (In Review/Resolved/Denied), plus the dashboard's Regrade/Resubmit tab
   showing the same states.
9. AI settings (`/admin/:class/settings/ai`): the API Key section's "Using classroom key"/"Using
   system defaults" pills and the "Pro" marker on AI Quizzes/Ask Moji.
10. Toggle dark mode (OS-level `prefers-color-scheme`, not the DevTools `.dark` class override) on
    each of the above.

## Checklist

- [ ] Tests added/updated (if applicable)
- [x] Dark mode support added (if UI changes)
- [x] Documentation updated — `packages/ui-components/DESIGN.md` (`docs/ui-design-language`, a
      separate branch) carries this system's current hue/shape table and the Honey/Mint
      bordered-vs-capsule split
- [ ] For a new feature or action (see "Every new feature must" in `AGENTS.md`):
  - [ ] Each action and read checks who may do it
  - [ ] No data crosses users or classrooms, and students see nothing unreleased
  - [ ] Changes and staff reads are audit-logged
  - [ ] The MCP server offers the same thing, under the same rules
- [ ] Ready for review

---

💡 **First-time contributor?** Welcome! Don't worry if you're not sure about something - we're here to help. Feel free to ask questions in the comments!
