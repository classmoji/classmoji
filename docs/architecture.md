# Architecture

A short map of the system for people. Rules for changing it are in
[AGENTS.md](../AGENTS.md); each app and package has its own README.

## What it is

Classmoji is classroom management for coding courses, built on git. A
classroom is tied to a Github organization or a Gitlab group. Instructors
publish modules, pages, slides, quizzes, forms and assignments; students do
their coding work in repositories on the provider, or hand in files; staff
grade with emoji that map to scores. Course content (pages, decks) is stored
in a content repository on the provider and served from a cache.

The repository is an npm workspaces + Turbo monorepo (Node 24+).

## Apps

| App | Purpose | Runtime | Deploy target |
|---|---|---|---|
| `apps/webapp` | Main app for all four roles; hosts better-auth and the OAuth authorization server | React Router (Node) | Fly `classmoji-webapp` |
| `apps/pages` | Page editor and reader, forms, class sites | React Router (Node, Express) | Fly `classmoji-pages` |
| `apps/slides` | Deck editor and presenter (Reveal.js) | React Router (Node, Express) | Fly `classmoji-slides` |
| `apps/admin` | Platform-admin console, "View as" | React Router | Cloudflare Worker (Fly `classmoji-admin` as the way back) |
| `apps/mcp` | MCP server for AI clients, Ask Moji and the quiz agent | Fastify (Node) | Fly `classmoji-mcp` |
| `apps/collab` | Live co-editing server for pages and decks | Node, single instance | Fly `classmoji-collab` |
| `apps/hook-station` | Webhook receiver: verifies provider, Stripe and Resend deliveries and starts Trigger.dev tasks (being replaced) | Fastify (Node) | Fly `classmoji-hook-station` |
| `apps/content` | Serves signed classroom content from R2, backfilling from the git provider | Cloudflare Worker | `classmoji-content` |
| `apps/errors` | Browsers' Sentry relay | Cloudflare Worker | `classmoji-errors` |
| `apps/backup-monitor` | Daily check that the database backup reached R2 | Cloudflare Worker (cron) | `classmoji-backup-monitor` |
| `apps/site` | Marketing site, blog and public docs | Astro | Cloudflare Worker (Fly `classmoji-site` as the way back) |
| `apps/ai-agent` | Private submodule: the chat agents' Trigger.dev tasks (quiz, Ask Moji) | Trigger.dev | Deployed with `packages/tasks` |

## Packages

| Package | Purpose |
|---|---|
| `packages/database` | Prisma schema, migrations and client builders (Postgres) |
| `packages/services` | Business logic shared by every surface (`ClassmojiService`), git provider layer, content, media, emails |
| `packages/auth` | The better-auth instance and the classroom gates |
| `packages/utils` | Pure helpers and contracts shared by browser, servers and tasks; Sentry setup |
| `packages/tasks` | The Trigger.dev project: background and scheduled tasks (`src/workflows/`) |
| `packages/ui-components` | Shared React components and the design tokens |
| `packages/collab` | Shared contract of live editing (rooms, deck Y.Doc conversion, internal API types) |
| `packages/page-schema` | Page block schema and headless editor |
| `packages/page-html` | HTML → page blocks (Node only, jsdom) |
| `packages/content-signing` | Signing and verification of content URLs and render tokens |
| `packages/content` | Re-export shim over `packages/services` |
| `packages/workers` | Glue for running a React Router app on Cloudflare Workers |
| `vendor/mojishell/packages/{contract,core,react}` | Private submodule: runnable code exercises, imported only through `@classmoji/ui-components/mojishell` (browser) and `@classmoji/services/code-exercise-check` (server) |

## How a request flows

- **Web.** A browser request reaches a route's loader or action in the webapp
  (or pages, slides, admin). The route runs its own gate from
  `@classmoji/auth/server`, calls `ClassmojiService` in `packages/services`,
  which reads and writes Postgres through `@classmoji/database` and talks to
  Github or Gitlab through the provider layer, and writes an audit row.
- **Background work.** Slow or provider-heavy work (creating repositories,
  imports, emails, content checkpoints, backups, crons) runs as Trigger.dev
  tasks in `packages/tasks`. Services trigger them; tasks call the same
  services.
- **Webhooks.** Github, Gitlab, Stripe and Resend deliver to the webhook
  receiver, which verifies the signature and starts a task. It holds no
  business rules.
