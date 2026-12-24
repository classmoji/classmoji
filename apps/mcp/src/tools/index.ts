/**
 * Tool manifest. Registration order is listing order. Registration runs once
 * at startup and validates definitions (unique names; role-gated tools must
 * take a `classroom` arg).
 *
 * Phase 2c (write surface): every write tool declares scope 'write', takes a
 * `classroom` ('org/slug') argument, gets the registry's enforcement pipeline
 * (scope → rate limit → classroom/role → mutation gate), re-verifies target
 * ownership against the authorized classroom (S1), routes mutations through
 * packages/services orchestrators, and writes an audit-log row. The feedback
 * board's tools (feedback.ts) are the exception: no classroom, no audit row.
 */

import { registerToolDefinition } from '../mcp/registry.ts';
import { whoamiTool } from './whoami.ts';
import { billingStatusTool } from './billing.ts';
import { classroomCreateOptionsTool, classroomCreateTool } from './classroomCreate.ts';
import { importJobGetTool, importJobRetryTool } from './importJobs.ts';
import {
  ltiConnectionsListTool,
  ltiCourseLinkUpdateTool,
  ltiCourseUnbindTool,
  ltiInstallRegisterTool,
  ltiInstallWithdrawTool,
  ltiPairingUndoTool,
} from './lti.ts';
import {
  ltiCourseSyncTool,
  ltiGradeSyncStatusTool,
  ltiRosterListTool,
  ltiRosterMatchTool,
} from './ltiGradebook.ts';
import { feedbackReadTool, feedbackWriteTool, feedbackDeleteTool } from './feedback.ts';
import { readTools } from './reads.ts';
import { gradeAddTool, gradeRemoveTool, gradeRemoveAllTool } from './grades.ts';
import { graderAssignTool, graderUnassignTool, graderAssignBulkTool } from './graders.ts';
import { submissionLateOverrideTool } from './lateOverride.ts';
import { studentGradeUpdateTool } from './studentGrade.ts';
import { submissionFeedbackUpdateTool } from './submissionFeedback.ts';
import {
  handInCommentAddTool,
  handInCommentDeleteTool,
  handInCommentsListTool,
  handInFeedbackUpdateTool,
  handInGetTool,
  handInGradesReleaseTool,
  handInGradeTool,
  handInLateOverrideTool,
  handInsListTool,
  handInSubmitTool,
  handInUploadStartTool,
  myHandInTool,
} from './handIns.ts';
import { emojiMappingUpsertTool, letterGradeMappingUpsertTool } from './mappings.ts';
import { assignmentCreateTool, assignmentUpdateTool, assignmentDeleteTool } from './assignments.ts';
import { regradeCreateTool, regradeResolveTool } from './regrades.ts';
import {
  moduleCreateTool,
  moduleUpdateTool,
  modulePublishTool,
  moduleItemAddTool,
  moduleItemRemoveTool,
  moduleItemMoveTool,
  moduleDeleteTool,
  moduleReorderTool,
} from './modules.ts';
import {
  calendarEventCreateTool,
  calendarEventUpdateTool,
  calendarEventDeleteTool,
  calendarEventLinksSetTool,
} from './calendar.ts';
import { pageCreateTool, pageUpdateTool, pageDeleteTool } from './pages.ts';
import {
  pageContentOutlineTool,
  pageContentGetTool,
  pageContentApplyTool,
  pageAssetUploadTool,
  pageCoverSetTool,
  pagePreviewAcceptTool,
  pagePreviewDiscardTool,
} from './pageContent.ts';
import { listSlidesTool, slideCreateTool, slideUpdateTool, slideDeleteTool } from './slides.ts';
import {
  deckOutlineTool,
  deckGetTool,
  deckApplyTool,
  deckPreviewAcceptTool,
  deckPreviewDiscardTool,
} from './deck.ts';
import { pageCursorSetTool, deckCursorSetTool } from './liveCursor.ts';
import { deckRenderTool } from './render.ts';
import { pageRenderTool } from './pageRender.ts';
import { contentSearchTool, contentListTool, contentGetTool } from './contentSearch.ts';
import {
  pageSectionCheckTool,
  pageSectionsStatusTool,
  pageSectionUnlockTool,
} from './pageSections.ts';
import {
  pageCommentCreateTool,
  pageCommentDeleteTool,
  pageCommentReactTool,
  pageCommentResolveTool,
  pageCommentUpdateTool,
  pageCommentsListTool,
} from './pageComments.ts';
import {
  lexiconKnowSetTool,
  lexiconListTool,
  lexiconTermCreateTool,
  lexiconTermDeleteTool,
  lexiconTermUpdateTool,
} from './lexicon.ts';
import { tokenGrantTool } from './tokens.ts';
import { extensionPurchaseTool } from './extensions.ts';
import {
  repoCreateTool,
  repoUpdateTool,
  repoDeleteTool,
  repoPublishTool,
  repoSyncTool,
  repoUnpublishTool,
} from './repos.ts';
import {
  repoContributionsCalculateTool,
  repoContributionsCommitsTool,
  repoContributionsTool,
} from './repoContributions.ts';
import { rosterAddStudentTool, rosterBlockLiftTool, rosterRemoveStudentTool } from './roster.ts';
import { staffAddTool, staffUpdateTool, staffRemoveTool } from './staff.ts';
import { quizCreateTool, quizUpdateTool, quizPublishTool, quizDeleteTool } from './quizzes.ts';
import { listQuizAttemptsTool } from './quizAttempts.ts';
import { getQuizAttemptTool } from './quizAttemptDetail.ts';
import { quizAttemptAdjustTool } from './quizAttemptAdjust.ts';
import {
  classroomSettingsUpdateTool,
  classroomStatusUpdateTool,
  orgRepoSettingsUpdateTool,
} from './settings.ts';
import {
  resourceLinkAddTool,
  resourceLinkRemoveTool,
  resourceLinksListTool,
} from './resourceLinks.ts';
import {
  listFormsTool,
  formGetTool,
  formCreateTool,
  formUpdateTool,
  formPublishTool,
  formDeleteTool,
  listFormResponsesTool,
  formResponseGetTool,
  formResponseCreateTool,
  formResponseUpdateTool,
} from './forms.ts';
import { formTeamsGetTool, formTeamsRunTool, formTeamsCreateTool } from './formTeams.ts';
import { askMojiTools } from './askMoji.ts';
import {
  fileDownloadUrlTool,
  fileImportUrlTool,
  fileUploadFinishTool,
  fileUploadStartTool,
  fileUploadStatusTool,
  mediaDeleteTool,
  mediaListTool,
} from './media.ts';
import {
  teamCreateTool,
  teamDeleteTool,
  teamRenameTool,
  teamMembersAddTool,
  teamMemberRemoveTool,
  teamTagAddTool,
  teamTagRemoveTool,
  tagCreateTool,
} from './teams.ts';

