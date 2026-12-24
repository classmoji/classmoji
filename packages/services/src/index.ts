import ClassmojiService from './classmoji/index.ts';
import HelperService from './helper/index.ts';
import StripeService from './stripe/index.ts';
import FlyCertService from './fly/index.ts';

export {
  appendQuestionResult,
  getEmojiMappingsForAttempt,
  calculatePercentagesFromResults,
  getQuestionResults,
  getQuestionResultCoverage,
} from './classmoji/quizAttempt.service.ts';

// Content management for GitHub-backed storage (moved from @classmoji/content;
// that package is now a thin re-export shim over these)
export { ContentService } from './content/ContentService.ts';
export { getContentUrl, getRawContentUrl } from './content/urls.ts';
export {
  validateFile,
  sanitizeFilename,
  MAX_FILE_SIZE,
  ALLOWED_EXTENSIONS,
  FileRefusedError,
  StorageNotConfiguredError,
  uploadRefusalStatus,
} from './content/utils/validateFile.ts';
export type { FileTypePolicy, FileRefusalReason } from './content/utils/validateFile.ts';
export {
  RepoFileTooLargeError,
  asRepoTooLarge,
  isCommitTooLargeRefusal,
} from './content/repoLimits.ts';
export { getMimeType, isBinaryFile, isImageFile } from './content/utils/contentType.ts';

// Slide SOURCE policy — what a FILE or LINK slide is allowed to be.
//
// Exported from the ROOT barrel although it lives under `src/slides/`, which is
// otherwise the cheerio-bearing deck engine's territory. `slideSource.ts`
// imports only the two import-light modules that own the repository size cap:
// it is constants, a link validator and three kind guards,
// and the webapp needs every one of them to render a kind chip, validate a link
// in an action and refuse a deck-only toggle. Importing the FILE itself (not
// the `./slides` barrel) is what keeps the parser out of the webapp's graph —
// see the constraint note above `contentSearch`, which is the same rule.
export {
  RESERVED_SLIDE_FILENAMES,
  SLIDE_FILE_EXTENSIONS,
  SLIDE_FILE_MAX_BYTES,
  SLIDE_FILE_MAX_LABEL,
  SLIDE_FILE_MIME,
  SLIDE_LINK_MAX_LENGTH,
  SlideKindError,
  assertDeckSlide,
  assertFileSlide,
  assertLinkSlide,
  isDeckSlide,
  slideFileExtension,
  slideFileStorageName,
  slideKindLabel,
  slideLinkHost,
  validateSlideFile,
  validateSlideLinkUrl,
} from './slides/slideSource.ts';
export type {
  SlideFileExtension,
  SlideFileValidation,
  SlideLinkValidation,
} from './slides/slideSource.ts';

// Media object SHAPES, for the surfaces that render them.
//
// Types only, deliberately. The media service reaches R2 through
// `@aws-sdk/client-s3`, and a VALUE export here would put that package in the
// import graph of every route that only wanted to know what a media row looks
// like. `export type` is erased at compile time, so this costs nothing; the
// operations stay behind `ClassmojiService.media`, which is server-side by
// construction. Same reasoning as the slide-source note above.
export type {
  MediaKind,
  MediaProcessing,
  MediaRecord,
  MediaStatus,
  MediaUsage,
} from './media/index.ts';

// The Free plan's one-active-class rule: the shape of a plan owner's counted
// classes, for the pages that offer "Archive X and continue".
export type { ActiveClassroomSummary } from './classmoji/planOwner.service.ts';
// Class-to-class import into a new classroom, and its job's poll and retry
// (`ClassmojiService.classroomImport`).
export type {
  AgentJobPhase,
  AgentJobView,
  ImportJobStatusValue,
  ImportJobView,
  ImportPlan,
  ImportRequestState,
  ImportRetryResult,
  ImportRunResult,
} from './classmoji/classroomImport.service.ts';
// Creating a classroom on Github or Gitlab (`ClassmojiService.classroomCreate`).
export type {
  CreateDryRunOutcome,
  CreateOutcome,
  CreatePlan,
  CreateRefusal,
  CreateRefusalReason,
  CreateTools,
  RefusalAfterDryRun,
} from './classmoji/classroomCreate.service.ts';
// What a person can create a classroom from (`ClassmojiService.classroomCreateOptions`).
export type {
  GitLabOptions,
  ImportableClassroomSource,
  ImportSourceRepository,
} from './classmoji/classroomCreateOptions.service.ts';

