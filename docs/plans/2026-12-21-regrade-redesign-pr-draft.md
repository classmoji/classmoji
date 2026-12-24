<!--
PR draft for feat/regrade-redesign. Follows .github/PULL_REQUEST_TEMPLATE.md.
Copy the body below the next `---` line in as-is to open the PR.

Base: staging. (origin/staging and origin/main are currently identical —
confirmed via `git log origin/main..origin/staging` / the reverse, both
empty aside from merge commits — so the branch's earlier "rebase onto main
directly" exception no longer applies; this targets staging per AGENTS.md's
normal rule.)

Screenshot convention: PNGs pushed to the `regrade-redesign-screenshots`
branch on the fork (ksalesin/classmoji), at its root, referenced with
<img src="https://raw.githubusercontent.com/ksalesin/classmoji/regrade-redesign-screenshots/<file>.png" width="...">.
01-resolve-drawer.png is untouched by this update; 02-05 were recaptured
after the Note-column redesign, caption rename, and gradebook pill removal.
My Comment/Grader Reply are student-only columns (staff get the comment/
reply in the shared resolve drawer instead, and the before/after grade in
the Grade cell) — 03-regrade-tab.png (owner, Resolved) reflects that; only
05-student-readonly.png (the student's own page) shows those two columns.

STATUS: draft, ready to open. The review fan-out (all 7 AGENTS.md lenses) has
run on the final state and every actionable finding is fixed or recorded
below, under "Not changed, by decision". Dark mode intentionally not
re-verified visually this round (the screenshot pass was scoped to light
mode only); no raw/neutral colors were introduced, only the project's
existing light/dark tokens.
-->

## What changed?

**The regrade-resolution drawer and its correctness**
- Fixed a real fetcher-race where `update_regrade_request` silently never fired after a stacked add+remove — caught by a new Playwright E2E matrix (`apps/webapp/tests/owner/assignments/regrade-resolution.spec.ts`, real dev server/Postgres/browser; jsdom/RTL alone missed it), plus a cross-surface smoke spec.
- Made resolution atomic end-to-end and removed the client-trusted `skipOpenRegradeReplace` bypass.
- Merged simultaneous prior graders into one combined "before" step (staged and at rest) instead of one chip per grader, which wrongly implied a sequence.
- A row the drawer just resolved now fades out of "In Review" instead of vanishing; its validation message arrives with a brief amber glow instead of a filled background.

**A server-enforced open-regrade gate**
- Ordinary (non-regrade) grading is refused server-side, unconditionally, on a submission with an `IN_REVIEW` regrade — one gate, reached by every caller. The UI mirrors it (a disabled, tooltip-explained grade control) everywhere a grader could otherwise reach for one: the per-assignment page, the grading queue, the gradebook grid, a repository's Submissions table, and the Regrade/Resubmit tab, including a 5th gap found and closed mid-branch.
- MCP parity and audit logging for the gate and for resolution itself. The review fan-out also found `get_submission` only ever showed an *open* request (four fields) where the web panel now shows the full resolved outcome too — widened to `regrade_request` (status, grader_comment, resolved_by_name, resolved_at, whatever the status); and that bulk reads (`list_submissions`, the grading-queue resource) carried zero regrade signal at all, where the web now shows an inline caption on every row — added a compact `regrade: {id, status}` field to the shared `queueRow`, reusing the same `findLatestByGitRepoAssignmentId(s)` the web panel reads.

**Three-way surface parity**
- Extracted `SubmissionGradeCell` (and `SubmissionFeedbackCell`) as the one place Grade-column JSX is written, and ported the grading queue and the Regrade/Resubmit tab's repo rows onto it, replacing three drifting copies.

**Regrade/Resubmit table redesign**
- Dropped the Previous Grade column (staff and student both saw it) — redundant once the Grade column already shows the full prior → new path. Staff never see Previous Grade, My Comment or Grader Reply as columns at all: staff get the before/after grade in the Grade cell and the comment/reply in the shared resolve drawer instead (unchanged by this PR).
- On the student's own table, renamed Student Comment to My Comment, and added a new **Grader Reply** column (icon-only note popup, same pattern as Extension Tokens' note column, with a byline of who replied and when) — previously a student had no way to read a grader's written reply to their request at all.
- Left-aligned every column (both the staff and student column sets) and rebalanced widths with the proportional-table hook; fixed the status filter's segmented control stretching full width with no sibling in its row.

