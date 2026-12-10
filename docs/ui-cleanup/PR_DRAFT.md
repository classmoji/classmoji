## What changed?

### In short

Two visual shapes, one shared 7-hue palette. Which shape a label gets, and which case Chip reads it in, depends on what kind of thing it names — not on which screen shows it, and not on which word the label happens to use.

**1 · Chip — one bordered box, two cases**

<img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/summary/chip-plain.png" width="160"> — plain `.chip` keeps its content's own case, for a fixed category: content kind, role, submission mode, the calendar's event type.

<img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/summary/chip-status.png" width="174"> — `.chip-status` forces lowercase, for the thing's own entity-level state: a staff list of the things themselves, one row per item, the same value for every viewer.

Same bordered box either way — same padding, radius, weight; only the case differs.

**2 · Pill — one student's status**

<img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/summary/pill.png" width="220"> — borderless, fully rounded, sentence case, unconditionally, no separate qualifier needed. For one student's or one submission's own coursework status, wherever several pack densely into one row: a quiz grading table's Late/Adjusted/Regrade requested/Missing reads too busy in Chip's heavier bordered box there.

Which style a status gets is decided by that status's own category — never by which word it shares with a status shown elsewhere, and never by what renders next to it in the same row.

**Which style for a new label**

| Style | Shape | Case | For | Example |
| --- | --- | --- | --- | --- |
| Chip (`.chip`) | bordered, 5px radius, weight 500 | Title Case | a fixed, categorical label — content kind, role, submission mode, the calendar's event type. Never several-to-a-row. | Quiz, Owner, Push |
| Chip, status (`.chip.chip-status`) | the exact same box as Chip | forced lowercase | the thing's own configured state, on a staff list of the things themselves — one row per item, same value for every viewer | published, draft, scheduled, archived |
| Pill (`.pill-<hue>`) | borderless, fully rounded | sentence case | one student's or one submission's own coursework status, especially wherever several pack into one row | Late, Adjusted, Missing |

- **Mint** <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/summary/hue-mint.png" width="51" align="middle"> — active / positive / done. Published; (Chip) Quiz; Student role.
- **Honey** <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/summary/hue-honey.png" width="78" align="middle"> — not submitted / draft-not-yet-committed. Not submitted, Draft; Pending role; (calendar) Assessment; (tokens ledger) Purchase.
- **Amber** <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/summary/hue-amber.png" width="37" align="middle"> — warning + late, merged into one hue. Late; (Chip) Assignment; (calendar) Review Session.
- **Rose** <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/summary/hue-rose.png" width="53" align="middle"> — danger / error. Missing, Denied, banned; (Chip) Project; Owner role; (calendar) Deadline; (tokens ledger) Removal.
- **Indigo** <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/summary/hue-indigo.png" width="96" align="middle"> — informational / scheduled / in review / regrade requested. Scheduled, In review; (Chip) Lecture; Assistant role; (calendar) Lecture; (tokens ledger) Refund.
- **Orchid** <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/summary/hue-orchid.png" width="57" align="middle"> — special — Pro, Maintainer badge, adjusted, late-waived. Pro marker; (Chip) Form, Slides; Teacher role; (calendar) Office Hours.
- **Neutral** <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/chip-unification/summary/hue-neutral.png" width="49" align="middle"> — not active / default. Closed, Locked, a generic admin tag.
- **Teal** *(calendar only)* — Lab / Section events. `EventChip` only — never offered elsewhere.

