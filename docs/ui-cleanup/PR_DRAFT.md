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
- Migrated every real call site found in the Chip Catalog review (role badges, Pro/Maintainer
  markers, content-kind chips, status/workflow pills, draft/preview pills, the admin activity
  log's `ACTION_CHIP` map, every calendar `EventChip` kind) plus a second pass of antd `<Tag>`
  call sites the first sweep missed (`AutogradingResultCard`/`AutogradingResultPill`, the quiz
  focus-time cluster, `StudentsTable`, `TokensLog`, `SubmissionPanel`, and the gradebook's and
  student report's own locally-duplicated Tailwind-literal `Pill`/`Chip` wrapper components,
  which are now deleted).
- "Not submitted" is Honey everywhere it shows, a cross-cutting consistency rule applied to every
  call site found across the app.
- Light-mode hue fills are now flat/opaque (matched to antd's real "Published" green preset for
  Mint) instead of alpha tints, for visual consistency across hues; dark mode is unchanged.
- Fixed a regression the `EventChip` migration itself introduced: `calendar/utils.ts` built its
  Tailwind classes at runtime from a lookup table (e.g. `` `bg-[${EVENT_TYPE_INK[eventType]}]` ``),
  which Tailwind's JIT scanner can never see as a literal in the source, so none of those classes
  matched any generated CSS — every calendar event (the legend dots, the event cards' fill/border/
  text, month-view badges) rendered with no color at all. Replaced with real
  `.event-ink-/-dot-/-border-/-bg-<hue>` classes in `components.css`, still reading the same
  `tokens.css` vars from one place.
- The calendar's event-type labels (the legend/filter, the Add/Edit Event modals' type picker, and
  `EventCard`'s own type badge) now show the bordered `.pill-<hue>` system instead of a colored
  dot next to plain text, consistent with every other chip/pill surface. Adds `.pill-teal`
  (Teal is otherwise scoped to `EventChip` only, but this is that same calendar domain). Also
  fixes the Add/Edit Event modals' icon vertical alignment, now that the event-type row holds a
  pill instead of plain text (`InlineRow`'s `iconMarginTop`, measured against each row's actual
  rendered center); removes the now-dead `getEventTypeDotColor` and `.event-dot-*`.
- `RegradeRequestsTable.tsx` (shared by admin/teacher/assistant and the student regrade-requests
  page) had two more misses the first sweep didn't reach: the Assignment column's QUIZ/REPOSITORY
  `KindChip`s had an inline style crushing them to half the height of every other `.chip` in the
  app, replaced outright with the Assignments table's own type icon; and the per-request Status
  column was still a raw antd `<Tag>` (orange/green/red), now `pill pill-capsule`
  (In Review=Indigo, Resolved/Approved=Mint, Denied=Rose). The dashboard's Regrade/Resubmit tab
  (`RetroTabsCard.tsx`) was a third, independent reimplementation of the same status badge with
  its own raw-Tailwind map; migrated to the same mapping and labels.
- Team tags (`TeamsTagTable.tsx`) moved off antd `<Tag>` entirely onto `pill pill-indigo`, rather
  than just swapping the antd color preset — the one antd-Tag holdout once everything else here
  reads the shared tokens.
- The Extension Tokens ledger's Type column (`TokensLog.tsx`) is now a bordered `pill` (a fixed
  transaction category, not a per-row transient state) instead of a capsule, and Purchase moved
  from Amber to Honey (Amber was shared with Removal even though the two mean different things).
- Honey's own bordered fill (`.chip-pending`, `.pill-honey`) is lightened a touch — it read dark
  against the Tag/Pill box's thin border next to the other hues — while the capsule shape
  (`.pill-capsule.pill-honey`) keeps the original, unlightened token, so several capsules packed
  into one row still read the same Honey as every other hue there.
- The AI settings page's "Using classroom key"/"Using system defaults" API-key badges were antd
  `Badge` components abused to render arbitrary raw-Tailwind capsules, and its "Pro" marker on AI
  Quizzes was its own one-off amber capsule; all three are now `.pill-mint`/`.pill-indigo`/
  `.pill-orchid`, the last matching `ProPill`/`MaintainerBadge` elsewhere.
- The forms app (`apps/pages`, a separate origin from the webapp) had its own raw-Tailwind-literal
  capsules for a form's Access badge (builder and list pages) and the list's Status select — none
  of them reading the shared tokens, since this app can't load `components.css` and only copies a
  hand-picked subset of hue tokens locally. Migrated both to the bordered-pill recipe and added
  the missing Mint/Indigo/Honey/chip-neutral tokens to that local copy (which, as a side effect,
  also fixes `CommentItem.tsx`'s "TA" role badge — silently broken the same way). Extracted the
  repeated markup into a shared `BorderedPill` component. The Status select further needed its
  real `<select>` made invisible and purely functional, with a plain pill span painting the look:
  Chromium reserves internal space for its own (removed) dropdown arrow that CSS padding can't
  reach, and Mantine's unlayered form-control reset beats any Tailwind utility class regardless of
  import order.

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
