# Color-theme-prep: literal-gray/stone residual — handoff

Continuation handoff for whoever picks this up next. Written 2026-12-16, on
`chore/ui-color-theme-prep-wrapup` (PR #1231), the 6th and last branch of the
`color-theme-prep` stack (`docs/plans/2026-12-15-color-theme-prep.md` has the
full audit and history — read that first for context; this doc is just the
one open thread it doesn't close).

## What this is

PR #1231's own review fan-out re-examined the stack's Decisions-needed table
and one open "Color theme readiness" item in the UI Cleanup Tracker: a note
that literal (non-token) color usage was found across **334 files**, judged
"too large to migrate in one pass," with the actual migration sequenced into
several follow-on branches (`docs/plans/2026-12-15-color-theme-prep.md`,
Section G). All 7 of those sequenced branches now show as done or retired —
but checking PR #1226's own body (the branch that did the webapp gray/stone
work) shows it only ever scoped itself to two narrow slices, not the whole
334-file problem:

> "Found literal (non-token) Tailwind color usage across 334 files, too
> large to migrate in one pass — this PR is the 'bundle the obvious quick
> fixes into the audit branch' half..."
>
> "Webapp's literal gray/stone/neutral/slate footprint: ~897 occurrences at
> the start of this branch → 495 now."
>
> "The remaining ~100 files were not each individually screenshot-checked."

So the stack's own backlog converged (every *sequenced* branch shipped), but
the underlying literal-color count in webapp never reached anywhere close to
zero. This is real, acknowledged-by-its-own-PR remaining work, not a false
alarm — the tracker's "334 files" item is correctly left open, not marked
done.

## Current state, as measured on this branch, 2026-12-16

Re-grep these counts before trusting them — they will have drifted further
by the time anyone reads this.

- **Webapp literal gray/stone/neutral/slate**: 109 files, 442 occurrences
  (`grep -rE` for `(text|border|bg|ring|divide|from|to|via|outline|
  decoration|caret|accent|fill|stroke|placeholder)-(gray|stone|neutral|
  slate)-[0-9]+` under `apps/webapp/app`, excluding tests). Down from ~897
  occurrences before PR #1226 — PR #1226's own two batches (the "9 dominant
  pairings" migration and the "bare literal, no `dark:` pair" sweep) only
  ever targeted those two specific shapes, so the remaining 109 files are
  mostly a different shape entirely: a literal class that already had *some*
  `dark:` pairing, just not one of the 9 dominant ones batch 1 picked.
  Top offenders by occurrence count right now: `registration/route.tsx`
  (21), `admin.$class.ask-moji.$feedbackId/route.tsx` (14),
  `_user.create-classroom/StepReview.tsx` (14), `TweaksSection.tsx` (11),
  `QuizAttemptGradePanel.tsx` (10).
- **Quiz-chat subsystem's `isDarkMode` branches**: 33 occurrences remain —
  `QuizChat.tsx` (14), `QuizMessageList.tsx` (12), `QuizSandbox.tsx` (3),
  `LegacyQuizTranscript.tsx` (4). PR #1228 (`chore/ui-color-quiz-chat`)
  converted the banners, message bubbles and some icon colors onto tokens,
  but its own PR explicitly left "the rest of the tool-icon rainbow... no
  natural category" as literal, on purpose — so not all 33 of these are
  drift waiting to be fixed; each one needs the same read-before-you-touch
  check the rest of this stack used. (`QuizEvaluation.tsx`/`ChatEditor.tsx`,
  named in PR #1228's own scope, don't exist under those names any more —
  check what the quiz-chat directory actually looks like now before
  assuming anything from that PR's file list.)

## Already-decided exceptions — don't re-litigate these, don't "fix" them

These were each investigated and deliberately left as literal, during this
stack. A fresh pass should recognize and skip them, not rediscover them as
new findings:

- AGENTS.md's own documented `text-center py-12 text-gray-500` empty-state
  convention (25+ call sites).
- The 5-file "ghost icon" treatment (`EmojiGrader.tsx`'s `IconGhost`
  trigger, `ModuleCard.tsx`'s drag handle, two tables' "no grader assigned"
  placeholder, a decorative dot separator) — genuinely fainter than even
  `ink-4`, confirmed by OKLCH math; migrating these onto the ink scale would
  make them *more* visible, a regression. Already has its own token
  (`--ink-ghost`/`--ink-ghost-hover`) for exactly this one still-literal use
  case if anything new turns up matching it.
- `BatchImportTab.tsx`/`ImportTab.tsx`'s dropzone blue/green/red
  active/success/error states — a semantic status category, not plain gray
  drift.
- `apps/slides` — its own `tailwind.css` deliberately imports neither
  `theme.css` nor `fonts.css` ("built on stock Tailwind utilities... adding
  those would restyle the whole app"); its gray/stone usage is house style,
  out of scope entirely.
- `apps/admin`'s gray reskin — already fully closed out (its `--danger`/
  `--color-danger-hover` and `text-amber-ink` dedupes are both done; a
  re-sweep during this stack found nothing admin-specific left).
- `apps/pages`' own Notion-styled neutral palette — handled separately, in
  PR #1230, by aligning its own hand-copied values with the shared
  `ink`/`line`/`paper`/`panel` numbers (Service Isolation: copied values,
  never an import). Not part of this residual.

## What actually needs doing

1. Re-grep the 109 webapp files fresh. Classify each occurrence the way
   batch 1/2 did: is it one of the exceptions above (skip), a clean mapping
   onto an existing `ink-*`/`line-*`/`bg-page-over`/`--chip-neutral-*`
   token (migrate), or something not yet seen in this stack (ask, don't
   guess — several "looked like drift, wasn't" findings happened this way:
   `--bg-page`'s own warm/cool asymmetry, the "ghost" icons, `--amber-bg-
   strong`'s mode difference).
2. Go through the 33 quiz-chat `isDarkMode` occurrences file by file.
   Separate "this is part of the icon rainbow with no natural category"
   (PR #1228's own stated reason to leave it alone) from "this is just an
   unconverted duplicate of a color token that already exists" (fix it the
   same way `QuestionCard.tsx` was fixed on the wrapup branch).
3. Update `docs/plans/2026-12-15-color-theme-prep.md` (Section G/H) and the
   UI Cleanup Tracker artifact (slug `72195418-88c1-4638-9563-46e3a59f1fe4`,
   "Color theme readiness" section, the 334-file item) to reflect whatever
   actually gets closed — with real counts, not an assumption that "done"
   means zero remaining.

## Method to keep following (established this stack, don't relitigate it)

- Diff the literal's actual hex/class against the candidate token's actual
  computed value before aliasing one onto the other — never infer from a
  name or a role alone. (`--bg-page`/`--paper` conflation, `--line`/
  `--line-cool`, `--nav-hover`/`--panel-hover` were each checked this way,
  not assumed.)
- Verify live in `chrome-devtools`, light **and** dark, with a real
  `prefers-color-scheme` emulation + reload — never force the `.dark` class
  directly (did that once this stack, got a false-positive bug report).
  Always emulate back to light afterward; don't leave the browser in dark
  mode.
- Ask before touching anything that reads as a deliberate design choice
  rather than drift.
- Per-fix loop: edit → `npx oxlint` (touched files) → `npx oxfmt
  --disable-nested-config` (touched files only — never bare `npm run
  format`, it reformats the whole repo) → `npx tsc --noEmit -p
  apps/webapp/tsconfig.json` → review `git diff` → commit → push. Full
  relevant `vitest run` before opening/updating a PR.
- Work in a devport worktree (`npm run devport create <name>`, branched
  from `origin/staging`'s HEAD — check `git fetch origin staging` first),
  never the main checkout.

## Where this fits, and what to check before starting

- Check the current merge state of the whole 6-branch stack (#1226–#1231)
  before picking a base — PR #1227 had an unresolved `package-lock.json`
  gap (needs a maintainer to regenerate it; this environment can't, no
  `ai-agent` submodule access) that may still be blocking the stack's
  merge. If the stack has merged by the time this is picked up, branch this
  residual off `origin/staging` fresh rather than off any of these six
  branches.
- This is sized as its own branch/PR — call it `chore/ui-color-neutral-
  sweep-batch2` or similar, distinct from the already-shipped `chore/ui-
  color-neutral-sweep` work folded into PR #1226. Don't reopen #1231 for
  this; it's already in review for its own, smaller scope.
- Read `docs/plans/2026-12-15-color-theme-prep.md` in full first — Sections
  A–H have the complete token inventory, every decision made and why, and
  the full list of what's already been investigated and ruled out as not
  drift. Don't re-derive any of that from scratch.
