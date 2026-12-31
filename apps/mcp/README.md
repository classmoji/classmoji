# @classmoji/mcp (apps/mcp)

The Classmoji MCP server: a Fastify service that lets a person's AI client do
in Classmoji what that person can do in the app, under the same gates. It is an
OAuth-protected resource server; the webapp is the authorization server. Ask
Moji and the quiz agent also read course data through it.

Rules: [AGENTS.md](../../AGENTS.md): Ship Runbook ("Have MCP parity"),
Authorization Patterns, Writing audit rows, The MCP server's OAuth, Creating a
classroom from the MCP. User-facing documentation is on the site
(`apps/site/src/content/docs/docs/instructors/mcp-server.mdx`).

## Endpoints (`src/index.ts`)

- `POST /mcp`: stateless Streamable HTTP MCP endpoint
- `GET /health`
- `GET /.well-known/oauth-protected-resource`: RFC 9728 metadata
- `POST /dev/mint-token`: only when `NODE_ENV=development` and
  `ENABLE_TEST_LOGIN=true`; `.github/workflows/mcp-devmint-guard.yml` fails a
  pull request that weakens that gate or names the flag in a deploy config.

## Run it

- `npm run dev` from the root starts it with the stack; `npm run mcp:dev`
  starts it alone (`node --watch --experimental-strip-types src/index.ts`).
- Port: `8100 + DEVPORT_ID × 10` (`MCP_PORT`). `MCP_PUBLIC_URL` is its public
  origin; `<MCP_PUBLIC_URL>/mcp` is the audience of every access token.
- `mcp:start` runs the same entry without watch. There is no build step.

## Auth

Tokens are issued by the webapp, never here. `src/auth/resolveViewer.ts`
accepts two bearers, checked before the request body is read: a JWT access
token from the webapp's OAuth provider (signature, issuer, audience, then the
client, user and consent rows on every request), or an internal `askmoji_…`
token minted per turn by `mintMcpAccessToken` (`@classmoji/auth/mcp-token`).
Details and revocation: AGENTS.md, The MCP server's OAuth.

## Layout (`src/`)

| Path | What is in it |
|---|---|
| `tools/` | The tools, one file per family, registered in order by `tools/index.ts`. Families include reads (`reads.ts`, backed by `resources/`), grades and graders, assignments, modules, calendar, pages (`pages.ts`, `pageContent.ts`, `pageSections.ts`, `pageComments.ts`, `pageRender.ts`), decks and slides (`deck.ts`, `slides.ts`), quizzes, forms and form teams, hand-ins, regrades, repositories, roster, staff, teams, tokens and extensions, media, lexicon, settings, classroom creation and import jobs, the feedback board, Ask Moji, `whoami`, `billing`. `shared.ts` holds helpers such as `assertRowInClassroom`. |
| `mcp/registry.ts` | `ToolDefinition` and the enforcement pipeline every call goes through (scope, rate limit, classroom and role, mutation gate). Also `audit.ts`, `refusalAudit.ts`, `rateLimit.ts`, `errors.ts`, input limits. |
| `auth/`, `authz/` | Bearer checks; classroom context and role resolution. |
| `resources/` | Read models shared by the read tools. |
| `links.ts` | The `url` fields tools return (app addresses for the caller's role). |
| `collab/`, `render/` | Live-editing client for page and deck tools; headless renders (`page_render`, `deck_render`). |
| `routes/` | `mcp.ts`, `wellKnown.ts`, `devMint.ts`. |

## Adding a tool

1. Write a `ToolDefinition` in the family's file under `src/tools/`: `name`,
   `scope` (`read` or `write`), `roles` (non-null means the input takes
   `classroom` as `org/slug` and the registry role-gates it), a zod
   `inputSchema`, and `annotations` (a write with no `destructive` counts as
   destructive).
2. Call the same service function the web route calls; put a shared rule in
   `packages/services`, not in the tool.
3. Audit it: a write through `writeAudit` or a service that records for
   `serviceActor`; a read of other people's data declares `auditRead`.
4. Register it in `src/tools/index.ts`, and classify it in the manifests, which
   fail until you do: `src/mcp/__tests__/writeAudit.manifest.test.ts`,
   `readAudit.manifest.test.ts`, `refusalAudit.manifest.test.ts`.

## Tests

- Unit: `npm run test -- --filter=@classmoji/mcp` from the root, in a devport
  worktree (Vitest, `src/**/__tests__/`).
- Integration: `npm run test:integration -w apps/mcp`
  (`vitest.integration.config.ts`, `tests/*.integration.test.ts`): spawns the
  server against a seeded local database; the config's header lists the seed
  steps.

## Deploy

`Dockerfile`, `fly.toml`: Fly app `classmoji-mcp`, internal port 8100, one
machine always running. The `mcp` job in `deploy-fly-staging.yml` and
`deploy-fly-prod.yml` runs when `apps/mcp/**`, `packages/**`,
`vendor/mojishell` or the root install files change. The image needs that
submodule: the page and deck tools check code exercises with it.

## Constraints

- Quizzes and page imports need the Trigger.dev key in this process too
  (AGENTS.md, Quizzes).
- Links to slides and forms need `SLIDES_URL` and `PAGES_URL`; unset in
  production they come back `null`.
- `classroom_settings_update` turns code exercises on only where they can run:
  it reads the four `MOJISHELL_*` values and the three app addresses, as the
  webapp does.
- Tool descriptions live here; the chat agents' own prompts live in the
  private `apps/ai-agent` submodule.
