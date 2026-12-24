# @classmoji/utils

Pure helpers and shared contracts used on both sides of the wire: grade and
quiz maths, naming rules, limits, copy, and the Sentry setup. Nothing here
reads the database (the package does not depend on `@classmoji/database` or
`@classmoji/services`), so it is safe to import from browser code, servers,
Workers and Trigger.dev tasks. Source-only: no build step.

Code that needs the database or a git provider belongs in
[`packages/services`](../services/README.md).

## Root export (`src/index.ts`)

`import { … } from '@classmoji/utils'` re-exports the general modules, among
them:

| Area | Files |
|---|---|
| Grades and lateness | `grades.ts`, `graders.ts`, `lateness.ts`, `extensionPrice.ts`, `regrade.ts`, `submissionFeedback.ts`, `emojis.ts` |
| Quizzes | `quiz.ts`, `quizScore.ts`, `quizGrade.ts`, `quizResults.ts`, `quizAssignment.ts` |
| Git naming and identity | `repoNames.ts`, `gitIdentity.ts`, `gitWeb.ts`, `gitlabInstance.ts`, `repoLimits.ts`, `studentsWithoutGit.ts` |
| Content and pages | `content.ts`, `docs.ts`, `blockAssetRefs.ts`, `lexicon.ts`, `subdomains.ts` |
| Hand-ins and files | `handIn.ts`, `fileStorage.ts` |
| Visibility | `assignmentVisibility.ts`, `hiddenRows.ts`, `staffRoles.ts` |
| General | `csv.ts`, `timeZone.ts`, `naturalSort.ts`, `debounce.ts`, `runtime.ts`, `processSafety.ts`, `avatar.ts`, `categoricalColor.ts` |

## Subpaths

Modules with heavier or narrower dependencies are exported only by subpath
(`package.json` `exports`):

- `./quiz-agent`, `./quiz-agent/limits`, `./quiz-agent/copy` and `./ask-moji`,
  `./ask-moji/limits`, `./ask-moji/copy`: the contracts between the webapp, the
  MCP and the chat agents' Trigger.dev tasks (schemas, tool names, limits,
  copy). `./agents/projection`, `./agents/limits` are shared by both agents.
- `./sentry` (browser), `./sentry-node` (`initServerSentry`), `./sentry-server`,
  `./sentry-scrub` (the one scrubber, `SENSITIVE_PATHS`), `./error-report`
  (`reportError`). Rules: [AGENTS.md](../../AGENTS.md), Sentry.
- `./ai-models`, `./themes`, `./email`, `./webapp-links`, `./return-path`,
  `./runtime`, `./zod-formats`, `./input-caps`, `./upload-limit`,
  `./upload-concurrency`, `./repo-limits`, `./repo-contributions`,
  `./quiz-excluded-paths`, `./import-templates`, `./import-quizzes`,
  `./import-project-template`.
- `./testing/route-actions`, `./testing/action-audit`, `./testing/refusal-guard`:
  helpers behind the apps' audit and refusal manifest tests.

## Tests

`npm run test -- --filter=@classmoji/utils` from the root (Vitest;
`src/__tests__/` and a `__tests__/` folder in each subdirectory). No database
is needed.

## Constraints

- Keep it free of database, service and Node-only imports at the root: browser
  bundles import it. Node-only code goes behind a subpath (`./sentry-node`).
- The quiz and Ask Moji contracts are read by the deployed Trigger.dev worker
  as well as the webapp; a change reaches both in one deploy (AGENTS.md,
  Trigger.dev), but check that old and new sides can coexist mid-deploy.
