# @classmoji/workers

Shared glue for running a Classmoji React Router app on Cloudflare Workers.
`apps/admin` is its only user today: admin builds either for Node (Fly) or,
with `BUILD_TARGET=cloudflare`, for workerd. Source-only package; no root
export.

The operating rules for Workers (Hyperdrive, one Prisma client per request,
`waitUntil`, the client IP header) are in [AGENTS.md](../../AGENTS.md),
Environments & Deployment, Cloudflare Workers.

## Subpaths

| Import | File | What it is |
|---|---|---|
| `@classmoji/workers/vite` | `src/vite.ts` | Vite plugin for the Worker (`ssr`) environment. Swaps `@classmoji/database/client` for `@classmoji/database/worker-client` and `@better-auth/cimd/node` for `@classmoji/auth/cimd-worker`, and replaces modules that cannot load on workerd (`pg-native` by default) with stubs whose functions throw. |
| `/runtime` | `src/runtime.ts` | `createWorkerHandler`: the fetch handler an app exports from its `workers/app.ts`. Runs the request inside a Prisma request scope on the Hyperdrive binding and disconnects the client once the response body and `waitUntil` work have finished. |
| `/context` | `src/context.ts` | `cloudflareContext`: the load-context key for `{ env, ctx }`. `context.get(cloudflareContext)` is null on Node. Kept apart from `/runtime` so reading it does not pull database glue into a Node build. |
| `/entry-server` | `src/entry-server.workerd.tsx`, `src/entry-server.node.tsx` | React Router server entry, chosen by the `workerd` export condition. |

## Requirements

- `npm run db:generate` first: the swap targets the client that
  `schema.prisma`'s `workerClient` generator emits
  ([packages/database/README.md](../database/README.md)).
- `react`, `react-dom`, `react-router`, `@react-router/node`, `isbot` and
  `vite` are peer dependencies, supplied by the app.

## Tests

`npm run test -- --filter=@classmoji/workers` from the root (Vitest).
