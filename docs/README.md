# docs/

Internal reference documents and runbooks for people working on Classmoji.

## What belongs where

| Kind of document | Where it lives |
|---|---|
| Documentation for instructors, students and self-hosters | The site: `apps/site/src/content/docs/docs/` (published at <https://classmoji.io/docs>) |
| Rules for changing the code (authorization, audit, deploy, conventions) | [`AGENTS.md`](../AGENTS.md) |
| Reference and runbooks that are too long for `AGENTS.md` | This directory |
| Orientation for one app or package (what it is, how to run, test and deploy it) | That directory's `README.md` |
| How to contribute | [`CONTRIBUTING.md`](../CONTRIBUTING.md) |
| The design system | [`packages/ui-components/DESIGN.md`](../packages/ui-components/DESIGN.md) |

A document here describes the system as it is. **Plans do not stay.** A design
or implementation plan may be committed while the work is under way; once it
ships, delete it, or promote what is still true into a reference document here,
a README or `AGENTS.md`. Code comments cite reference documents, never plans.

`node scripts/check-docs.mjs` (part of `npm run lint`) fails when a Markdown
file or a source comment names a `docs/` file that does not exist.

## Contents

| File | What it is |
|---|---|
| [`architecture.md`](architecture.md) | Overview: every app and package, how a request flows, auth, the data model, deployment. Start here. |
| [`audit.md`](audit.md) | The audit log reference: funnels, row shape, failure policy, what each change records, manifests. Read before writing audit code. |
| [`notifications.md`](notifications.md) | The notification system: types, recipients, the bell, email, preferences, cleanup. |
| [`db-backups.md`](db-backups.md) | Runbook for the production database backup: setup, restore, the backup monitor. |
| [`video-slides/`](video-slides/) | Source for the title cards of the tutorial videos (below). |

### `video-slides/`

Two self-contained HTML pages, each a fixed 1280×720 (16:9) title card that
scales to the window, and a PNG render of each:

| File | Card |
|---|---|
| `get-started-intro.html`, `get-started-intro.png` | "Getting started" |
| `create-classroom-intro.html`, `create-classroom-intro.png` | "Create a classroom" |

The PNGs are the video poster images the docs site uses, copied to
`apps/site/src/content/docs/docs/introduction/img-get-started-intro.png` and
`apps/site/src/content/docs/docs/instructors/img-create-classroom-intro.png`.
To change a card, edit the HTML, render it again at 1280×720 and replace both
the PNG here and the site's copy.

## App and package READMEs

Apps: [webapp](../apps/webapp/README.md) ([routes](../apps/webapp/ROUTES.md),
[tests](../apps/webapp/tests/README.md)),
[pages](../apps/pages/README.md), [slides](../apps/slides/README.md),
[admin](../apps/admin/README.md), [mcp](../apps/mcp/README.md),
[collab](../apps/collab/README.md), [content](../apps/content/README.md),
[errors](../apps/errors/README.md),
[backup-monitor](../apps/backup-monitor/README.md),
[site](../apps/site/README.md), [hook-station](../apps/hook-station/README.md).
`apps/ai-agent` and `vendor/mojishell` are private submodules with their own
documentation.

Packages: [services](../packages/services/README.md),
[database](../packages/database/README.md), [auth](../packages/auth/README.md),
[utils](../packages/utils/README.md),
[ui-components](../packages/ui-components/README.md),
[collab](../packages/collab/README.md),
[page-schema](../packages/page-schema/README.md),
[page-html](../packages/page-html/README.md),
[content-signing](../packages/content-signing/README.md),
[content](../packages/content/README.md),
[workers](../packages/workers/README.md); the Python team-set solver in
[tasks](../packages/tasks/python/README.md).

Other: [`infra/gitlab-staging/README.md`](../infra/gitlab-staging/README.md),
[`scripts/collab-dev/README.md`](../scripts/collab-dev/README.md).