**Smaller fixes**
- The regrade caption now shows the same rotate icon as the sidebar's own Regrade/Resubmit tab, and reads "Regrade" / "Regraded" instead of "Resolve regrade" / "Regrade resolved" everywhere it appears.
- Removed every regrade indicator from the gradebook (the quiz cell's link, and the repo cell's own "Regrade"/"Regrade ·" pill) — its submission panel was already read-only, and both were a fourth, divergent trace of a resolve surface. The gradebook now shows only a submission's current grade, whatever its regrade history; resolving stays on the per-assignment page, the grading queue, and the Regrade/Resubmit tab.
- Fixed a tooltip-contrast bug: antd picks black text on a custom (non-preset) `color` by a luminance formula, and our literal `--danger` hex landed just past its threshold — forced white.

## Why?

The fetcher race and the client-trusted bypass meant a regrade could silently get stuck mid-resolution, or be resolved in a way the server never actually enforced. Three independently-built surfaces (grading page, queue, Regrade/Resubmit tab) could show a submission's regrade state differently and drift further apart over time. Students had a Student Comment column to show what *they'd* written, but nowhere to read what the grader wrote back — the whole point of a request going IN_REVIEW. And the gradebook had quietly become a fourth place that gestured at resolving a regrade, once the other three were already consistent with each other; better to make it say nothing there than keep it a fourth, divergent entry point.

## Related Issue

None.

## Screenshots (if UI changes)

**Light mode:**

| | |
| --- | --- |
| **Resolve drawer** — merged "before" step, amber validation glow. | **Grading queue** — Regrade/Graded caption with the rotate/check icon. |
| <img src="https://raw.githubusercontent.com/ksalesin/classmoji/regrade-redesign-screenshots/01-resolve-drawer.png" width="360"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/regrade-redesign-screenshots/02-grading-queue.png" width="360"> |
| **Regrade/Resubmit tab (owner)** — Previous Grade gone, before→after Grade cell, left-aligned. | **Open-regrade tooltip** — white text on red, confirmed fixed. |
| <img src="https://raw.githubusercontent.com/ksalesin/classmoji/regrade-redesign-screenshots/03-regrade-tab.png" width="360"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/regrade-redesign-screenshots/04-blocked-tooltip.png" width="360"> |
| **Student's own Regrade/Resubmit page** — can now read the grader's reply. | |
| <img src="https://raw.githubusercontent.com/ksalesin/classmoji/regrade-redesign-screenshots/05-student-readonly.png" width="360"> | |

**Dark mode:** not verified this round (explicit scope decision for this screenshot pass); no raw/neutral colors were introduced — only the project's existing light/dark tokens, which this branch's earlier color-token sweep commit already covers.

## How to test

1. As owner/teacher, open the per-assignment grading page for "Hello World Part 2" (`classmoji-dev-winter-2025` seed) and resolve an open regrade request (Approve or Deny) — the row fades out of "In Review" instead of vanishing, and its status flips to Resolved within a few seconds.
2. On a submission with two prior graders, open its drawer before resolving — both should appear merged into one "before" step, not two sequential chips.
3. Try grading a submission with an `IN_REVIEW` regrade directly (not through the drawer) from the grading queue, the per-assignment page, and a repository's Submissions table — each refuses, with the red tooltip's text legible (white, not black) on hover.
4. Open the Regrade/Resubmit tab as owner/teacher, filter to Resolved — no Previous Grade column; the Grade cell shows the full before → after path; every column is left-aligned.
5. As the student who filed one of those requests, open their own Regrade/Resubmit page, filter to Resolved — no Previous Grade or Student Comment column; My Comment and Grader Reply are icon-only, each opens a popup with its text (Grader Reply also shows who replied and when); every column is left-aligned, headers don't wrap.
6. Open the gradebook for an assignment (quiz or repo) with an open or resolved regrade on it — the cell shows only the current grade, nothing regrade-related; a repo cell's quick-grade control is still disabled, with the same red tooltip, while the regrade is open.
7. Call an MCP grade-set tool against a submission with an open regrade, as a client — same refusal and audit row as the web UI.
8. Call MCP `get_submission` on a submission with a resolved regrade — `regrade_request` shows its status, grader_comment, resolved_by_name and resolved_at (not just the open fields a stale read would show); call `list_submissions` on a classroom with both an open and a resolved regrade — each row's `regrade` is `{id, status}`, null on a row with no request at all.

