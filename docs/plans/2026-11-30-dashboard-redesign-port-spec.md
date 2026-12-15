# Dashboard redesign: port spec (production → current design)

**What this document is:** a snapshot, not a log. It describes the gap between what
is live today in `classmoji` and what the current iteration of the dashboard mockup
(`ksalesin/classmoji-dashboard`, `index.html`, Iteration 2) looks like, so that
porting the design is a checklist instead of a re-discovery exercise. It holds no
history of how we got here, no record of individual tweaks made along the way
(those live in `classmoji-dashboard`'s commit history) — only "this is what's
different, and what would need to change to close the gap," as of the mockup's
current state. **Re-derive this document's content whenever the mockup changes
meaningfully** (don't append a changelog to it); the mockup is the design source of
truth, this doc is the engineering translation of it.

**Scope:** the mockup redesigns the **student dashboard** (`/student/:class/dashboard`)
only. Nothing in the mockup addresses the owner (`/admin/:class/dashboard`) or
teacher/assistant (`/assistant.$class_.dashboard`, reused by `/teacher`) dashboards —
those are stat-tile/metrics/grading-ops pages with no calendar or agenda view today,
and the mockup doesn't touch that territory. Until a design exists for those, this
spec is student-only.

The mockup file also contains `Calendar` and `Modules` sections (`#view-calendar`,
`#view-modules`, `cal-*`/`module-*` classes). **These are unstyled nav-shell
scaffolding, not a second redesign surface** — they exist so the dashboard screenshot
sits inside a believable app shell when clicked through, and have been present,
untouched, since the artifact's very first exported commit. Nothing in this spec
applies to them.

## Current production (student dashboard)

`apps/webapp/app/routes/student.$class.dashboard/route.tsx`, loader gated by
`assertClassroomAccess` (OWNER/TEACHER/ASSISTANT can preview). Layout:

```
<h1>Dashboard</h1>
<div class="grid grid-cols-1 lg:grid-cols-[1.7fr_1fr] gap-6 lg:grid-rows-[auto_1fr]">
  <WeeklyCalendarCard/>   (full width, row 1)
  <UpNextCard/>            (left, row 2)
  <RetroTabsCard/>         (right, row 2)
</div>
```

- **`WeeklyCalendarCard.tsx`** (+ `week.ts`): 7-column Sun–Sat grid, each day a
  column with a date circle (today highlighted) and up to 3 **event chips**
  (title + type color), "+N more", a plain date-range header ("Nov 24–30"), and a
  "View calendar →" link. No narrative text, no "this week" sentence.
- **`UpNextCard.tsx`**: flat list of due items (type tag, title, module, due text,
  action button), a "Coming up" sub-list for not-yet-open work, "All assignments →"
  footer link. Swaps to a `RepositoriesCard` variant for repo-only classes (no
  published assignments).
- **`RetroTabsCard.tsx`**: **one** card, **three** tabs — Feedback / Team /
  Regrade-Resubmit — built on the now-shared `FolderTabBar` (`~/components/ui/FolderTabs`)
  and `Pill` (`@classmoji/ui-components`), both landed by the unrelated
  `chore/ui-cleanup-*` component unification. Feedback tab ends with a grade-summary
  footer (final or estimated grade) that the mockup has no equivalent for.

No week-strip, agenda, or "this week" text exists anywhere on the owner/teacher
dashboards (confirmed by reading both routes) — only the student page has any of
this surface today.

**Already fixed, independent of this redesign:** an abandoned branch,
`origin/hotfix/student-dashboard-dates` (3 commits, never merged), fixed DST-unsafe
week-strip day offsets, computed the dashboard week in the browser's time zone instead
of the server's, and stopped marking submitted assignments overdue. All three landed on
`main` anyway, through other commits, independent of that branch — `week.ts`'s
`groupByDay`/`startOfWeek`/`eventFetchWindow` already round day offsets across a DST
jump and split the server/hydration frame correctly
(`WeeklyCalendarCard.tsx`'s `useHydrated` + `EMPTY_GRID` pattern), and `UpNextCard.tsx`
already excludes purchased-extension-hours time from "overdue". The abandoned branch is
now fully superseded — nothing to port or review from it. **Don't re-harden this before
building on it**; `week.ts`'s existing exports (`startOfWeek`, `eventFetchWindow`,
`groupByDay`) are the foundation the new week-strip and daybook spine should reuse
directly.

## Target (mockup, Iteration 2)

See `ksalesin/classmoji-dashboard`'s `index.html`, `#dash-iter-2`. Structure:

```
.week-overview            (slim week-strip, one row card, no event chips —
                            just per-day type icons: meeting/assess/due/out)
.today-summary            (new: "This week in CS 31" + generated narrative
                            paragraph with inline action chips, aligned to the
                            daybook's vertical rule)
.spine                     (new: continuous dated agenda — a row per date with
                            content, not just the current calendar week; each
                            row splits into "Content" / "Assignments" columns
                            of small cards: meeting-card, assign-card (due/out,
                            with a status chip), assess-card, or a quiet
                            "Nothing new." card)
.dashrow                   (two separate tabbed cards instead of one 3-tab card:
                            Feedback+Resubmit in one, Repos+Team in the other)
```

Unchanged in shape since this spec was first written; the mockup's own commits since
have only been detail refinements, not structural ones: a today/tomorrow date-accuracy
fix, wording ("We're covering {topic} today in class", not "You're covering…"), and
spacing/sizing nudges (daybook icon/heading alignment, weekly-summary chip padding).

## Component-level delta

| Area | Today | Target | Action needed |
|---|---|---|---|
| Week strip | `WeeklyCalendarCard`: event-chip grid, date-range header | Slim single-row card, per-day type icons only (no titles), no date-range text | Rework `WeeklyCalendarCard` to the lighter icon-strip look, or build a new component. **Resolved:** the richer event-chip view is fully retired from the dashboard; the full Calendar page is unaffected and remains the only place to see event titles/times in a week grid. |
| "This week" summary | Does not exist | Generated sentence above the daybook (see `docs/plans/2026-11-29-dashboard-weekly-summary-design.md` for the text-generation spec) | New component + new `generateWeekSummary(coursework, feedback, calendarEvents)` loader-side function; that doc's two known gaps (no "not started" signal, no assessment study-guide link field) are handled by its own fallback rules — omit rather than block on new fields. |
| Daybook / agenda | Does not exist — `UpNextCard` is a flat due-items list, not a dated spine | Continuous dated spine, every row split into "Content" / "Assignments" columns (labels shown once, above the topmost row, never repeated per-row). **Inclusion rule:** a date is only given a row if it has something in Content or Assignments — *except* the "today" row, which is always shown even when both columns are empty, rendered as two separate quiet "Nothing new." cards (one per column, not one card spanning both) | New component; needs a data shape of "calendar events + coursework, grouped by date, with empty future/past dates filtered out" rather than `UpNextCard`'s flat due-soonest list — likely a genuinely new loader query, not a restyle of `upNext`. The "today always shown, as two empty-state cards" rule is a deliberate exception to the general "skip empty dates" rule — don't let it get simplified away as a special case during implementation. |
| Feedback / Team / Resubmits | One `RetroTabsCard`, 3 tabs, includes a grade-summary footer on Feedback | Two cards: (Feedback, Resubmit) and (Repos, Team), on `Panel`/`FolderTabBar` | Split `RetroTabsCard` into two instances or two components. **Resolved: drop the grade-summary footer**, matching the mockup exactly — this is a user-visible regression vs. today's production card, call it out explicitly in the PR description. |
| Repositories-only classes | `UpNextCard` swaps to `RepositoriesCard` | Not addressed in the mockup at all | **Resolved:** designed now, not deferred. The spine stays date-anchored by calendar events as normal; since repo access has no date to anchor to, today's row's Assignments column shows the student's repositories list (today's `RepositoriesCard` content) instead of a "Nothing new" card — no other day gets an Assignments-column card for a repo-only class. |
| Header | Plain `<h1>Dashboard</h1>` (note: student page currently uses `mt-2 mb-4 ... text-ink-1`, one px/color variant off from admin/teacher's `mt-2 mb-1 ... text-ink-0` — pre-existing drift, unrelated to this redesign) | No separate header shown in the mockup (sits directly under `CommonLayout`'s own chrome) | **Resolved:** the page's own `<h1>` and the daybook panel's "This week in {class}" narrative heading are merged into one — `<h1>This Week in {classroomName}</h1>` — rather than kept as two separate headings; `WeekSummaryCard`'s generated paragraph sits directly under it with no heading of its own. |
| Staff preview | Student loader is already reachable by OWNER/TEACHER/ASSISTANT via `assertClassroomAccess` (staff "preview" support already exists) | N/A | No change needed — confirms staff-preview plumbing is already there if the daybook should also be owner/teacher-previewable |

## Resolved design decisions

The mockup left three things open; resolved (2026-12-12) rather than re-opened each
port:

1. **Repo-only classes** — designed now (see table above), not deferred to a later pass.
2. **Grade-summary footer** — dropped, matching the mockup. Flag the regression in the PR.
3. **Rich event-chip week view** — fully retired from the dashboard; the Calendar page
   is untouched and is the only remaining place to see it.

Owner/teacher dashboards remain untouched by this design — still no action there.