export function registerAllTools(): void {
  // Identity / bootstrap
  registerToolDefinition(whoamiTool);

  // The caller's own plan (Settings → Billing).
  registerToolDefinition(billingStatusTool);

  // Creating a classroom (any signed-in user, no classroom: roles null), as
  // the web's create wizard does. Hidden from Ask Moji and refused under View
  // as; reading one's own options writes no audit row, and the create's rows
  // are written by the services for the creator (creatorActor).
  registerToolDefinition(classroomCreateOptionsTool);
  registerToolDefinition(classroomCreateTool);
  // The import a create started (OWNER of that classroom): its status, and a
  // retry of a failed one (rows written by the import service).
  registerToolDefinition(importJobGetTool);
  registerToolDefinition(importJobRetryTool);
  // LTI setup (OWNER; platform admins only while `LTI_ADMINS_ONLY`), as Settings → LTI:
  // hidden from Ask Moji and refused under View as; the LTI service writes
  // the rows for the caller (serviceActor).
  registerToolDefinition(ltiConnectionsListTool);
  registerToolDefinition(ltiInstallRegisterTool);
  registerToolDefinition(ltiInstallWithdrawTool);
  registerToolDefinition(ltiCourseUnbindTool);
  registerToolDefinition(ltiCourseLinkUpdateTool);
  registerToolDefinition(ltiPairingUndoTool);
  registerToolDefinition(ltiRosterListTool);
  registerToolDefinition(ltiGradeSyncStatusTool);
  registerToolDefinition(ltiRosterMatchTool);
  registerToolDefinition(ltiCourseSyncTool);

  // The platform-wide feedback board (/feedback): any signed-in user, no
  // classroom (roles: null). No audit rows, by decision: the webapp writes
  // none for the board either.
  registerToolDefinition(feedbackReadTool);
  registerToolDefinition(feedbackWriteTool);
  registerToolDefinition(feedbackDeleteTool);

  // Read surface mirrored as tools (tool-only clients like claude.ai cannot
  // list/read MCP resources). Each mirror reuses its resource's handler + tier;
  // list_submissions/list_teaching_team add filtering / staff-id resolution.
  for (const tool of readTools) registerToolDefinition(tool);

  // Grading (teaching team incl. TEACHER; remove-all OWNER)
  registerToolDefinition(gradeAddTool);
  registerToolDefinition(gradeRemoveTool);
  registerToolDefinition(gradeRemoveAllTool);

  // Late-penalty exemption (OWNER+TEACHER — the web shield button's tier); one
  // submission, a list, or every submission of an assignment.
  registerToolDefinition(submissionLateOverrideTool);

  // A student's letter override and private staff note (OWNER+TEACHER — the
  // gradebook's feedback modal and the student report).
  registerToolDefinition(studentGradeUpdateTool);

  // A submission's feedback text (teaching team, the grading tier): the one
  // shared text the student reads once the assignment's grades are released.
  registerToolDefinition(submissionFeedbackUpdateTool);

  // File upload assignments (SUBMISSION, "hand-ins"): the student's own
  // submission and upload, the teaching team's list, grade, feedback and late
  // waiver, the release (owner, teacher), and the private comment thread.
  // Every rule is ClassmojiService.assignmentSubmission / …Comment.
  registerToolDefinition(myHandInTool);
  registerToolDefinition(handInUploadStartTool);
  registerToolDefinition(handInSubmitTool);
  registerToolDefinition(handInsListTool);
  registerToolDefinition(handInGetTool);
  registerToolDefinition(handInGradeTool);
  registerToolDefinition(handInFeedbackUpdateTool);
  registerToolDefinition(handInLateOverrideTool);
  registerToolDefinition(handInGradesReleaseTool);
  registerToolDefinition(handInCommentsListTool);
  registerToolDefinition(handInCommentAddTool);
  registerToolDefinition(handInCommentDeleteTool);

  // Grader assignment: single add/remove OWNER+TEACHER (the web assignment
  // page); bulk (OWNER, the web assign-graders route) distributes across a
  // whole assignment in one call.
  registerToolDefinition(graderAssignTool);
  registerToolDefinition(graderUnassignTool);
  registerToolDefinition(graderAssignBulkTool);

  // Grading scale (OWNER)
  registerToolDefinition(emojiMappingUpsertTool);
  registerToolDefinition(letterGradeMappingUpsertTool);

  // Assignments (create/delete OWNER-only; update OWNER+TEACHER with per-field tiering)
  registerToolDefinition(assignmentCreateTool);
  registerToolDefinition(assignmentUpdateTool);
  registerToolDefinition(assignmentDeleteTool);

  // Regrades (student self-create; teaching-team resolve)
  registerToolDefinition(regradeCreateTool);
  registerToolDefinition(regradeResolveTool);

  // Curriculum modules (OWNER)
  registerToolDefinition(moduleCreateTool);
  registerToolDefinition(moduleUpdateTool);
  registerToolDefinition(modulePublishTool);
  registerToolDefinition(moduleItemAddTool);
  registerToolDefinition(moduleItemRemoveTool);
  registerToolDefinition(moduleItemMoveTool);
  registerToolDefinition(moduleDeleteTool);
  registerToolDefinition(moduleReorderTool);

  // Calendar (teaching team; assistants own-events-only)
  registerToolDefinition(calendarEventCreateTool);
  registerToolDefinition(calendarEventUpdateTool);
  registerToolDefinition(calendarEventDeleteTool);
  registerToolDefinition(calendarEventLinksSetTool);

  // Pages (OWNER+TEACHER)
  registerToolDefinition(pageCreateTool);
  registerToolDefinition(pageUpdateTool);
  registerToolDefinition(pageDeleteTool);

  // Page content: granular BlockNote editing + preview-branch workflow
  // (OWNER+TEACHER — parity with web page editing)
  registerToolDefinition(pageContentOutlineTool);
  registerToolDefinition(pageContentGetTool);
  registerToolDefinition(pageContentApplyTool);
  registerToolDefinition(pagePreviewAcceptTool);
  registerToolDefinition(pagePreviewDiscardTool);

  // Page assets + cover image. Both write the LIVE page, never a preview
  // branch — the same boundary the web editor draws around cover changes.
  registerToolDefinition(pageAssetUploadTool);
  registerToolDefinition(pageCoverSetTool);
  registerToolDefinition(pageCursorSetTool);
  // Renders: the page as images, changed blocks located (read gate, like page_content_get)
  registerToolDefinition(pageRenderTool);

  // Media + agent file uploads (TEACHING_TEAM — the web media routes' gate —
  // with the target page's or deck's own edit gate in-handler). Bytes never
  // pass through the model: file_upload_start hands out one presigned PUT for a
  // staging key, file_import_url fetches server-side under the SSRF rules, and
  // both are placed where the storage router sends them (repo or media).
  // media_delete is destructive. file_download_url is the way back out: a
  // ten-minute signed GET under the content's read gate (page_content_get,
  // deck_get, media_list), for `curl -o`.
  registerToolDefinition(mediaListTool);
  registerToolDefinition(mediaDeleteTool);
  registerToolDefinition(fileUploadStartTool);
  registerToolDefinition(fileUploadFinishTool);
  registerToolDefinition(fileUploadStatusTool);
  registerToolDefinition(fileImportUrlTool);
  registerToolDefinition(fileDownloadUrlTool);

  // Slides: list (all roles, students published-only) + metadata CRUD
  // (TEACHING_TEAM with the web's creator/allow_team_edit sub-gate)
  registerToolDefinition(listSlidesTool);
  registerToolDefinition(slideCreateTool);
  registerToolDefinition(slideUpdateTool);
  registerToolDefinition(slideDeleteTool);

  // Deck content: granular slide editing + preview-branch workflow
  // (TEACHING_TEAM + sub-gate on writes)
  registerToolDefinition(deckOutlineTool);
  registerToolDefinition(deckGetTool);
  registerToolDefinition(deckApplyTool);
  registerToolDefinition(deckCursorSetTool);
  registerToolDefinition(deckPreviewAcceptTool);
  registerToolDefinition(deckPreviewDiscardTool);
  // Renders: the deck as images + an overflow report (read gate, like deck_get)
  registerToolDefinition(deckRenderTool);

  // Quizzes (OWNER+TEACHER+ASSISTANT; each tool also re-checks Pro tier +
  // quizzes_enabled in-handler)
  registerToolDefinition(quizCreateTool);
  registerToolDefinition(quizUpdateTool);
  registerToolDefinition(quizPublishTool);
  registerToolDefinition(quizDeleteTool);
  registerToolDefinition(listQuizAttemptsTool);
  registerToolDefinition(getQuizAttemptTool);
  registerToolDefinition(quizAttemptAdjustTool);

  // Course content: semantic search, enumeration and full-text reads over the
  // classroom's pages, decks and bot-context/ notes (MEMBER — every role,
  // students included). Draft visibility is decided ONCE, in
  // packages/services' contentSearch.service; these tools forward a role and
  // implement no rule of their own. NOTE the divergence from list_pages, which
  // keeps draft pages to OWNER/TEACHER: decision D2 gives assistants draft
  // discovery here (plan §8.5).
  registerToolDefinition(contentSearchTool);
  registerToolDefinition(contentListTool);
  registerToolDefinition(contentGetTool);

  // Page sections: checkable headings + locked sections. Status is OWNER+TEACHER
  // (who checked/unlocked what, current students of this classroom only);
  // unlock is STUDENT-only, recorded and staff-visible, so it is annotated
  // destructive for the client to confirm with the student first. content_get
  // serves each viewer only the locked bodies they may read.
  registerToolDefinition(pageSectionsStatusTool);
  registerToolDefinition(pageSectionUnlockTool);
  // Check/uncheck a checkable heading: the caller's own progress mark (any
  // accepted member, like the page's checkbox), reversible, audited.
  registerToolDefinition(pageSectionCheckTool);

  // Page comments (accepted members of the page's classroom, the rules in
  // ClassmojiService.pageComments): list is a read (no VIEW row: the shared
  // discussion); create/reply, edit own, react are writes; delete is own or,
  // for OWNER/TEACHER, anyone's (destructive, moderation audited); resolve is
  // the teaching team's. Writes follow the mutation rule: read-only in a
  // LOCKED classroom.
  registerToolDefinition(pageCommentsListTool);
  registerToolDefinition(pageCommentCreateTool);
  registerToolDefinition(pageCommentUpdateTool);
  registerToolDefinition(pageCommentDeleteTool);
  registerToolDefinition(pageCommentReactTool);
  registerToolDefinition(pageCommentResolveTool);

  // The class lexicon (ClassmojiService.lexicon's viewer rule): every member
  // reads the terms (pending invites included); the accepted teaching team
  // creates, edits and deletes them under the mutation rule; an accepted
  // member ticks "Know it" for themselves (reader state: allowed in a LOCKED
  // classroom). The lexicon service writes each change's row.
  registerToolDefinition(lexiconListTool);
  registerToolDefinition(lexiconTermCreateTool);
  registerToolDefinition(lexiconTermUpdateTool);
  registerToolDefinition(lexiconTermDeleteTool);
  registerToolDefinition(lexiconKnowSetTool);

  // Tokens (OWNER)
  registerToolDefinition(tokenGrantTool);

  // Roster (OWNER — add sends real emails; remove is destructive, confirm-gated)
  registerToolDefinition(rosterAddStudentTool);
  registerToolDefinition(rosterRemoveStudentTool);
  registerToolDefinition(rosterBlockLiftTool);

  // Teaching staff — assistants/TAs, teachers and co-owners (OWNER — add sends
  // a real GitHub org invite and needs confirm for OWNER; remove is
  // destructive, confirm-gated, and can drop them from the org)
  registerToolDefinition(staffAddTool);
  registerToolDefinition(staffUpdateTool);
  registerToolDefinition(staffRemoveTool);

  // Extensions (STUDENT self)
  registerToolDefinition(extensionPurchaseTool);

  // Repos: create/update/delete container + publish/unpublish + provisioning
  // (OWNER). update freezes structural fields once student repos exist; delete
  // is destructive, confirm-gated, and refuses published/provisioned repos.
  registerToolDefinition(repoCreateTool);
  registerToolDefinition(repoUpdateTool);
  registerToolDefinition(repoDeleteTool);
  registerToolDefinition(repoPublishTool);
  registerToolDefinition(repoSyncTool);
  registerToolDefinition(repoUnpublishTool);
  registerToolDefinition(repoContributionsTool);
  registerToolDefinition(repoContributionsCalculateTool);
  registerToolDefinition(repoContributionsCommitsTool);

  // Classroom settings + lifecycle status (OWNER). The org tool writes
  // ORGANIZATION-WIDE GitHub settings, so it sits beside the repo tools it
  // affects and carries a tighter rate limit.
  registerToolDefinition(classroomSettingsUpdateTool);
  registerToolDefinition(classroomStatusUpdateTool);
  registerToolDefinition(orgRepoSettingsUpdateTool);

  // Resource links (OWNER+TEACHER — the web resources kanban tier, which
  // deliberately excludes ASSISTANT). Attaching a page/deck to a repo or
  // assignment is what makes it visible to students there; both writes also
  // commit an updated content manifest to the classroom content repo.
  registerToolDefinition(resourceLinkAddTool);
  registerToolDefinition(resourceLinkRemoveTool);
  registerToolDefinition(resourceLinksListTool);

  // Teams (OWNER — the write surface behind list_teams). create/rename/members
  // touch real GitHub teams; delete is destructive and confirm-gated; the tag
  // tools are Classmoji-only links, and tag_create mints the tags they attach.
  registerToolDefinition(teamCreateTool);
  registerToolDefinition(teamDeleteTool);
  registerToolDefinition(teamRenameTool);
  registerToolDefinition(teamMembersAddTool);
  registerToolDefinition(teamMemberRemoveTool);
  registerToolDefinition(tagCreateTool);
  registerToolDefinition(teamTagAddTool);
  registerToolDefinition(teamTagRemoveTool);

  // Forms (OWNER+TEACHER — the tier apps/pages' assertFormAdmin composes from
  // requireClassroomStaff; each tool also re-checks Pro tier in-handler). The
  // response tools read applicant PII, so both of them write an audit VIEW row
  // the way the web responses loader does; form_delete cascades to every
  // response and is confirm-gated. form_response_create writes responses on the
  // respondents' behalf — no mail, never overwrites, and it audits inside the
  // service transaction that writes the rows rather than after it.
  registerToolDefinition(listFormsTool);
  registerToolDefinition(formGetTool);
  registerToolDefinition(formCreateTool);
  registerToolDefinition(formUpdateTool);
  registerToolDefinition(formPublishTool);
  registerToolDefinition(formDeleteTool);
  registerToolDefinition(listFormResponsesTool);
  registerToolDefinition(formResponseGetTool);
  registerToolDefinition(formResponseCreateTool);
  registerToolDefinition(formResponseUpdateTool);

  // Team sets on a CLASSROOM form (Pro, checked in-handler like every forms
  // tool). get/run are the forms tier (OWNER+TEACHER): a run is only a
  // proposal and never touches a team. create is OWNER-only — it mints real
  // GitHub teams — previews unless confirm:true, and hands the work to a
  // background task.
  registerToolDefinition(formTeamsGetTool);
  registerToolDefinition(formTeamsRunTool);
  registerToolDefinition(formTeamsCreateTool);

  // Ask Moji owner reads: usage, the feedback review and one rated exchange
  // (OWNER+TEACHER, refused unless Ask Moji is available, one VIEW row each),
  // and the configuration (OWNER, not audited: the owner's own settings).
  // Never listed or served to the Ask Moji client (registry.ts).
  for (const tool of askMojiTools) registerToolDefinition(tool);
}
