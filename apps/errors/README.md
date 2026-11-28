# @classmoji/errors-worker

The browsers' Sentry relay: a Cloudflare Worker at `errors.classmoji.io`
(production) and `errors.staging.classmoji.io` (staging).

Ad and privacy blockers refuse requests to Sentry's ingest host (EasyPrivacy
blocks `||sentry.io^$third-party` and any `/?sentry_key=` URL), so browser
errors from people running one never arrived. With `SENTRY_TUNNEL_URL` set, the
four browser clients (webapp, pages, slides, admin) pass it to the SDK's
`tunnel` option: the SDK then posts each envelope here, with the DSN in the
envelope's first line, and this Worker forwards it to Sentry. Servers never use
it; they report to Sentry directly.

```
browser ──POST /e──▶ errors.classmoji.io ──▶ o….ingest.us.sentry.io/api/{project}/envelope/
```

It has no Sentry SDK, no dependencies and no state beyond a rate-limit binding.

## Rules

| Request                                     | Answer                                                         |
| ------------------------------------------- | -------------------------------------------------------------- |
| anything, with no usable `SENTRY_DSN`       | `503`, nothing forwarded                                       |
| a path other than `/e`                      | `404`                                                          |
| `OPTIONS /e`                                | `204` preflight (`POST, OPTIONS`, `Content-Type`, max-age 1 d) |
| any other method on `/e`                    | `405`, `Allow: POST, OPTIONS`                                  |
| `POST /e` over 600 a minute from one address | `429`, `Retry-After: 60`, body not read                       |
| a body over 1 MiB + 64 KiB                  | `413` (by `Content-Length`, and by counting while reading)     |
| a first line that is not a JSON object      | `400`                                                          |
| a header with no `dsn`                      | `400`                                                          |
| a `dsn` that is not ours                    | `403`, nothing forwarded                                       |
| our DSN                                     | forwarded; Sentry's status mirrored                            |
| Sentry unreachable or slower than 10 s      | `502`                                                          |

- **Our DSN** means protocol, host, port, path, project id and public key all
  equal those of the Worker's `SENTRY_DSN`. That check is what keeps this from
  being an open relay to any Sentry project. The upstream URL is built from
  the Worker's own DSN, never from the request:
  `https://{host}/api/{projectId}/envelope/?sentry_version=7&sentry_key={key}`,
  the shape the SDK's own tunnel helper posts to.
- **The body is forwarded unchanged** with `Content-Type:
application/x-sentry-envelope` and, when the request has one, its `Origin`;
  nothing else from the request: no `cf-connecting-ip`, `X-Forwarded-For`,
  `X-Real-IP`, cookie, `Referer` or `User-Agent` of the visitor. The `Origin`
  names the page's site (one of ours), not the visitor, and Sentry's
  per-project "Allowed Domains" filter reads it, so that filter applies to
  relayed events as to direct ones. Sentry reads the browser from the event
  itself (`request.headers.User-Agent` on errors, `user_agent.original` on
  spans), and our clients mark every envelope `infer_ip: never`
  (`dataCollection.userInfo: false`). What the platform adds: `CF-Worker: classmoji.io` (the zone, not the
  visitor) on every Worker subrequest. Sentry's ingest is not a Cloudflare
  zone (it answers from Google Cloud), and for such origins Cloudflare's docs
  say the Worker controls the client-IP headers (`CF-Connecting-IP` carries
  the visitor's address only if the Worker forwards the original headers,
  which this one does not; `x-real-ip` is never forwarded; a Worker subrequest
  has no `X-Forwarded-For`). Checked against the docs, not on the live edge:
  if an address ever did reach Sentry, `infer_ip: never` still keeps it out of
  the event.
- **The reply** mirrors Sentry's status with an empty body and passes
  `X-Sentry-Rate-Limits` and `Retry-After` through (the SDK backs off on them).
  Every response, refusals included, carries `Access-Control-Allow-Origin: *`
  (never credentials), `Access-Control-Expose-Headers: X-Sentry-Rate-Limits,
Retry-After`, `Cache-Control: no-store`, and `X-Worker-Version`.
- **Item types are not filtered.** Anyone can already send any item to our
  project directly with the public DSN; filtering here would only risk dropping
  a type a future SDK sends.
- **The cap**: Sentry accepts at most 1 MiB per event, transaction or span
  item. An error is a few KiB; a span envelope holds every span of one trace
  the SDK buffered for five seconds, which passes 200 KiB on a busy page load.
  The extra 64 KiB is for envelope and item headers.
