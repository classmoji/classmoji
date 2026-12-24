# @classmoji/web (apps/webapp)

The main Classmoji application: a server-rendered React Router app where owners,
teachers, assistants and students work with classrooms, modules, assignments,
repositories, quizzes, grades and settings. It also hosts better-auth (sign-in,
sessions, and the OAuth authorization server the MCP server relies on) at
`/api/auth/*`.

Rules for changing it (authorization, audit rows, route patterns, light/dark
mode, page layout) are in [`AGENTS.md`](../../AGENTS.md). This file only
orients; where the two disagree, `AGENTS.md` is right.

## Run it

From the repository root, `npm run dev` starts the whole stack (this app, pages,
slides, admin, MCP, collab, the webhook receiver and the Trigger.dev worker).
`npm run web:dev` starts only this app.

- Port: `3000 + DEVPORT_ID × 10` (`scripts/devport-env.sh`; 3000 in the main
  checkout). `npm run dev` writes the actual URLs and database to `.dev-context`.
- `scripts/check-no-default-secrets.mjs` refuses a placeholder or known-leaked
  secret in the environment. It is wired as `predev` / `prestart`, which npm
  never runs because the scripts are named `web:dev` / `web:start`; run it by
  hand with `node scripts/check-no-default-secrets.mjs`.
- `GET /health` is the health check Fly polls.
- `/test-login` exists only when `NODE_ENV=development` and
  `ENABLE_TEST_LOGIN=true`.

## Scripts (`package.json`)

| Script | What it does |
| --- | --- |
| `web:dev` | `react-router dev` |
| `web:build` | `react-router build` (root: `npm run web:build`) |
| `web:start` | `react-router-serve build/server/index.js` |
| `typecheck` | `react-router typegen && tsc --noEmit` |
| `web:test:unit` | Vitest, `app/**/*.test.ts(x)` |
| `web:test`, `test` | Playwright end to end (`tests/`) |
| `web:test:ui` | Playwright UI mode |

## Layout

```
app/
  root.tsx, entry.*.tsx   root loader, document, server/client entries
  routes.ts               /api/auth/* then file-system flat routes
  routes/                 one folder per route (see ../ROUTES.md; keep Markdown out of routes/, the route scanner reads every file there)
  components/
    features/             feature components shared across role prefixes
    layout/, shared/, ui/ navigation and containers, tables/stats, primitives
  utils/                  helpers; *.server.ts is server-only
                          (routeAuth.server.ts re-exports the auth gates)
  hooks/, store/, contexts/, constants/, config/ (antd themes)
  styles/                 tailwind.css (imports the shared theme), global.css
  __tests__/              app-level unit tests and test support
tests/                    Playwright suites by role (tests/README.md)
actionOrigins.js          hosts allowed to post forms (ACTION_ORIGIN_HOSTS build arg)
```

Business logic belongs in [`packages/services`](../../packages/services/README.md)
and [`packages/utils`](../../packages/utils/README.md), not in route files. UI
shared with other apps and the design tokens come from
[`packages/ui-components`](../../packages/ui-components/README.md).

## Tests

- Unit (Vitest, `vitest.config.ts`): from the root, in a devport worktree,
  `./scripts/devport.sh run npm run web:test:unit -w apps/webapp`. Tests sit in
  `__tests__/` folders next to the code. The audit and refusal manifests
  (`webActionAudit.manifest.test.ts`, `webLoaderAudit.manifest.test.ts`,
  `mutationRefusalAudit.test.ts`) fail until a new action or loader is
  classified.
- End to end (Playwright, `playwright.config.ts`): needs the dev stack running
  and a seeded database. `npm run web:test` from the root; details and the
  per-role projects are in [`tests/README.md`](tests/README.md).
- No pull-request workflow runs these; `.github/workflows/e2e.yml` is
  dispatched by hand.

## Build and deploy

- Image: `apps/webapp/Dockerfile`; Fly app `classmoji-webapp` (`fly.toml`).
- Staging deploys on a push to `staging` (`.github/workflows/deploy-fly-staging.yml`,
  image built by `build-fly-staging.yml`), production on a push to `main`
  (`deploy-fly-prod.yml`). The job runs when `apps/webapp/**`, `packages/**` or
  the root install files change.
- `fly.toml`'s `release_command` runs `prisma migrate deploy`, so this app's
  deploy is what migrates the database. The pages, slides, admin and Trigger.dev
  deploys wait for it.

## What depends on it

- `apps/mcp` validates access tokens this app issues; `apps/admin` shares its
  session cookie and auth object.
- `apps/pages` and `apps/slides` embed Ask Moji through this app's
  `ask-moji.$class.embed` route and link back to it.
- `apps/content` (the delivery Worker) calls `api.content.token` on a cache miss.

## Constraints worth knowing

- Every loader and action runs its own auth check; a layout loader does not
  protect a POST to a leaf route (`AGENTS.md`, Authorization Patterns and
  Cross-Role Route Patterns).
- Loaders and actions read the path and query from `url`, not `request.url`
  (`AGENTS.md`, Coding Style).
- A new public host must be added to `ACTION_ORIGIN_HOSTS` in the deploy
  workflows, or form posts from it are refused.
- Server externals resolve from the root `node_modules` in the image
  (`scripts/check-server-externals.mjs`).

See also [`docs/architecture.md`](../../docs/architecture.md) and
[`docs/audit.md`](../../docs/audit.md).