// Git provider abstraction layer
export {
  GitProvider,
  GitHubProvider,
  GitLabProvider,
  getGitProvider,
  getGitHubProvider,
  getTeamNameForClassroom,
  ensureClassroomTeam,
  describeTokenMintError,
  tokenMintErrorStatus,
  redactAccessTokens,
  Octokit,
} from './git/index.ts';

// New Classroom architecture services (named exports)
export {
  gitOrganizationService,
  classroomService,
  classroomMembershipService,
  moduleService,
  repositoryService,
  assignmentService,
  gitRepoAssignmentService,
  notificationService,
  ClassroomSettingsEntitlementError,
  ClassroomSettingsValidationError,
  CalendarTimeRangeError,
  isCalendarTimeRangeError,
  CalendarMeetingLinkError,
  isCalendarMeetingLinkError,
  ASSISTANT_EVENT_TYPE,
  ASSISTANT_EVENT_TYPE_MESSAGE,
  assistantMayCreateEventType,
  assistantMayChangeEventType,
} from './classmoji/index.ts';

// The markdown importer (marked, prettier) is NOT here: only the
// `page-import-convert` Trigger task runs it, through the
// `@classmoji/services/markdown-importer` subpath.
export { ClassmojiService, HelperService, StripeService, FlyCertService };

// GitHub App installation repair, shared by the "Check again" action, the
// create-classroom guard, the uninstall webhook and the operator sweep task.
export {
  GitHubRateLimitedError,
  validateInstallationIdentity,
  lookupInstallationForOrg,
  listAppInstallations,
  claimInstallationIfNull,
  clearInstallationIfMatches,
  setInstallationIdIfDifferent,
  recordInstallationChange,
  recordInstallationRepair,
  repairInstallation,
} from './classmoji/gitOrganization.service.ts';
export type {
  InstallationAuditEvent,
  InstallationLike,
  InstallationAccountLike,
  InstallationRejection,
  InstallationValidation,
  InstallationLookup,
  RepairInstallationResult,
  RepairInstallationOptions,
} from './classmoji/gitOrganization.service.ts';

