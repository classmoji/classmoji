// Core services (new schema)
import * as gitOrganizationService from './gitOrganization.service.ts';
import * as classroomService from './classroom.service.ts';
import * as classroomMembershipService from './classroomMembership.service.ts';
import * as rosterService from './roster.service.ts';
import * as joinLinkService from './joinLink.service.ts';
import * as staffService from './staff.service.ts';
import * as staffInviteService from './staffInvite.service.ts';
import * as teamAdminService from './teamAdmin.service.ts';
import * as resourceLinkService from './resourceLink.service.ts';
import * as moduleService from './module.service.ts';
import * as repositoryService from './repository.service.ts';
import * as autogradingTestService from './autogradingTest.service.ts';
import * as autogradingResultService from './autogradingResult.service.ts';
import * as assignmentService from './assignment.service.ts';
import * as gitRepoAssignmentService from './gitRepoAssignment.service.ts';
import * as gitRepoAssignmentGraderService from './gitRepoAssignmentGrader.service.ts';
import * as assignmentGradeService from './assignmentGrade.service.ts';

// Supporting services
import * as auditService from './audit.service.ts';
import * as calendarService from './calendar.service.ts';
import * as icsGeneratorService from './icsGenerator.service.ts';
import * as formService from './form.service.ts';
import * as formResponseService from './formResponse.service.ts';
import * as formIdentityService from './formIdentity.service.ts';
import * as formTeamResolverService from './formTeamResolver.ts';
import * as pageService from './page.service.ts';
import * as pageImportService from './pageImport.service.ts';
import * as pageContentService from './pageContent.service.ts';
import * as pageSectionsService from './pageSections.service.ts';
import * as pageCommentsService from './pageComments.service.ts';
import * as lexiconService from './lexicon.service.ts';
import * as lexiconImportService from './lexiconImport.service.ts';
import * as siteService from './site.service.ts';
import * as emojiMappingService from './emojiMapping.service.ts';
import * as helperService from './helper.service.ts';
import * as gradebookExportService from './gradebookExport.service.ts';
import * as letterGradeMappingService from './letterGradeMapping.service.ts';
import * as organizationTagService from './organizationTag.service.ts';
import * as regradeRequestService from './regradeRequest.service.ts';
import * as submissionFeedbackService from './submissionFeedback.service.ts';
import * as assignmentSubmissionService from './assignmentSubmission.service.ts';
import * as assignmentSubmissionCommentService from './assignmentSubmissionComment.service.ts';
import * as gitRepoService from './gitRepo.service.ts';
import * as subscriptionService from './subscription.service.ts';
import * as billingService from './billing.service.ts';
import * as entitlementService from './entitlement.service.ts';
import * as planLimitsService from './planLimits.ts';
import * as planOwnerService from './planOwner.service.ts';
import * as classroomLifecycleService from './classroomLifecycle.service.ts';
import * as instructorAudienceService from './instructorAudience.service.ts';
import * as surveyService from './survey.service.ts';
import * as feedbackService from './feedback.service.ts';
export {
  ClassroomSettingsEntitlementError,
  ClassroomSettingsValidationError,
} from './classroom.service.ts';
// A refused calendar time range or meeting link, so a caller can say so
// instead of 500ing, plus the event-type policy every calendar write surface
// has to apply.
export {
  CalendarTimeRangeError,
  isCalendarTimeRangeError,
  CalendarMeetingLinkError,
  isCalendarMeetingLinkError,
  ASSISTANT_EVENT_TYPE,
  ASSISTANT_EVENT_TYPE_MESSAGE,
  assistantMayCreateEventType,
  assistantMayChangeEventType,
} from './calendar.service.ts';
// Installation repair: the refusal every caller has to tell apart from "not
// installed", plus the shapes its results come back in.
export {
  GitHubRateLimitedError,
  validateInstallationIdentity,
  lookupInstallationForOrg,
  listAppInstallations,
  claimInstallationIfNull,
  clearInstallationIfMatches,
  repairInstallation,
} from './gitOrganization.service.ts';
export type {
  InstallationLike,
  InstallationAccountLike,
  InstallationRejection,
  InstallationValidation,
  InstallationLookup,
  RepairInstallationResult,
  RepairInstallationOptions,
} from './gitOrganization.service.ts';
import * as teamMembershipService from './teamMembership.service.ts';
import * as teamService from './team.service.ts';
import * as teamTagService from './teamTag.service.ts';
import * as teamSetService from './teamSet.service.ts';
import * as tokenService from './token.service.ts';
import * as userService from './user.service.ts';
import * as quizService from './quiz.service.ts';
import * as quizAssignmentService from './quizAssignment.service.ts';
import * as quizAttemptService from './quizAttempt.service.ts';
import * as quizSourceMaterialService from './quizSourceMaterial.service.ts';
import * as quizChatService from './quizChat.service.ts';
import * as askMojiChatService from './askMojiChat.service.ts';
import * as askMojiViewingService from './askMojiViewing.service.ts';
import * as askMojiFeedbackService from './askMojiFeedback.service.ts';
import * as askMojiInsightsService from './askMojiInsights.service.ts';
import * as askMojiSessionService from './askMojiSession.service.ts';
import * as classroomStudentsService from './classroomStudents.ts';
import * as chatSharedService from './chatShared.ts';
import * as studentCourseworkService from './studentCoursework.service.ts';
import * as quizGradingService from './quizGrading.service.ts';
import * as quizGradeItemsService from './quizGradeItems.service.ts';
import * as quizLateWaiverService from './quizLateWaiver.service.ts';
import * as repositoryImportService from './repositoryImport.service.ts';
import * as contentImportService from './contentImport.service.ts';
import * as templateImportService from './templateImport.service.ts';
import * as classroomConfigImportService from './classroomConfigImport.service.ts';
import * as importLinksService from './importLinks.service.ts';
import * as classroomImportService from './classroomImport.service.ts';
import * as classroomCreateService from './classroomCreate.service.ts';
import * as classroomCreateOptionsService from './classroomCreateOptions.service.ts';
import * as githubUserTokenService from './githubUserToken.service.ts';
import * as gitlabConnectionService from './gitlabConnection.service.ts';
import * as gitlabInstanceService from './gitlabInstance.service.ts';
import * as orgRepoSettingsService from './orgRepoSettings.service.ts';
import * as classroomInviteService from './classroomInvite.service.ts';
import * as authEmailService from './authEmail.service.ts';
import * as addressCodeService from './addressCode.service.ts';
import * as ltiService from './lti.service.ts';
import * as ltiBlockService from './ltiBlock.service.ts';
import * as ltiPairingService from './ltiPairing.service.ts';
import * as ltiGradebookService from './ltiGradebook.service.ts';
import * as contentManifestService from './contentManifest.service.ts';
import * as contentAssetsService from './contentAssets.service.ts';
import * as contentDeliveryService from './contentDelivery.service.ts';
import * as contentIndexService from './contentIndex.service.ts';
import * as contentSearchService from './contentSearch.service.ts';
import * as docsIndexService from './docsIndex.service.ts';
import * as docsSearchService from './docsSearch.service.ts';
import * as deckRenderTokenService from './deckRenderToken.service.ts';
import * as deckThumbnailContract from './deckThumbnail.contract.ts';
import * as deckThumbnailService from './deckThumbnail.service.ts';
import * as resourceViewService from './resourceView.service.ts';
import * as gitRepoAnalyticsService from './repoAnalytics.service.ts';
import * as repoContributionsService from './repoContributions.service.ts';
import * as dashboardService from './dashboard.service.ts';
import * as taDashboardService from './taDashboard.service.ts';
import * as notificationService from './notification.service.ts';
// Lives outside classmoji/ because it is a store rather than a classroom
// entity: no GitHub, no content repo, and the only Prisma table it touches is
// its own. Registered here because every app reaches services through
// ClassmojiService.
import * as mediaService from '../media/index.ts';

