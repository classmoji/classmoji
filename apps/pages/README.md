# @classmoji/pages (apps/pages)

The course pages app: the BlockNote page editor, the read-only page reader,
forms (builder, public fill pages, responses, team sets built from responses),
the classroom Lexicon, and the public class sites served on
`{subdomain}.{SITE_BASE_DOMAIN}` and custom domains. It is a React Router app
behind an Express server (`server.ts`), on its own origin; the webapp frames it
and links to it.

The rules for this app are long and specific (one reader, locked-section
redaction, page comments, class-site visibility, lexicon term marks). They are
in [`AGENTS.md`](../../AGENTS.md) under "apps/pages" in Project Structure; read
that section before changing a read path. This file only orients.

## Run it

- `npm run dev` from the root starts it with the rest of the stack;
  `npm run pages:dev` starts only this app.
- Port: `7100 + DEVPORT_ID × 10` (`scripts/devport-env.sh`; `PAGES_URL`).
- `pages:dev` runs `server.ts` with `node --conditions=development`. Without
  that flag every request fails with "Invalid `context` value" (`AGENTS.md`,
  Build, Test, and Development Commands).
- `GET /health` is the health check. Class sites are off when
  `SITE_BASE_DOMAIN` is unset.

## Scripts (`package.json`)

| Script | What it does |
| --- | --- |
| `pages:dev` | dev server (`server.ts`, Vite middleware) |
| `pages:build` | `react-router build` (root: `npm run pages:build`) |
| `pages:start` | production server (`NODE_ENV=production`) |
| `typecheck` | `tsc --noEmit` |
| `test`, `test:ui`, `test:headed`, `test:debug` | Playwright |

## Layout

```
server.ts               Express entry: Sentry, static files, class-site host rewrite
server/                 siteHost.ts (host → /_site/:subdomain rewrite),
                        customDomains.ts (custom-domain snapshot), loadContext.ts
readerIslandAssets.js   build glue for the reader island (used by vite.config.js)
app/
  routes.ts             flat routes + the forms, class-site and _render trees
  routes/               editor and reader ($classroomSlug.*), lexicon, api.*, health
  forms/                admin/ (list, builder, responses, teams) and fill/
  site/                 class-site renderer (home, page, schedule, sign-in)
  render/               _render/page: the document MCP `page_render` screenshots
  reader-island/        client entry that mounts the reader in non-hydrated documents
  components/           editor/, reader/ (PageReader), comments/, lexicon/, forms/, …
  utils/                readerPayload.server.ts (buildReaderPayload), audit.server.ts,
                        frameHosts.server.ts, pageSections.server.ts, …
  styles/               tailwind.css and the reader/editor stylesheets
tests/                  unit/, e2e/, helpers/, matrix/, content-pipeline.spec.ts
```

Block definitions come from
[`packages/page-schema`](../../packages/page-schema/README.md); this app attaches
the React renderers. Saving, sections, comments and lexicon rules live in
[`packages/services`](../../packages/services/README.md). Live editing talks to
`apps/collab` through [`packages/collab`](../../packages/collab/README.md).

## Tests

All tests are Playwright (`playwright.config.ts`), in four projects:

- `unit` (`tests/unit/*.spec.ts`): no database and no running stack. From
  `apps/pages`: `npx playwright test --project=unit`. It includes the audit
  manifests (`actionAudit.manifest.spec.ts`, `write-refusal-audit.spec.ts`).
- `pages-e2e` (everything else under `tests/`), with `pro-setup` /
  `pro-teardown` around it: needs the dev stack running (the base URL is read
  from `.dev-context`) and signs in through `/test-login`. From the root:
  `npm run pages:test`.
- `npm run e2e:content` (root) runs the `content-pipeline` specs of pages and
  slides; `.github/workflows/e2e-content.yml` runs them against staging by hand.

## Build and deploy

- Image: `apps/pages/Dockerfile`; Fly app `classmoji-pages` (`fly.toml`, one
  machine always running).
- Staging: `.github/workflows/deploy-fly-staging.yml` on a push to `staging`
  (image from `build-fly-staging.yml`). Production: `deploy-fly-prod.yml` on a
  push to `main`. Both wait for the webapp deploy, which runs the migrations.
- The image build runs `scripts/check-server-externals.mjs` and
  `scripts/check-no-dom-runtime.mjs apps/pages`: the server must not import
  jsdom, `@blocknote/server-util` or `@classmoji/page-html` at runtime.

## What depends on it

- The webapp frames pages (docked reader, peek drawer, page editor window) and
  links to forms and the Lexicon.
- `apps/mcp`'s `page_render` screenshots this app's `_render/page/:pageId`.
- Class sites and custom domains are served by this app only.

## Constraints worth knowing

- One reader: every read-only surface mounts `PageReader` from
  `buildReaderPayload`. A new read path that skips `redactLockedSections`
  serves locked bodies.
- This app does not load the shared `theme.css`; use `dark:` variants on stock
  Tailwind colours (`AGENTS.md`, Coding Style).
- A block config change needs a `SCHEMA_VERSION` bump in `packages/page-schema`,
  and a new style or inline type must reach every reader of page documents one
  production deploy before anything writes it.
- Keep code inside this app; import shared packages, never another app's
  internals (`AGENTS.md`, Service Isolation).

See also [`docs/architecture.md`](../../docs/architecture.md) and
[`docs/audit.md`](../../docs/audit.md).