// Admin service result/error shapes shared by the web routes and the MCP tools.
export { StaffServiceError } from './classmoji/staff.service.ts';
export type {
  RemoveStaffResult,
  StaffRemovalPreview,
  StaffRole,
} from './classmoji/staff.service.ts';
export type { StaffInviteState } from './classmoji/staffInvite.service.ts';
export type { UngradedChoice } from './classmoji/graderReassignPlan.ts';
export type {
  MoveGraderSlotPayload,
  StaffRemovalStart,
  UngradedSlotsOutcome,
} from './helper/index.ts';
export { OpenRegradeGradingRefusedError } from './helper/index.ts';
export { ungradedCountsBeforeSettling, ungradedOutcomeCounts } from './classmoji/staffAudit.ts';
export type {
  IssueSubmissionEvent,
  LateOverrideMode,
  LateOverrideOutcome,
  SubmissionSystemSource,
} from './classmoji/gitRepoAssignment.service.ts';
export { waitForRunOutcome } from './helper/runWait.ts';
export { isTriggerConfigured } from './helper/triggerConfig.ts';
export type { RunOutcome } from './helper/runWait.ts';
export type { MarkdownConversion, PageImportMatchedImage } from './classmoji/pageImport.service.ts';
// A user's own recently-viewed content, dashboard-wide (every role's "Recently viewed" card).
export type { RecentlyViewedItem, RecentlyViewedKind } from './classmoji/resourceView.service.ts';
export type { RecentlyEditedItem, RecentlyEditedKind } from './classmoji/resourceView.service.ts';
// A student's coursework rows (Assignments page, dashboard Up next).
export type {
  CourseworkAction,
  CourseworkAssignment,
  CourseworkStatus,
  CourseworkType,
  LinkedMaterial,
  RepoRowFields,
  StudentCourseworkRow,
} from './classmoji/studentCoursework.service.ts';
// GitHub organization repository settings: typed refusal + shared messages.
export {
  OrgRepoSettingsError,
  GITHUB_REFUSED_CHANGE_MESSAGE,
  GITHUB_RATE_LIMITED_MESSAGE,
  GITHUB_SIGN_IN_AGAIN_MESSAGE,
} from './classmoji/orgRepoSettings.service.ts';
export type {
  OrgRepoSettingsErrorCode,
  OrgRepoSettingsResult,
  OrgOwnerStatus,
} from './classmoji/orgRepoSettings.service.ts';
// Quiz authorization refusal, so routes can answer 403 instead of 500.
export {
  QuizAccessError,
  QuizExcludedPathsError,
  QuizStatusChangeError,
  QUIZ_STAFF_ROLES,
} from './classmoji/quiz.service.ts';
// A quiz assignment write that cannot be made (no module, a module outside the
// classroom, a bad value, or an assignment path that cannot create or delete a
// quiz's assignment). `code` and `status` let routes and MCP tools answer it.
export {
  QuizAssignmentError,
  MODULE_REQUIRED_MESSAGE,
  QUIZ_ASSIGNMENT_CREATE_REFUSAL,
  QUIZ_ASSIGNMENT_DELETE_REFUSAL,
} from './classmoji/quizAssignment.service.ts';
export type { QuizAssignmentErrorCode } from './classmoji/quizAssignment.service.ts';
// An assignment write naming a feedback place the assignment cannot have;
// `reason` is @classmoji/utils' `FeedbackPlaceRefusal`.
export { FeedbackPlaceError } from './classmoji/assignment.service.ts';
// Submission feedback (ClassmojiService.submissionFeedback): the shapes its
// write and reads answer.
export type {
  SetSubmissionFeedbackOutcome,
  StaffFeedbackRead,
  StaffSubmissionFeedback,
  SubmissionFeedbackRefusal,
} from './classmoji/submissionFeedback.service.ts';
// Quiz source material: the linked pages and decks a quiz is about. The
// Trigger.dev quiz task reads them through
// `ClassmojiService.quizSourceMaterial.load`; the flat names are for callers
// that want the functions and types directly.
export {
  loadQuizSourceMaterial,
  countStartableSourceMaterial,
  applyMaterialBudget,
  setQuizSourceMaterial,
  normalizeSourceMaterial,
  sourceMaterialOf,
  listSourceMaterialOptions,
  truncationMarker,
  MAX_DOCS,
  MAX_CHARS_PER_DOC,
  MAX_CHARS_TOTAL,
  MIN_ROOM_CHARS,
  DEFAULT_MATERIAL_BUDGET,
} from './classmoji/quizSourceMaterial.service.ts';
export type {
  SourceDocKind,
  SourceMaterialRef,
  SourceDoc,
  OmittedReason,
  OmittedDoc,
  QuizSourceMaterial,
  QuizSourceMaterialArgs,
  StartableSourceMaterial,
  MaterialBudget,
  BudgetedMaterial,
  QuizSourceMaterialEntry,
  SourceMaterialOption,
} from './classmoji/quizSourceMaterial.service.ts';
// "No such attempt", so routes can answer 404 for that and only that — a query
// that failed for any other reason has to keep its 500 and its log line.
// "Not finished yet": completion was asked for before every question has a
// recorded result.
export {
  QuizAttemptNotFoundError,
  QuizAttemptIncompleteError,
} from './classmoji/quizAttempt.service.ts';
// A refused quiz late waiver write (`code`: not_found, not_quiz, not_student).
export { QuizLateWaiverError } from './classmoji/quizLateWaiver.service.ts';
export type {
  QuizLateWaiverErrorCode,
  SetQuizLateWaiverResult,
} from './classmoji/quizLateWaiver.service.ts';
// A refused quiz grade adjustment or quiz regrade action (`code`, `status`).
export {
  QuizGradeError,
  QUIZ_GRADE_COMMENT_MAX_LENGTH,
  QUIZZES_UNAVAILABLE_MESSAGE,
} from './classmoji/quizGradeAdjust.service.ts';
export type {
  QuizGradeErrorCode,
  QuizGradeActor,
  QuizAdjustResult,
  QuizAttemptAdjustment,
  AdjustQuizAttemptInput,
  RevertQuizAttemptInput,
} from './classmoji/quizGradeAdjust.service.ts';
export { QUIZ_REGRADE_REPLY_MAX_LENGTH } from './classmoji/regradeRequest.service.ts';
export type {
  CreateQuizRegradeInput,
  CreateQuizRegradeResult,
  ResolveQuizRegradeInput,
  ResolveQuizRegradeResult,
  RegradeSummary,
} from './classmoji/regradeRequest.service.ts';
// One builder for the remove_user_from_organization payload, so every caller
// sends the same fields.
export { buildRemoveUserPayload } from './classmoji/removeUserPayload.ts';
export type { RemoveUserPayload } from './classmoji/removeUserPayload.ts';
export {
  TeamServiceError,
  describeTeamFailureReason,
  holdsGithubTeamId,
  isReservedSlug,
  predictTeamSlug,
  teamServiceErrorText,
} from './classmoji/teamAdmin.service.ts';
export type {
  TeamFailureReason,
  CreateTeamResult,
  DeleteTeamResult,
  RenameTeamResult,
  AddTeamMembersResult,
  RemoveTeamMemberResult,
  AddTeamTagsResult,
  RemoveTeamTagResult,
  MemberFailure,
  TagFailure,
  RepoRenameFailure,
  ProviderSkip,
} from './classmoji/teamAdmin.service.ts';
export { ResourceLinkServiceError } from './classmoji/resourceLink.service.ts';
export type {
  ResourceLinkResourceType,
  ResourceLinkTargetType,
  CreatedResourceLink,
  RemovedResourceLink,
  ResourceLinkSummary,
} from './classmoji/resourceLink.service.ts';
export { CLASSMOJI_BOT_EMAIL } from './classmoji/gitRepoAssignment.service.ts';
export { AssignGradersError } from './classmoji/gitRepoAssignmentGrader.service.ts';
export type {
  AssignGradersMethod,
  AssignGradersResult,
  GradingReportRow,
} from './classmoji/gitRepoAssignmentGrader.service.ts';