const ClassmojiService = {
  // All services namespaced for consistency
  gitOrganization: gitOrganizationService,
  classroom: classroomService,
  classroomMembership: classroomMembershipService,
  roster: rosterService,
  // The shareable class invite link (`/join/<code>`).
  joinLink: joinLinkService,
  staff: staffService,
  staffInvite: staffInviteService,
  resourceLink: resourceLinkService,
  module: moduleService,
  repository: repositoryService,
  autogradingTest: autogradingTestService,
  autogradingResult: autogradingResultService,
  assignment: assignmentService,
  gitRepoAssignment: gitRepoAssignmentService,
  gitRepoAssignmentGrader: gitRepoAssignmentGraderService,
  assignmentGrade: assignmentGradeService,
  audit: auditService,
  calendar: calendarService,
  icsGenerator: icsGeneratorService,
  form: formService,
  formResponse: formResponseService,
  // Which questions' answers are hidden by default: one rule for every surface.
  formIdentity: formIdentityService,
  formTeam: formTeamResolverService,
  page: pageService,
  // Markdown/HTML -> page blocks for a page create, run on Trigger.dev (the
  // `page-import-convert` task); the callers wait for it before creating.
  pageImport: pageImportService,
  pageContent: pageContentService,
  // Per-student page state: checked headings and opened locked sections, with
  // the current-student counts and lists staff see.
  pageSections: pageSectionsService,
  // Page comment threads, replies and reactions: the one access, visibility
  // and audit rule the pages API and the MCP tools both read.
  pageComments: pageCommentsService,
  // The class lexicon: terms, "Know it" ticks and the pages marking each term; the
  // one viewer and visibility rule the pages app and the MCP tools both read.
  lexicon: lexiconService,
  // The class-to-class import's copy of a lexicon (the import's background run only).
  lexiconImport: lexiconImportService,
  site: siteService,
  emojiMapping: emojiMappingService,
  helper: helperService,
  // The gradebook as a CSV for an LMS: the web download and the MCP tool.
  gradebookExport: gradebookExportService,
  letterGradeMapping: letterGradeMappingService,
  organizationTag: organizationTagService,
  regradeRequest: regradeRequestService,
  // The teaching team's one feedback text per submission (not the feedback board).
  submissionFeedback: submissionFeedbackService,
  assignmentSubmission: assignmentSubmissionService,
  // The student ↔ teaching team thread on a hand-in.
  assignmentSubmissionComment: assignmentSubmissionCommentService,
  gitRepo: gitRepoService,
  subscription: subscriptionService,
  billing: billingService,
  entitlement: entitlementService,
  planLimits: planLimitsService,
  planOwner: planOwnerService,
  classroomLifecycle: classroomLifecycleService,
  instructorAudience: instructorAudienceService,
  survey: surveyService,
  feedback: feedbackService,
  teamMembership: teamMembershipService,
  team: teamService,
  teamAdmin: teamAdminService,
  teamTag: teamTagService,
  // Team sets: configure, solve (Trigger `team-set-solve`) and create (Trigger
  // `team-set-apply`) a grouping of a classroom form's respondents.
  teamSet: teamSetService,
  token: tokenService,
  user: userService,
  quiz: quizService,
  // A quiz's assignment: the mirror onto the quiz and the one publish function.
  quizAssignment: quizAssignmentService,
  quizAttempt: quizAttemptService,
  // A quiz's linked pages and decks: `load` (the prompt text, as the attempt's
  // user may read it), `countStartable` (the pre-attempt check), the budget.
  quizSourceMaterial: quizSourceMaterialService,
  // Quiz attempts served as chat agents (`agent_runtime: 'trigger_chat'`):
  // turn admission and conversation storage, and the locked, fenced,
  // journaled grading writes their tools make.
  quizChat: quizChatService,
  // Ask Moji served as a chat agent (the `ask-moji` Trigger task): session
  // start and reuse, turn admission and conversation storage, keyed by the
  // conversation id (type SYLLABUS_BOT, `context.grant`).
  askMojiChat: askMojiChatService,
  // What an Ask Moji message says is open, resolved against the classroom and
  // the asker's acting role (R9).
  askMojiViewing: askMojiViewingService,
  // Thumbs up / down on Ask Moji answers, by the conversation's owner.
  askMojiFeedback: askMojiFeedbackService,
  // Owners' and teachers' usage view, feedback review and one rated exchange.
  askMojiInsights: askMojiInsightsService,
  // The webapp routes' one entry point: availability, start and reuse, the
  // Trigger session, tokens, end and ratings, audited.
  askMojiSession: askMojiSessionService,
  // A classroom's current students and teaching team (staff views count these).
  classroomStudents: classroomStudentsService,
  // What every chat agent's storage shares: the chat grant rule, the
  // classroom mutation rule, the pace, the message-id pattern.
  chatShared: chatSharedService,
  quizGrading: quizGradingService,
  // Quiz grades as engine items (`GradedItem`), batched for a classroom's
  // students: what every grade total adds for quizzes.
  quizGradeItems: quizGradeItemsService,
  // Staff's per-student quiz late waiver (#813): reads in the extension-hour
  // loaders' shapes, and the scoped set/clear (callers gate and audit).
  quizLateWaiver: quizLateWaiverService,
  // One row per assignment a student can see, every type, with their own
  // state: the student Assignments page and the dashboard's Up next.
  studentCoursework: studentCourseworkService,
  repositoryImport: repositoryImportService,
  contentImport: contentImportService,
  templateImport: templateImportService,
  classroomConfigImport: classroomConfigImportService,
  importLinks: importLinksService,
  classroomImport: classroomImportService,
  classroomCreate: classroomCreateService,
  // What a person can create a classroom from: import sources, Gitlab groups.
  classroomCreateOptions: classroomCreateOptionsService,
  githubUserToken: githubUserTokenService,
  gitlabConnection: gitlabConnectionService,
  gitlabInstance: gitlabInstanceService,
  // The GitHub organization's repository defaults, changed with the user's own token.
  orgRepoSettings: orgRepoSettingsService,
  classroomInvite: classroomInviteService,
  authEmail: authEmailService,
  // Address codes (sign-up, address changes, LMS link) and the support
  // confirmation link: one service, one stored shape, one set of limits.
  addressCode: addressCodeService,
  // The LTI registry: platforms, installs, course links and the flags in code.
  lti: ltiService,
  ltiBlock: ltiBlockService,
  ltiPairing: ltiPairingService,
  ltiGradebook: ltiGradebookService,
  contentManifest: contentManifestService,
  contentAssets: contentAssetsService,
  contentDelivery: contentDeliveryService,
  contentIndex: contentIndexService,
  contentSearch: contentSearchService,
  // The PRODUCT DOCUMENTATION index — a second, classroom-independent corpus.
  // Namespaced beside `contentIndex` rather than folded into it because it
  // writes a different table with no `classroom_id`, and the one thing that
  // must never happen is a global row reaching a per-classroom statement.
  docsIndex: docsIndexService,
  docsSearch: docsSearchService,
  deckRenderToken: deckRenderTokenService,
  // One namespace, two files. They read as a single thing to a caller
  // (`deckThumbnail.thumbnailPathFor`, `deckThumbnail.enqueueDeckThumbnail`)
  // and are split only because the contract half is imported by the slides
  // render route and must stay free of the Trigger.dev client.
  deckThumbnail: { ...deckThumbnailContract, ...deckThumbnailService },
  resourceView: resourceViewService,
  repoAnalytics: gitRepoAnalyticsService,
  repoContributions: repoContributionsService,
  dashboard: dashboardService,
  taDashboard: taDashboardService,
  notification: notificationService,
  media: mediaService,
  // Alias for AI conversation functions (delegates to quizAttempt)
  aiConversation: {
    addMessage: quizAttemptService.addMessage,
  },
};

