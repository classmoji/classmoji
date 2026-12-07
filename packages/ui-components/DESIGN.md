# Classmoji Design Language

Snapshot as of 2026-12-07. Reference, not enforcement — nothing checks it against the code. A
token, component or variant change updates the matching entry here in the same PR. An illustrated,
human-readable twin of this content (screenshots, Do/Don't pairs) lives in a separate artifact and
is not kept in sync word-for-word with this file — this file is the terse agent-facing reference;
that one is the human-facing docs page. Don't assume the two say the same thing; trust this file
for exact tokens/classes/props when writing code.

**The one rule:** if a token already names a color, radius, shadow or type size, use it — never a
new hex value or Tailwind's default palette (`gray-300`, `indigo-500`, etc.).

## Decision order

1. Does `@classmoji/ui-components` export a component for this? Use it (Components below).
2. Does a CSS class in `components.css` cover it with no React wrapper yet (`.panel`, `.bar`,
   `.sep`, `.row-hover`, `.dot`, `.evt`, `.cm-banner`)? Apply the class directly.
3. Is it a modal, drawer, dropdown, tooltip, form control, table, or anything else in antd's
   wheelhouse? Use antd — themed from the same brand values (`apps/webapp/app/config/antd.ts` /
   `antdDark.ts`), with antd-version-diff patches in `styles/antd.css`.
4. None of the above, styling with Tailwind: use token-backed utilities (`bg-panel`, `text-ink-0`,
   `border-line-cool`, `bg-mint-bg text-mint-ink border-mint-bord`, …), never the default palette
   (`gray-*`, `indigo-*`, raw hex).
5. A semantic color is needed for a *kind of thing* with no token yet (a new coursework type, a
   new status): pick the nearest existing semantic family (Colors below) before inventing one. A
   new token is a bigger, deliberate change — propose it, don't improvise a hex value.

Everything **not** covered below (modals, drawers, dropdowns, selects, tables) is antd, themed from
the same brand values — intentional, not a gap. AGENTS.md's **Standard Page Layout** recipe (list
page header + floating-card) is the other written UI convention in this codebase; see the Card
entry below for how it's diverged from this package.

## Colors

Every family has a light and dark value (`tokens.css` `:root` vs `html.dark`); use the
token/class/utility, never the literal hex, so dark mode comes free.

- **`--accent`** (and `-hover`) — the brand green, user-configurable per classroom (Tweaks panel).
  Solid accent is for primary actions and active/positive states only; links stay neutral ink, and
  it's never reused as decoration. **Soft variant** (`--accent-soft`/`-soft-2`/`-ink`) has its own
  real usage beyond buttons/callouts: `chip-mod`, `chip-inprog`, the calendar's
  `.evt-{lect,quiz,asgn,proj,oh}` event chips, `.cm-banner-accent`, `.cm-callout-tone-accent` — none
  of those belong to a content-type family below.
- **`--mint-bg/-bord/-ink`** — quiz content; also "done/graded" status.
- **`--peach-bg/-bord/-ink`** — assignment/repo content.
- **`--sky-bg/-bord/-ink`** — lecture content; also lab content (shares the family).
- **`--rose-bg/-bord/-ink`** — project content; also "late" status.
- **`--amber-bg/-bord/-ink`** — "submitted" status.
- **`--lilac-bg/-bord/-ink`** — Form content in `CourseworkTags.tsx` (Tailwind utilities only).
  **Open drift**: the one real Form-type chip (admin's classroom Coursework tab) actually renders
  `chip-lect` (sky), not lilac — unreconciled. No `.chip-lilac`/`.chip-form` class exists in
  `components.css` yet and `ChipVariant` doesn't include it; follow `CourseworkTags.tsx`'s pattern
  or add the missing chip variant rather than picking a different color for a new Form-type chip.
- **`--chip-neutral-bg/-border/-ink`** — deliberately colorless: locked, upcoming, ghost/generic
  states with no content-type meaning.
- A family says **what kind of thing** something is, not how urgent it is. A new coursework type or
  status with no fit above is a genuine gap — extend the token file, don't grab an unused hex like
  `#D4A289` (see Chip drift below).
- **Neutral surfaces & text**: `--paper`/`-panel`/`-sidebar`, `--line`/`-2`/`-strong`/`-cool`,
  `--ink-0`…`-4` (strongest, body text, to dimmest, still required to meet contrast). Tailwind:
  `bg-panel`, `text-ink-2`, `border-line`, `bg-bg-0`…`bg-bg-3`. **`--paper` is not the page
  background** despite the name — it's a lighter content-area tint (`bg-bg-0`; tables, dashboard
  panels, `SurveyPrompt`). The real `<body>` background is `--bg-page` (flat, no gradient).
  `apps/admin`'s own `tailwind.css` deliberately re-overrides `--bg-page`/`--paper`/`--nav-hover`/
  `--line`/`--line-cool`/`--line-strong` to read neutral gray instead of the shared palette's blue
  tint — same tokens, intentionally different values there, not drift.
