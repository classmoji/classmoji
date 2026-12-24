# @classmoji/admin (apps/admin)

The platform-admin app: cross-classroom search of people and classrooms,
account impersonation ("View as"), the feedback board's triage tab, approval of
self-managed Gitlab instances, and operations and insights screens. It is for
platform admins only: access is gated on `PLATFORM_ADMIN_USER_IDS`, and with
that unset the app answers 403 to everyone.

A React Router app on its own origin. It shares the webapp's session cookie and
runs the webapp's `auth` object (`@classmoji/auth/server`).

Rules: [AGENTS.md](../../AGENTS.md) (apps/admin under Project Structure;
Cloudflare Workers under Environments & Deployment; Service Isolation) and
[docs/audit.md](../../docs/audit.md) for the platform audit log.

## Run it

- `npm run dev` from the root starts it with the rest of the stack;
  `npm run admin:dev` starts it alone (`server.ts` on Express with Vite
  middleware, run with `node --conditions=development`).
- Port: `7500 + DEVPORT_ID × 10` (`ADMIN_PORT` in `scripts/devport-env.sh`).
- On workerd locally: `npm run admin:dev:cf -w apps/admin` with
  `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` set to the
  database URL from `.dev-context`. It builds, then runs `wrangler dev`: no
  HMR. Use `admin:dev` for day-to-day work.

## Scripts (`package.json`)

| Script | What it does |
|---|---|
| `admin:dev` | Node dev server (`server.ts`) |
| `admin:dev:cf` | Worker build for the `dev` environment, then `wrangler dev` |
| `admin:build` | `react-router build` for Node (root: `npm run admin:build`) |
| `admin:build:cf` | `BUILD_TARGET=cloudflare react-router build` |
| `admin:start` | Production Node server |
| `admin:deploy:staging` | Worker build for `staging`, then `wrangler deploy` (CI does this; see below) |
| `typecheck`, `test` | `tsc --noEmit`; Vitest |

## Build and deploy

Two targets from one codebase, chosen by `BUILD_TARGET`:

- **Cloudflare Worker** (what serves `admin.staging.classmoji.io` and
  `admin.classmoji.io`): entry `workers/app.ts`, config `wrangler.jsonc`
  (environments `dev`, `staging`, `production`, picked at build time by
  `CLOUDFLARE_ENV`). The database comes through Hyperdrive. Deployed by the
  `deploy-admin-worker` job in `.github/workflows/deploy-fly-staging.yml` and
  `deploy-fly-prod.yml`, after the webapp's migrations, together with an
  allowlist of Infisical secrets.
- **Node** (`server.ts`, `Dockerfile`, `fly.toml`): the Fly app
  `classmoji-admin`, kept as the way back.

The Worker glue (Vite plugin, fetch handler, load context) is
[`packages/workers`](../../packages/workers/README.md).

## Layout

```
app/
  routes.ts, routes/     _shell.* screens (classrooms, people, users, feedback,
                         gitlab-instances, insights, ops.*, content-delivery),
                         api.auth.$.ts, api.search, api.view-as, health
  utils/audit.server.ts  the platform audit funnel
  components/, hooks/, styles/
workers/app.ts           Worker entry
server.ts, server/       Node entry
```

## Tests

`npm run test -- --filter=@classmoji/admin` from the root, in a devport
worktree (Vitest; `__tests__/` folders next to the code).

## Constraints

- **Audit first.** A read of people's data writes its `platform_audit_logs`
  row before the data goes out; no row, no data.
- **`api.auth.$` forwards only the auth calls this app makes** and answers 404
  to the rest: a new auth call must be added to that route.
- **Services by subpath only** (`@classmoji/services/<name>`), never
  `ClassmojiService`; lint enforces it
  ([packages/services/README.md](../../packages/services/README.md)).
- **On workerd, Prisma works only inside a request**, and un-awaited work goes
  to `waitUntil()` from `@classmoji/database`.
- **A new env var read here** goes in the `deploy-admin-worker` allowlist in
  both deploy workflows, or the feature is off on the Worker.
