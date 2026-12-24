# apps/site

The public website at classmoji.io: marketing pages, the blog, and the user
documentation (`/docs`). An Astro site; the docs are built with Starlight.
Every page is prerendered; the only server code answers `/api/contact`,
`/health` and the 404 page.

Deployment rules are in [AGENTS.md](../../AGENTS.md), Environments &
Deployment, Cloudflare Workers.

## Never `npm install` here

The package (`site`) is a workspace of the monorepo. `npm install` inside
`apps/site` in the checkout acts on the workspace root and its lockfile.
Install from the repository root, and use `cloudflare/build.sh` (below) for
anything that needs the Cloudflare packages.

## Run it

`npm run site:dev` from the repository root (`astro dev`; Astro prints the
port). It is not part of `npm run dev` and has no devport port.

## Two build targets

`astro.config.mjs` builds the same site two ways, chosen by `BUILD_TARGET`:

| Target | How | Output | Used for |
|---|---|---|---|
| Node (default) | `npm run build` (`astro build`, `@astrojs/node`) | `dist/server/entry.mjs`, run by `Dockerfile` | The Fly app `classmoji-site` (`fly.toml`), kept scaled to zero as the way back |
| Cloudflare Workers | `npm run build:cf` (`cloudflare/build.sh`, `BUILD_TARGET=cloudflare`) | `dist/client` (static assets) and a Worker, with `dist/server/wrangler.json` | `classmoji.io` and `site.staging.classmoji.io` |

The Cloudflare packages (`@astrojs/cloudflare`, `@cloudflare/vite-plugin`,
`wrangler`) are deliberately not in `package.json`.
`cloudflare/install.sh <copy of apps/site>` installs them, pinned, into a
standalone copy of the site outside the checkout (it refuses a directory inside
the repo); its header explains why and which pins move together.
`cloudflare/build.sh` copies the site to a work directory, runs `install.sh`,
builds for `CLOUDFLARE_ENV` (default `dev`), runs `cloudflare/check-build.mjs`
on the output and copies `dist/` back. Then, from `apps/site`:
`npx wrangler dev -c dist/server/wrangler.json --port 8787`.

`wrangler.jsonc` defines the `dev`, `staging` and `production` environments;
the environment is fixed at build time by `CLOUDFLARE_ENV`.

## Deploy

The `deploy-site-worker` job in `.github/workflows/deploy-fly-staging.yml`
(push to `staging`) and `deploy-fly-prod.yml` (push to `main`) runs when
`apps/site/**` changes: standalone install, tests, Worker build, deploy with
`RESEND_API_KEY` from Infisical, then a smoke check. Staging is served
`noindex`. `www.classmoji.io` is not attached.

## Layout

```
src/
  pages/                 marketing pages, blog routes, api/contact.ts
  content/blog/          blog posts (one folder per post, index.md(x))
  content/docs/docs/     the user documentation (Starlight), served under /docs
  content.config.ts      the blog and docs collections
  components/, layouts/, styles/, assets/
  components/docs/       Starlight component overrides (sidebar, header, footer)
  lib/contactGuard.ts    the contact form's guards
  cloudflare/            Worker-only modules (health.ts)
  middleware.ts
cloudflare/              install.sh, build.sh, check-build.mjs
```

## Documentation

- Pages are `.mdx` files under `src/content/docs/docs/` (`introduction/`,
  `instructors/`, `students/`, `self-hosting/`, `open-source/`).
- The sidebar is the `sidebar` array of the Starlight config in
  `astro.config.mjs`: a new page must be added there by `slug`.
- `node scripts/check-docs.mjs` (part of `npm run lint`, and
  `.github/workflows/pr-docs-check.yml`) fails on a docs link or sidebar slug
  with no page, a page missing from the sidebar, and a variable in
  `.env.example` that `self-hosting/environment-variables.mdx` does not name.
  Some docs pages are copied as test fixtures in `packages/services`;
  `node scripts/check-docs.mjs --fix-fixtures` refreshes them.

## Tests

`npm run test -w apps/site` (Vitest; `src/lib/contactGuard.test.ts`).

## Constraints

- No Sentry here, and no database or session.
- A custom-domain route in `wrangler.jsonc` takes over an existing DNS record
  on deploy: add a hostname only together with its DNS step.
