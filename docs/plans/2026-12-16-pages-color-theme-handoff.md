# Handoff: color-theme-prep stack, apps/pages (PR #1230)

**For a fresh session picking this up.** Read this before touching anything
— it exists to save you from re-making mistakes already caught and fixed
once.

## Where things stand

Worktree: `/Users/kate/classmoji-ui-color-pages`, branch `chore/ui-color-pages`
(devport id 8, `.dev-context` has its ports). Everything on this branch is
committed and pushed.

The full stack, all **open, none merged**:

```
staging
  <- feat/dashboard-daybook-redesign (#1222)
    <- chore/ui-cleanup-misc (#1217)
      <- chore/ui-cleanup-misc-batch3 (#1225)
        <- chore/ui-color-theme-prep (#1226, step 1 — the audit itself)
          <- chore/ui-color-categorical-palette (#1227, step 2)
            <- chore/ui-color-quiz-chat (#1228, step 3)
              <- chore/ui-color-antd-sync (#1229, step 4)
                <- chore/ui-color-pages (#1230, step 5) <- YOU ARE HERE
```

The plan doc, `docs/plans/2026-12-15-color-theme-prep.md`, is the
authoritative ledger — Section G's items 1–7 are now **all accounted for**
(1 retired, 2 folded into #1226 itself, 3+7 bundled into #1230, 4→#1227,
5→#1228, 6→#1229). I just finished bringing it up to date; read Section G
there for what actually shipped in each, not just this file's summary.

**One real open item, not something to fix from this branch**: PR #1227
(`chore/ui-color-categorical-palette`) added `@classmoji/utils` as a
dependency of `packages/collab`, but `package-lock.json` doesn't reflect
it (verified directly: `packages/collab`'s lockfile entry lists
`@classmoji/services`, `fractional-indexing`, `yjs` — no `@classmoji/utils`).
This environment can't regenerate the lockfile safely (see pitfall below) —
it needs a maintainer. `pr-lockfile-check`/`npm ci` will fail on #1227 until
that happens, which blocks the whole stack's path to merge sooner or later.
**Don't try to fix this yourself** — flag it, as #1227 already does.

Once the stack is reviewed and lands, the next real phase is designing the
actual theme-swap mechanism (Section G's closing paragraph, and Section E's
"Decisions needed" table) — nothing in that phase has started.

## What PR #1230 itself does

Items 3 and 7 of the audit, bundled: brought `apps/pages`' own Notion-styled
palette onto the shared `ink`/`line`/`paper` values (copied, not imported —
Service Isolation), matched page-content links to the webapp's `TextLink`,
converted the app's other two literal-blue-link families, and tokenized the
list/bullet/checkbox marker colors. Full detail, including two things caught
and corrected mid-session, is in the plan doc's item 3 entry — don't
duplicate it here.

## Pitfalls hit this session (read before repeating any of this)

1. **A new, uncommitted file is invisible to `git diff <base>...HEAD`.**
   When generating a diff for the review fan-out, a brand-new untracked test
   file silently didn't appear in the diff text — one reviewer agent
   correctly flagged "the file you described isn't actually in what I was
   given." Fix: `git add -N <path>` (intent-to-add) before diffing, or diff
   the working tree directly, whenever a new file might be uncommitted.

2. **The reader-harness Playwright tests (`apps/pages/tests/unit/`, via
   `tests/helpers/readerHarness.ts`) never load `tailwind.css` at all** —
   its own comment says Tailwind's entry "needs its compiler," so it's
   deliberately excluded. The harness loads a fixed `STYLESHEETS` list of
   plain CSS files instead (`blocknote-overrides.css`, `page-sections.css`,
   `page-reader.css`, `lexicon.css`, Mantine/BlockNote vendor CSS) plus the
   `SITE_STYLES` string from `site/styles.ts`. **A CSS custom property
   defined only in `tailwind.css`'s `:root`/`.dark` blocks is undefined in
   that test harness** — `var(--whatever)` silently resolves to nothing
   (not an error), so a test can fail with a *plausible-looking but wrong*
   value instead of an obvious breakage. This actually happened: a new
   `--page-surface` token defined only in `tailwind.css` made a background
   check fail and read as `rgb(255, 255, 255)` — the test's own hardcoded
   fallback, not a real color. **Any CSS variable a reader-harness test
   might read must be defined in `blocknote-overrides.css` (or another file
   already in that `STYLESHEETS` list)**, with `tailwind.css` only
   referencing it via `var()`.

3. **Tailwind v4 only generates a utility class (`bg-<name>`, `ring-<name>`,
   etc.) for a `--color-*` variable declared inside an `@theme { }` block** —
   not for one sitting in a plain `:root`/`.dark` block, even with the same
   `--color-` prefix. This is exactly how a real duplicate went unnoticed at
   first: `--color-bg-default` (outside `@theme`, so silently utility-less)
   and a new `--color-page-surface` (inside `@theme`) turned out to be two
   names for the literal same background value, because nobody had actually
   checked `--color-bg-default`'s own call sites before assuming they served
   a different role. **Also note**: if you ever do want to expose an
   existing `--color-bg-default`-shaped name from `@theme`, Tailwind's
   naming convention would emit the awkward `bg-bg-default` (prefix
   doubles) — a token meant to back a clean utility name needs a name that
   doesn't itself start with `bg-`/`text-`/etc.

4. **A color value embedded inside an SVG `data:` URI string can never read
   a CSS variable** — the URI's content is a static string the browser
   parses independently of the host page's cascade. `blocknote-overrides.css`'s
   checked-checkbox tick is exactly this: its stroke color is written out as
   a literal hex twice (light/dark), deliberately kept equal to
   `--list-marker-fg`'s real value, with a comment saying so — that's the
   only way to keep it in sync, there's no `var()` escape hatch.

5. **The list/bullet/checkbox marker colors were already migrated onto the
   shared `--ink`/`--line` scale once, and explicitly reverted** — commit
   `f6666ad56` tried it, commit `8a4a555d0` undid it ("go back to the
   colours of the approved restyle... the app's ink tokens stay on the
   steps"). This is not an oversight sitting there waiting to be "fixed" —
   it's a decision already made twice. Don't re-attempt the remap without a
   fresh, deliberate call from a human.

6. **For a stacked PR, `git diff origin/staging...HEAD` is the wrong range
   to review** — it pulls in every upstream stacked branch's own changes
   too (276 files, in this case, most already under separate review
   elsewhere in the stack). Diff against the PR's actual, immediate base
   branch instead (here, `origin/chore/ui-color-antd-sync...HEAD`) to get
   only what that PR itself will show on GitHub.

7. **The design-system's own shared `--panel` token and this app's
   long-standing, independently-chosen page background are NOT the same
   value** (`#171a25` vs `#191919`) even though they serve a visually
   similar "surface" role. A first pass collapsed the hand-typed literal
   onto the shared token anyway, assuming "same role → safe to alias" —
   that's a real, visible color change, not a side-effect-free
   deduplication. Always diff the literal's actual hex against the
   candidate shared token's actual hex before aliasing one onto the other,
   never infer from role alone.

8. **`apps/pages` (and `apps/slides`) cannot import `packages/ui-components`
   at all** (Service Isolation, AGENTS.md) — any value this app shares with
   the rest of the design system has to be hand-copied as a literal into
   its own stylesheet (here, `blocknote-overrides.css`), with nothing
   keeping the copy in sync automatically. This branch added a drift-guard
   test for it (`apps/pages/tests/unit/shared-token-copy.spec.ts`), modeled
   on the same guard `chore/ui-color-antd-sync` already added for antd's
   hand-copied colors (`apps/webapp/app/config/__tests__/antdSeedColors.test.ts`)
   — if you add another hand-copied value anywhere in this app, extend that
   test rather than leaving it unguarded.

9. **Never try to regenerate `package-lock.json` in this environment** — it
   has no access to the private `ai-agent` git submodule, so an `npm
   install` here strips that submodule's dependencies out of the lockfile
   (AGENTS.md's "Dependencies and lockfile"). This is exactly PR #1227's
   open blocker above: flag a needed dependency change in the PR for a
   maintainer, don't attempt the fix.

10. **`npx playwright test --project=unit` is apps/pages' real unit-test
    command** — not `npm run test -w apps/pages` from the repo root (that
    collides with Vitest's `-w`/`--watch` flag and hangs silently; this is
    also a standing rule for every workspace in this repo, not pages-
    specific). One pre-existing, unrelated failure exists on `origin/staging`
    today: `block-matrix.spec.ts`'s "widens its marker" test (an `expect`
    off by a fraction of a pixel) — reproduced it directly against a clean
    `origin/staging` worktree to confirm before trusting that label, rather
    than assuming from the branch diff alone.

11. **`oxfmt --check` silently does nothing on a plain `.css` file** — it
    only understands `.ts`/`.tsx` (confirmed: pointing it at a `.css` file
    reports "Expected at least one target file," not a pass). Don't read
    that as "the CSS is clean" — there's no automated formatter check for
    this app's stylesheets at all right now.

12. **`oxlint` excludes `apps/pages/tests/unit/**/*.spec.ts` entirely** —
    confirmed by pointing it at an existing, long-standing spec file and
    getting the identical "no files found" result as a brand-new one. A new
    spec file there gets no lint coverage; lean on `tsc` and the test run
    itself.

13. **Two class names can coincidentally share a word with an unrelated CSS
    variable** — `askMoji.css`'s `.askmoji-panel`/`.askmoji-launcher-dot`
    (an AskMoji UI panel/frame) both used `var(--panel)`, for the same
    reason the page chrome did (match the dark page background), but a
    quick grep for "panel" will turn up both the class names and the
    variable and can make you think they're more connected than they are.
    When renaming a CSS variable, grep for the variable itself
    (`var(--panel)`, `--panel:`), not the word.

## If you're about to do more work on this stack

- Fetch fresh (`git fetch origin staging <immediate-base-branch>`) before
  diffing or reviewing anything — the base branches above this one may move.
- The plan doc is meant to be kept current *as things ship*, not written
  once and left — items 4 and 5 had drifted out of date (shipped, but never
  marked) before this session caught and backfilled it. Update it live when
  you finish a piece of work, the same discipline items 3/6/7 already used.
- Re-run the full `apps/pages` unit suite (`cd apps/pages && npx playwright
  test --project=unit`) after any further CSS/token change here — it's
  fast enough (~4 min) to just run, and the reader-harness pitfall above
  (#2) means a silent-fallback failure is a real, not theoretical, risk.
