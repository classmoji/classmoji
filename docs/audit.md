# Audit rows: the reference

What every surface writes to `audit_logs` (and, for apps/admin and the auth server, `platform_audit_logs`), and what each manifest test checks.
The short rules every change must follow live in `AGENTS.md`, "Writing audit rows"; this file is the detail behind them.

## Funnels and the viewing admin

- Write a row AFTER the change it describes, awaited, through the funnel of your surface.
- Webapp: `addClassroomAuditLog` / `addAuditLog` (`apps/webapp/app/utils/helpers.ts`).
- MCP: `writeAudit` (`apps/mcp/src/mcp/audit.ts`); also `writeAuditOrFail` and `auditRead`.
- Pages app: `recordAudit` / `createAudit` (`apps/pages/app/utils/audit.server.ts`).
- Slides app: `recordAudit` (`apps/slides/app/utils/audit.server.ts`), `slides:` tools.
- Elsewhere (services, tasks): `ClassmojiService.audit.record`. `packages/auth` and `apps/admin` import the same service by subpath (`@classmoji/services/audit`, its `record`).
- Collab: its own funnel, `recordAudit(sink, entry)` (`apps/collab/src/audit.ts`), whose real sink calls `ClassmojiService.audit.record` (`apps/collab/src/index.ts`). It is fire and forget, the one exception to "awaited": no join or edit waits for its row, a rejection is logged and dropped, and shutdown waits for the writes still in flight (`flushPendingAudit`).
- Every row names its surface in `data.tool`: the service's `AuditLogData` and the funnels' types require it, and `create` refuses a row without one as invalid input.
- A row written while a platform admin is viewing as the user carries `impersonated_by` (the admin's user id).
- Where each funnel takes the admin from:
  - the webapp, collab and gate funnels: the server-side session. The webapp's goes through `requestImpersonator` (`@classmoji/auth/request-impersonator`), which reuses the gate's read of the same `Request`; collab reads it from the session at join.
  - the pages funnel: what its caller passes (the gate result's `impersonatedBy`, or the session its handler read).
  - the slides funnel: `requestImpersonator`.
  - the MCP: the Ask Moji token minted under View as.
  - a service that writes its own row: `impersonatedBy` from its caller.
- Rows the MCP writes through `writeAudit`, `writeAuditOrFail` and `auditRead` also carry `via: 'mcp'` and `client_id`.
- Rows a shared service writes for an MCP call (classroom status, quiz grade adjustment, quiz regrade requests and every regrade resolution, deck html-block files, the plan-owner hand-off a staff removal causes) carry the viewing admin but neither `via` nor `client_id`.
- The plan-owner hand-off's `data.tool` is the surface of the change that caused it (the staff removal's `web:staff.remove` / `staff_remove` from the run's `auditActor`, the classroom status change's tool), and `plan_owner.change` where the caller names none (an owner accepting an invitation).
- View as start is written before the session is handed over, and fails the request when it cannot be.

## Row shape and vocabulary

- `resource_type` is a name of the audit vocabulary: `AUDIT_RESOURCE_TYPES` in `@classmoji/services/audit-resource-types` (re-exported by `/audit`). The service and every funnel take `AuditResourceType`, so a new name is added there on purpose.
- The names rows carried before the web and the MCP converged are `RETIRED_AUDIT_RESOURCE_TYPES`; old rows keep them. A reader matches `auditResourceTypeNames(type)`, and a list prints `auditResourceLabel`.
- `auditResourceTypeNames` matches names only: tags were once written as TEAMS and are told apart by `data.tool`, so a reader of TAGS or TEAMS also looks at `data.tool`.
- A row about a person has their user id as `resource_id`; a membership id goes in `data.membership_id`.
- A row states what happened: no DELETE when nothing was deleted, no UPDATE for an outcome that changed nothing (a merge conflict, a check that found nothing to repair).
- Tests: `apps/mcp/src/mcp/__tests__/auditVocabulary.test.ts`, `packages/auth/src/__tests__/auditVocabulary.test.ts`.

## Failure policy

- A failed write never fails the request or changes what the person is told: `record` tries once more, then logs one `audit_miss` line with the row and answers `{ written: false }`.
- Invalid input (no `data.tool`, for one) still throws outside production; in production it logs `audit_miss` and answers `{ written: false }`.
- `recordPlatformAudit` (a `platform_audit_logs` row for a change already made: the auth server's `oauth_grants.revoke`, `sign_up.unverified_reset`, `address.proven` (from the link screen's create path too, when its code proves an address another account held unconfirmed) and `oauth.consent.grant`, the LTI create path's `oauth_grants.revoke` (`reason: 'lti_link_finish'`, counts only, when its finish ended a connection), and the person's own `address.change` from Settings, ids only and whether it was their first address) has the same policy.
- Moving a Github account from an old, empty account (`applyMerge`, `packages/auth/src/accountMerge.ts`; `POST /api/account-merge`, `confirm`) writes its `platform_audit_logs` row in the merge's own transaction, all or nothing: `account.merge` (the deleted account's id, the Github account id, counts of sessions ended, sign-ins removed and survey answers moved) or, when the confirm changed nothing, `account.merge.refused` (the reason, the Github account id, the account it is on, and for `not_empty` the names of the relations that hold something). Never an email, a name or a token. The preview (GET) is the person's read of their own accounts and writes nothing, as does a confirm with no proof. It has no MCP tool (web only: the proof is a Github sign-in in the browser session).
- `recordNonMemberRefusal` tries again only when the failure shows its upsert wrote nothing (no connection made, or the database refused the statement for a reason a retry can get past), so a refusal is never counted twice.
- MCP: when a row the TOOL writes through `writeAudit` is not written, the MCP adds `audit_incomplete: true` to that write's result (never a read's), so a client does not retry a change that already took effect.
- A row written inside a shared service (classroom status, quiz grade adjustment, quiz regrade requests and regrade resolutions, deck html-block files) leaves only the `audit_miss` line.
- A service that owed a row answers `audit: { written, missed }`; the MCP turns `missed` into `audit_incomplete` with `noteServiceAudit`.
- Use `audit.create` directly only for a read recorded BEFORE its data is handed over, which fails when its row cannot be written: the pages app's forms responses list, reveal and export and its team-set reads (`createAudit`); the MCP's response, team-set run and quiz attempt reads, through `writeAuditOrFail`.
- Only `formResponse.service` and `quizGrading.service` write their row inside the change's transaction (`tx.auditLog.create`).

## Actors and rows a service writes