- **MCP.** An AI client calls `POST /mcp` on `apps/mcp` with a token the
  webapp issued. The tool registry resolves the classroom and role, then the
  tool calls the same service functions as the web route, with the same gates
  and audit rows. Ask Moji and the quiz agent (Trigger.dev tasks) read course
  data only through the MCP, with a per-turn token.
- **Live editing.** In classrooms with `Classroom.collab_enabled`, editors in
  pages and slides open a WebSocket to `apps/collab`. Edits reach git only
  through the `content-checkpoint` task.
- **Content delivery.** The apps mint signed URLs
  (`packages/content-signing`, called only from `packages/services`).
  `apps/content` verifies the signature and serves from R2, fetching from the
  provider on a miss. Uploaded media lives in a separate R2 bucket.

## Auth

`packages/auth` builds the one better-auth instance: Github and Gitlab
sign-in, email and password with emailed codes, sessions, the admin plugin
("View as"), and the OAuth provider that issues MCP access tokens. The webapp
serves it at `/api/auth/*`; pages, slides and admin read the shared session
cookie; the MCP checks bearer tokens. Authorization is per classroom
and per role (`Role`: `OWNER`, `TEACHER`, `ASSISTANT`, `STUDENT`), decided by
the gates in `@classmoji/auth/server`. See AGENTS.md, Authorization Patterns.

## Data model

Models in `packages/database/schema.prisma`, by area:

- **People and access:** `User`, `Account` (git identity lives here),
  `Session`, `Subscription`, `ClassroomMembership` (a user's role in a
  classroom; one person may hold several), `ClassroomInvite`, `StaffInvite`.
- **Classrooms:** `GitOrganization` (a Github organization or Gitlab group;
  `GitLabInstance` for self-managed Gitlab), `Classroom`, `ClassroomSettings`,
  `ClassroomSite`.
- **Coursework:** `Module` → `ModuleItem` and `Assignment` (`AssignmentType`:
  `REPO`, `QUIZ`, `FORM`, `SUBMISSION`). A `Repository` is the template that
  becomes one `GitRepo` per student or team; a `GitRepoAssignment` is one
  student's or team's submission for one assignment. `Quiz` / `QuizAttempt`,
  `Form` / `FormResponse`, and `AssignmentSubmission` (hand-ins) are the other
  kinds of work.
- **Grading:** `AssignmentGrade`, `EmojiMapping`, `LetterGradeMapping`,
  `GitRepoAssignmentGrader`, `RegradeRequest`, `TokenTransaction`.
- **Teams:** `Team`, `TeamMembership`, `Tag`, `TeamTag`, `TeamSet`.
- **Content:** `Page`, `Slide`, `CalendarEvent`, `LexiconTerm`,
  `PageCommentThread`, `ContentAsset`, `MediaObject`, `CollabDoc`.
- **Records:** `AuditLog`, `PlatformAuditLog`, `Notification`,
  `NotificationPreference`.

The coursework rules are in AGENTS.md, Coursework model.

## Deployment

- **Fly.io** runs webapp, pages, slides, mcp, collab and the webhook receiver.
  A push to `staging` deploys staging; a push to `main` deploys production
  (`.github/workflows/deploy-fly-staging.yml`, `deploy-fly-prod.yml`). The
  webapp's release command runs the migrations; the other deploys and the
  Trigger.dev worker wait for it.
- **Cloudflare Workers** run admin and site (deployed by the same two
  workflows), content and errors (`deploy-cloudflare-staging.yml`,
  `deploy-cloudflare-prod.yml`) and backup-monitor (deployed by hand).
- **Postgres**: Neon in production; Docker locally (`npm run db:start`).
- **Trigger.dev** runs `packages/tasks`, deployed from the same workflows.
- **Storage**: Cloudflare R2 for cached content, media and database backups.
- **Secrets** live in Infisical. Details: AGENTS.md, Environments & Deployment.

Locally, `npm run dev` starts the stack; ports are a base plus
`DEVPORT_ID × 10` (`scripts/devport-env.sh`): webapp 3000, webhook receiver
4001, slides 6500, pages 7100, admin 7500, collab 7700, MCP 8100.

## Where to read next

- [AGENTS.md](../AGENTS.md): the rules.
- [docs/audit.md](audit.md): audit rows.
- [docs/notifications.md](notifications.md): the notification system.
- [docs/db-backups.md](db-backups.md): backups and restore.
- Package and app READMEs, starting with
  [packages/services](../packages/services/README.md) and
  [apps/webapp](../apps/webapp/README.md).
- Public documentation: <https://classmoji.io/docs>, source in
  `apps/site/src/content/docs/docs/`.