A hue says what kind of thing or state something is, never how urgent it is — color stays the same across both shapes; only the shape (and Chip's case) changes. "Not submitted" is Honey everywhere it shows, a cross-cutting rule applied to every call site found across the app.

### The full migration

Unifies every chip/pill/badge-like status treatment in the webapp (and the admin app's own duplicate) onto one shared, token-driven color and shape system in `packages/ui-components`:

- **Two shared visual shapes, three readings**, all reading the same 7-hue token set (`packages/ui-components/styles/tokens.css`, `components.css`) — plus Teal, a calendar-only 8th hue scoped to `EventChip` (Lab/Section), never offered elsewhere:
  - `.chip` + `.chip-<hue>` — bordered, Title Case, for a fixed categorical label (content kind, role badges, submission mode, the calendar's event type).
  - `.chip.chip-status` + `.chip-<hue>` — the exact same bordered box, forced lowercase, for **the thing's own entity-level state**: a staff list of the things themselves (Assignments/Quizzes/Forms/Repos/Pages/Modules), one row per item, the same value for every viewer — Published/Draft, Public/Private, Archived, a quiz's own no-new-attempts flag (Closed) — plus a person's own membership state (Active/Pending/No account) and a token transaction's fixed Type (Gain/Purchase/Removal/Refund).
  - `.pill` + `.pill-<hue>` — borderless, fully rounded, for **one student's or one submission's own coursework status**, wherever it shows: an assignment's own Open/Closed/Scheduled (`CourseworkStatusPill`, on the owner's Assignments list too, not just the student's — it's a per-viewer submission-window reading, never the entity's configured publish state), the gradebook and student report, a quiz attempt's own state, autograding pass/fail, team capacity, a stale-data badge. Decided by this category alone, never by whether a sibling pill happens to render alongside it.
- **Consolidated the two bordered shapes, and renamed the borderless one.** Tag and the old bordered Pill were, underneath, the exact same box (padding, radius, font-size, weight) — only forced lowercase told them apart — while Pill-capsule, despite sharing Pill's name, was a completely different, unrelated shape. Chip is now the one bordered box (plain for Tag's old job, `.chip-status` for bordered-Pill's), and Pill is unconditionally the borderless capsule shape, with no more `-capsule` qualifier needed anywhere. Renamed to match: `StatusPill` → `StatusChip`, `BorderedPill` → `BorderedChip` (`apps/pages`), `getEventTypePillClass` → `getEventTypeChipClass` (`calendar/utils.ts`).
- New hues: Honey (not submitted/pending/draft), Indigo (informational/scheduled/regrade requested), Orchid renamed from Lilac (special/Pro/adjusted/late-waived); `--peach-*`/`--sky-*` retired entirely, absorbed into Amber/Indigo.
- Migrated every real call site found in the Chip Catalog review (role badges, Pro/Maintainer markers, content-kind chips, status/workflow pills, draft/preview pills, the admin activity log's `ACTION_CHIP` map, every calendar `EventChip` kind) plus a second pass of antd `<Tag>` call sites the first sweep missed (`AutogradingResultCard`/`AutogradingResultPill`, the quiz focus-time cluster, `StudentsTable`, `TokensLog`, `SubmissionPanel`, and the gradebook's and student report's own locally-duplicated Tailwind-literal `Pill`/`Chip` wrapper components, which are now deleted).
- "Not submitted" is Honey everywhere it shows, a cross-cutting consistency rule applied to every call site found across the app.
- Light-mode hue fills are now flat/opaque (matched to antd's real "Published" green preset for Mint) instead of alpha tints, for visual consistency across hues; dark mode is unchanged.
- Fixed a regression the `EventChip` migration itself introduced: `calendar/utils.ts` built its Tailwind classes at runtime from a lookup table (e.g. `` `bg-[${EVENT_TYPE_INK[eventType]}]` ``), which Tailwind's JIT scanner can never see as a literal in the source, so none of those classes matched any generated CSS — every calendar event (the legend dots, the event cards' fill/border/text, month-view badges) rendered with no color at all. Replaced with real `.event-ink-/-dot-/-border-/-bg-<hue>` classes in `components.css`, still reading the same `tokens.css` vars from one place.
- The calendar's event-type labels (the legend/filter, the Add/Edit Event modals' type picker, and `EventCard`'s own type badge) now show the bordered `.chip-<hue>` system instead of a colored dot next to plain text, consistent with every other chip/pill surface. Adds `.chip-teal` (Teal is otherwise scoped to `EventChip` only, but this is that same calendar domain). Also fixes the Add/Edit Event modals' icon vertical alignment, now that the event-type row holds a chip instead of plain text (`InlineRow`'s `iconMarginTop`, measured against each row's actual rendered center); removes the now-dead `getEventTypeDotColor` and `.event-dot-*`.
- `RegradeRequestsTable.tsx` (shared by admin/teacher/assistant and the student regrade-requests page) had two more misses the first sweep didn't reach: the Assignment column's QUIZ/REPOSITORY `KindChip`s had an inline style crushing them to half the height of every other `.chip` in the app, replaced outright with the Assignments table's own type icon (now with an accessible `title` for screen readers, caught by a second review pass); and the per-request Status column was still a raw antd `<Tag>` (orange/green/red), now a `pill` (In Review=Indigo, Resolved/Approved=Mint, Denied=Rose). The dashboard's Regrade/Resubmit tab (`RetroTabsCard.tsx`) was a third, independent reimplementation of the same status badge with its own raw-Tailwind map; migrated to the same mapping and labels.
- Team tags (`TeamsTagTable.tsx`) moved off antd `<Tag>` entirely onto `chip chip-status chip-indigo`, rather than just swapping the antd color preset — the one antd-Tag holdout once everything else here reads the shared tokens.
- The Extension Tokens ledger's Type column (`TokensLog.tsx`) is now a `chip chip-status` (a fixed transaction category, not a per-row transient state) instead of a capsule, and Purchase moved from Amber to Honey (Amber was shared with Removal even though the two mean different things).
- Honey's own bordered fill (`.chip-pending`, `.chip-honey`) is lightened a touch — it read dark against Chip's thin border next to the other hues — while Pill's Honey (`.pill-honey`) keeps the original, unlightened token, so several pills packed into one row still read the same Honey as every other hue there.
- The AI settings page's "Using classroom key"/"Using system defaults" API-key badges were antd `Badge` components abused to render arbitrary raw-Tailwind capsules, and its "Pro" marker on AI Quizzes was its own one-off amber capsule; all three are now `.pill-mint`/`.pill-indigo`/`.pill-orchid`, the last matching `ProPill`/`MaintainerBadge` elsewhere.
- The forms app (`apps/pages`, a separate origin from the webapp) had its own raw-Tailwind-literal capsules for a form's Access badge (builder and list pages) and the list's Status select — none of them reading the shared tokens, since this app can't load `components.css` and only copies a hand-picked subset of hue tokens locally. Migrated both to the chip-status recipe and added the missing Mint/Indigo/Honey/chip-neutral tokens to that local copy (which, as a side effect, also fixes `CommentItem.tsx`'s "TA" role badge — silently broken the same way). Extracted the repeated markup into a shared `BorderedChip` component. The Status select further needed its real `<select>` made invisible and purely functional, with a plain pill span painting the look: Chromium reserves internal space for its own (removed) dropdown arrow that CSS padding can't reach, and Mantine's unlayered form-control reset beats any Tailwind utility class regardless of import order.
- A student's own "Regrade requested" badge (`QuizStudentRegrade.tsx`) was a raw Tailwind `sky-500` span that a second review pass caught as never migrated, unlike every sibling surface that already reads `pill-indigo` for the same status — a student saw a different color than staff for their own request. Now `pill pill-indigo`, matching the rest.
- `DraftPill.tsx` (already on the Honey token from the sibling `chore/ui-cleanup-misc` PR) kept its own ad hoc `rounded` shape instead of the real Pill capsule; now `pill pill-honey`. The website settings page's certificate status chip (`admin.$class.settings.website`) had its own 5-tone ad hoc palette (active/issuing/pending/unknown/manual); mapped onto the shared hues as a Pill — Mint/Indigo/Amber/Neutral — matching the AI settings page's own single-badge status indicators.

## Why?

A background sweep for a different fix (why the same "Published" tag kept showing the old antd look in two different places) turned up 50+ distinct chip/pill/badge treatments across the webapp and admin app — duplicated color maps, inconsistent shapes for the same semantic state, and several outright reinventions of logic a shared component already had (a `LateCell` that copy-pasted `LateChip`'s classes instead of importing it, three independent pass/fail-badge implementations for autograding, two different "Not submitted" hues on the same person's submission). Each one is a tiny design or maintenance smell on its own; together they meant no single place controlled what a status indicator looked like. This PR is that single place.

## Left open

Four smaller findings from the same sweep, deliberately not resolved here — each needs a decision, not just a token swap. (A fifth is now answered: `StatusChip`, `Pill`, `RoleChip` and `Chip` — the package components in `packages/ui-components` — are all wired onto real call sites across the webapp and admin app (assignments, repositories, teams, modules, the tokens ledger, staff/students, forms, quizzes, slides, grades, regrade requests, settings, the admin classrooms screens, the staff role badges, and the slides list's content-kind chip), rather than every chip/pill/role-badge applying raw `chip chip-<hue>`/`pill pill-<hue>`/`chip-owner`-style classes directly. `Chip` (plain `.chip`, no forced case, for a fixed/categorical label) was the last of the four with no real call sites; it now has three: the Staff list's and a staff member's drawer's role badges (via `RoleChip`, which itself is `Chip`'s role-fixed sibling) and its "Grader" flag, and the slides list's `SlideKindChip`, which dropped its own raw-Tailwind tone map and `!border-*` workaround now that `Chip` renders the tone directly. A further sweep found four more raw-span holdouts of the same shape: the Assignments list's own Type column (`AssignmentsTable.tsx`, whose `ASSIGNMENT_TYPE_META` now carries a `ChipHue` instead of a raw class name) and its independently-reinvented twin in the admin classroom detail page's Coursework tab (`_shell.classrooms_.$slug/route.tsx`, which keeps its own small `TYPE_HUE`/`TYPE_LABEL` lookup per Service Isolation but now renders through `Chip`); the repository tree's submission-mode (Push/`terms.Issue`) and "No assignment" badges (`RepositoriesTable.tsx`); and the "EC" extra-credit marker, which had drifted into four separate raw `chip chip-extra-credit` spans (`AssignmentsTable.tsx`, `RepositoriesTable.tsx` ×2, the assignment detail route) now consolidated onto one `<Chip hue="mint">`.)

A final sweep for remaining raw `chip`/`pill` spans and straggler antd `<Tag>` call sites across the webapp and admin app wired on: the autograding pass/fail badges (`AutogradingResultCard.tsx`/`AutogradingResultPill.tsx`, `Pill`); the grading panel's own-submission status pill and the student Quizzes list's focus-percentage pill (`SubmissionPanel.tsx`, `student.$class.quizzes/route.tsx`, `Pill`); the media settings page's Uploading/Optimising/Optimised/Failed badge, whose `MEDIA_STATE_CHIP` Tailwind-literal map became `MEDIA_STATE_HUE` (`StatusChip`); the admin ⌘K palette's and content-delivery table's "Archived" markers and a person's own "Banned" marker (`StatusChip`); the admin activity log's `ACTION_CHIP` map, which carried raw class strings even though its colors already read the shared tokens — it now carries a `ChipHue` and renders through `Chip` (a fixed category per log row, Title Case, never several-to-a-row); the feedback board's own status column (`IN_REVIEW`/`IN_PROGRESS`/`COMPLETED`/`FIXED`/`ANSWERED`/"No status", `StatusChip`); the Tags settings page and a single team's tag editor, which still rendered `#tag` as a plain antd `Tag` beside `TeamsTagTable.tsx`'s already-migrated `StatusChip hue="indigo"` for the same tags; a closed quiz/form leaf in the read-only modules tree, sitting right beside an already-migrated `CourseworkStatusPill` for DRAFT (`CourseworkStatusPill` already handles CLOSED); the module detail page's own Type badge (`TYPE_META` now carries a `ChipHue`, Quiz=Mint/Form&Slides=Orchid/Page=Neutral, matching `ASSIGNMENT_TYPE_META`'s convention); the dashboard's at-risk-count/missed-deadlines badges and the student team page's own-team capacity badge (the one raw `Tag` left beside two sibling `Pill` capacity badges on the same page); and the autograding test editor's Method column (`Chip hue="neutral"`, like `SlideKindChip`'s own unknown-kind fallback).

Left alone, found and triaged in the same sweep:

- **Feedback-board statuses render as a real `.chip` variant for staff (admin's feedback view) but as plain emoji+text with no chip styling at all on the public board.** Same status, two different presentations depending on audience — intentional (public visitors don't need the staff vocabulary) or worth reconciling?
- **The admin app's classroom detail page (Coursework tab) still shows a module's or assignment's own Draft/Published state as a raw `chip chip-upcoming` span, not `StatusChip`** (`_shell.classrooms_.$slug/route.tsx` — two occurrences, one per module heading and one per assignment row, right beside this round's `Chip` fix to the same tab's Repo/Quiz/Form type badges). Left alone on purpose: like the feedback board above, this screen is platform-admin-only, a separate app from the webapp (gated on `PLATFORM_ADMIN_USER_IDS`) — and it's a different component for a different reason (an entity's own configured state, `StatusChip`'s job, not `Chip`'s), so it's its own small follow-up rather than a drive-by alongside the type-badge fix.
- **`Label.tsx`** (`apps/webapp/app/components/ui/display/Label.tsx`), the one stark solid-saturated-fill outlier flagged in the original chip audit, turns out to have **zero real call sites** anywhere in the app (checked direct imports, the `~/components` barrel re-export, and its distinctive `color="positive"/"negative"/"neutral"` prop). Its look never actually renders, so there's nothing to migrate — only whether to delete the dead component.
- **`ProviderBadge.tsx`** (`apps/webapp/app/components/features/profile/`), flagged for its own raw hex palette, is likewise **unused** — same checks, same result. Same question: delete, or leave for a future call site?
- **The feedback board's "PLANNED" status and a maintainer comment's "Team" badge (`_shell.feedback/route.tsx`) keep their own raw `chip chip-inprog` span.** That class reads the brand `--accent` color (`--accent-soft`/`--accent-ink`), not one of the 7 chip-system hues — `ChipHue` has no value for it, so there's no fit to force onto `StatusChip`/`Chip` without inventing a color the system doesn't carry.
- **`ButtonFilter.tsx`** (`apps/webapp/app/components/ui/buttons/`), whose hardcoded "5 selected" antd `Tag`, is like `Label.tsx`/`ProviderBadge.tsx` above: re-exported from the components barrel but with **no real call site** anywhere in the app (placeholder "Apple/Pear/Orange" options, a hardcoded count). Nothing to migrate — same dead-component question.
- **`ImportedBadge.tsx`** (duplicated verbatim under `admin.$class.repos_.$title/` and `admin.$class.assignments_.$id/`) renders a plain gray antd `Tag` for data imported from GitHub Classroom — no hue, no chip-system color at all, just a neutral reference badge with a GitHub icon. Doesn't conceptually belong to this system; left as antd's own default `Tag`.
- **The classroom-creation and classroom-import wizards' count/type badges** (`_user.create-classroom/StepImportModules.tsx`, `StepReview.tsx`, `ModuleImportTable.tsx`; `_user.import-classroom/StepReview.tsx`) use antd's own `color="blue"/"green"/"purple"` presets, not the shared hue tokens, for repository/assignment/quiz import counts, a repository's GROUP/INDIVIDUAL "Type" column, and a slug-suggestion action chip. Left alone: these presets don't line up with any hue convention used elsewhere (Quiz is Mint everywhere else, not purple), there's no existing "import summary stat" chip to match, and the real Repositories list's own Type column already shows GROUP/INDIVIDUAL as plain text, not a chip — so migrating these would invent new semantics rather than fix an inconsistency.

## Related Issue

Fixes #

## Depends on

Branched directly off `main`, independent of `chore/ui-cleanup-misc` (its sibling PR covering the unrelated small fixes that used to share a branch with this work before the split).

## Screenshots (if UI changes)

*A representative subset of migrated surfaces — the full list in "How to test" below has many more; "before" shots are the actual current `main` code, captured by temporarily checking out each changed file at its merge-base and reverting afterward, matching the convention from the `owner-assignments-tab` PR (#1159).*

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
2. Staff pages: Staff list and a staff member's drawer (role chips + Active/Pending), Students list (Active/No account/Pending), the Assignments list and a single assignment's roster table (Published/Draft bordered vs. Not submitted/Late/Missing capsule side by side), Forms (Access pill and Status pill — a form's edit page and its list, both served by `apps/pages` on its own origin), a repo's Linked Pages card (Draft/Published), the Teams page's per-team `#tag`s.
3. Gradebook (`/admin/:class/grades`): repo cells (Not submitted/To grade/Missing/Submitted), quiz cells (Completed/In progress/Not attempted/Opens .../adjusted/late/waived/regrade), the "N to grade · Start" column header chip.
4. A student's report page (`/admin/:class/students/:login`): same states, plus the Total tile's letter-grade pill and the Teams card.
5. Student-facing: Assignments list and a single assignment's detail page (status + Late cluster, all capsule), Modules, a quiz's sandbox submit state, the student Quizzes list (Closed/Practice bordered, focus-% capsule), a repo team's member-count pill.
6. Extension Tokens ledger (`/admin/:class/tokens`): gain/purchase/removal/refund pills (Purchase is Honey, not Amber) and their icon/amount color.
7. Calendar (`/admin/:class/calendar`): the type-filter legend's pills, an Office Hours/Lecture/Lab/Assessment/Deadline event's fill + left border + title text (week view), the month view's event badges, the Add/Edit Event modals' type picker and icon alignment, and a draft event/page/deck's `DraftPill` (link list, link pickers, month view starred line) — Honey capsule, not the old bordered-ish box.
8. Regrade/Resubmit (`/admin/:class/regrade-requests`): the Assignment column's type icons and the Status column's pill (In Review/Resolved/Denied), plus the dashboard's Regrade/Resubmit tab showing the same states.
9. AI settings (`/admin/:class/settings/ai`): the API Key section's "Using classroom key"/"Using system defaults" pills and the "Pro" marker on AI Quizzes/Ask Moji.
10. Website settings (`/admin/:class/settings/website`): with a custom domain claimed, the certificate status pill (Active=Mint, Issuing=Indigo, Pending DNS=Amber, No certificate yet/Manual setup=Neutral).
11. Toggle dark mode (OS-level `prefers-color-scheme`, not the DevTools `.dark` class override) on each of the above.

## Checklist

- [ ] Tests added/updated (if applicable)
- [x] Dark mode support added (if UI changes)
- [x] Documentation updated — `packages/ui-components/DESIGN.md` (`docs/ui-design-language`, a separate branch) carries this system's current hue/shape table and the Honey/Mint Chip-vs-Pill split
- [ ] For a new feature or action (see "Every new feature must" in `AGENTS.md`):
  - [ ] Each action and read checks who may do it
  - [ ] No data crosses users or classrooms, and students see nothing unreleased
  - [ ] Changes and staff reads are audit-logged
  - [ ] The MCP server offers the same thing, under the same rules
- [ ] Ready for review

---

💡 **First-time contributor?** Welcome! Don't worry if you're not sure about something - we're here to help. Feel free to ask questions in the comments!

🤖 Generated with [Claude Code](https://claude.com/claude-code)