## Not changed, by decision

Found by the review fan-out, discussed with the team: one reviewed and accepted as-is, the rest left for a later PR rather than growing this one further:

- **Grading under View as isn't refused for `final_grades`/regrade resolution**, unlike the sibling `saveFeedback` write in the same files, which explicitly blocks it (`apps/webapp/app/routes/api.gitRepoAssignment.$class/route.ts`: "Writing feedback isn't available while viewing as another user."). A platform admin viewing as staff can resolve a regrade with a grade/token change while impersonating — correctly attributed via `impersonated_by` in the audit row, just not blocked outright. Not new: ordinary `grade_add`/`grade_remove` (unrelated to regrades) already allow this and always have, app-wide. Reviewed with the team and left as-is on purpose — grading under View as isn't considered a problem, unlike writing feedback text under someone else's name.
- **The grade/token-change audit row has a narrow, not-currently-reachable gap**: in `resolveRepo` (`packages/services/src/classmoji/regradeRequest.service.ts`), the grade/token change itself is applied whenever `finalGrades && resolvedById`, but its audit row is written only when `resolvedById && role` — if the resolver's accepted-role lookup came back falsy at the exact moment the async Trigger task runs (e.g. their membership was removed between the request being gated and the task executing), the grade/token change would still apply with no audit row. Both current callers (web, MCP) already gate to the teaching team before triggering the task, so this isn't reachable today.
- **A new Trigger task payload field (`final_grades`) has a brief, self-healing deploy-window edge case**: an old (pre-redeploy) Trigger worker would silently ignore a `final_grades`-bearing resolution it doesn't yet know how to read, applying the status flip but not the grade change, until the worker redeploys (seconds to a couple minutes after the webapp). No error surfaces; a grader could still add the grade manually afterward if they noticed.
- **No explicit cross-classroom test for `final_grades`/`regrade_resolve`**: the code path is already doubly scoped (gated by classroom at the tool/route layer, then re-checked against the DB record inside the transaction before any write), so this is a test-coverage gap, not a demonstrated leak.

## Checklist

- [x] Tests added/updated (if applicable) — `regrade-resolution.spec.ts` (new E2E matrix), `regrade-resolution-smoke.spec.ts`, `RegradeRequestsTable.test.tsx`/`.interactive.test.tsx`, `RegradeRequestedButton` suites, `GradesTable.panel.test.tsx`, `TokensLog.test.ts`, the MCP `getSubmissionPanel`/`reads`/`submissionFeedbackReads` suites for the new `regrade`/`regrade_request` fields, plus the services/MCP suites for the gate and resolution.
- [ ] Dark mode support added (if UI changes) — not visually re-verified this round; see the Screenshots section above.
- [ ] Documentation updated (if needed) — AGENTS.md's existing description of the gradebook as "a read-first overview" already matches; nothing to change there.
- [x] For a new feature or action (see "Every new feature must" in `AGENTS.md`):
  - [x] Each action and read checks who may do it — the open-regrade gate is enforced server-side on every surface, not just the UI.
  - [x] No data crosses users or classrooms, and students see nothing unreleased — Grader Reply is scoped to the submission's own classroom/owner like the rest of submission feedback.
  - [x] Changes and staff reads are audit-logged
  - [x] The MCP server offers the same thing, under the same rules — the gate and resolution both have MCP parity.
- [x] Ready for review

---

💡 **First-time contributor?** Welcome! Don't worry if you're not sure about something - we're here to help. Feel free to ask questions in the comments!
