# @classmoji/page-schema

The block schema of Classmoji pages: the BlockNote block and style configs for
every custom page block, the page content format (`content.json`), and the
helpers that read a page's structure. It has no React renderers and touches no
DOM at import time; `apps/pages` attaches its React renderers to these configs.
Source-only: no build step (it also runs under
`node --experimental-strip-types`, so it uses no app aliases).

## Subpaths

| Import | File | What it is |
|---|---|---|
| `@classmoji/page-schema` | `src/index.ts` | Browser- and server-safe entry: `SCHEMA_VERSION`, the block configs (`configs.ts`: callout, terminal, profile, divider, embed, video, pageLink, navGrid, lockedSection, image), `createPageSchema` (`schema.ts`), the `term` style (`term.ts`), `serializePageContent` / `parsePageContent` (`content.ts`), `cleanPageBlocks`, code-block copy and collapse helpers, the locked-section editor guard. |
| `/constants` | `src/constants.ts` | `SCHEMA_VERSION`, Y.Doc fragment and meta keys, without the rest. |
| `/server` | `src/server.ts` | The headless editor and Y.Doc conversions: `getPageEditor`, `blocksToYDoc`, `yDocToBlocks`, `pageContentToYDoc`, `yDocToPageContent`, `validatePageBlocks`. No jsdom. Keep it out of browser bundles. |
| `/sections` | `src/sections.ts` | Reading sections out of blocks: locked sections, checkable headings, personal check list items, steps, and `redactLockedSections`. |
| `/references` | `src/references.ts` | `remapPageReferences`, for copying pages between classrooms. |

## Constraints

- **Bump `SCHEMA_VERSION` on any block config change.** Clients on another
  version are refused, and `src/__tests__/schemaVersion.test.ts` fails until
  the bump.
- **`/server` installs no DOM**; `serverNoJsdom.test.ts` pins it. HTML parsing
  and rendering live in [`@classmoji/page-html`](../page-html/README.md).
- **A new style or inline type must reach every reader one production deploy
  before anything writes it**, and **every read path that hands page content to
  a non-staff reader runs `redactLockedSections` first.** Both rules, with the
  list of read paths, are in [AGENTS.md](../../AGENTS.md) (apps/pages, Page
  sections and Lexicon).

## Who uses it

`apps/pages` (editor and reader), `apps/collab`, `apps/mcp`,
`packages/services`, `packages/tasks` (checkpoint and import tasks),
`packages/page-html` and `packages/collab`.

## Tests

`npm run test -- --filter=@classmoji/page-schema` from the root (Vitest,
`src/__tests__/`).
