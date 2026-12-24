# @classmoji/services

The business logic of Classmoji: every rule about classrooms, coursework,
grades, content, git providers, billing and audit that more than one surface
needs. The webapp, pages, slides, admin, MCP, collab and hook-station apps and
the Trigger.dev tasks in `packages/tasks` all call it, so a rule written here
holds on every surface. It is a source-only workspace package: there is no build
step, and `package.json` `exports` point at the TypeScript files.

Rules for changing it are in [AGENTS.md](../../AGENTS.md) (Ship Runbook, Service
Isolation, Authorization Patterns, Writing audit rows). This file is a map.

## Layout

| Directory | What is in it |
|---|---|
| `src/classmoji/` | The domain services, one `*.service.ts` per area (about 100), plus pure helper and contract modules beside them. `index.ts` assembles them into `ClassmojiService`. |
| `src/git/` | The git provider abstraction: `GitProvider.ts`, `GitHubProvider.ts`, `GitLabProvider.ts`, token errors, rate-limit watch, `deleteRepoById.ts`. |
| `src/content/` | `ContentService` (writes to a classroom's content repository), content URLs, file validation, the three-way merge, the markdown importer, and `extract/` (text extraction for search). |
| `src/slides/` | The deck engine: parse, merge, ops, save, previews, `safeMarkup/`, and `slideSource.ts` (what a FILE or LINK slide may be). |
| `src/media/` | The media library: R2 client, keys, quota, staging, stored files. |
| `src/render/` | The render contract and view tokens for headless renders (`deck_render`, `page_render`). |
| `src/autograding/` | Workflow and CI generation for autograding, and the callback token. |
| `src/emails/` | Email templates and `sync-templates.mjs`, which publishes them to Resend. |
| `src/helper/` | `HelperService` (cross-service operations that also trigger tasks), `runWait.ts`, `triggerConfig.ts`. |
| `src/helpers/` | Small shared helpers (`concurrency.ts`, `workersAi.ts`). |
| `src/stripe/`, `src/fly/` | `StripeService` and `FlyCertService`. |

## Conventions

- **`*.service.ts`** is a module of exported functions that reads or writes the
  database or a provider. A file without the suffix in `src/classmoji/` is a
  pure module: a contract, a rule, a payload builder or constants
  (`calendarPolicy.ts`, `scopedId.ts`, `teamSetConfig.ts`).
- **`ClassmojiService`** (`src/classmoji/index.ts`) is one object whose keys are
  the service modules: `ClassmojiService.classroom`, `.assignment`, `.audit`,
  `.pageSections`, and so on. A new service is imported there and added to the
  object under a camelCase key.
- **Typed refusals.** Services throw their own error classes carrying a `code`
  (and often a `status`), which the root barrel exports so web routes and MCP
  tools can answer the same refusal.
- **One rule, every surface.** A rule that the web, the MCP and the class site
  must agree on lives in one function here (AGENTS.md, Ship Runbook, "Have MCP
  parity").

## Importing: root barrel or subpath

The root barrel (`src/index.ts`, `import { ClassmojiService } from
'@classmoji/services'`) exports `ClassmojiService`, `HelperService`,
`StripeService`, `FlyCertService`, the git provider layer, `ContentService` and
the error classes and types the surfaces share. Server code in the webapp,
pages, slides, MCP, collab, hook-station and tasks imports from it.

Importing `ClassmojiService` pulls every service into the importer's bundle.
The subpath exports in `package.json` exist for callers that must not pay that:

- **`apps/admin` and `packages/auth` import each service by subpath only**
  (`import * as feedbackService from '@classmoji/services/feedback'`). Lint
  enforces it: the `no-restricted-imports` override for
  `apps/admin/app/**` and `packages/auth/src/**` in
  [`.oxlintrc.json`](../../.oxlintrc.json) refuses `ClassmojiService` and
  `HelperService` from the root (type-only imports are allowed;
  `packages/auth/src/mediaHttp.ts` is exempted). A service they need that has no
  subpath gets one added to `exports`.
- **Browser bundles** import the pure modules by subpath, never the root:
  `./team-set-*`, `./form-contract`, `./calendar-policy`, `./flags`,
  `./slides/*`, `./import-progress` and the other contract modules. The few
  values the root barrel exports for client use are import-light on purpose;
  the comments in `src/index.ts` explain each.
- **Heavy or single-purpose code**: `./markdown-importer` (marked, prettier;
  only the `page-import-convert` task), `./content/extract`, `./workers-ai`.

`@classmoji/content` is a re-export shim over this package; new code imports
from here.

## Content signing

Only `src/classmoji/contentDelivery.service.ts` and
`src/classmoji/deckRenderToken.service.ts` may import the signers from
`@classmoji/content-signing`. That is a security gate enforced by lint, not a
style rule: see AGENTS.md (Coding Style) and
[packages/content-signing/README.md](../content-signing/README.md).

## Audit rows

`src/classmoji/audit.service.ts` is the writer behind `ClassmojiService.audit`
(and `@classmoji/services/audit`). A service that makes a change takes an
`actor` from its caller and writes the row itself with
`recordForActor(actor, row)`, after the change has committed and only when
something changed; `actor: null` writes nothing. A change with no person acting
(a cron, a webhook) goes through `recordSystem`. Resource types come from
`auditResourceTypes.ts`. What each service records, the failure policy and the
manifest tests are in [docs/audit.md](../../docs/audit.md); read it before
changing audit code.

## Tests

Vitest (`vitest.config.ts`: `src/**/*.test.ts`, Node environment). Tests sit in
a `__tests__/` directory beside the code they cover. Files named
`*.integration.test.ts` run against a real Postgres and skip themselves unless
`DATABASE_URL` names a local database other than the shared dev one, so a run
without a devport database passes with those suites skipped.

```
npm run test -- --filter=@classmoji/services    # root; runs through scripts/devport.sh, on the worktree's database
npm run typecheck -w packages/services
```

## Constraints

- Import the Prisma client and types from `@classmoji/database/client`, never
  `@prisma/client` (lint).
- Code here also runs on Cloudflare Workers through apps/admin: hand un-awaited
  work to `waitUntil()` from `@classmoji/database` (AGENTS.md, Cloudflare
  Workers).
- `@classmoji/page-html` is a dev dependency only: services use it in tests and
  never at runtime.
- Dependencies: `@classmoji/database`, `@classmoji/utils`,
  `@classmoji/content-signing`. It does not depend on `@classmoji/auth`; auth
  depends on it.