- **Other literal (non-token) colors still in real use**, exposed as Tailwind utilities in
  `theme.css` but not derived from any token: `bg-lightGray` (`#f9f9f9`) backs three standalone
  auth-adjacent page backgrounds (`join.$code`, `oauth.consent`, `site-return`) — flat gray outside
  the `--paper`/`--bg-page` system entirely, and near-identical to (but not sourced from) `--bg-page`
  itself. **Open drift, bigger than it looks**: live-tested, `body`'s computed background does *not*
  reliably track `--bg-page` — in light mode it does (`#fafaf9`), but forcing `.dark` on `<html>`
  (bypassing `root.tsx`'s own `isDarkMode` state, so its literal `bg-gray-900`/`bg-white` className
  never changes) still renders a *third* value, `#111827`, matching neither `--bg-page`'s dark value
  (`#0a0d17`, confirmed via `getPropertyValue`) nor the static className. A real `body {
  background-color: white; }` reset rule also exists (likely Tailwind preflight) and loses to the
  token rule in light mode only, for a reason not yet found. Migrating `bg-lightGray` to `--bg-page`
  should wait until this is understood — don't reuse `--bg-page` as a drop-in fix without re-checking
  dark mode live first. `text-mist` (`#656d76`) has exactly one real call site
  (`UserThumbnailView.tsx`), not affected by the above.
- **Progress bars**: `.bar`/`.bar .fill`/`.fill.done`; `--bar-track` is the track. `.fill` is
  `--accent`. **Open drift**: `.fill.done` is a literal, untokenized `#2f9b55` (light) / `#4fd47d`
  (dark) — a fourth green, distinct from both `--accent` and `--mint-ink` (`#1a6b3e`); should reuse
  an existing green token or get a real one. Same look inside a callout:
  `.cm-callout-track`/`.cm-callout-fill`.
- **Shadows & radius**: `--shadow-card` (resting surfaces), `--shadow-float` (popovers/floating
  callouts, aliased `--shadow-lg`); `--r-sm`(4)/`-md`(8)/`-lg`(12)/`-xl`(14)/`-2xl`(16).

## Type

One stack, `--font-sans` (Mona Sans Variable), for everything — headings, body, code
(`--font-mono` is the same stack; a separate mono font was dropped). `--font-display` adds serif
fallbacks for display-only use. `theme.css` trims Tailwind's default scale down roughly one step
(`text-base` is 15px here, not 16px) to match the app's 17px root font size — don't assume
Tailwind's stock `text-*` px values apply. Full scale: `text-xs` 11px, `-sm` 13px, `-base` 15px,
`-lg` 17px, `-xl` 19px, `-2xl` 22px, `-3xl` 26px, `-4xl` 32px, `-5xl` 40px, `-6xl` 52px, `-7xl` 64px,
`-8xl` 80px, `-9xl` 104px. No letter-spacing/tracking token exists anywhere in
`theme.css`/`tokens.css` — tracking is always ad hoc per element (`tracking-wide`, `-wider`,
`-tight`, `-[0.06em]`), never tokenized.

**Headers & labels** — there is no shared heading component (`PageHeader` was removed per
AGENTS.md and must not be reintroduced; no `SectionHeader` exists either). Every role below is a
real, repeated styling pattern found across the app, not a component to import:

- **Page title (list)** — `text-lg font-semibold text-ink-1` (17px/600), Title Case. The current,
  token-based convention — e.g. `admin.$class.staff`, `admin.$class.forms`,
  `admin.$class.calendar`, `admin.$class.tokens`, `admin.$class.teams`, `admin.$class.students`.
  **Open drift**: roughly half the app's list routes (e.g. `admin.$class.modules`,
  `admin.$class.assignments`, `student.$class.repos`, `student.$class.pages`) still use AGENTS.md's
  older Standard Page Layout spec instead: `text-base font-semibold text-gray-600
  dark:text-gray-400` (15px, literal gray). New list pages use the token-based convention;
  AGENTS.md's own spec is the one that's now behind.