// Team sets. The service's refusal and result shapes are flat so the MCP tools
// can branch on `TeamSetError.code` and type their payloads; the pure modules
// (config schema, compiler, scorer, checks, metrics) are here for the Trigger
// tasks and the MCP input schema, and are ALSO reachable one file at a time
// through the `./team-set-*` subpaths, which pull in zod and nothing else —
// the only door a browser bundle may use.
export {
  TeamSetError,
  isTeamSetError,
  isSetLocked,
  gapPct,
  teamNamesFor,
  TEAM_SET_ENGINE,
  TEAM_SET_RUN_ERRORS,
} from './classmoji/teamSet.service.ts';
export type {
  TeamSetErrorCode,
  TeamSetRunErrorCode,
  TeamSetRow,
  TeamSetRowView,
  TeamSetRunRow,
  TeamSetSummary,
  TeamSetStatusPoll,
  TeamSetRunListItem,
  RunInputs,
  RunResult,
  RunDiagnostics,
  RunView,
  RunViewTeam,
  RunViewMember,
  IdentityRuleView,
  OptionStatusRow,
  SetupChanges,
  SetupView,
  SetupQuestionView,
  SetupOptionView,
  RunComparisonView,
  SolverOutput,
  SolverSummary,
  SolverCoreStatus,
  SolverStats,
  CreatePreview,
  CreateState,
  CreateCounts,
  CreateFailure,
  CreateFailureReason,
  CreateMemberFailureReason,
  NamedCheckIssue,
} from './classmoji/teamSet.service.ts';
export {
  TEAM_SET_JOBS,
  TeamSetConfigSchema,
  TeamSetConfigPatchSchema,
  TeamSetConfigError,
  applyConfigPatch,
  normalizeTeamSetName,
  resolveNonRespondents,
  stampProvenance,
  suggestConfig,
  validateConfigAgainstForm,
} from './classmoji/teamSetConfig.ts';
export type {
  TeamSetConfig,
  TeamSetConfigPatch,
  TeamSetConfigPatchInput,
  TeamSetJob,
  TeamSetNonRespondents,
  TeamSetStampVia,
} from './classmoji/teamSetConfig.ts';
export { compileProblem, parseSrc, baseSrc, FREE_OPTION_ID } from './classmoji/teamSetProblem.ts';
export type {
  TeamSetProblem,
  TeamSetContext,
  TeamSetHard,
  TeamSetSolveStages,
  TeamSetSolveStatus,
  ParsedSrc,
  CompileInput,
} from './classmoji/teamSetProblem.ts';
export { scoreAssignment } from './classmoji/teamSetScore.ts';
export type {
  TeamSetAssignment,
  TeamSetViolation,
  TeamSetScore,
  TeamSetScoreParts,
} from './classmoji/teamSetScore.ts';
export { runChecks } from './classmoji/teamSetChecks.ts';
export type { CheckIssue } from './classmoji/teamSetChecks.ts';
export { computeMetrics, metricsView, ruleMissedSlots } from './classmoji/teamSetMetrics.ts';
export type {
  TeamSetMetrics,
  TeamSetMetricsView,
  TeamSetRuleMetric,
  TeamSetNonRespondentMetrics,
  PersonPlacement,
} from './classmoji/teamSetMetrics.ts';
// What a setup and a run mean to a reader (pure; also the browser-safe
// `./team-set-explain` subpath).
export {
  setStatus,
  ruleMustLabel,
  diffConfigs,
  closedProvenance,
  compareAssignments,
  placementFacts,
  teamSignals,
  labelSrc,
  coreItems,
  infeasibleSummary,
} from './classmoji/teamSetExplain.ts';
export type {
  TeamSetStatus,
  TeamSetVia,
  PersonRef,
  OptionRef,
  OptionStatus,
  PinView,
  CoreItem,
  SetupChange,
  PlacementFacts,
  PriorityFact,
  TeamSignals,
  RunComparison,
  RunMover,
  CompareMetricRow,
  ClosedProvenanceView,
  CreateProgressView,
  CreateTeamProgress,
} from './classmoji/teamSetExplain.ts';

