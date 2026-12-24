# @classmoji/tasks

The Trigger.dev project: every background task (`src/workflows/`), the chat agents' tasks (`src/private-agents/`, from the `apps/ai-agent` submodule) and the webhooks Classmoji receives. Deploys and secrets: AGENTS.md, "Trigger.dev".

## Webhooks

Classmoji has no webhook server. Providers deliver to Trigger.dev hosted webhook endpoints, declared in `src/workflows/webhooks.ts`. For each delivery Trigger.dev checks the signature against the secret stored on the endpoint, answers the provider 200, and then starts a run of the endpoint's task, which calls a handler in `src/webhooks/`. A delivery that fails verification starts nothing and reaches no code here.

### Endpoints

| Endpoint | Task | Sender | Handler |
|---|---|---|---|
| `github` | `webhook-github` | The Github App | `src/webhooks/github.ts` |
| `gitlab` | `webhook-gitlab` | Project hooks of the default Gitlab (gitlab.com) | `src/webhooks/gitlab.ts` |
| `gitlab-classmoji` | `webhook-gitlab-classmoji` | Project hooks of gitlab.classmoji.io | `src/webhooks/gitlab.ts` |
| `stripe` | `webhook-stripe` | Stripe (subscriptions) | `src/webhooks/stripe.ts` |
| `resend` | `webhook-resend` | Resend (email delivery) | `src/webhooks/resend.ts` |