export default ClassmojiService;

// Named exports for all services
export {
  gitOrganizationService,
  classroomService,
  classroomMembershipService,
  rosterService,
  joinLinkService,
  staffService,
  staffInviteService,
  resourceLinkService,
  moduleService,
  repositoryService,
  autogradingTestService,
  autogradingResultService,
  assignmentService,
  gitRepoAssignmentService,
  gitRepoAssignmentGraderService,
  assignmentGradeService,
  auditService,
  calendarService,
  icsGeneratorService,
  formService,
  formResponseService,
  formIdentityService,
  formTeamResolverService,
  pageService,
  pageContentService,
  pageSectionsService,
  pageCommentsService,
  lexiconService,
  lexiconImportService,
  siteService,
  emojiMappingService,
  helperService,
  letterGradeMappingService,
  organizationTagService,
  regradeRequestService,
  submissionFeedbackService,
  assignmentSubmissionService,
  assignmentSubmissionCommentService,
  gitRepoService,
  subscriptionService,
  entitlementService,
  planLimitsService,
  planOwnerService,
  classroomLifecycleService,
  teamMembershipService,
  teamService,
  teamAdminService,
  teamTagService,
  teamSetService,
  tokenService,
  userService,
  quizService,
  quizAttemptService,
  quizSourceMaterialService,
  quizGradeItemsService,
  quizLateWaiverService,
  studentCourseworkService,
  repositoryImportService,
  contentImportService,
  templateImportService,
  classroomConfigImportService,
  importLinksService,
  classroomImportService,
  classroomCreateService,
  classroomCreateOptionsService,
  githubUserTokenService,
  gitlabConnectionService,
  gitlabInstanceService,
  classroomInviteService,
  authEmailService,
  contentManifestService,
  contentAssetsService,
  contentDeliveryService,
  contentIndexService,
  contentSearchService,
  deckRenderTokenService,
  deckThumbnailContract,
  deckThumbnailService,
  resourceViewService,
  gitRepoAnalyticsService,
  dashboardService,
  taDashboardService,
  notificationService,
  mediaService,
};
