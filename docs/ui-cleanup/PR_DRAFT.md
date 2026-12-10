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

- **Two shapes, three readings**, one 7-hue token set (`tokens.css`/`components.css`) plus Teal, a calendar-only 8th hue scoped to `EventChip`: `.chip` (bordered, Title Case, a fixed categorical label — content kind, role, submission mode, the calendar's event type); `.chip.chip-status` (the exact same box, forced lowercase, the thing's own entity-level state — Published/Draft, Public/Private, Archived, a membership's Active/Pending/No account, a token transaction's Type); `.pill` (borderless, fully rounded, one student's or one submission's own coursework status — Open/Closed/Scheduled, the gradebook, a quiz attempt's state, autograding pass/fail, team capacity).
- **Consolidated the two bordered shapes into one, and renamed the borderless one.** Tag and the old bordered Pill were the same box underneath (only forced lowercase differed); Chip now covers both jobs, and Pill is unconditionally the capsule shape, no more `-capsule` qualifier anywhere. Renamed to match: `StatusPill` → `StatusChip`, `BorderedPill` → `BorderedChip` (`apps/pages`), `getEventTypePillClass` → `getEventTypeChipClass`.
- **New hues**: Honey (not submitted/pending/draft), Indigo (informational/scheduled/regrade requested), Orchid (renamed from Lilac); `--peach-*`/`--sky-*` retired, absorbed into Amber/Indigo. "Not submitted" is Honey everywhere it shows, a cross-cutting rule. Light-mode fills are flat/opaque now instead of alpha tints (dark mode unchanged); Honey's bordered fill is lightened slightly for Chip, Pill's Honey token is unchanged.
- **Migrated every real call site found across three sweeps**: role/Pro/Maintainer badges, content-kind chips, status/workflow and draft/preview pills, the admin activity log, every calendar `EventChip` kind, autograding (cards, pills, the tests editor), quiz focus-time, `StudentsTable`, `TokensLog`, `SubmissionPanel`, `RegradeRequestsTable` (Assignment-column icons + Status pill) and the dashboard's matching tab, `TeamsTagTable` and the Tags settings page, the Extension Tokens ledger, AI settings' API-key/Pro badges, website settings' certificate status, a student's "Regrade requested" badge, `DraftPill`, media state, admin's ⌘K palette, feedback board statuses, the modules tree, module/assignment type badges (plus the "EC" marker, consolidated from four duplicate spans into one), repository submission-mode/no-assignment badges, and dashboard at-risk/team-capacity badges. Several locally-duplicated `Pill`/`Chip` wrapper components were deleted outright rather than migrated in place.
- **`apps/pages`** (a separate origin, can't load `components.css`) got the missing hue tokens added to its own local copy and a shared `BorderedChip` extracted, fixing a form's Access/Status badges and, as a side effect, `CommentItem.tsx`'s silently-broken "TA" badge.
- **Fixed a real regression**: the calendar built its event-type colors from a runtime Tailwind-literal lookup, invisible to Tailwind's JIT scanner, so every calendar event rendered with no color at all. Replaced with real `.event-*-<hue>` classes. Calendar event-type labels (legend, Add/Edit modals, `EventCard`) now use the bordered `.chip-<hue>` system instead of a colored dot, with a matching icon-alignment fix.

## Why?

A background sweep for a different fix (why the same "Published" tag kept showing the old antd look in two different places) turned up 50+ distinct chip/pill/badge treatments across the webapp and admin app — duplicated color maps, inconsistent shapes for the same semantic state, and several outright reinventions of logic a shared component already had (a `LateCell` that copy-pasted `LateChip`'s classes instead of importing it, three independent pass/fail-badge implementations for autograding, two different "Not submitted" hues on the same person's submission). Each one is a tiny design or maintenance smell on its own; together they meant no single place controlled what a status indicator looked like. This PR is that single place.

## Left open

`StatusChip`, `Pill`, `RoleChip` and `Chip` — the package components in `packages/ui-components` — now all have real call sites across the webapp and admin app, in place of hand-written `chip chip-<hue>`/`pill pill-<hue>`/`chip-owner`-style classes. Three sweeps found and wired these up: the original role/status/content-kind badges; `AssignmentsTable`'s and the admin Coursework tab's type badges, the repository tree's submission-mode/no-assignment badges, and the "EC" marker (four duplicate spans consolidated onto one `<Chip hue="mint">`); and a final pass covering autograding, media state, admin's ⌘K palette/activity log/feedback board/team tags, the modules tree, module type badges, dashboard at-risk/team-capacity badges, and the autograding tests editor.

A few smaller findings from the same sweeps are deliberately left open — each needs a decision, not just a token swap:

- **Feedback-board statuses** render as a real chip for staff but plain emoji+text on the public board — intentional (public visitors don't need the staff vocabulary), or worth reconciling?
- **Admin's classroom Coursework tab** still shows a module's/assignment's Draft/Published state as a raw `chip-upcoming` span, not `StatusChip` (`_shell.classrooms_.$slug/route.tsx`) — same screen as this round's Type-badge fix, but a different component for a different reason (entity state vs. fixed category), so its own small follow-up.
- **`Label.tsx`, `ProviderBadge.tsx`, and `ButtonFilter.tsx`** (all webapp) each confirmed to have **zero real call sites** anywhere in the app — nothing to migrate, only whether to delete the dead components.
- **The feedback board's "PLANNED" status and "Team" badge** read the brand `--accent` color, which isn't one of the 7 `ChipHue` values — no fit without inventing a color the system doesn't carry.
- **`ImportedBadge.tsx`** (duplicated verbatim in two routes) is a hueless, plain-gray reference badge — doesn't conceptually belong to this system, left as antd's default `Tag`.
- **The classroom-creation/import wizards' count badges** use antd presets (blue/green/purple) that don't match any hue convention used elsewhere (Quiz is Mint everywhere else, not purple) — migrating would invent new semantics rather than fix an inconsistency.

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