Each endpoint has one URL per Trigger.dev environment (production, staging, each developer's dev environment and each dev branch). Find it in the Trigger.dev dashboard (the environment, then Webhooks) or with the Trigger MCP's `list_webhook_endpoints`.

These env vars hold endpoint URLs, because Classmoji itself hands them out:

| Variable | Endpoint | Read by |
|---|---|---|
| `GITHUB_WEBHOOK_URL` | `github` | The setup wizard's App manifest (`apps/webapp/app/routes/setup/manifest.ts`) |
| `GITLAB_WEBHOOK_URL` | `gitlab` | `gitlabInstance.webhookUrl`, when a project hook is created or repaired |
| `GITLAB_CLASSMOJI_WEBHOOK_URL` | `gitlab-classmoji` | The same |

The Stripe and Resend URLs are only entered in those providers' dashboards.

### Secrets

An endpoint refuses every delivery until it has a secret. The secrets stay in the environment (Infisical for staging and production, `.env` locally): `GITHUB_WEBHOOK_SECRET`, `STRIPE_WEBHOOK_SECRET`, `RESEND_WEBHOOK_SECRET`, and `GITLAB_WEBHOOK_SECRET`, from which each Gitlab's token is derived (`gitlabInstance.webhookSecret`). The worker verifies nothing with them. `src/scripts/setWebhookSecrets.ts` copies each one onto its endpoint; how to run it is in the script's header. Run it once per environment, and again after changing a secret.

### One endpoint per Gitlab

An endpoint holds one secret, and each Gitlab's hooks carry that Gitlab's own token: a school's Gitlab admin can read the tokens on its projects, so a shared one would let one Gitlab forge events for another. So a Gitlab that sends hooks has its own endpoint, and an endpoint accepts only events about projects of its own Gitlab.

- `gitlab`: the default instance, at `GITLAB_WEBHOOK_URL`.
- `gitlab-classmoji`: https://gitlab.classmoji.io, at `GITLAB_CLASSMOJI_WEBHOOK_URL`.
- Any other self-managed Gitlab has no endpoint. Its projects get no hook, the `gitlab-poll-pushes` task records its pushes every 30 minutes, and its issue close and reopen events are not received.

Giving another Gitlab hooks means declaring an endpoint for it in `src/workflows/webhooks.ts` and naming it in `packages/services/src/classmoji/gitlabInstance.service.ts` ("Webhooks").

### Retries and replay

The provider is answered before the handler runs, so it never sees a handler fail and never redelivers. A run that throws is retried by Trigger.dev (`retry` on each task; `webhook-stripe` spreads its attempts over about a day). A delivery whose run failed for good is replayed from the environment's Webhooks page. Handlers must stay safe to repeat.

### "Is this ours"

Every run is billed, and the Github App is installed on organizations that never created a classroom or stopped using one. A task's `filter` reads only the delivery (headers, body) and drops event types with no handler. Whether the event concerns Classmoji needs the database, so it is the first thing each handler asks, with one indexed read, and a miss ends the run without starting another:

- a `push` must match a `GitRepo` or a classroom content repo;
- an `issues.*` event must match a `GitRepoAssignment` by issue id;
- `organization.member_added` must match an organization with at least one classroom (a `GitOrganization` row alone, which every install creates, is not enough);
- installation events are not gated: they are rare and always about us;
- a Gitlab event must be about a project on the endpoint's own Gitlab;
- a Resend event must name a form magic link's message id (the endpoint receives every email event of the account).

### Github events

Handlers are keyed `${X-GitHub-Event}.${action}`, because Github reuses action words (`created`, `deleted`) across unrelated events. `push` has no action and is routed on the event name alone.

| Event | What it does |
|---|---|
| `push` on a student repo | Default branch only; bots and branch deletions ignored. Starts `webhook-git_repo_push_handler` (`ClassmojiService.gitRepoAssignment.recordPush`), which stamps `closed_at` on every published `REPO`-mode submission for that repo (before the deadline plus purchased extensions; frozen once graded). The time is Github's `pushed_at`, never the commit date. |
| `push` on a classroom content repo | Default branch only. Starts `content-assets-sync` to refresh the classroom's path to SHA map (pages, slides). |
| `push` on a content repo with live editing (`collab_enabled`, or `collab_docs` rows left) | Also: each changed `<content_path>/content.json` (page) or `<content_path>/deck.json` (deck) the checkpoint worker did not write starts `collab-external` (`concurrencyKey` = classroom), which tells collab about the outside change. A doc that could not be told fails the run, so the push is handled again. Details: `src/webhooks/collabExternal.ts`. |
| `issues.closed` | `ISSUE`-mode submission: records the submission time (`webhook-git_repo_assignment_closed_handler`). |
| `issues.reopened` | Un-submits: clears `closed_at` (`webhook-git_repo_assignment_reopened_handler`). |
| `issues.deleted` | Marks the submission's issue as deleted (`webhook-git_repo_assignment_deleted_handler`). |
| `organization.member_added` | Roster sync for a new organization member (`webhook-member_added_handler`). |
| `installation.created` / `deleted` | Records or clears the classroom's Github App installation. |
| `installation.suspend` / `unsuspend` | A suspended installation exists but mints no tokens. |

### Gitlab events

The same tasks as the Github counterparts. Ids are scoped by the endpoint's instance before any lookup.

| Event | What it does |
|---|---|
| `Push Hook` on a student project | Default branch only; a `REPO`-mode submission. |
| `Push Hook` on a classroom's content project | Starts `content-assets-sync`. |
| `Issue Hook`, close | `ISSUE`-mode submission. |
| `Issue Hook`, reopen | Un-submits. |

Gitlab sends no event when an issue is deleted.

### Stripe events

`customer.subscription.created`, `.updated` and `.deleted`, one at a time. These handlers are the only writers of the `subscriptions` table's billing state. Only a price in `STRIPE_PRO_PRICE_ID` grants Pro; with the variable unset the run fails and is tried 12 times over about a day; after that, replay the delivery once the variable is set. A paid subscription on any other price grants nothing and fails its run without retrying, so someone looks; add the price to the variable and replay the delivery to grant it. The rules are in the header of `src/webhooks/stripe.ts`.

### Resend events

`email.bounced`, `email.delivery_delayed`, `email.complained` and `email.delivered` update the delivery state of a public form's magic link, so a response whose link never arrived is not mistaken for an abandoned one. Events for any other email update nothing.

### Autograding results

Not a webhook endpoint. The workflow Classmoji commits to a student repo posts its results to the web app, `POST /api/autograde` (`apps/webapp/app/routes/api.autograde/route.ts`), when `AUTOGRADE_CALLBACK_URL` holds that route's URL. The route checks the repo's own callback token (`AUTOGRADE_CALLBACK_SECRET`, the same value as the worker's), refuses a report that is not shaped like a workflow's (commit SHA, numeric run id and attempt, at most 1000 results), holds each repo to 20 reports a minute and starts `ingest_autograde_result`, which checks all of that again. With `AUTOGRADE_CALLBACK_URL` unset, workflows post straight to Trigger.dev's API with a task-scoped token.

To move an environment onto the route: deploy the web app with `AUTOGRADE_CALLBACK_SECRET` set, post one repository's report to the route by hand, then set `AUTOGRADE_CALLBACK_URL` for the worker and redeploy it. Workflows already in student repositories keep posting where they were told to until they are next provisioned (`autograde-reprovision-all` rewrites them all).

### Audit rows

The webhook tasks write no audit row: the tasks they start record what they change as system rows (AGENTS.md, "Writing audit rows"), and every event is classified in `src/__tests__/systemAudit.manifest.test.ts`. A push passes its sender's Github login on for that row.

### Github App requirements

The App must subscribe to `push`, `issues` and `organization` (`default_events` in `apps/webapp/app/routes/setup/manifest.ts`) and hold `contents`, `issues`, `members`, `metadata`, `pull_requests` and `workflows: write` (the App commits the autograding workflow to student repos). Its webhook URL is the `github` endpoint's and its webhook secret is `GITHUB_WEBHOOK_SECRET`.

An App created before push submission mode existed was subscribed to `issues` and `organization` only. Add `push` by hand in the App's settings on Github (Permissions & events, Subscribe to events), otherwise `REPO`-mode assignments never record a submission.

### Local development

Each Trigger.dev dev environment, and each dev branch, has its own endpoint URLs, which providers reach directly: there is no tunnel and no local listener.

1. Start `npm run dev` (or `npm run trigger:dev`) once, so the endpoints exist in your dev environment.
2. Copy the URLs you need from the dev environment's Webhooks page into `.env` (`GITHUB_WEBHOOK_URL`, `GITLAB_WEBHOOK_URL`), and into your test Github App, Stripe sandbox destination or Resend webhook.
3. Put the matching secrets in `.env` and run `src/scripts/setWebhookSecrets.ts` for the dev environment (see the script's header).

Deliveries that arrive while `trigger dev` is not running wait for it.

### Cutting over from hook-station

Webhooks used to go to the Fastify service `apps/hook-station` (Fly apps `classmoji-hook-station*`). Per environment, in this order:

1. Before merging, check `gitlab_instances` for an approved self-managed Gitlab other than gitlab.classmoji.io with classrooms on it. One that exists stops getting project hooks from this release on (pushes are polled every 30 minutes, issue close and reopen events are not received): give it an endpoint first ("One endpoint per Gitlab").
2. Before deploying, set `GITLAB_CLASSMOJI_WEBHOOK_URL` in Infisical to the current value of `GITLAB_WEBHOOK_URL` (hook-station's Gitlab URL). From this release on, gitlab.classmoji.io reads its hook URL from that variable, and with it unset new projects there get no hook.
3. Deploy, so the endpoints exist.
4. Run `src/scripts/setWebhookSecrets.ts` for the environment.
5. In Infisical set `GITLAB_WEBHOOK_URL`, `GITLAB_CLASSMOJI_WEBHOOK_URL` and `GITHUB_WEBHOOK_URL` to the endpoints' URLs, then redeploy the worker. The Gitlab URLs are also read wherever `gitlabInstance.webhookUrl` runs (the webapp, pages, the MCP server, apps/admin's health check) and `GITHUB_WEBHOOK_URL` by the webapp, so those need the new values too.
6. Point the Github App's webhook URL, the Stripe destination and the Resend webhook at the new URLs.
7. Run `gitlab-repair-webhooks-nightly` once: it repoints every project hook and resets its token. Read `skipped` in its output. Above zero means classrooms on a Gitlab that has no endpoint: their hooks still point at hook-station, so give that Gitlab an endpoint ("One endpoint per Gitlab") before going on.
8. If `AUTOGRADE_CALLBACK_URL` pointed at hook-station in this environment, move autograding to the web app route ("Autograding results"), run `autograde-reprovision-all`, and wait until the `gh-commit_autograde_workflow` runs it started have finished without failures. Where the variable was never set, student workflows post straight to Trigger.dev and there is nothing to do.
9. Only then stop the `classmoji-hook-station` Fly apps. Stop them; keep the apps and their hostnames.

Until steps 7 and 8 are done, hook-station must keep running: Gitlab projects and student workflows not yet rewritten still deliver there.
