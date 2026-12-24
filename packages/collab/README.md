# @classmoji/collab

The shared, isomorphic pieces of live co-editing: what the collab server and
its callers must agree on. No Node-only or DOM-only imports at the root, so it
is safe in browser bundles, servers and the Trigger.dev worker. The server
itself is [`apps/collab`](../../apps/collab/README.md) (`@classmoji/collab-server`);
this package is the contract. Source-only: no build step.

Rules and environment for live editing are in [AGENTS.md](../../AGENTS.md)
(apps/collab under Project Structure; Environments & Deployment, Live editing).

## Subpaths

| Import | File | What it is |
|---|---|---|
| `@classmoji/collab` | `src/index.ts` | Everything below except `env` and `hash`. |
| `@classmoji/collab/env` | `src/env.ts` | **Server only.** Resolves `COLLAB_URL`, `COLLAB_WS_URL` and `COLLAB_INTERNAL_SECRET` the same way for every service, with dev fallbacks outside production (port `COLLAB_PORT`, default 7700; devport: 7700 + id × 10). Not exported from the root, so the dev secret never reaches a client bundle. |
| `@classmoji/collab/hash` | `src/hash.ts` | `itemHash`, `stableJson` and the item views (`pageView`, `deckView`) used to tell which blocks or slides a write changed. |

## Layout (`src/`)

| File | What is in it |
|---|---|
| `rooms.ts` | Room names: `roomName(kind, id, epoch)`, `parseRoom`; kinds are `page` and `deck`. |
| `api.ts` | Types of the collab server's internal HTTP API (snapshot, ops, cursor, checkpoint result, cover, external change) and `COLLAB_SECRET_HEADER` (`x-collab-secret`). |
| `deck/` | Deck Y.Doc ⇄ deck JSON conversion (`convert.ts`), structure, per-slide locks (`locks.ts`), field merge and conflicts, render helpers, guards. |
| `fractionalIndex.ts`, `color.ts`, `pointer.ts`, `agent.ts`, `syncDisplay.ts` | Ordering keys, user colours, pointers, the agent (MCP) participant, sync-status display. |

Page documents are converted with `@classmoji/page-schema/server`
([README](../page-schema/README.md)), not here.

## Who uses it

`apps/collab`, `apps/pages`, `apps/slides`, `apps/mcp`, `apps/webapp`,
the webhook receiver and `packages/tasks` (the `content-checkpoint`,
`collab-external` and `collab-sweeper` tasks).

## Tests

`npm run test -- --filter=@classmoji/collab` from the root (Vitest;
`src/__tests__/`, `src/deck/__tests__/`). End-to-end round trips against a
running collab server are in `scripts/collab-dev/` (see its README).