- Services that make a change take a required `actor` (`AuditActor` in `@classmoji/services/audit`: user, role from the caller's gate, `tool`, and `impersonatedBy`, `clientId`, `via` where the caller has them).
- The web routes build it with `auditActor(request, gate, tool)`, the MCP tools with `serviceActor(ctx, tool)`.
- `auditActor` lives in `@classmoji/auth/audit-actor`; the webapp's `~/utils/auditActor.server` re-exports it.
- Each service writes its rows through `recordForActor` after the change is saved: one row per change, and a call that changed nothing writes none. Exceptions: a bulk grader assignment writes one row per call, on the assignment, when it queued at least one run; deleting a submission together with its repository writes one row, on the submission (`repository_deleted: true`).
- `actor: null` writes no row.
- A run that records for a person reads the actor its payload carries (`auditActor` in the payload). What a payload without one does depends on the run: the `remove_user_from_organization` and `move_grader_slot` runs record nothing for it, while `classroom-import` and `activate_membership` write a system row where no person's actor applies (see System rows and the import rows below).

## System rows

### Shape

- A row written by a scheduled job or a webhook, with no person acting, is a system row: `user_id` and `role` null, `data.actor: 'system'`, and `data.tool` the task id or webhook name.
- Only `audit.recordSystem({ classroomId, action, resourceType, resourceId, source, data })` writes one. It records a change, never a read, so it is never merged; it has the same failure policy as `record`.
- The service's `create` and `record` refuse a row without a user, and a row with a user that carries the marker.
- The database checks every insert, including one that bypasses the service (a raw insert, a `tx.auditLog.create`):
  - `audit_logs_system_actor_check`: refuses a row with a user that carries the marker, and a row without a user that lacks it.
  - `audit_logs_system_role_check`: refuses a row without a user that has a role.
  - `audit_logs_system_action_check`: refuses a row without a user whose action is not CREATE, UPDATE, DELETE or COLLAB_CHECKPOINT (the service's `SYSTEM_ACTIONS`).
  - In `packages/database/migrations/20261128120000_audit_logs_system_rows` and `20261128120100_audit_logs_system_rows_shape`.
- A reader shows a system row as "System" with its source, never as a person.

### When a run writes one

- Webhook and scheduled runs write theirs after the change has committed, and only when that run made the change, judged by the change's own write:
  - a conditional write that answers the rows it changed, or
  - the row's state read under its lock in the change's transaction and compared with what the change stored: `SELECT … FOR UPDATE`, or `FOR NO KEY UPDATE` for the submission rows of a push and of an issue closed or reopened (the strength their UPDATE takes, so they never wait for an insert that references the row).
- So a redelivery or a retry records nothing.
- They go in the classroom the change belongs to.
- A Github webhook's row may carry the sender's login (`data.sender`, through `auditSender`), nothing else from the payload.

### What the runs record

- A REPO-mode submission whose time a push, the Gitlab poll or the repo-creation runs FIRST set: one row per submission, with `late` (`gitRepoAssignment.recordPush` with a source, and `recordExistingPush` when a new submission row takes the repo's latest push). A push that only moves an existing, ungraded submission's time writes none: the submission keeps one time, and the provider keeps the pushes.
- An issue webhook's submit or un-submit: `recordIssueSubmissionState`, from `update_git_repo_assignment`; the transition, `previous_status` → `status`, with both times.
- A deleted issue's submission (`deleteForDeletedIssue`): its state, the grades it took (as codes and grader ids, bounded), and counts of the grader assignments, regrade requests, token transactions, analytics snapshot and feedback text deleted with it (`submission_feedback_count`).
- An invite accepted (`classroomMembership.acceptPendingInvite`): by `member_added`, or by `activate_membership` for every membership the person holds in the git organization, one row per membership it flips, each in its own classroom. It records for the payload's `auditActor` when it carries one, but only in the payload's `classroomId` (the classroom of that person's gate) unless they are the member themselves; a system row in every other classroom.
- An installation change, one a task's installation check repaired (`ensureGitInstallation`, under the calling task's id), or the repair sweep's: one row per classroom of the organization, the non-archived first, then the newest, at most 100 (`recordInstallationChange`, `recordInstallationRepair`, never without an id).
- The hourly release (ASSIGNMENT / UPDATE, ids and counts): each classroom's work taken together, one row once its drafts and repositories are done and one once its published assignments are queued to open in existing repos, so a classroom with both gets two rows in a run. A draft counts as released only when the job's own write published it, read under the row's lock; a repository's first release lists its due drafts that were published by the time its creation runs finished; an INDIVIDUAL repository no student can own (none has a git login) that the job published itself is in `repository_ids` only when its own write published it (`setPublished`'s `changed`); an interrupted run's `finally` writes the classroom in progress.
- An outside edit collab merged into a live doc.
- A checkpoint commit no editor with a role made (`content-checkpoint`): an editor's row when one holds a role, else a system row with the editors' ids, never both. A live document's commits are the `content-checkpoint` run's COLLAB_CHECKPOINT rows, never a row per keystroke.
- A video whose optimising finished.
- The html-block conversion, and each deck the Cloudinary migration committed (`cloudinary-migrate`: the commit and counts).
- A score the LMS accepted (`lti-grade-sync`, `ltiPassback.syncGradePair`): LTI_GRADE / UPDATE on the student (`resource_id` their user id) in the course link's classroom, with `target_id`, `course_link_id`, the `assignment_id` or `page_id`, and `score` (or `cleared: true`). Only when its conditional write stored the score: a skipped score (equal to the last one sent, or older than one already sent), a refusal or a failure writes none. The fan-out task (`lti-grade-sync-fanout`) only starts sync runs and writes nothing, and so does the hourly deadline task (`lti-grade-deadline-sync`), whose mark on each grade target is bookkeeping: the sync it queues writes the row of the 0 it posts. The daily reconcile task (`lti-grade-reconcile`) writes nothing either: it only queues syncs. A score the LMS refused as such (a 4xx other than 401 and 403) is stored on the target (`refused_score`, and `refused_reason` such as `gone` for a launched item whose line item the LMS removed) with no row, like the target itself.
- A course sync that changed something (`lti-course-sync`, `ltiGradebook.syncCourseLink`): LTI_ROSTER / UPDATE on the course link in its classroom, with `course_link_id`, the roster counts (`read`, `added`, `updated`, `dropped`, `deleted`), `complete`, `columns_made`, `columns_restored` (removed columns whose line item the LMS answered again), `targets_made` and `targets_deleted`; never a name or an LMS email. `complete` is true only for a read that decided drops (every page read, at least one active learner) and whose roster write committed. A run that changed nothing writes none; a run that failed part-way writes the row for what it did change. A grade sync that finds a column's line item gone marks the column (`gone_at`), and a course sync that finds it gone again, or cannot read it, moves that time on: bookkeeping, no row, like the target itself and the refusal reason stored on it (`refused_reason`). The daily task (`lti-roster-daily`) only starts course syncs and clears the LMS emails kept for links that stopped syncing (bookkeeping on rows it holds, like a grade target), and writes nothing.
- Each team row the Github team link script linked (`packages/tasks/src/scripts/linkGithubTeams.ts`, `--apply`; TEAMS / UPDATE, `data.tool` `script:link-github-teams`), after its conditional write stored the id: `team_id`, `provider_id`, `linked`, `provider_set`. Rows of two or more classrooms on one slug (`clash`) are left unlinked and write none, and a dry run writes none. An operator script, so no manifest classifies it.

### Classification

- Every task of `packages/tasks/src/workflows` and every hook-station event is classified, read from disk: `system`, `either` (a person's row or a system row), `actor`, `service`, `task`, or `exempt` with a reason.
- The test checks that each task's code reaches the writer its class names (`recordSystem`, `parseAuditActor`, the named service or task) and that a system run names its own source. It does not check the rows: the tasks' and services' own tests pin those.
- Test: `packages/tasks/src/__tests__/systemAudit.manifest.test.ts`.

## What each change records

### Grading

- Recorded by the shared service that makes the change, each taking a required `actor`: `HelperService.addGradeToGitRepoAssignment`, `removeGradeFromGitRepoAssignment`, `addGraderInClassroom`, `removeGraderInClassroom` and `deleteSubmission`; `gitRepoAssignmentGrader.assignGradersToAssignment`; `gitRepoAssignment.setLateOverrideInClassroom` / `setLateOverrideForSubmission`; `submissionFeedback.setForSubmission`; `assignment.setGradesReleased`.
- MCP `assignment_update` sets `grades_released` in its one write with the other fields and records it through `assignment.recordGradesReleased`, the row `setGradesReleased` writes, built from that write's previous and updated values.
- A release without the students' email (MCP `email_students: false`, the web switch's "Release without emailing") still writes the bell items, and its row adds `email_students: false`.
- A delete row of a submission (`HelperService.deleteSubmission`) or a student repository (`deleteRepository`) records what the delete took, read under the row locks in the delete's own transaction as `deleteForDeletedIssue` reads it: the grades (codes and grader ids, at most 20) and counts of grades, grader assignments, regrade requests, token transactions, analytics snapshots and feedback texts (`submission_feedback_count`, `deletedSubmissionRowsAuditData`); for a repository, the totals over its submissions and `submissions_count`.
- A grade's token reward and its reversal are not recorded separately: the grade's GIT_REPO_ASSIGNMENT row records the change.

### People

- `staff.updateStaff` (STAFF), `roster.addStudents` (STUDENT_ROSTER, counts) and `classroomInvite.deleteInviteInClassroom` (STUDENT_ROSTER, on the invite) take the actor.
- A staff invitation (`staffInvite.service.ts`) has one row per step, with the invitation's id and the role, never the address, and nothing that says whether the address has an account:
  - invited, resent, cancelled (`inviteStaff`, `cancelInvites`, a removal's cancelled invitations included): STAFF / CREATE, UPDATE, DELETE on the invitation, `event: 'invited'`, `'invite_resent'`, `'invite_cancelled'`, for the owner. An address already on the staff at that role records nothing, nor does accepting a role already held (the invitation stays);
  - accepted (`acceptInvite`, `web:staff.accept_invite`): CLASSROOM_MEMBERSHIP / CREATE on the person, `event: 'staff_invite_accepted'`, with the membership's id. The git step after it writes its own row, as for a student.
  - An owner reading the addresses is a STAFF / VIEW row: `web:staff.invitations` with their count when there are any, `list_teaching_team` on every call by an owner, `staff_remove` with their count when a removal answers with some.
  - Expiring records nothing: the invitation stays listed until it is sent again or cancelled.
- `claimPendingInvites` takes the claim's tool name (`web:roster.invite_email`) and the viewing admin, and records one CLASSROOM_MEMBERSHIP row per membership it creates, with the person as their own actor (a STUDENT). The join link passes its own classroom as `exceptClassroomId`, whose membership its join row records.
- A removal's completion row (STUDENT_ROSTER or STAFF / DELETE on the person, `removal: 'completed'`, no follow-up marker) is written by `classroomMembership.remove` in the `remove_user_from_organization` run once it has deleted the membership, for the `auditActor` its payload carries. Every web and MCP removal passes one, staff ones through `staff.removeStaff`; a payload without one records nothing. Only that row says `completed`. `provider_skipped` on it says that Github's part was not (all) done: `github_refused` or `github_not_installed` (only for a member still joining, or one an LMS launch enrolled with no git step of ours), or `github_team_refused` (the team alone).
- A staff removal's caller then writes its own STAFF / DELETE row through `staff.recordStaffRemoval` once it knows the outcome, on the web and the MCP alike:
  - for a removal it saw complete: none when nothing was at stake (no choice, no ungraded counts, no follow-up marker), else one with `removal: 'settled'`, the ungraded counts and the markers;
  - otherwise one stating where the run stood (`queued`, `in_progress`, `pending`, `failed`), with the role and, when slots were at stake, the same ungraded counts.
- An MCP removal's rows carry the follow-up markers `staff.previewLeftoverSlots` reads (`removal: 'pending'`, `needs_decision`, `settle_deferred`), which only rows under `staff_remove` keep.
- So a staff removal the caller saw complete has exactly one `completed` row (the run's) and at most one `settled` row, and one the caller stopped waiting for is completed by the run's.
- The MCP `roster_remove_student` also records the request, once its run was accepted. Its trigger gets one attempt and 5 s, keyed to the membership (idempotency key), and a trigger that fails or runs out of time writes no row: a rejection answers that the removal was not started, a timeout that it may or may not have started (the request may still land), and a retry within the key's two minutes gets the run the timed-out trigger started, if it did, rather than a second.
- The grader moves a staff removal makes are grader rows for the removing owner, made inline or by `move_grader_slot` runs whose payload carries the actor; a run payload without one records nothing.
- The classroom picker's Gitlab step, which accepts a person's pending Gitlab-course memberships on a page load (never on a HEAD request), writes one row per membership it accepted, for the person (`web:roster.gitlab_accept`; the loader manifest's `CHANGING_LOADERS`, in `apps/webapp/app/routes/__tests__/webLoaderAudit.manifest.test.ts`).

### Tokens and regrade requests

- Recorded by the token service, after the ledger transaction commits, each taking the actor and answering `audit`:
  - `token.grantTokens`: TOKEN_GRANT / CREATE on the new transaction (`student_id`, `amount`); MCP `token_grant`, and the web grant form's `assign_tokens_to_student` runs, one row per student, for the `auditActor` each payload carries.
  - `purchaseExtensionHours` / `purchaseQuizExtensionHours`: TOKEN_PURCHASE / CREATE (the submission or quiz assignment, `hours`, `amount`, and `student_id` when the actor is not the payer); the student Assignments page and MCP `extension_purchase`.
  - `cancelPurchase`: TOKEN_TRANSACTION / UPDATE on the cancelled purchase, `event: 'purchase_cancelled'` (the student, `refund_transaction_id`, the refund's `amount` (positive) and `hours` (negative, as on the refund's ledger row)); `api.$operation` `cancelTokenTransaction`.
- A repo regrade request is recorded by `regradeRequest.create` (REGRADE_REQUEST / CREATE, `git_repo_assignment_id`) in the `request_regrade` run, for the `auditActor` its payload carries. The web form and MCP `regrade_create` both pass one; the run's output carries `audit` beside the request's fields, which the MCP reads for `audit_incomplete`; a returned request without `audit` counts as a missed row.

### Settings

- Recorded by the settings services, after the save and only when a column changed, each taking the actor and answering `audit`:
  - `classroom.updateClassroomSettings` / `updateSettings`: SETTINGS on the classroom, settings and the classroom's name in one row. The gradebook's final-grade release keeps its GRADES row and tool names.
  - the grading scale: `emojiMapping.saveEmojiMapping` / `deleteEmojiMapping` / `replaceScale`, `letterGradeMapping.save` / `delete` / `replaceAll`.
  - `contentDelivery.bumpContentKeyVersion` (CONTENT_SETTINGS).
  - `orgRepoSettings.updateOrgRepoSettings` (REPO_SETTINGS, once GitHub applied it).
  - the class site: `site.validateAndClaimSubdomain`, `upsertSiteSettings`, `setCustomDomain`, `clearCustomDomain`, `deleteSiteForClassroom` (SITE_SETTINGS).
  - tags: `organizationTag.findOrCreate` / `deleteInClassroom` (TAGS).
- A settings row names the changed columns in `fields`, and carries their new and old values (`values`, `previous`) only for the columns that `SETTINGS_AUDIT_FIELDS` (`packages/services/src/classmoji/settingsAudit.ts`) lists as safe scalars, and only when the value has the column's shape.
- A scale's emoji and letter grade are always recorded, without control characters and cut to the length the web accepts.
- Every other column, a column added later included, is recorded by name only: a key or code with `<field>_set` / `<field>_cleared`, the Ask Moji instructions with `instructions_length`.
- Test: `packages/services/src/classmoji/__tests__/settingsAudit.test.ts` fails until each column of the settings models is classified, and checks that credential-like columns are secret.

### Coursework structure

- Recorded by its services, one row after each change and only when something changed:
  - modules: `module.create`, `updateForClassroom`, `deleteById`, `setPublished`, `setPublic`, `addItem`, `removeItem`, the moves and reorders, and `assignment.reorderInModule` / `moveToModule`. A reorder names the rows that moved and their new places, bounded (`orderAudit.ts`).
  - teams: `teamAdmin.*`, and a student's own team through `teamAdmin.createStudentTeam` (whose row `team.createWithMembershipAndTag` writes) and `teamMembership.addMemberToTeam` / `removeMemberFromTeam`. Member rows carry the affected user ids; a member removal the provider ran is recorded even when no team row went (`removed: false`); a create or rename whose Github team took the class-specific name carries `class_specific_name: true`; a rename or a member change made in Classmoji only, because the team has no Github team of its own, carries `provider_skipped` (`not_own`: not linked, no stored id; `gone`: deleted on Github or can't be reached), a student's own join or leave included (which carries `unreachable` when the check for its Github team failed); an add of several members whose Github team went partway through, after some logins reached it, also carries `provider_skipped_user_ids`, the members it added in Classmoji only; an add of members named by user id carries `failed_user_ids` for those that failed, and `no_git_account_user_ids` for those added with no git login on the classroom's provider (in Classmoji only, with no provider call; `succeeded` and `failed` list logins, so these members appear only by id); a member removal that removed nothing in Classmoji and skipped Github writes no row; a delete on the provider of a team not linked to a Github team carries `provider_team_left: true`; a rename is decided from the stored name and slug its write replaced, read under the team row's lock, and a rename to the name the team has writes none. A delete on the provider carries `provider_repos_deleted` and `provider_repos_left` (counts by reason); one that stops after it deleted something on the provider is still recorded, with `partial: true`, `step_failed` (a code), what it did there and `provider_repos_not_reached`, and its error is then thrown as it came, the local rows kept.
  - repositories: `repository.create`, `update`, `updateFromForm`, `deleteById`, `deleteIfUnprovisioned`, `autogradingTest.replaceForRepository`, `HelperService.deleteRepository`, `repoAnalytics.linkContributor`. An edit records the changed columns old and new, a description by name and length.
- The web's repository delete (`repository.deleteById`) removes the repository with everything under it in Classmoji and records counts of what it removed (feedback texts as `submission_feedback`); the MCP's `repo_delete` (`deleteIfUnprovisioned`) deletes only a repository with no student repositories.
- The two calendars write the same CALENDAR rows from one builder (`utils/calendarAudit.ts`).

### Page and deck content

- Recorded by its services where the MCP and the pages or slides app share one, each taking the actor: `pageContent.acceptPreview` / `resolvePreviewConflicts` / `discardPreview` / `uploadPageAsset`, `acceptDeckPreview` / `resolveDeckPreviewConflicts` / `discardDeckPreview`, and `slideService.createSlide` / `deleteSlide`.
- What they record (PAGES or SLIDES):
  - a merge into main: `outcome: 'merged'`, or `'no_changes'` when the provider answered that main already held the preview (Github's 204, Gitlab's empty compare). A merge without a merge commit sha, as a Gitlab fast forward, is `merged`.
  - a deleted preview branch, a committed page file, a created or deleted deck with its title.
  - none for a conflict or a branch already gone; an accept's own branch cleanup and a failed apply's pass `null`.
- A deck merge whose commit stands when a later step throws (reading the merged deck, regenerating `index.html`, recording the save) is still recorded, with `step_failed` naming that step (a code), and the step's error is then thrown as it came. The page merges have no such step.
- Every merge row lists its conflict picks through `auditResolutions` (`@classmoji/services/audit-label`: at most 100, each id bounded, and `resolutions_count`), on the services, the editors' live accepts and the MCP alike.
- A preview accepted into a LIVE document goes through collab, and its caller writes that row (MCP `page_preview_accept` / `deck_preview_accept`, the editors' `preview-accept`).
- The pages and slides apps write their other changes through their funnels (`pages:` / `slides:` tools): a saved version's request, title, width, cover, visibility, renames, copies, file and link slides, themes, snippets, deck images, and a live accept, which is recorded once the live document has it even when deleting its branch then fails, with `preview_kept`.
- A git editor's save that made a commit is one UPDATE row (`pages:page.save`, `slides:deck.save`): `fields: ['content']`, `new_sha`, `commit_sha`, `committed_to: 'main'`, `expected_sha` only when the token sent is a git sha, and the picks and the folded-in count of a merged save, as MCP `page_content_apply` / `deck_apply` record a git apply. A deck save whose recording of its commit then throws still writes it, with `step_failed: 'record_commit'`, through `saveDeck`'s `onCommitted`. None for a save refused or reported as a conflict.
- A live document's commits are the `content-checkpoint` run's COLLAB_CHECKPOINT rows, never a row per keystroke.
- A title CHANGE is recorded by its field name only; a create row carries the title, bounded.
- A cover is named only by a `media://<uuid>` reference or a relative repository path whose segments are only letters, digits, space, `.`, `_`, `-`, `(`, `)` joined by single `/` (an allow-list: not rooted, no `..`, at most 300 characters). Anything else, protocol-relative and `data:` values included, is recorded as `external` (and `prior_external`); another outside address by its host or as outside.

### Media

- Recorded by the media service, each taking the actor:
  - `media.completeUpload`: MEDIA / CREATE (`filename`, `size`, `ref`), only for the call that makes the file READY.
  - `media.deleteMedia`: MEDIA / DELETE, only for the call whose tombstone lands, written as soon as it lands, before the storage cleanup.
  - `media.abortUpload`: MEDIA / DELETE with `aborted: true`, only when it tombstones an agent upload still STAGING, whose start the MCP recorded.
- A file name is recorded without control characters and bounded (`auditFilename`, `@classmoji/services/audit-label`), which the MCP's own file rows use too.
- The shared handlers (`@classmoji/auth/media-http`) pass the caller from `auditActor` (`@classmoji/auth/audit-actor`, which the webapp's `~/utils/auditActor.server` re-exports) under the surface of the app that mounts them (each app's route file re-exports its own copy: `web:`, `pages:`, `slides:`). MCP `media_delete` passes its own.
- In those shared web, pages and slides handlers, starting and signing an upload write none, and neither does aborting a browser upload (UPLOADING).

### Classrooms, quiz attempts, dispatches

- A new classroom's first row is CLASSROOM / CREATE in it, for its creator as OWNER (`web:classroom.create`).
- A new quiz attempt's is QUIZ_ATTEMPT / CREATE (`web:quiz.start` / `web:quiz.restart`); the attempt timing actions write none.
- Dispatches that queue a run (autograde, the Github project backfill, the Gitlab webhook repair, an import retry) write one row with counts once the run is queued, except an autograde or project backfill whose count is 0 (the run has nothing to do; an unknown count is still recorded).
- A batch import's setup writes one only when it made the content repository (REPOSITORIES / CREATE on the classroom, `content_repo_created: true`).
- An analytics refresh (a snapshot recomputed from the provider) writes none.

### Class-to-class import

- Once the `ImportJob` reaches COMPLETED or FAILED, `classroom-import` writes ONE IMPORT_JOB / UPDATE row on the job, in the classroom imported into (never the source, where the importer may be a TEACHER), with `event: 'import_finished'`.
- Its data comes from `importFinishedAuditData` (`@classmoji/services/import-progress`): `status` (`completed`, `partial` or `failed`), `source_classroom_id`, `counts` per kind, the warning count and how many are notes, and for a failure the `failed_phase` (a coarse phase name, or `start`). Never titles, warning or error text.
- `partial` means completed with an item that failed or was skipped; a note such as the API keys not being copied (`isImportNote`) is not one.
- It records for the `auditActor` its payload carries (the create flow's `web:classroom.import`, the retry's `web:import_job.retry`), and as a system row (with `requested_by`) when it carries none.
- One row per attempt, none for the phases. The lexicon's terms (the `import-lexicon` phase) are counted in it as `lexicon_terms` (copied and adopted). That phase writes no row of its own, `LEXICON` or other, and neither does the modules phase when it fills in the copied terms' modules (`placeImportedTermModules`).
- A job the create request itself ends FAILED (no worker configured, or the hand-off threw), or a retry whose run could not start, gets the same row from that request. A retry clears the job's `phase`, so an attempt that stops before any phase reads `start`.
- An import with nothing for the background (no template copies, pages, decks or modules, and no lexicon from a source that has terms) makes no job and writes no such row. When the commit cannot read the source's term count, the lexicon phase runs, so that import makes a job.

## Classroom deletion

- A classroom deletion (`classroom.deleteById`, the Gitlab create rollback through it, the sandbox sweep) saves its platform row in one transaction with the delete, all or nothing: a row that cannot be written leaves the classroom in place.
- Those transactions run up to 10 minutes (`CLASSROOM_DELETE_TX`); a large classroom's cascade takes far longer than Prisma's 5 s default.
- The sweep deletes in chunks of a few sandboxes, one transaction and one row per chunk. A chunk that fails is retried one sandbox at a time once every chunk has had its turn (its own transaction and row, a 2-minute limit), so only a sandbox that fails alone is logged and left for the next run.
- The sweep starts nothing once its 14-minute budget is nearly spent (the task stops at 15).
- Each limit is also the transaction's `statement_timeout`, since Prisma checks its own only between statements.

## Staff reads

- Web: a loader that shows staff other people's data writes one VIEW row through `recordView` (`apps/webapp/app/utils/viewAudit.server.ts`), after its gate and awaited, with the MCP row's resource type for the same data, `tool: 'web:<area>.<view>'`, and ids and counts only.
- The screens that write one: students, a student report, a staff member, teams and a team, the token ledger, the gradebook (its view, CSV export and submission panel), the grading queue, an assignment's and a repository's submissions, a submission and its analytics, regrade requests, the contributions CSV, a quiz and a quiz attempt, Ask Moji insights and exchanges, the LMS roster and grade sync state (Gradebook → LMS), and the owner's (`web:dashboard.view`, GRADES) and teaching team's (`web:dashboard.grading`) dashboards, which write theirs once their deferred data is read.
- A prefetch is recorded like a load (the browser may hand it to the navigation); a HEAD request is not.
- A person's own data is not recorded.
- MCP: a read tool or resource that returns other people's data declares `auditRead` (every call, or with a `when` for its staff branch only), or writes its row in the handler through `recordReadView`, which `auditRead` also uses; the row carries `via: 'mcp'` and `client_id`.
- Tests: `apps/webapp/app/routes/__tests__/webLoaderAudit.manifest.test.ts` (below), `apps/mcp/src/mcp/__tests__/readAudit.manifest.test.ts`.

## Manifests

Each manifest reads code from disk, comments left out, and fails for an unclassified entry, for an entry that no longer exists, and for code that does not reach the writer its entry names. A manifest does not check what a row contains: that is each service's own test (`settingsAudit.test.ts` for settings columns, for example), and a new row has none until its author writes one.

- **Web actions**, `apps/webapp/app/routes/__tests__/webActionAudit.manifest.test.ts`:
  - each (route, intent) is read from disk (a folder's `route.*` or `index.*`; re-exports, `export *` and `export { x as action }` followed to their source; every module that exports an action must yield one with at least one intent) and is `service:`, `route:`, `task:` or `exempt:` (with a reason).
  - the test reads each intent's own code: its part of the body that dispatches it, with the local functions that part calls (a file its entry's `WRITER_IN` names, for a writer kept elsewhere).
  - a `service:` intent must call its service, pass an actor built by `auditActor(…)` that it can see (its own, or one built before the dispatch that it does not redeclare) and write no row itself.
  - a `route:` one must reach the funnel and name its tool (in its own code, or in the `WRITER_IN` file's function it calls).
  - a `task:` one must start that run (by id or by the task's export) and hand it an actor.
  - an `exempt:` one must write no row and build no actor.
  - a local audit wrapper or actor counts only where the intent calls or uses it.
- **Pages and slides actions**, `apps/pages/tests/unit/actionAudit.manifest.spec.ts` (with the route files `app/routes.ts` names) and `apps/slides/tests/unit/actionAudit.manifest.spec.ts`:
  - the same reader and checks (`@classmoji/utils/testing/route-actions` and `/action-audit`, test support only).
  - a `both:` entry is a service row and a route row, on separate paths or for separate facts (a live and a git accept; the cover upload's file and cover on one request).
  - an action that hands its request to a handler module is checked in that module.
  - the Express handlers and socket events outside the routes are a hand-kept list checked against the server files.
  - the slides manifest also requires every route row to name a `slides:` tool.
- **Web loaders**, `apps/webapp/app/routes/__tests__/webLoaderAudit.manifest.test.ts`:
  - covers only the webapp's loaders whose route id is in the `admin`, `teacher` or `assistant` namespace or is an API route (`api.*`); a /teacher or /assistant re-export shares its source's entry.
  - classifies each as `view:` (with its tool), `own:` or `none:` with a reason, and checks each loader's code against its entry.
  - it does not cover loaders elsewhere in the webapp (except the hand-kept `CHANGING_LOADERS`, which must write a change row under their tool and skip a HEAD request), nor any loader of the pages or slides app: a staff read added there has no manifest.
- **MCP writes**, `apps/mcp/src/mcp/__tests__/writeAudit.manifest.test.ts`:
  - every write tool writes its own row (`tool`), a service writes it for the actor the tool passes (`service`), both (one mode each, e.g. `submission_late_override`), or it is exempt with a reason.
  - the test reads each handler's source and fails for an unclassified tool, for a handler that does not call the writer its entry names (a service by its `<object>.<function>` call), and for a service-written entry whose handler also writes the row itself.
- **MCP reads**, `apps/mcp/src/mcp/__tests__/readAudit.manifest.test.ts`: every read tool and resource is `audited`, `staff`, `handler` or `none`, and its `auditRead` declaration must match.
- **Tasks and webhook events**, `packages/tasks/src/__tests__/systemAudit.manifest.test.ts` (see System rows).
- **Settings columns**, `packages/services/src/classmoji/__tests__/settingsAudit.test.ts` (see Settings).
- **Grade passback queue**, `packages/services/src/classmoji/__tests__/ltiGradeQueue.manifest.test.ts`: not an audit manifest, but read the same way. Every write to a table a gradebook score reads (grades, submissions, quiz attempts and waivers, token hours, the emoji scale, late-penalty settings, team memberships, page section checks; updates to assignments and quizzes; repo deletes) is attributed to its function and classified `queues` (it calls a `queue…` function after its write), `callers` (it writes in its caller's transaction, and each named caller queues) or `exempt` with a reason.

## apps/admin

- apps/admin is the other way round: its platform row is written first, or in one `prisma.$transaction([...])` with the change it records, and the action happens only if it was.
- The content-delivery switches write their row in one transaction with the change.
- The Gitlab instance switches hand `gitlabInstance.approve` / `reject` / `setDisabled` / `updateCredentials` the row, which they save in one transaction with the change; a credentials row names that a secret was set, never the secret; `approve` leaves the row out when the instance was already approved.
- Ops → LTI hands each `@classmoji/services/lti` change (platform create, edit (how many installs it unapproved and moved, at most `PLATFORM_EDIT_AUDIT_IDS` ids of each, and how many users' launch sessions it ended) and switch; install approve, switch and delete; course-link approve (with the other classes' pending links it removed), reject and switch) and `createToolKey` its row, saved in one transaction with the change (`lti.*` actions); a request that changes nothing writes nothing. Rows name ids, codes and counts: never a launch, a name, a URL or a key. The installs and course-link lists name LMS users, so their loads write `lti.installs.view` / `lti.course_links.view` first.
- Change address (a person's page) writes `address.support_change.issue` (the admin, the person's id, `data: {}`: never the address) before the confirmation link is sent; no row, no link. The person's confirmation writes their own `address.support_change.confirm` in the transaction that stores the new address; no row, no change.

## From the feature sections

Rows that belong to one feature. The rules a gate or feature author must follow stay in `AGENTS.md` beside the feature; this is the record of what each one writes.

### apps/admin: reads of people's data
- Every read writes a `platform_audit_logs` row before the data goes out, awaited, so a load whose row cannot be written fails (`apps/admin/app/utils/audit.server.ts`). None for a HEAD request.
- A person or classroom page: `user.view` / `classroom.view`, once per admin, target and 10 minutes.
- The people and classrooms lists and Home: `people.list.view`, `classrooms.list.view`, `home.view`. One per load, with counts and the filter's shape; a search is recorded by its length only. A load with a search shares one row per admin, UTC minute and view (every filter but the search), which holds the last load's data and counts `loads`.
- The ⌘K search: `search.view`, at most one per admin and UTC minute, counting `queries`; no text, no results.
- The search-sharing rows and `search.view` both upsert on an id from `deterministicAuditId` in `@classmoji/services/audit` (`ON CONFLICT DO UPDATE`).
- CSV exports: `export`, instead of the list's row.
- The activity log's default list hides these views (`VIEW_ACTIONS`; its Page views tab shows them), and Home's feed leaves out the list and search ones.

### Access refusals at the gate
- A denied attempt by a signed-in user is logged as ACCESS_DENIED in the classroom: a member's with their role and the call's details.
- Someone who holds no role there gets one row per person, classroom and UTC day (`audit.recordNonMemberRefusal`: null role, resource `CLASSROOM`, `data: { reason: 'not_classroom_member', tool: 'gate' }`, nothing from the request); later refusals that day raise `count`.
- A check the person did not ask for records nothing at all, a member's refusal as well as a non-member's (`recordRefusal: false`: the content route's deck rows of classrooms the request was not authorized against).
- The content route also passes `recordNonMemberRefusal: false` for the deck rows of the classrooms it was authorized against, whose members' refusals it records.

### Submission feedback
- The service writes one GIT_REPO_ASSIGNMENT / UPDATE row per change, none when the text is unchanged: `field: 'feedback'`, `cleared`, `length`, `previous_length`; never the text. Tool `web:submission_feedback.save` or `submission_feedback_update`.
- Delete rows of a submission or repository count the feedback texts they took (`submission_feedback_count`; see the grading and repository rows above).
- A submission-mode change off ISSUE that names no feedback place moves ISSUE to IN_APP in the same write, and the assignment's own update row lists both fields.
- The web refuses a feedback write under View as (recorded `impersonating`), and so does the MCP tool for a token minted under View as.

### File upload submissions (hand-ins)
- The service writes ASSIGNMENT_SUBMISSION rows for every change: a hand-in (`event: 'handed_in'`: file and upload counts, the notes' length, `team_id` for a team's), a grade, feedback (its length, never the text) and a late waiver; none when nothing changed. A file name is never recorded.
- Comments record ASSIGNMENT_SUBMISSION rows on the comment's id: ids and the length, never the text; `team_id` for a team's thread.
- Starting an upload (`api.handin-upload`) writes no row: nothing is handed in until the submit names the upload.
- Staff reads write one VIEW row each: the list or one submission (`web:handins.view`, `web:handins.submission`), the staff and assistant dashboards' count of work waiting for a grade (`web:dashboard.handins`, when there is any), a file download (`web:handins.file`) and a student's or team's comment thread (`web:handins.comments`). A person's own hand-in, files and thread write none. Under View as they do: the student page (`web:handins.own`), a download and the thread each write one.
- The staff page records a refused grade of the caller's own or own team's hand-in as `self`.
- A class made for students without a git account carries `students_use_git` in its create row; turning it off for good writes a SETTINGS row with the count of students sent back to pending. The refusal for a class with an LMS course link writes no row. A student joining such a class is recorded `outcome: 'joined'`, `without_git: true`.

### Page comments
- Writes record `page_comment` / `page_comment_reaction` / `page_comment_thread` rows: ids and body length, never the text.
- An owner's or teacher's delete of someone else's comment is recorded as `moderated`.
- Reads are not audited.

### Lexicon
- Term writes (MCP `lexicon_term_create`, `lexicon_term_update`, `lexicon_term_delete`; pages `/api/lexicon` `create` / `update` / `delete`, `tool: 'pages:lexicon.create'` / `'pages:lexicon.update'` / `'pages:lexicon.delete'` from `auditActor`) record CREATE / UPDATE / DELETE rows on `LEXICON` through the service (`recordForActor`): ids, field lengths and counts; a create row carries the term, bounded. Never the definition or example text.
- A class-to-class import records no `LEXICON` rows for the terms it copies or adopts, the modules it fills in on them, or the `lexicon_term_uses` it builds: the job's one `import_finished` row counts the terms (Class-to-class import).
- A delete row counts what went with the term: `used_on_pages`, `knows_removed` (its "Know it" ticks) and `related_terms_updated` (other terms whose "See also" it left).
- "Know it" (`lexicon_know_set`; pages `/api/lexicon-know`, `tool: 'pages:lexicon.know'`) records CREATE / DELETE only when the tick changed, as section ticks do.
- The pages Define search (`GET /api/lexicon`, the teaching team's own class content) is not audited. A reader page's cards carry no row of their own: under View as the page's one `page_reader` VIEW row covers the viewed user's "Know it" state on them.
- The pages Lexicon page (`/:classroomSlug/lexicon`) is not audited for a user's own load. Under View as a (non-HEAD) load that carries the viewed user's ticks writes one VIEW row through `recordAudit` (resource type `LEXICON`, the classroom id as resource id, `tool: 'lexicon_page'`, `via: 'web'`, the viewed user's accepted role, `term_count`), after the read; a failed write does not fail the page. A signed-in non-member opening it gets the standard daily non-member row. An LMS learner's launch session on its own classroom's Lexicon page is a student there: no row for its load, its "Know it" ticks recorded as any member's, and a term write refused as any student's (`role`).
- `lexicon_list` is not audited (class content plus the reader's own ticks), except under View as: a list that carries the viewed user's ticks writes one VIEW row (resource type `LEXICON`, the classroom id as resource id, `tool: 'lexicon_list'`, the viewed user's accepted role, `term_count` = the number of terms returned, and the module id; never the search text).
- Refusals (ACCESS_DENIED, through the MCP registry): a write under View as (`impersonating`); a pending invite writing a term or ticking "Know it" (`role`, `INVITE_NOT_ACCEPTED`); a term write in a LOCKED classroom (`classroom_locked`; `lexicon_know_set` is allowed while LOCKED); a term, module or "See also" id of another classroom (`other_classroom`, answered as a missing one).
- A page write adding a mark of another classroom's term is recorded the same way (`other_classroom`, answered as an id of no term): MCP `page_content_apply` (`UNKNOWN_TERM`), and the pages saves and cover (`recordRefusal`, `tool: 'pages.edit'`, the 422 `notWritable` answer). An id of no term records nothing.
- Pages refusals (`recordRefusal` / `recordMutationRefusal`, `tool: 'pages.lexicon'` for `/api/lexicon`, `'pages.lexicon.know'` for `/api/lexicon-know`): a caller who is not the accepted teaching team defining a term, or not an accepted member ticking (`role`); View as (`impersonating`); a term write in a LOCKED or UNPUBLISHED classroom (`classroom_locked` / `classroom_unpublished`, from `recordMutationRefusal`; a tick only in an UNPUBLISHED one, `classroom_unpublished`); a term, module or "See also" id of another classroom on `/api/lexicon` (a delete's term id included), a term id on `/api/lexicon-know` (`other_classroom`, answered as a missing one). A signed-in non-member of the page's classroom gets the daily non-member row. Nothing for a draft page the caller may not open (a 404), a request another site set off (a bad origin; on the GET, `Sec-Fetch-Site`) or invalid input. Each row carries the accepted role, or the pending one when there is none.
- Each MCP refusal row carries the role the lexicon viewer read (the accepted role, or the pending one when there is none), except a View as refusal and the registry's own LOCKED gate, which carry the registry's role.

### LTI launches
- A learner launch writes its rows in the link's classroom, after its transaction, with the learner as their own actor (STUDENT, `lti:launch`), on CLASSROOM_MEMBERSHIP: CREATE when it creates the membership (`course_link_id`, `new_account`); UPDATE when it accepts a pending one (`course_link_id`, `has_accepted_invite: true`). A Test Student launch adds `test_student` and the platform's acting field to either, and a Test Student launch that writes neither writes a VIEW row with them, so every Student View launch that opens the test student names the staff member it acts for. A Student View in a browser signed in as the class's accepted staff lands as their staff launch: it opens no test student and writes no row. Any other repeat launch writes none.
- A staff launch that changes the course link's grade or roster endpoints writes a system row, LTI_CONNECTION / UPDATE on the link (`lti:launch`; `kind: 'course_link_endpoints'`, and `lineitems` / `memberships` each `set`, `cleared` or `unchanged`, never a URL), only when its conditional write changed the row.
- A launch refused at the continue step by the class's status (`class_not_open`: a staff launch into an UNPUBLISHED class, a learner launch into one closed to them) writes one ACCESS_DENIED row in that classroom for the browser's signed-in user (`lti:launch`), only when the person refused is that user (the staff launch's, or the user the learner launch opens): under their highest accepted role there, else the gate's per-day non-member row. A signed-out or confined browser, another person's learner launch in that browser and a Student View refused for the test student write none (one in a browser signed in as the class's accepted staff lands as their staff launch, under the staff entry rule); View as never reaches the step (the launch answers it with its own notice).
- A course bind writes LTI_CONNECTION / CREATE for the binding OWNER (`lti:bind`; `kind: 'course_link'`, the platform id, the requested learner-accounts mode). A bind refused to a classroom the screen offered, for the user the screen was issued to, writes one ACCESS_DENIED row in that classroom (`lti:bind`): reason `not_owner` or `class_not_open` for a signed-in member, the gate's per-day row for a non-member. A bind posted under View as is refused and writes nothing (View as never gets a bind screen). A state conflict (the course bound or the mode set meanwhile, the connection switched off), a mode the screen did not offer, a classroom it never offered, and a screen posted by anyone but its user (a browser since signed in, or viewing, as someone else) write nothing.
- A confined launch session refused in another classroom gets that classroom's per-day non-member row: from the classroom gates (`assertClassroomAccess` reads it as holding no role there), the pages host's page loader (`pages.view`), which reads it as signed out but records its user, the Lexicon page and the lexicon APIs (`/api/lexicon`, `/api/lexicon-know`), which read it as holding no role there, and the slide gate (`assertSlideAccess`), which opens a public deck to it as to anyone and records its user when it refuses.
- The first launch that proves an install writes a PlatformAuditLog `lti.install.prove` (the platform id and how many pending installs it removed).
- A refused launch writes no row: there is no classroom actor yet. The server logs `[lti] launch refused: <code>`, never a claim.
- The framed launch's platform-storage pages, its frame checks (`/lti/frame-check`) and `/lti/resume` (the new-tab rerun of a framed launch) write no row: they carry the launch to its next step and change nothing of a classroom's.
- A frame check whose cookie did not come back ends that launch's own session and writes no row, by the maintainers' decision: opening, refreshing or ending a launch session (replaced, switched off, signed out) writes no row of its own. The rows around it stand: the launch's membership and Student View rows, and those of an unlink or a pairing undo that ends sessions.
- A deep-linking response writes LTI_CONNECTION / CREATE on the course link for the person who picked (`web:lti.deep_link`, OWNER or TEACHER; `items`, `page_ids`, `deck_ids`, `quiz_ids`), once the response is signed and before it is posted to the LMS: from `/lti/deep-link-response` when the picker posts it, from `/lti/deep-link-finish` (the LMS frame's Finish, under the picker's user and role) when the request came framed. Recording the picks for the frame's Finish writes none. The picker's refusals of a signed-in browser are ACCESS_DENIED (`web:lti.deep_link`): `impersonating`, `role` (an ASSISTANT or STUDENT), `class_not_open` (archived or example), `classroom_locked` and `classroom_unpublished` (a TEACHER), and the gate's per-day row for a non-member. A refused deep-linking request writes no row, as a refused launch does.
- `/lti/embed` (a Coursera plugin item's frame) writes no row, by the maintainers' decision. It reads only the learner's own launch session, and the frame's copy of it that it makes (`frameCopyOf`) is a second session row of the same learner, for the same classroom and course link, with the same expiry, ended with the session it copies. The Coursera plugin download (`web:settings.lti.plugin`) writes none either, since the zip holds only what the course link screen shows; its refusals are recorded as the screen's are (`impersonating`, `feature_off`, `other_classroom`, and `role` for an OWNER whose invite is not accepted). The LTI setup screen (`web:settings.lti.view` on its load, not on HEAD; `web:admin.settings.lti` on its actions) and the MCP LTI setup tools record a pending OWNER's refusal as `role`.
- Registering an install writes LTI_CONNECTION / CREATE for the OWNER (`web:settings.lti.register`, MCP `lti_install_register`; `kind: 'install'`, the platform id, and `canvas_host_set: true` for a Canvas install), only when it made the row. The Canvas address the owner typed is never in the row: it is typed text, and apps/admin shows it on the install. Withdrawing one writes DELETE (`kind: 'install'`).
- Lifting a launch block writes STUDENT_ROSTER / DELETE on the person (`data { user_id, launch_block: 'lifted', rows }`), from `ltiBlock.recordLift` after the commit and only when rows were deleted: `web:students.lift_block`, `roster_block_lift`, the roster add (`web:students.add`, `roster_add_student`), and invite claims (`web:roster.invite_email` / `web:roster.invite_token`, for the STUDENT). An invite claim honours only an invite sent after the person's removal; a stale one claims and records nothing.
- Writing a removal's block writes STUDENT_ROSTER / UPDATE on the person (`data { user_id, launch_block: 'written', rows }`), from `ltiBlock.recordBlockWrite` once the block commits and before the removal run is started, only when rows were written (`web:students.remove`, `roster_remove_student`). A run that fails or is never started leaves the block in place, on record; the run's own STUDENT_ROSTER / DELETE row says the removal happened. A removal naming the owner's student view is refused by the block write before anything is written (`test_student`; on the undo's "remove", `not_removable`): invalid input, no row. A member of the teaching team removed as a student gets the block and its row like anyone; the block takes effect once they hold no staff row in the class, and that moment writes no row of its own (the staff removal's row records it).
- **Classmoji-accounts mode.** A link's confirm (the sign-in path's `confirm`, the create path's one-step `code/verify`) writes LTI_CONNECTION / CREATE on the learner as their own actor (`lti:link`; `kind: 'pairing'`, `user_id`, `course_link_id`, `staff`), with their highest role there for a staff user, who gets no membership. The membership it creates writes CLASSROOM_MEMBERSHIP / CREATE as a launch's does, `via: 'link'` (`lti:link`), and a Join `via: 'join'` (`lti:join`), a staff-powered linked account's Join included (its STUDENT row, the same row as a learner's). The Join screen's "This isn't my account" writes LTI_CONNECTION / DELETE on the account (`lti:join`, STUDENT; `kind: 'linked_account'`, `reason: 'not_mine'`) only when it deleted the Account. Codes, notices and refusals on the link screen write no row: there is no classroom actor yet.
- Undoing a pairing writes LTI_CONNECTION / DELETE on the person, after the commit, through the pairing service (`ltiPairing.undoPairing`, for the caller's actor): `web:students.undo_lti_link`, `web:students.undo_lti_link_remove`, MCP `lti_pairing_undo`. `data`: `kind: 'pairing'`, `user_id`, `removed`, and counts (`keys`, `course_identities`, `grade_targets`, `roster_matches`, `ended_sessions`, `key_blocks_cleared`: the LMS logins' block rows there written for the user it unlinks); never the LMS user key. No undo or report deletes the user's own block row, and the learner's report deletes no block row. "Undo and remove" adds the removal's block row (as a roster removal), and the removal run writes its own. A TEACHER is refused and recorded; an OWNER whose invite is not accepted is recorded as `role`; a classroom not in Classmoji-accounts mode is recorded as `feature_off`.
- The learner's report writes LTI_CONNECTION / DELETE on themself (`lti:report` from the launch's account menu, STUDENT; `web:settings.lti_report` from the account page, with their role in each classroom), `reported: true`, `linked_account: 'deleted' | 'kept'` and the same counts. The account page's report also writes a PlatformAuditLog `lti.linked_account.report` (the user acting on their own) when it deleted the Account, which belongs to no classroom. The OWNERs' bell notice (`LTI_PAIRING_REPORTED`) is not an audit row.
- A platform admin's undo (apps/admin, every classroom) writes PlatformAuditLog `lti.pairing.undo` in the change's transaction (`classroom_ids`, `ended_sessions`, `linked_accounts`, `key_blocks_cleared`): no row, no undo.
- A learner-names change is a settings row (`web:settings.general.learner_names`, MCP `classroom_settings_update`), old and new mode.

### LTI gradebook sync
- The `gradebook_sync` switch writes LTI_CONNECTION / UPDATE on the course link for the OWNER's actor (`web:settings.lti.gradebook_sync`, MCP `lti_course_link_update`; `kind: 'course_link'`, `field: 'gradebook_sync'`, `value`, and `started` (whether the course sync it starts was taken) when turned on), only when the value changed; turning it off deletes no target.
- A staff match (`ltiGradebook.matchRosterMember`: confirm, pick, undo) writes LTI_ROSTER / UPDATE on the student (`resource_id` the user matched, or the one unmatched: for a held conflict, the student staff's match set aside) for the caller's actor (`web:grades.lms.match`, MCP `lti_roster_match`; `kind: 'roster_match'`, `course_link_id`, `member_id`, `change`, `previous_user_id` when it replaced someone, the set-aside student included, and `key_blocks_cleared` when it freed the row's LMS login of blocks written for students no row here names for it any more), only when the match changed or the same student picked again freed the login. Never the LMS name or email. A change that picks the caller, or to a row that names the caller (matched, proposed, or a conflict's candidate), is refused before any other check of the student and recorded as ACCESS_DENIED with reason `self`. In an LMS-only classroom, a pick of anyone but the launch-only account the row's key opened the class as is invalid input (`launch_paired`): no row. Every change's rows and refusal rows carry the accepted role the screen and the tools read (`rosterViewer`).
- A sync request (`ltiGradebook.requestCourseSync`) writes LTI_ROSTER / UPDATE on the course link (`web:grades.lms.sync`, MCP `lti_course_sync`; `kind: 'course_sync_requested'`, `course_link_id`) once Trigger took the run. It runs at most once a minute per link (the `course_sync_request` limit): a repeat inside the minute is answered `repeated`, starts nothing and writes none, and a request Trigger refused gives its turn back. The run itself writes the system row above.
- A removed column made again (`ltiGradebook.remakeColumns`) writes LTI_ROSTER / UPDATE on the course link (`web:grades.lms.remake`, MCP `lti_course_sync` with `remake_column_ids`; `kind: 'columns_remade'`, `course_link_id`, `assignment_ids`, `sync_started`) once the column rows are gone, whether or not Trigger took the sync it starts (that start takes no turn of the once-a-minute limit). A refused request changes nothing and writes none.
- Reads of the roster and the sync state are staff reads of students' data: one VIEW row per load on the web (`web:grades.lms.roster`, LTI_ROSTER; `web:grades.lms.sync_state`, LTI_GRADE), and one written in the handler of MCP `lti_roster_list` (LTI_ROSTER) and `lti_grade_sync_status` (LTI_GRADE), each as the accepted role `rosterViewer` reads. The handler writes it through `recordReadView` (`apps/mcp/src/mcp/audit.ts`), the writer `auditRead` uses, so it is the same row with `via: 'mcp'` and `client_id`, and fails open as the web's `recordView` does: a failed write is logged and the answer stands. Both surfaces build the row with `ltiGradebook.gradebookReadAudit`: the classroom as `resource_id`, and only the filters asked for, ids only when they are uuids (`course_link_id`, `assignment_id`), `match` only from its closed list, `refused_only: 1`.
- Refusals: a pending invite is recorded as `role` (web and MCP); an action under View as as `impersonating` (on the web the reads answer under View as, their VIEW rows carrying `impersonated_by`; the MCP refuses every LMS roster tool under View as, reads included, recorded as `impersonating`); a sync or a column made again on a course that does not sync, or a column made again with gradebook sync off, as `feature_off`; a row or course link of another classroom as `other_classroom`; a LOCKED classroom's refusal is the mutation gate's.

### The MCP's OAuth
- A consent approval that issues a code writes a PlatformAuditLog row (`oauth.consent.grant`).
- The admin on audit rows written during a View as turn comes from the Ask Moji token minted under View as.
- A PlatformAuditLog `oauth.catch_up.run` (no actor; per-table counts and the run's time window) records a `--write` run of the one-off script that copied app connections from the better-auth 1.4 tables into the `oauth2_*` tables; its script has been removed.
- One PlatformAuditLog `classroom.backfill_creator_roles` (counts only, no classroom rows) records the one-off backfill of 2026-12-07 that gave existing class creators an ASSISTANT row and a test student; its script has been removed.

### Ask Moji
- `askMojiSession` starts and reuses conversations, mints session tokens and writes the audit rows.
- The MCP gates every tool for the asking user and writes one VIEW row for every read of other people's data (a tool or resource's `auditRead`, for every client, with `data.client_id`); the agent writes no tool audit rows of its own.
- Each insights read is a VIEW row: `web:ask_moji.insights`, `web:ask_moji.feedback_review`, `web:ask_moji.exchange` (`resource_id` = the feedback id).
- Every AI settings save that changes something is audited by the settings service, one row per save (`web:settings.ai`): the changed field names, the old and new values of the models, efforts and switches, `anthropic_api_key_set` / `_cleared` for the key, and for the instructions their length, never the text.
