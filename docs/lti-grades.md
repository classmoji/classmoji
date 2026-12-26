# LTI grades, gradebook columns and rosters

How Classmoji's scores reach an LMS (LTI Advantage AGS), and how a Canvas course's roster and gradebook columns are kept (gradebook sync).

- The rules a change elsewhere can break are in `AGENTS.md`, "LTI". Launches, sessions and setup: `docs/lti.md`. Audit rows: `docs/audit.md`, "LTI gradebook sync".
- Code: `@classmoji/services/lti-grade-queue` (queueing), `@classmoji/services/lti-passback` (the score and the post; only the tasks import it), `@classmoji/services/lti-ags` (calls to the LMS), `ClassmojiService.ltiGradebook` (`@classmoji/services/lti-gradebook`: roster and columns), and the tasks in `packages/tasks/src/workflows/ltiGradeSync.ts` and `ltiGradebook.ts`.

## Grade targets

A learner launch whose link carries a line item with the score scope, on an origin `lmsCallOrigin` allows (`docs/lti.md`, "Which LMS URLs Classmoji calls"), records an `LtiGradeTarget`: the LMS user, the course link, the line item, and the page or assignment the launch resolved to, which must be open to students.

- The target is bookkeeping, like the launch's identity rows: no audit row.
- A deleted submission, repo or team posts a clear, but only where a score was sent.
- Deleting the assignment, quiz, page or module deletes its targets, and the LMS keeps its last score.

## The score

`pairScore` / `itemScores` in `@classmoji/services/lti-passback`. It is `gradebookCellValue` (`@classmoji/utils`): what the CSV export writes, from the two functions the gradebook screen computes its cells with. It is rounded to 0.1, out of 100 and kept within 0 to 100. An emoji mapped above 100 sends 100: Classmoji has no per-assignment maximum.

What is sent:

- Only an assignment open to students (`openToStudents`, the rule the student surfaces read: a REPO's repository published, a QUIZ or SUBMISSION released). Else `unpublished`, in the deadline run too.
- A REPO or SUBMISSION assignment once `grades_released`. Unreleasing grades leaves the LMS score.
- A QUIZ assignment while `quizzesVisible`: a quiz shows its score at completion.
- A page: 100 once every check target in its body is ticked (locked sections included; a body with none, once opened), and a clear when one is unticked. A page with no body (no `content.json`, a legacy HTML page) posts nothing. A body read that fails throws, so the sync task is retried.
- A form, a draft or an unpublished item posts nothing.

The LMS gets what Classmoji counts. An open REPO submission past its deadline is the gradebook's "Missing" 0 (`should_be_zero`). A student with no submission row (no repo made for them, a team repository's student on no team) gets nothing, as the gradebook shows "–" and the course grade leaves it out.

Coursera keeps one of two scores for a graded item, set by its author under "Grade to save": "Highest score" or "Latest score". Under "Highest score" a score sent later that is lower changes nothing on Coursera, so a grade lowered in Classmoji shows only under "Latest score". Settings → LTI says to pick it. What Coursera does with a cleared score under "Highest score" is not tested.

### When the work was handed in

A score carries the time the work was handed in (`handedInAt`, sent as `submission.submittedAt`), for an assignment the time Classmoji measures lateness from.

| Item | Time |
|---|---|
| REPO | the submission's `closed_at` |
| QUIZ | when the attempt that counts was completed |
| SUBMISSION | the hand-in's `submitted_at`, the team's on a team assignment |
| Page | the last check target ticked; with none, the first launch of the page |