- **Page title (detail/record)** — `text-2xl font-bold text-ink-1 truncate` (22px/700), Title Case
  or a literal value (e.g. a username) — e.g. `admin.$class.students_.$login`,
  `admin.$class.assignments_.$id`.
- **Sub-entity title** — `text-lg font-semibold text-ink-1 truncate` (17px/600, same weight as a
  list title but truncates), Title Case or a literal value — e.g. a quiz name
  (`admin.$class.quizzes_.$quizId.tsx`) or team name.
- **Modal title** — `text-lg font-semibold text-ink-0` (17px/600), sentence case. antd `Modal`'s
  own `title` prop varies in practice (a plain string, or `title={null}` with a custom in-body
  header); where a custom header is used, this is its look (`SupportModal.tsx`,
  `MediaUploadDialog.tsx`).
- **Section header** (inside a panel/card) — same look as a modal title, sentence case. Ad hoc per
  component, no shared element — e.g. `CalendarShell.tsx`, `SurveyPrompt.tsx`. `.panel-head`
  (`components.css`) defines a header/body split but has zero real call sites — dead CSS.
- **Table column header** — antd's own default styling, unstyled by this design system, Title
  Case. Plain strings passed to antd `Table`'s `columns[].title` (e.g. `'Assignment'`, `'Last
  push'`, `'Grade'`) — no custom CSS override exists for `.ant-table-thead`.
- **Form label** — `block text-sm font-medium text-ink-1 mb-1` (13px/500), sentence case. A global
  `label { font-size: 0.8125rem; }` reset (`apps/webapp/app/styles/global.css`) backs every plain
  `<label>` and antd `Form.Item label="..."` string.
- **Eyebrow / category label** — `text-xs font-semibold uppercase tracking-wide text-ink-3` (11px/
  600, sometimes `text-ink-4`), ALL CAPS. Nav section headers (`CommonLayout.tsx`), module-group
  dividers, stat/analytics labels (`GitHubStatsPanel.tsx`, `AssignmentHeatmap.tsx`), card eyebrows
  (`SupportModal.tsx`, `TweaksSection.tsx`) — always a small, structural/categorical label, never
  primary content.