// Course-content search: the permission-joined vector query behind the MCP's
// `content_search` / `content_list` / `content_get`, plus the ONE draft-
// visibility predicate they all share. Exported flat rather than only through
// `ClassmojiService.contentSearch` because the MCP tool layer consumes the
// predicate and the argument types directly, and a second copy of "who may see
// a draft" is exactly the drift this lane exists to prevent.
//
// CONSTRAINT ON `contentSearch.service.ts`, stated here because THIS block is
// what enforces it: that module must never statically import `./content/extract`
// (which pulls in cheerio) or `./helpers/workersAi`. This barrel is on the
// startup path of every app in the monorepo — webapp, slides, admin, mcp,
// tasks — so anything it reaches transitively is paid for on
// every cold boot, by processes that will never run a search. The module needs
// neither today: it takes an already-embedded `queryVector` from its caller and
// reads `text` straight back out of the index, so both stay on the WRITE side.
// `workersAi` is dependency-free and costs nothing; `content/extract` pulls in
// cheerio, which is why even `contentIndex.service` reaches it through a
// dynamic `await import()`. If this module ever needs either, do the same —
// a static edge here puts a parser into every app's boot.
export {
  contentVisibility,
  canSeeDrafts,
  isMemberRole,
  searchContent,
  listContent,
  getContentText,
  toVectorLiteral,
  ContentNotFoundError,
  CONTENT_STAFF_ROLES,
  EMBEDDING_DIMENSIONS,
  SNIPPET_CHARS,
  DEFAULT_SEARCH_LIMIT,
  MAX_SEARCH_LIMIT,
  DEFAULT_LIST_LIMIT,
  MAX_LIST_LIMIT,
} from './classmoji/contentSearch.service.ts';
export type {
  ContentViewerRole,
  ContentDocKind,
  ContentVisibility,
  ContentVisibilityFlags,
  ViewerFlags,
  ContentSearchHit,
  SearchContentArgs,
  ContentListEntry,
  ListContentArgs,
  ContentDocumentText,
  GetContentTextArgs,
} from './classmoji/contentSearch.service.ts';

