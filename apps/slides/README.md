# @classmoji/slides (apps/slides)

The slide deck app: a Reveal.js-based editor, presenter, speaker view and
audience "follow" view for decks stored in a classroom's content repository. It
is a React Router app behind an Express server (`server.ts`) that also runs a
Socket.IO server for presenter-to-audience sync. It runs on its own origin; the
webapp links to it and frames it.

Rules (authorization, audit rows, service isolation, light/dark mode) are in
[`AGENTS.md`](../../AGENTS.md). This file only orients.

## Run it

- `npm run dev` from the root starts it with the rest of the stack;
  `npm run slides:dev` starts only this app.
- Port: `6500 + DEVPORT_ID × 10` (`scripts/devport-env.sh`; `SLIDES_URL`).
- `slides:dev` runs `server.ts` with `node --conditions=development`
  (`AGENTS.md`, Build, Test, and Development Commands).
- `GET /health` is the health check.

## Scripts (`package.json`)

| Script | What it does |
| --- | --- |
| `slides:dev` | dev server (`server.ts`, Vite middleware) |
| `slides:build` | `react-router build` (root: `npm run slides:build`) |
| `slides:start` | production server (`NODE_ENV=production`) |
| `typecheck` | `tsc --noEmit` |
| `test`, `test:ui`, `test:headed`, `test:debug` | Playwright |

## Layout

```
server.ts            Express + Socket.IO entry (session read from the cookie)
server/              multiplexJoin.ts (who may join or broadcast a deck room), sentry.ts
actionOrigins.js     hosts allowed to post forms (ACTION_ORIGIN_HOSTS build arg)
app/
  routes.ts          file-system flat routes
  routes/
    $slideId                     the deck: view and edit
    $slideId_.present|speaker|follow   presenter, speaker notes, audience view
    $slideId_.frame.$, .render-view, .thumbnail-source, .download
    $classroomSlug.new, $classroomSlug.$slideId.delete|link|replace
    api.media.*, api.slides.$slideId.*   uploads and block APIs
    content.$org.$repo.$         legacy content proxy, kept for old links
    health, test-login
  components/        RevealSlides, RevealPresenter, SpeakerView, blocks/, collab/, …
  utils/             deckDelivery.server.ts, audit.server.ts, csp.server.ts, collab/, …
  styles/            global.css
tests/               unit/, e2e/, helpers/, content-pipeline.spec.ts
```

Deck reading, saving and delivery rules live in
[`packages/services`](../../packages/services/README.md) (`@classmoji/services/slides`
and the content services); live editing goes through `apps/collab` with the
shared pieces in [`packages/collab`](../../packages/collab/README.md).

## Tests

All tests are Playwright (`playwright.config.ts`, one project, `slides-e2e`,
matching every `*.spec.ts` under `tests/`):

- Unit specs: from `apps/slides`, `npx playwright test tests/unit`. They include
  the audit manifests (`actionAudit.manifest.spec.ts`,
  `write-refusal-audit.spec.ts`).
- End to end (`tests/e2e/`): needs the dev stack running. From the root:
  `npm run slides:test`.
- `npm run e2e:content` (root) runs the `content-pipeline` specs of pages and
  slides.

## Build and deploy

- Image: `apps/slides/Dockerfile`; Fly app `classmoji-slides` (`fly.toml`, one
  machine always running).
- Staging: `.github/workflows/deploy-fly-staging.yml` on a push to `staging`
  (image from `build-fly-staging.yml`). Production: `deploy-fly-prod.yml` on a
  push to `main`. Both wait for the webapp deploy, which runs the migrations.
- The image build runs `scripts/check-server-externals.mjs`.

## What depends on it

- The webapp links to decks and their presenter views.
- `apps/mcp` builds deck links from `SLIDES_URL` and renders decks for
  `deck_render`.
- `apps/pages` treats the slides host as a frameable origin.

## Constraints worth knowing

- Form posts are accepted only from the hosts in `ACTION_ORIGIN_HOSTS`
  (`actionOrigins.js`, kept identical to the webapp's). A new public host goes
  in `build-fly-staging.yml` and `deploy-fly-prod.yml`.
- This app loads only `tokens.css` and `components.css` from
  `packages/ui-components`, not `theme.css`: the webapp's token utility classes
  do not exist here (`AGENTS.md`, Coding Style).
- The `/content/` route refuses page documents; signed delivery through
  `apps/content` is the path for new content.
- Keep code inside this app; import shared packages, never another app's
  internals (`AGENTS.md`, Service Isolation).

See also [`docs/architecture.md`](../../docs/architecture.md) and
[`docs/audit.md`](../../docs/audit.md).
