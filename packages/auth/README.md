# @classmoji/auth

Authentication and authorization for every Classmoji server: the one
better-auth instance (sessions, Github and Gitlab sign-in, email codes, the
admin plugin behind "View as", and the OAuth authorization server the MCP
relies on), plus the classroom gates that loaders, actions and tools call.
Source-only workspace package: no build step, `package.json` `exports` point at
the TypeScript files, and there is no root export, only subpaths.

The rules (which gate a route needs, how refusals and audit rows are written,
how MCP tokens are checked) are in [AGENTS.md](../../AGENTS.md): Authorization
Patterns, Writing audit rows, The MCP server's OAuth, Git providers. This file
is a map.

## Subpaths

| Import | File | What it is |
|---|---|---|
| `@classmoji/auth/server` | `src/server.ts` | The `auth` object, `getAuthSession`, `requireAuth`, `requirePlatformAdmin`, and the classroom gates: `assertClassroomAccess`, `requireClassroomAdmin`, `requireClassroomStaff`, `requireClassroomTeachingTeam`, `requireClassroomMember`, `requireStudentAccess`, `assertSlideAccess`, `assertAskMojiAccess`, `assertProTier`, `assertClassroomEntryAllowed`, `assertClassroomMutationAllowed`. Server only: importing it builds better-auth and loads the database. |
| `/client` | `src/client.ts` | Browser auth client pieces (`oauthProviderClient`). |
| `/predicates` | `src/predicates.ts` | The classroom status × role decisions, pure (no I/O), for any transport. |
| `/classroom-role` | `src/classroomRole.ts` | Picking a person's role when they hold several in one classroom (the highest). |
| `/refusal-audit` | `src/refusalAudit.ts` | ACCESS_DENIED rows for refusals made after a gate let the caller in. |
| `/audit-actor`, `/request-impersonator` | `src/auditActor.ts`, `src/requestImpersonator.ts` | The actor a shared service audits for, and who is viewing as the session user. |
| `/mcp-resource`, `/mcp-token` | `src/mcpResource.ts`, `src/mcpToken.ts` | `MCP_RESOURCE` / `AUTH_ISSUER`, and `mintMcpAccessToken` for Ask Moji and the quiz agent. |
| `/oauth-redirect`, `/oauth-http`, `/app-connection` | `src/oauthRedirect.ts`, `src/oauthHttp.ts`, `src/appConnectionMessages.ts` | Dependency-free rules and messages for the consent page and client registration. |
| `/site-return`, `/invite-token` | `src/siteReturnToken.ts`, `src/inviteToken.ts` | Signed tokens: class-site sign-in return, roster invites. |
| `/secret` | `src/secret.ts` | `AUTH_SECRET`, resolved once, for modules that sign without loading better-auth. |
| `/session-response`, `/media-http` | `src/sessionResponse.ts`, `src/mediaHttp.ts` | Session responses as sent to browsers; upload body limits. |
| `/cimd-worker` | `src/cimdWorker.ts` | fetch() transport for client metadata documents on Cloudflare Workers (swapped in by `@classmoji/workers/vite`). |

Not exported, used by `server.ts`: `addressProof.ts` (what an emailed code may
do to an account), `gitlabInstances.ts`, `providerProfile.ts`,
`oauthRequestRules.ts`, `appConnectionGuard.ts`, `apiErrorHook.ts`,
`clientIp.ts`, `lastSeen.ts`.

## Who uses it

The webapp mounts the auth handler (`apps/webapp/app/routes.ts`, `/api/auth/*`)
and is the OAuth issuer. `apps/admin` runs the same `auth` object but forwards
only the calls it makes. `apps/pages`, `apps/slides`, `apps/collab` and
`apps/mcp` read sessions or tokens through it. In the webapp,
`app/utils/routeAuth.server.ts` re-exports most gates.

## Tests

`npm run test -- --filter=@classmoji/auth` from the root, in a devport worktree
(Vitest, `src/__tests__/`). The `*.integration.test.ts` suites and others that
need a database skip without one, and the run still passes: see AGENTS.md,
"Before the pull request". `test-token-refresh.mjs` is a manual script against
a running local stack, not part of the suite.

## Constraints

- `MCP_PUBLIC_URL` and `WEBAPP_URL` are required at boot in production by every
  app that loads `/server`.
- This package imports services by subpath only
  (`@classmoji/services/<name>`), never `ClassmojiService`; lint enforces it
  (see [packages/services/README.md](../services/README.md)).
- Client bundles must not import `/server`; use the dependency-free subpaths.