// PRODUCT DOCUMENTATION search: the second, classroom-independent corpus behind
// the same three MCP tools under `scope: 'docs'`. Exported flat for the same
// reason `contentSearch` is — the tool layer consumes the argument and result
// types directly.
//
// THE SAME CONSTRAINT APPLIES, for the same reason: `docsSearch.service.ts`
// must never statically import `./content/extract` (cheerio) or
// `./helpers/workersAi`. It takes an already-embedded vector and reads `text`
// straight back out of the index, so it needs neither.
//
// The WRITE side (`docsIndex.service.ts`) is deliberately NOT here. It reaches
// the extractor and the embedding client, and only the Trigger task calls it —
// through `ClassmojiService.docsIndex`.
export {
  searchDocs,
  listDocs,
  getDocText,
  docsIndexIsEmpty,
  DocsNotFoundError,
  // The limit/snippet bounds are NOT re-declared here: both scopes share the
  // course lane's `SNIPPET_CHARS`/`*_SEARCH_LIMIT`/`*_LIST_LIMIT` above, so the
  // tool schema's single `limit` field cannot drift from the service's clamp.
  DOCS_SEARCH_MIN_CHARS,
} from './classmoji/docsSearch.service.ts';
export type {
  DocsSearchHit,
  SearchDocsArgs,
  DocsListEntry,
  ListDocsArgs,
  DocsListPage,
  DocsDocumentText,
} from './classmoji/docsSearch.service.ts';

// Instructor audience for the newsletter segment. The mail-provider mechanics
// that act on the answer live in the scheduled task that consumes it.
export {
  listInstructorContacts,
  type InstructorContact,
} from './classmoji/instructorAudience.service.ts';

// One-off product questions asked on the classroom picker. The catalog itself
// is in @classmoji/utils so the client can render it.
export {
  pendingQuestions as pendingSurveyQuestions,
  recordAnswer as recordSurveyAnswer,
  deriveSurveyContext,
  SurveyValidationError,
  type SurveyContext,
} from './classmoji/survey.service.ts';
export {
  FeedbackValidationError,
  FeedbackNotFoundError,
  FEEDBACK_STATUSES,
  FEEDBACK_CATEGORIES,
  FEEDBACK_STATUSES_BY_CATEGORY,
  ROADMAP_STATUSES,
  FEEDBACK_STATUS_LABELS,
  isStatusForCategory,
  BUG_SECTION_LABELS,
  type BugReportFields,
  type VoterRole,
  FEEDBACK_RATE_LIMITS,
  isFeedbackStatus,
  isFeedbackCategory,
  type FeedbackSort,
  type FeedbackScope,
  type FeedbackRateKind,
  type RoadmapStatus,
} from './classmoji/feedback.service.ts';

// Fly certificate automation for class-site custom domains. Every method throws
// a typed FlyCertError when the credentials are absent, so importing this in a
// deployment that has none is safe.
export {
  isFlyCertsConfigured,
  FlyCertError,
  FLY_CERT_ERROR,
  type FlyCertErrorCode,
  type FlyCertificate,
  type FlyDnsRequirements,
} from './fly/index.ts';

// Re-exported from `@classmoji/utils` for `@classmoji/tasks`, which depends on
// this package but not on utils. The nightly reconcile sweep needs the same "is
// this hostname one of ours?" test the claim path uses, and a second copy of the
// platform-domain list is exactly the drift that would put our own wildcard back
// into a delete list.
export { isPlatformDomain, PLATFORM_DOMAINS } from '@classmoji/utils';

// Autograding: workflow (classroom.yml) generator (pure, client-safe)
export { generateClassroomWorkflow } from './autograding/generateClassroomWorkflow.ts';
export { generateGitlabCi } from './autograding/generateGitlabCi.ts';
export * from './autograding/report.ts';
export type {
  WorkflowTestInput,
  GenerateWorkflowOptions,
} from './autograding/generateClassroomWorkflow.ts';

// Autograding: per-classroom HMAC token (server-only; uses crypto + env)
export {
  signAutogradeCallbackToken,
  signAutogradeRepoToken,
  verifyAutogradeCallbackToken,
  mintAutogradeReportToken,
  autogradeReportToken,
  hashAutogradeReportToken,
  isAutogradeReportToken,
} from './autograding/callbackToken.ts';

// Example-classroom cleanup (server-only; touches Prisma)
export {
  deleteAbandonedExampleClassrooms,
  ABANDONED_EXAMPLE_AGE_DAYS,
  type ExampleCleanupReport,
} from './classmoji/exampleClassroom.service.ts';