**Title Case vs sentence case vs ALL CAPS**, the rule that actually holds: uppercase + letter-
spacing is reserved for small (11–13px) structural or categorical labels that name *a kind of
thing* — nav groups, stat labels, content-type chips (`.chip`'s own `text-transform: uppercase`) —
never for anything a person reads as a title, name or sentence. Status chips are the deliberate
exception that proves it: `components.css` explicitly overrides `.chip-locked`/`-upcoming`/
`-inprog`/`-submitted` back to `text-transform: none; font-weight: 500` — a *status*, unlike a
*content type*, stays sentence case. Everything else (page titles, modal titles, table headers,
form labels) stays Title Case or sentence case; there is no other legitimate ALL CAPS use.

## Components

- **`Card`** — any resting content surface, the base visual unit of the app. Prop: `padding?`. The
  *only* correct "card" look — re-themes if `--panel`/`--line-cool`/`--shadow-card` ever change.
  **Open drift**: three other card looks compete with it. AGENTS.md's Standard Page Layout recipe
  wraps list pages in literal Tailwind grays (`rounded-2xl bg-white dark:bg-neutral-900 ring-1
  ring-stone-200 dark:ring-neutral-800`), not `var(--panel)`/`var(--line-cool)`/
  `var(--shadow-card)`. `apps/webapp/app/components/ui/cards/CardContainer.tsx` uses
  `border-gray-300 dark:border-neutral-700 bg-white dark:bg-neutral-800`.
  `apps/webapp/app/components/shared/stats/StatsCard.tsx` wraps antd's `<Card>` with
  `border-gray-100` and `primary`-token hover/accent utilities. None of the three re-theme correctly
  if `--panel`/`--line-cool` ever change; use `Card` (or `.card`/`.panel`) for any new surface.
  Separately, `apps/webapp/app/components/ui/display/StatCard.tsx` (singular — a different file)
  renders `.stat-card`/`-value`/`-label`, none of which are defined anywhere in
  the repo's CSS; it appears unstyled, confirm before reusing it.
- **`Chip`** — small uppercase content-type/status label. `variant`: `quiz`\|`asgn`\|`mod`\|`lab`\|
  `late`\|`ghost`. **Open drift**: the `Chip` component itself has zero real call sites anywhere —
  every usage applies the raw `chip chip-X` CSS classes directly (`<span className="chip
  chip-quiz">`), bypassing the component and its TS union entirely. `components.css` defines more
  variants than that union exposes — `lect`, `proj`, `locked`, `upcoming`, `inprog`, `submitted`,
  `done` all exist as `chip chip-X` classes usable directly until someone extends `ChipVariant`;
  the next consumer should do that rather than leave it stale. `.chip-upcoming` (sentence case) and
  `StatusBadge`'s "Upcoming" (which literally renders `chip chip-ghost`, so it comes out
  upper-cased) are two different looks for the same word. Content-type chips
  (`chip-quiz`/`-asgn`/`-lect`) have exactly two real call sites: admin's classroom Coursework tab
  (`_shell.classrooms_.$slug/route.tsx`'s `TYPE_CHIP` map) and the webapp's Regrade Requests table
  (`RegradeRequestsTable.tsx`); `chip-lab`/`-proj`/`-mod` have none. Status chips
  (`chip-done`/`-late`/`-submitted`/`-inprog`/`-locked`/`-upcoming`/`-ghost`) are heavily used,
  almost entirely inside `apps/admin` (`components/ui.tsx`'s role badges, `_shell.ops.activity`,
  `_shell.feedback`, `_shell.classrooms*`, `_shell.people_.$id`) as a generic 7-color categorical
  tag, detached from any literal status meaning: `chip-submitted` labels the `PENDING` role and the
  `Export` action; `chip-late` labels a banned person and a deleted classroom; `chip-inprog` labels
  the `OWNER` role. Check whether "submission status" or "one of 7 generic tag colors" is the
  actual intent before adding a new usage. Two independent status-color systems bypass the chip
  tokens entirely: `apps/webapp/app/components/features/assignments/CourseworkTags.tsx`'s
  `STATUS_PILL_STYLE` and `apps/webapp/app/components/ui/display/Label.tsx` each invent their own
  palette (`indigo-500`, `stone-500`, raw `#D4A289`/`#619462`, `green-600`/`red-600`/`sky-600`)
  instead of reusing `chip-late`/`-done`/`-submitted`/`-locked`/etc. The same file's
  `TYPE_TAG_STYLE`, right next to `STATUS_PILL_STYLE`, *does* use the tokens correctly
  (`bg-peach-bg text-peach-ink`, …) — that's the pattern to copy.
- **`Button`** — any button that isn't inside antd's surface (modal footers, forms, etc. — use
  antd's own `Button` there, themed to match). `variant`: `default`\|`primary`\|`ghost`. No `size`
  prop — pass `className="btn-sm"` for the compact size. `.btn-primary` sets `--burst-color` to a
  dark ink so the click-burst animation stays visible on the filled green background. **Open
  drift**: a third button family exists — `ButtonNew.tsx` and other call sites use antd's
  `<Button>` directly where `Button`/`.btn` would do. Not wrong on its own (antd is themed
  on-brand), but pick one family per screen rather than mixing antd buttons and `.btn` buttons in
  one view. For contrast, a correct one-off:
  `apps/webapp/app/components/ui/buttons/ButtonIcon.tsx` is app-local (not in this package) but
  uses the tokens properly (`border-line`, `bg-panel`, `hover:bg-panel-hover`, `text-ink-2`) — what
  a local one-off should look like when no shared component covers the case yet.
- **`IconButton`** — icon-only utility buttons (topbar: GitHub, bell, settings). `label` (required —
  used for both `title` and `aria-label`), `icon`. Always ghost-styled.
- **`Avatar`** — user avatars, initials or image. `initials`, `src`, `hue` (OKLCH hue, default 285),
  `size` (default 24). The component always sets size via inline style, which overrides the bare
  `.avatar` CSS class's own 28px default — use the `size` prop, don't rely on the class alone.
- **`Breadcrumb`** — topbar breadcrumb trail. `classroomSlug`, `classroomHue?`, `trail`, `action?`.
  Inline-styled, ported verbatim from the design source rather than Tailwind-ified yet; match its
  existing look if extending it, don't introduce a third breadcrumb style.
- **`StatusBadge`** — assignment-status pill in grading/assignment UI specifically; narrow,
  purpose-built (ported from one screen), not a general status-pill primitive. `state`:
  `graded`\|`open`\|`upcoming`, `emoji?`, `pct?`. Its "upcoming" state renders `chip chip-ghost`
  directly (see `Chip` above). For a new status pill elsewhere, prefer a `.chip` variant over
  inventing another one-off like this.
- **`EmojiScale`** — the emoji grading picker. `grades: {emoji,pct,label}[]`, `picked?`, `onPick`.
  Grading-feature-specific, not a general-purpose control.
- **`Callout`** (`CalloutProvider`/`CalloutSlot`/`useCallout`) — **the app's one transient
  notification surface**: toasts, save confirmations, background-job progress. `variant`:
  `success`\|`error`\|`info`\|`progress`. Never build a second toast/snackbar; call
  `useCallout().show({...})`. `error` and `persistent` callouts don't auto-dismiss; others do
  (success: 4s). `CalloutSlot` takes `placement="top"` (default) or `"top-right"` (for stacking
  beside something else fixed at the top, via `--callout-stack-offset`).
- **`.cm-banner` / `.cm-banner-{amber,accent,rose}`** — a *standing* condition that belongs to the
  page, not a transient one (Callout's non-floating sibling, same type/spacing); no React wrapper
  yet. amber = caution, accent = positive/informational, rose = blocking/error. No `sky`/info-toned
  banner exists yet; don't invent a fourth tone without a token to back it.
- **Icon library** (`IconHome`, `IconCalendar`, …, or `Icon.home`) — use for new UI built as part of
  the redesign. `size?` (default 16), `strokeWidth?` (default 1.75). A second icon set,
  `@tabler/icons-react`, is used directly across most of the existing app (e.g.
  `CourseworkTags.tsx`, `ButtonNew.tsx`) — don't mix the two within one view, their stroke weights
  read differently side by side; match whatever the surrounding screen already uses otherwise.
- **`Logo` / `LogoIcon`** — brand mark only. `variant`: `full`\|`icon`\|`text`, `size`: `xs`\|`sm`\|
  `md`\|`lg`\|`xl`\|number. Deliberately off the app's font stack — the wordmark sets `fontFamily:
  'Fredoka, sans-serif'` directly, not `--font-sans`. Intentional brand identity, not drift; don't
  "fix" it to match body type.
- **antd `Tooltip`** — not a `@classmoji/ui-components` export; antd's own component, themed from
  `apps/webapp/app/config/antd.ts`. For a short, one-line hint on hover (e.g. `InfoTooltip.tsx`: an
  info-circle icon wrapped in `Tooltip`). `title`, `placement`. Dark spotlight bubble is antd's
  default look, left unthemed. If the content needs more than one line or its own controls, use
  `Popover` instead.
- **antd `Popover`** — also antd, not this package. A titled card with real content: explanatory
  text, inputs, a button, anchored to a trigger (`TokenExtensionPopover.tsx`: `trigger="click"`, a
  titled card with a `Space.Compact` input and a primary `Button`). `title`, `content`, `trigger`,
  `placement`. Picks up the shared `antd.css` shadow restoration (`.ant-popover-container`) and the
  theme's primary color on any `Button` inside it.
- **`clickBurst`** (`@classmoji/ui-components/click-burst`) — infrastructure, installed once per app
  root. Auto-plays on every control click app-wide (colored via `--burst-color`); not normally
  called directly.
- **`Sandpack*`, `upload` (`uploadMultipart`), `mediaOptions`** — functional subsystems (embedded
  code sandboxes, multipart media upload, video option UI) that happen to live in this package for
  reuse; not part of the visual language, no design guidance needed here.

## Plain CSS classes with no React wrapper

- `.panel` / `.panel-body` — composable layout primitive; `.card` is a same-look alias kept for
  existing callers. Prefer the `Card` component for new code. `.panel-head` is also defined (a
  header/body split `Card` doesn't model) but has zero real call sites — dead CSS; a section header
  inside a panel today is just ad hoc text (see Headers & labels above), not this class.
- `.evt` + `.evt-{lect,quiz,asgn,proj,oh}` — calendar/dashboard week-strip event chips. All five
  variants currently render identically (accent-soft fill) — the per-type classes exist for when
  that stops being true; don't assume they're visually distinct today.
- `.bar` / `.bar .fill` / `.bar.thin` — progress bars; add `.done` to `.fill` for the completed
  state (a different, untokenized green — see Colors above).
- `.sep` / `.sep-dashed` — horizontal rules between list rows/sections.
- `.row-hover` — subtle hover background for clickable table/list rows.
- `.dot` — a 6px status dot, colored via inline `background`.
