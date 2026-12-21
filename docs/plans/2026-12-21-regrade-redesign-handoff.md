# feat/regrade-redesign — handoff, 2026-12-21 (updated: rebase done)

Branch `feat/regrade-redesign`, worktree
`/Users/kate/classmoji-dashboard-daybook-feat/regrade-redesign` (devport id 1,
`.dev-context` has the ports/DB). 23 commits ahead of its merge-base with
`origin/main` (`9087942df`), **none pushed**, **no PR open yet**. The original
plan this branch worked from: `/Users/kate/.claude/plans/peaceful-cooking-volcano.md`.

## Status: rebased onto origin/main, verified

The rebase onto current `origin/main` (177 commits, done in one pass with no
`--force` concerns since nothing was pushed) is complete. Conflicts came
mostly from main's own independent, unrelated work landing on the same files
while this branch was in flight: the new proportional-table column-sizing
system (`useProportionalTable`/`pickActiveColumns`, replacing
`useEvenColumnSpacing` everywhere) and a neutral-color token sweep. Resolved
by keeping main's infrastructure and re-applying this branch's own column/
content changes on top of it.

One follow-up commit on top of the rebase
(`fix(webapp,services): wire the Feedback column into the proportional-table
system, update tests for the open-regrade gate`) fixes gaps the rebase's
clean (non-conflicting) auto-merges silently introduced — notably the
Feedback column losing its `SubmissionColumnKey`/weight/min entries in two
files, so `pickActiveColumns` dropped it entirely — plus some pre-existing
test debt in the original branch (stale `~/hooks` mocks missing
`useProportionalTable`/`SegmentedControl`, two `token.gradeLedger.integration.
test.ts` cases that predated the open-regrade gate and asserted its old,
now-superseded behavior).

Verified clean: `npm run typecheck` (22/22 packages), `npm run lint` (only
pre-existing warnings/errors in files this branch never touches),
`./scripts/devport.sh run npm run web:test:unit -w apps/webapp` (5064 tests,
only 2 pre-existing failures in `dashboard/daybook/__tests__/hydration.test.
tsx` — byte-identical to `origin/main`, date-dependent, unrelated),
`npm run test -- --filter=@classmoji/services` for every regrade-specific
file (`helper.regrade.test.ts`, `regradeRequest.findLatestByGitRepoAssignmentIds.
integration.test.ts`, `token.gradeLedger.integration.test.ts`: 23/23 — the
wider full-package run is flakey/order-dependent in this devport regardless of
branch, unrelated to regrades), and `npm run web:build`.

## Next task

1. The new Playwright spec (below) and `RegradeRequestedButton.test.tsx`
   haven't been re-run since the rebase — do that next.
2. Re-run the review fan-out (AGENTS.md) before opening the PR — this branch
   never got one; a wide one (three staff surfaces, a server-side gate,
   several schema-shaped changes to `RegradeRequestRowData`) deserves the full
   lens set, not the small-fix shortcut.
3. Push and open the PR once the above are clean.

## What this branch did, in order

**Phase 1 — the regrade-resolution drawer itself** (`SubmissionsTable.tsx`,
the per-assignment page):
- Fixed the fetcher-race that left `update_regrade_request` never firing
  after a stacked add+remove.
- Reworded the open-regrade grading-refusal message.
- Added the **open-regrade gate**: ordinary (non-regrade) grading is refused,
  server and UI both, everywhere a grader could otherwise touch a submission
  with an `IN_REVIEW` regrade on it — across all three staff surfaces,
  including a 5th gap (`admin.$class.repos_.$title/SubmissionsTable.tsx`,
  shared by `/admin` and `/assistant`) found and closed mid-session.
- Merged simultaneous prior graders into one combined "before" step instead
  of one chip per grader (which wrongly implied a sequence) — first while
  actively staging, then (this session) in the *untouched* state too, which
  the original fix missed and a real test case only caught on inspection, not
  by its own (too-loose) assertion. Both are now covered by a test that fails
  without the fix (confirmed via a temporary revert).
- Built `apps/webapp/tests/owner/assignments/regrade-resolution.spec.ts`, a
  Playwright E2E matrix (real dev server, real Postgres, real browser —
  jsdom/RTL alone missed the fetcher-race bug) covering the documented case
  table; a companion `regrade-resolution-smoke.spec.ts` smoke-tests the other
  two surfaces.

**Phase 2 — three-way parity**: extracted `SubmissionGradeCell` (and a
Feedback cell) as the one place Grade-column JSX is written, then ported the
grading queue (`RepositoryAssignmentsTable.tsx`, dropping its redundant Issue
column) and the Regrade/Resubmit tab (`RegradeRequestsTable.tsx`, repo rows
only — quiz rows untouched) onto it, instead of three drifting copies.

**This session's follow-on polish** (after phase 2 landed):
- Matched the regrade/resubmit tab's student-facing Grade cell and resolved
  Actions column to the other two surfaces (`RegradeAdjustedGrade` wrap,
  View-not-Resolve once resolved).
- Fixed a cursor bug (`Emoji.tsx` hard-coded `cursor-pointer` even for
  read-only grade-history badges) via a new `interactive` prop.
- **The cross-grader merge bug above**, found live by the user via the
  regrade/resubmit tab, not by any existing test.
- **Animation polish**, asked for live: a row the drawer just resolved now
  fades out of "In Review" instead of vanishing (reused by extracting the
  grading queue's own fade-tracking into a shared `useFadingRows` hook,
  `apps/webapp/app/hooks/useFadingRows.ts`, rather than a second copy); the
  drawer's validation message ("please select/deselect a grade") now arrives
  with a brief amber `text-shadow` glow that fades to nothing (not a filled
  background — asked for specifically after an initial background-wash
  version).
- Dropped a duplicated "Pick another filter." line from the regrade/resubmit
  tab's empty state.

## Local environment notes (devport-specific, not code)

- **Trigger.dev is now running locally for this devport** — it wasn't before,
  which is why `update_regrade_request` silently never flipped a regrade's
  status for most of this branch's life (the grade change itself always
  worked; only the final status flip needed Trigger). Started with
  `./scripts/devport.sh run npm run trigger:dev` from the worktree root (not
  the bare `npm run trigger:dev`, which would point at the main checkout's
  database); it's a long-running background process, currently still up. If
  it's not running in a fresh session, restart it the same way, and confirm
  its own log shows `Local worker ready` before testing a resolve.
- `RESEND_API_KEY` is empty in this worktree's `.env` (a pre-existing,
  unrelated gap, not this branch's to fix): the `send_email` task that
  `update_regrade_request` kicks off for the student notification fails and
  retries forever locally. Doesn't block the resolve itself.
- Seed data for manual testing: three regrade requests on "Hello World Part
  2" (`classmoji-dev-winter-2025`, Dev Student 1/2/3 — logins
  `fake-student-1/2/3`), covering a single prior grade, two stacked prior
  graders, and a top-score prior grade. All three are back to `IN_REVIEW`
  with their original grades as of this handoff (two got resolved live while
  verifying Trigger and the merge-bug fix, then reverted by hand via direct
  SQL once testing was done — if anything there looks off, that's probably
  why, not a code issue).

## Not done / open

- Not pushed, no PR. The review fan-out (AGENTS.md) hasn't run at all yet —
  do it after the rebase, not before, since a stale base would make several
  findings moot.
- `apps/webapp/tests/owner/grading/regrade-resolution-smoke.spec.ts` (the
  phase-2 cross-surface smoke spec) hasn't been re-run since this session's
  merge-bug fix and animation work; worth including in the post-rebase sweep
  even though neither touched its surfaces directly.