- Without it Canvas dates the submission by the score's arrival: on-time work graded after the due date shows late and loses points to the course's late penalty, and each score uses up an attempt.
- A score with no work behind it (a missed deadline's 0, or a REPO submission graded while still open) has no such time. Canvas is told that nothing was submitted (`new_submission: false`); another LMS gets the score alone.
- Canvas compares the time with its own due date. It knows nothing of hours bought or a waived penalty in Classmoji, so such work shows late there when the Canvas assignment has the earlier due date.
- A time in the future (a commit dated by a wrong clock) is sent as the score's own time: Canvas refuses a score whose submission is ahead of it.
- A score equal to the last one sent is not sent again, so a new hand-in time alone is not sent: work graded before it was handed in stays without a submission in the LMS until its score changes.

## Queueing a sync

Every service that changes a score, its release or its scale queues the (assignment or page, student) pairs it touched after its commit, through `@classmoji/services/lti-grade-queue`: `queueGradeSync`, `queueSubmissionSync`, `queueHandInSync`, `queueAttemptSync`, `queueTeamSync`, `queueAssignmentHoursSync`, `queueScopes`.

- A function writing inside its caller's transaction leaves the queueing to that caller.
- Where the change writes a system row, it queues after that row: a retry could not write it again.
- Queueing never throws, waits at most `TRIGGER_CALL_LIMIT_MS` on Trigger, and does nothing without Trigger or a matching target.
- An LMS gets a team's grade for every current member. Joining or leaving a team, leaving the class (`queueTeamSync`) and hours bought (`queueAssignmentHoursSync`) each queue the members they touch.
- `ltiGradeQueue.manifest.test.ts` fails for a grade write that is not classified as queueing, covered by its callers, or exempt.

## The sync task

`lti-grade-sync`: one run per pair, debounced, latest wins, one at a time per pair. More than 25 pairs go through `lti-grade-sync-fanout`.

- At most 6 runs at once in all, and 2 of `lti-course-sync`. Each makes one LMS call at a time, so an LMS gets at most 8 at once; Canvas refuses a client's 12th. The rest wait their turn, using none of their attempts.
  - Every LMS shares the 6: while one does not answer, its runs hold slots until their calls time out, and the others' scores wait longer.
  - A run holds its slot from start to end, start-up included. The time to send is scores × seconds per run ÷ 6: at 3 seconds a run, 1,000 scores take about 8 minutes and 5,000 about 42.
- It reads the gates again: link, install and platform on; the line item on an origin `lmsCallOrigin` allows; an accepted STUDENT; the item in the link's classroom. A target on no such origin is logged at warn.
- It skips a score equal to the last one sent.
- It posts through `ltiFetch` with a client-credentials token signed by the tool key (`@classmoji/services/lti-ags`, cached per process), and retries what the LMS may accept later, Canvas's rate limit included.
  - A 403 whose body says `Rate Limit Exceeded` is read as a 429 is (`rateLimited` in `lti-ags`): a later try may pass. Any other 403 is final.
  - A run has 6 tries, the first retry after 1 to 2 minutes and the last 25 to 34 minutes after the first try, plus the time the tries themselves take and any wait for a slot. No retry delay is under a minute: Trigger keeps a run's slot through one shorter than 30 seconds. The daily `lti-grade-reconcile` queues again a pair whose run failed every try.

### Refusals

- A refusal no retry fixes (an auditor's 4xx on the score) is logged.
- A refusal of the score itself (a 4xx other than 401 and 403, `refusesScore` in `lti-ags`) is also stored on the target (`refused_score`, `refused_at`). An auth or permission answer is not.
- The next stored score clears it. So does a sync whose score equals the last one sent (a `gone` refusal excepted), or a move to another line item.
- A score Canvas refuses because its assignment is unpublished (a 422 whose message says so, read from the first 4 KB of the answer) keeps `refused_reason: 'unpublished'`, shown as "Unpublished in Canvas" (the platform's name for another LMS).
- A launch target whose line item the LMS removed keeps `refused_reason: 'gone'`, shown as "Removed in Canvas" (the same naming). Any other refusal has none.

### A line item the LMS removed

- After a 404 or a 422 (Canvas answers a score for a deleted assignment with the 422 of an unpublished one), the line item is read (`lineItemExists`, under the read-only line-item scope `lineitem.readonly`; the full `lineitem` scope is gradebook sync's, whose rechecks use it). A 404 there means the LMS removed it.
- A column is then marked `gone_at` ([below](#removed-columns)). A launch target keeps its refusal as `gone`, and every run skips it (`line_item_gone`, the deadline run too) until a launch names a line item again: another one, or the same one answering again. A launch onto a target's own line item clears only a `gone` refusal.
- A read that fails otherwise (a token refused for a scope the install was not granted included) marks nothing, and the pair is retried.

### Missing work

The hourly task `lti-grade-deadline-sync` (`queueDeadlineSyncs`) queues the pair of each student with missing work once the deadline plus the hours they bought has passed, so the LMS gets the 0 under the same gates. Missing work is a REPO submission still open, a quiz with no completed attempt, or a hand-in never made.

- A REPO student with no submission row is not picked and stays unmarked, so a repo made for them later gets its 0 at the next run.
- An unreleased REPO or SUBMISSION assignment's pairs are left to its release, which queues them.
- A target behind a closed gate (link, install or platform not approved or off, the student not an accepted STUDENT, a quiz while quizzes are hidden) is not marked, so the first run after it opens queues its 0. Quiz visibility is asked only for a class with a quiz target to handle.
- Each target is marked with the deadline it handled (`deadline_handled_for`) by a conditional update, so no deadline is queued twice. A moved deadline or new hours make a new one.
- Pairs are marked and queued in batches, each in one transaction. A batch that fails or stops leaves its marks unwritten, and the next run queues it.
- At most `DEADLINE_RUN_LIMIT` targets a run, oldest first.

### Reconcile

The daily task `lti-grade-reconcile` (`reconcileGradeTargets`) scores every grade target again through the sync's own rules and queues the pairs whose score differs from the last one sent.

- A score the LMS refused is included: each run sends it again until the LMS accepts it. One whose line item the LMS removed (`line_item_gone`) is not.
- It catches a score that moved with nothing queued: a page published or its check targets edited, a link, install or platform switched back on, Pro or the quiz runtime regained, a student added back, a sync that failed every retry or was never queued.
- It writes nothing: a pair queued twice posts once.
- It reads targets 500 at a time from a random id round to it, and stops at a time budget.
- An item it cannot score is counted (`score_failed`) and logged with its ids, and the run goes on.
- A page body is read once a run (per git organization, content repository and path). A read that failed counts as `unreadable` and is tried again by the next item needing it.
- Its log line counts what it checked, queued and skipped by reason.

## Gradebook sync (Canvas)

### Turning it on and off

- The OWNER turns a course link's `gradebook_sync` on or off (Settings → LTI, `lti_course_link_update`).
- On starts a course sync. When it starts none, both surfaces answer why in one sentence per reason (`GRADEBOOK_SYNC_NOT_STARTED`, which the service returns as `syncNote`): the class not active, the link not set up, syncing not available, or the start failed and it runs on its own.
- Off keeps the link's column targets (every run skips them) and clears the LMS emails kept for a link that stopped syncing.

### The course sync

The task `lti-course-sync`: one run per link at a time and two in all, daily through `lti-roster-daily`, soon after a learner's first launch in the course, and on request at most once a minute per link.

- The first launch's run (`queueLaunchCourseSync`, with `gradebook_sync` on) is debounced per link (5 minutes quiet, 30 at most), so a class opening it together starts one. A learner is on no column until a course sync has matched them, so without it their scores would wait for the daily run, as they do when this run fails.
- It runs for an approved Canvas link of an ACTIVE, non-archived, non-example classroom with `gradebook_sync` or in Classmoji-accounts mode (`courseSyncRefusal`).
- A run calls the LMS for at most `COURSE_SYNC_LMS_BUDGET_MS` (12 minutes, under the task's 15). Past it, it reads and makes nothing more (a roster read cut short is incomplete), writes what it did and queues the targets it made.
- A call a later try may pass (a rate limit, a 5xx, a timeout) is not tried again within the run, except a 401 once with a new token. The roster read, the rechecks or the column making it belongs to stops there, and the course's next run does the rest.
- A course link deleted meanwhile ends the run as `not_found`.
- A sync request Trigger does not take answers `CourseSyncNotStarted` (web 503, MCP `COURSE_SYNC_NOT_STARTED`: try again).
- The screen and `lti_roster_list` name every reason a link's columns can be neither found again nor made, each in its own sentence (`columnBlocks`). The screen's card names why a link does not sync from `sync_blocks`, the same list without `gradebook_off` in a Classmoji-accounts class.

### The roster and its matches

It pulls the roster (NRPS) into `lti_roster_members` and matches it.

- A launch pairing is automatic and beats a staff match, which is then held as a conflict until staff act.
- A verified email with an agreeing name is proposed for staff to confirm.
- Anything doubtful is a conflict for a manual pick.
- In an LMS-only classroom, a launch-only account's pair is a conflict when a STUDENT who is not launch-only matches the row's LMS email (verified or not) or its LMS name. Staff may pick that launch-only account, and the pick stands over later syncs. On any row a launch paired with a launch-only account, a pick of anyone else is refused as invalid input, recording nothing (`launch_paired`, its sentence naming that account only when it is a member of the class).
- A change to a row that names the caller (matched, proposed, or among a conflict's candidates) and a pick of the caller are refused `self`, before any other check of the change. A row that names no one is matched by any of the staff.
- A STUDENT with a pending invite can be matched, and the row says it sends once they accept (`invite_pending`; nothing is sent before).
- Drops come only from a complete read that lists at least one active learner: an emptied or concluded course drops no one. "Last complete sync" (`roster_synced_at`) moves only after one.
- A matched student who drops is proposed for removal to the OWNER. Its "Remove from class" is the Students page's removal (MCP: `roster_remove_student`), block included.
- An undo or report of an LMS link clears that user's and key's roster matches, a held conflict that set the user aside included.

### Columns

With `gradebook_sync` it makes one LMS column (line item, tag `classmoji`) per published REPO, QUIZ and SUBMISSION assignment open or scheduled for students, and not launched as an item in that course, or launched only as items whose line item the LMS removed. Classmoji never renames or deletes an LMS column.

- It adopts the LMS's line item for the assignment first. One found only off the origin of the course's line items URL is refused (`lineitem_off_origin`), and no second one is made.
- At most `COLUMNS_PER_RUN`, 100, a run, the rest at the next.
- A column the LMS refuses is skipped (the run's error is `refused`) and the next one tried, until `COLUMN_REFUSALS_PER_RUN`, 3, refusals end the run's column making. An unreachable LMS or a missing tool key ends it at once.
- Each day's runs start one assignment further down the list (and wrap), so ones the LMS refuses for good fall behind the rest from one day to the next. Nothing remembers a refusal: every run on one day starts at the same place.
- Each matched accepted STUDENT gets a column grade target (`lti_grade_columns`, `column_id`), written under the roster lock and posted by the sync above. None is made on a column marked `gone_at`, nor while the link, its install or its platform is off or not approved.

Every run skips a column target (`closedColumnTargets`) as:

| Reason | When |
|---|---|
| `placed_item` | a launch target for the same assignment wins, unless its line item is gone: then the column gets the score, until a launch makes a live launch target again |
| `column_gone` | a read of the item answered 404 after a refused score; the column is marked `gone_at` |
| `unmatched` | the roster does not pair that LMS user with the student |
| `sync_off` | gradebook sync is off |

Just before each post any target, a launch's too, is read again and its gate checked again. So a link or switch turned off meanwhile sends nothing.

### Removed columns

- Each course sync reads the line items of removed columns again: at most 3 a run, the longest unread first, each on its own origin as `lmsCallOrigin` allows it. One on no such origin is not read and moves to the back. A read that fails moves that column to the back and ends the rechecks for the run, as a failed write does, the columns restored before it counted. The link is checked again before each read.
- One Canvas answers again (the assignment restored there, its line item keeping its id) loses `gone_at` and its targets' refusals, is sent to again and counted `columns_restored`.
- Staff may have a removed column made again (`remakeColumns`: Gradebook → LMS's "Make again", MCP `lti_course_sync` `remake_column_ids`). It is checked in full before any change: refused for a link that does not sync, and with its own sentence for one that syncs with gradebook sync off (`gradebook_off`). Its row and targets go under the roster lock, and a sync started for it makes a new line item.

### Who may do what

One rule, `rosterViewer`, on accepted memberships.

- The OWNER and TEACHERs read the roster and the sync state, make matches and sync requests, and have removed columns made again. These are the gradebook's roles: a match decides whose grades reach the LMS. ASSISTANTs and pending invites are refused.
- Only the OWNER gets LMS emails, people's masked addresses (`maskAddress`) and drop proposals. Every person carries their git login, so same-named ones are told apart (`memberPickerLabels`).
- Web: `admin.$class.grades_.lms`, re-exported at `teacher.$class_.grades_.lms`, linked from the Gradebook header.
- MCP: `lti_roster_list` and `lti_grade_sync_status` (reads, each writing its VIEW row in the handler), `lti_roster_match` and `lti_course_sync` (writes). All are hidden from Ask Moji and refused in their handlers for its client and for a token minted under View as, reads included (`refuseAgentOrViewAs`, recorded as `impersonating`).
- On the web under View as the reads answer by the viewed person's own rule (their VIEW rows carry `impersonated_by`), and the changes are refused (`impersonating`).
- Changes follow the mutation rule on the accepted role `rosterViewer` reads, on the web and the MCP, and refusals are recorded with that role.
- The sync state (`last_score_sent`, `last_sent_at`, `deadline_handled_for`, `refused_score`, `refused_at`, `refused_reason`) shows on Gradebook → LMS and through `lti_grade_sync_status`.

### Audit

- Rows carry the accepted role `rosterViewer` reads, on the web and the MCP.
- Each read writes a VIEW row (`LTI_ROSTER`, `LTI_GRADE`; ids only: the classroom and the filters given, `gradebookReadAudit`).
- A match and a sync request are `LTI_ROSTER` rows the service writes for the actor. A match's row names the student after, else the one before, a held conflict's set-aside student included. A repeat sync request within the minute writes none and starts nothing.
- The switch is `LTI_CONNECTION`.
- A course sync that changed something writes one system row of counts.