// Classroom slug rules: normalization, deterministic collision candidates, and
// the constraint-and-retry wrapper every slug-creating path goes through
// (pure — no Prisma; the caller supplies the write).
export {
  slugify,
  classroomSlugCandidates,
  createWithUniqueClassroomSlug,
  isClassroomSlugConflict,
  ClassroomSlugUnavailableError,
  MAX_CLASSROOM_SLUG_SUFFIX,
} from './classmoji/classroomSlug.ts';

// Models list (moved from @classmoji/llm)
export { getAllModels, getAnthropicModels, getModelLabel } from './classmoji/modelsList.ts';

// Quiz prompts and examples (moved from @classmoji/llm)
export {
  examplePrompts,
  assessmentGuidelines,
  getExamplePrompts,
} from './classmoji/quizPrompts.ts';

// Repo analytics snapshot payload types
export type {
  CommitRecord,
  ContributorRecord,
  LanguagesMap,
  PRSummary,
  SnapshotPayload,
} from './classmoji/repoAnalytics.types.ts';

// Repo analytics service entry points (server-only; touches Prisma)
export { aggregateForTeam } from './classmoji/repoAnalytics.service.ts';
export type { TeamAggregate, TeamRepoSnapshot } from './classmoji/repoAnalytics.service.ts';

// Calendar payload shape (the item type `getClassroomCalendar` returns).
export type { ClassroomCalendarItem } from './classmoji/calendar.service.ts';

// Email helpers. Resend injects template variables raw, so every
// user-controlled value must be escaped before it becomes one.
export { appUrl, escapeHtml, escapeVars } from './emails/escape.ts';

// Repo analytics flag heuristics (pure, client-safe)
export {
  lateCommitRatio,
  isMegaCommit,
  commitMessageQuality,
  averageCommitQuality,
  busFactor,
  dumpAndRun,
  aggregateByContributor,
  commitsPerDayByContributor,
} from './classmoji/repoAnalytics.flags.ts';

// Class-site origins, and the public URL a form or a page is shared as. One
// copy, because apps/pages, apps/webapp and the MCP build these links and have
// to build the same ones; apps/pages re-exports them under the local names it
// already used.
export {
  siteBaseDomain,
  siteOrigin,
  customDomainOrigin,
  seoOriginFor,
  canonicalOriginForSite,
  publicFormUrlFor,
  pageShareUrlFor,
} from './classmoji/siteLinks.ts';
export type { SeoOriginInput } from './classmoji/siteLinks.ts';

// Chat agents' shared storage pieces, and Ask Moji's conversation types (the
// session route and the ask-moji task build against these).
export type { ChatGrant, ReplyState, RedeliveryPolicy } from './classmoji/chatShared.ts';
export type {
  AskMojiGrant,
  AskMojiRefusal,
  AskMojiRuntimeState,
  AskMojiSettingsRow,
  AdmitResult as AskMojiAdmitResult,
  CreateResult as AskMojiCreateResult,
  OwnedConversation as AskMojiOwnedConversation,
  TurnContext as AskMojiTurnContext,
  AskMojiScope,
  AskMojiSummary,
  ConversationState as AskMojiConversationState,
  FindOrCreateResult as AskMojiFindOrCreateResult,
} from './classmoji/askMojiChat.service.ts';
export type { ResolvedViewing as AskMojiResolvedViewing } from './classmoji/askMojiViewing.service.ts';
export type {
  AskMojiRating,
  FeedbackSetResult as AskMojiFeedbackSetResult,
  FeedbackClearResult as AskMojiFeedbackClearResult,
} from './classmoji/askMojiFeedback.service.ts';
export type {
  UsageInsights as AskMojiUsageInsights,
  UsageWeek as AskMojiUsageWeek,
  MaterialRow as AskMojiMaterialRow,
  FeedbackReviewRow as AskMojiFeedbackReviewRow,
  FeedbackExchange as AskMojiFeedbackExchange,
} from './classmoji/askMojiInsights.service.ts';
export type {
  AskMojiAccess,
  AskMojiAvailability,
  AskMojiStartResult,
  AskMojiSessionRefusal,
  AskMojiFeedbackResult,
} from './classmoji/askMojiSession.service.ts';
