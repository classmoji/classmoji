# @classmoji/page-html

HTML to page blocks, Node only. It wraps BlockNote's server editor
(`@blocknote/server-util`, which needs jsdom) around the block schema from
[`@classmoji/page-schema`](../page-schema/README.md). It is a package of its
own so that only what needs it installs jsdom.

## Exports (`src/index.ts`)

- `createServerEditor`, `getServerEditor` (`src/serverEditor.ts`): the server
  editor, for conversion and for tests that render HTML.
- The HTML → blocks conversion used by page imports.
- `convertLegacyPageHtml`: the one converter for legacy pages
  (`pages/<slug>/index.html`).

## Who may import it

At runtime, only:

- the `page-import-convert` Trigger task in `packages/tasks` (so page imports
  on the web and through the MCP need Trigger.dev configured);
- `packages/tasks/src/scripts/convertLegacyPages.ts`, the operator script that
  converts legacy pages in place. Nothing converts one at request time.

`packages/services`, `apps/pages` and `apps/collab` use it in tests only. The
pages server and collab must never load it, jsdom or `@blocknote/server-util`
at runtime: `scripts/check-no-dom-runtime.mjs` fails their image builds if they
do. See [AGENTS.md](../../AGENTS.md), Packages.

## Tests

`npm run test -- --filter=@classmoji/page-html` from the root (Vitest).