- **The path** `/e` and the host `errors.` match no generic rule in EasyPrivacy,
  EasyList or uBlock Origin's filters and privacy lists (checked 2026-11-28).
  `/api/sentry/tunnel` and `/monitoring?o=` do, and are not used. Nothing in the
  URL says `sentry`.
- **Logs.** The lines the Worker writes are one per refusal (status and
  reason, e.g. `[errors] 403 dsn-not-allowed`) and, for an unexpected error,
  the error's name only: they hold no address, User-Agent, body, DSN or error
  message. Cloudflare's invocation logs are on
  (`observability.logs.invocation_logs: true` in every environment, as for the
  other Workers): they record each request's metadata and headers, the caller's
  IP and User-Agent included, in our own Workers logs, which is where to look
  when the relay is abused. None of it is forwarded to Sentry. Traces are off
  (`observability.traces.enabled: false`).

`errors` is in `RESERVED_SUBDOMAINS`, so no class site can claim the host.

## Bindings, vars, secrets

| Name                  | Kind             | Notes                                                                   |
| --------------------- | ---------------- | ----------------------------------------------------------------------- |
| `SENTRY_DSN`          | secret           | from the ROOT of Infisical `sta` / `prod`, the key the apps hand browsers |
| `ERRORS_RATE_LIMIT`   | rate limit       | 600 a minute per address (IPv6 by /64), per Cloudflare location         |
| `CF_VERSION_METADATA` | version metadata | echoed as `X-Worker-Version`                                            |

Without the binding (a local run without one), there is no limit; a binding
that throws lets the request through and logs it.

The limit is high on purpose: one address can be a whole campus behind NAT,
using all four apps, and the SDK sends a session envelope on every page load
besides errors and span batches. A `429` makes the SDK drop everything for the
`Retry-After` (60 s, the binding's period; it may only be 10 or 60), for every
browser behind that address, so the limit is only there to stop a flood from
spending the project's quota.

## Working on it

```sh
npm run typecheck -w apps/errors
npm run test -w apps/errors     # vitest, node env, stubbed fetch; includes envelopes made by @sentry/core
npx wrangler deploy --env staging --dry-run --outdir /tmp/errors-dryrun   # from apps/errors
```

Locally, put a DSN pointing at a fake ingest in `apps/errors/.dev.vars`
(gitignored; http is accepted for localhost only), never the real one:

```sh
echo 'SENTRY_DSN="http://key@127.0.0.1:18931/1"' > apps/errors/.dev.vars
npm run cf:dev:local -w apps/errors -- --port 18930
```

and set `SENTRY_TUNNEL_URL=http://localhost:18930/e` for the apps.

## Deployment

`deploy-errors-worker` in `.github/workflows/deploy-cloudflare-staging.yml`
(push to `staging`) and `deploy-errors-worker-prod` in
`deploy-cloudflare-prod.yml` (push to `main`, guarded on that ref). They run
on every run of that workflow, beside the content Worker's job and independent
of it: a push touching `apps/errors/**` or any of the content Worker's paths,
or `workflow_dispatch`. The job checks
`SENTRY_DSN`'s shape, deploys code and secret as one version (`wrangler deploy
--secrets-file`), then smoke-tests the live host without creating a Sentry
event: `GET /` is a 404 from the new version, the preflight a 204, and an
envelope naming another DSN a 403.

The hostnames are `custom_domain` routes, like the content and admin Workers:
the first deploy creates the DNS record and orders the certificate. Universal
SSL stays off on the zone. A `custom_domain` deploy takes over an existing
record of the same name without asking, so check there is none first.

The top level of `wrangler.jsonc` is `classmoji-errors-unconfigured` on
purpose: a deploy without `--env` lands on a Worker nothing routes to.

## Operations

- **Rotating the root `SENTRY_DSN`.** This Worker keeps the DSN it was
  deployed with until its next deploy. Until then every envelope naming the
  new DSN is refused with `403` (browsers handed the new one lose their
  events). Redeploy it right after a rotation: run the workflow by hand
  (`workflow_dispatch`) on `staging` or `main`.
- **While the relay is down** (or refusing), browser events are lost: the SDK
  posts to the tunnel or nowhere, with no fallback. To go back to direct
  delivery, unset `SENTRY_TUNNEL_URL` in Infisical (`sta` / `prod`); the Fly
  apps get the change through the Infisical → Fly sync. The admin Worker keeps
  it (a deploy never deletes a secret): also run `npx wrangler secret delete
SENTRY_TUNNEL_URL --name classmoji-admin-staging` (or `classmoji-admin`), or
  delete it in the Cloudflare dashboard.
