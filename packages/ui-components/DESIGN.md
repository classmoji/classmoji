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
  itself (confirmed live, light and dark with real `prefers-color-scheme` emulation: `body`'s
  computed background reliably tracks `--bg-page`, `#fafaf9`/`#0a0d17`, so migrating is a safe,
  if not yet done, token swap). `text-mist` (`#656d76`) has exactly one real call site
  (`UserThumbnailView.tsx`).
- **Progress bars**: `.bar`/`.bar .fill`/`.fill.done`; `--bar-track` is the track. `.fill` is
  `--accent`. **Open drift**: `.fill.done` is a literal, untokenized `#2f9b55` (light) / `#4fd47d`
  (dark) — a fourth green, distinct from both `--accent` and `--mint-ink`; should reuse
  an existing green token or get a real one. Same look inside a callout:
  `.cm-callout-track`/`.cm-callout-fill`.
- **Shadows & radius**: `--shadow-card` (resting surfaces), `--shadow-float` (popovers/floating
  callouts, aliased `--shadow-lg`); `--r-sm`(4)/`-md`(8)/`-lg`(12)/`-xl`(14)/`-2xl`(16).

### The chip color system

Every chip, pill and badge (status, role, content-kind) reads one of a 7-hue token set (Neutral,
Honey, Mint, Amber, Rose, Indigo, Orchid), each a light/dark `bg`/`ink` pair in `tokens.css` as a
literal `oklch()` (copy values verbatim — never reconvert or approximate). Teal is a calendar-only
8th hue, scoped to `EventChip` (Lab/Section) and never offered for Tag/Role/Status use. A hue says
**what kind of thing or state** something is, never how urgent it is; a new status or kind with no
fit here is a real gap — extend the token file, don't borrow an unrelated hue or a raw hex.

Three shapes read the same hues differently, all in `components.css`:

- **Tag** — bordered rounded-rect, 5px radius, Title Case, weight 500. `.chip`/`.chip-*`; border at
  40% opacity light / 45% dark (same hue/lightness/chroma as the bg, just the alpha changes). An
  all-caps/bold/tracked version read as too heavy next to Pill and was replaced 2026-12-08: Tag now
  shares Pill's exact box (padding, radius, font-size, weight) — only Pill's forced lowercase still
  tells the two apart, not the box. For fixed/categorical labels: content kind, role, submission
  mode.
- **Pill** — the *same* bordered rounded-rect box as Tag, forced lowercase — not borderless.
  `.pill`/`.pill-<hue>`. For the thing's own entity-level state: a staff list of the things
  themselves, one row per item, the same value for every viewer (Published/Draft/Open/Closed/
  Scheduled, Public/Private, Archived, a membership's Active/Pending/No account).
- **Pill, capsule** — the *original* Pill look: borderless, fully rounded, sentence case, 10%
  opacity bg light / 15% dark. `.pill.pill-capsule.pill-<hue>` (`pill-capsule` overrides shape
  only; color still comes from `pill-<hue>`). For one student's or one submission's own coursework
  status, wherever several pack densely into one row (a quiz grading table's Late/Late
  waived/Adjusted/Regrade requested/Missing reads too busy in Pill's heavier bordered box there) —
  decided by that category alone, never by whether a sibling pill happens to render alongside it.

No shared React component wraps any of these: every real call site is the bare CSS classes, or, in
`apps/pages` (which can't load `components.css`, see its own `tailwind.css`), a local
`BorderedPill` reading the same hue vars by hand. `StatusPill`
(`packages/ui-components/src/StatusPill`) has zero real call sites — every real pill still draws
its own classes rather than importing it — and its own docstring is stale (still describes Pill as
borderless; that's Pill-capsule now). Don't revive it without fixing that first.

| Hue | Token | Meaning |
| --- | --- | --- |
| Neutral | existing `--chip-neutral-bg/-border/-ink` (unchanged hex) | not active / default |
| Honey | `--honey-bg/-bord/-ink` | not submitted / draft-not-yet-committed / Pending role / (EventChip) Assessment / (TokensLog) Purchase |
| Mint | `--mint-bg/-bord/-ink` | active / positive / done; (Tag) Quiz; Student role |
| Amber | `--amber-bg/-bord/-ink` (absorbed Peach, retired) | warning + late (one hue now); (Tag) Assignment; (EventChip) Review Session |
| Rose | `--rose-bg/-bord/-ink` | danger / error; (Tag) Project; Owner role; (EventChip) Deadline; (TokensLog) Removal |
| Indigo | `--indigo-bg/-bord/-ink` (absorbed Sky, retired) | informational / scheduled / preparing / in-review / regrade-requested; (Tag) Lecture; Assistant role; (EventChip) Lecture; (TokensLog) Refund |
| Orchid | `--orchid-bg/-bord/-ink` (renamed from `--lilac-*`) | special / Pro / Maintainer badge / adjusted / late-waived; (Tag) Form, Slides; Teacher role; (EventChip) Office Hours |
| Teal | `--teal-bg/-bord/-ink` | EventChip (calendar) only — Lab, Section. Never offered for Tag/Role/Status use. |

Light mode: every hue's bg/bord is now a flat opaque color, not an alpha tint — each is its old
alpha value blended once over `--panel` (white), so a chip reads pixel-identical on the plain app
background but doesn't go translucent over a tinted card. Dark mode is untouched, still genuinely
alpha-blended, and keeps each hue's own exception: standard is 13%, Amber 15% (its ink needed more
contrast), Mint 18%, Honey 23% (highest — yellow's native lightness is nearly invisible at the
standard recipe otherwise). Honey's *bordered* fill (Pill/Tag) is lightened a further notch past
its own token in both modes — it still read a touch dark next to the shape's thin border — while
Pill-capsule's Honey (`.pill-capsule.pill-honey`) and the EventChip colors keep the token
unlightened, so several capsules packed into one row still read the same Honey as every other hue
there. Mint runs the same bordered-vs-capsule split in the other direction: capsule's fill is a
touch *darker* than bordered's, since the shared token (matched to antd's real "Published" green)
reads almost white at that small borderless size.

`--peach-*` and `--sky-*` are retired — no reference anywhere, and the token families themselves
are deleted from `tokens.css`. Role badges (Owner=Rose, Teacher=Orchid, Assistant=Indigo,
Student=Mint, Pending=Honey) are unified by color across the webapp (`RoleTag`,
`packages/ui-components/src/RoleTag`), admin (`ui.tsx`'s `RoleChip`, the `.chip chip-owner/
-teacher/-assistant/-student/-pending` classes) and pages (`CommentItem.tsx`'s `RoleBadge`, which
can't import a React component across the self-contained service boundary but reads the same vars).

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
  component, no shared element — e.g. `CalendarShell.tsx`, `SurveyPrompt.tsx`.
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
spacing is reserved for small (11–13px) structural or categorical labels — nav groups, stat labels
— never for anything a person reads as a title, name or sentence. `.chip`/`.chip-*` (the chip color
system's Tag shape) no longer forces uppercase: it's Title Case, like every other chip and pill.
Everything else (page titles, modal titles, table headers, form labels) stays Title Case or
sentence case; there is no other legitimate ALL CAPS use.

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
  if `--panel`/`--line-cool` ever change; use `Card` (or `.card`) for any new surface.
  Separately, `apps/webapp/app/components/ui/display/StatCard.tsx` (singular — a different file)
  renders `.stat-card`/`-value`/`-label`, none of which are defined anywhere in
  the repo's CSS; it appears unstyled, confirm before reusing it.
- **`StatusPill`** (`packages/ui-components/src/StatusPill`) — the chip color system's Pill shape
  as a component. `hue`: `neutral`\|`honey`\|`mint`\|`amber`\|`rose`\|`indigo`\|`orchid` (not Teal —
  EventChip only). Replaces the old `Chip` component (deleted: it had zero real call sites, every
  real usage applied the raw `chip chip-X` CSS classes directly instead). Most real pills still
  draw their own classes/inline styles against the same tokens rather than importing this —
  migrating them is unstarted.
- **`RoleTag`** (`packages/ui-components/src/RoleTag`) — a membership role as the Tag shape.
  `role`: `OWNER`\|`TEACHER`\|`ASSISTANT`\|`STUDENT`\|`PENDING`. Used by the webapp's landing cards;
  admin's `ui.tsx` `RoleChip` reaches the same colors through `.chip chip-owner/-teacher/
  -assistant/-student/-pending` instead of importing this (it was already built on `.chip`); pages'
  `CommentItem.tsx` `RoleBadge` can't import a React component across the self-contained service
  boundary (see Service Isolation, AGENTS.md) but reads the same tokens directly.
  `.chip`/`.chip-*` (`components.css`) is the Tag shape's CSS: `-quiz`/`-asgn`/`-lect`/`-proj`/
  `-mod`/`-lab` are content-kind tones (quiz/assignment/lecture/project/module/lab);
  `-owner`/`-teacher`/`-assistant`/`-student`/`-pending` are the role tones;
  `-teacher`/`-form`/`-issue` share Orchid (Teacher role, Form content, the "issue" submission-mode
  tag) — there is no `.chip-pro`: the Pro/Maintainer marker moved to `.pill-orchid` (a status, not a
  fixed label);
  `-danger` is Rose (banned/declined/deleted — an admin-only generic indicator, never actually
  about lateness despite living next to `-submitted`); `-done`/`-locked`/`-upcoming`/`-inprog`/
  `-submitted`/`-ghost` are generic status tones (Mint/Neutral/Neutral/accent/Amber/Neutral), used
  almost entirely inside `apps/admin` (`_shell.ops.activity`, `_shell.feedback`,
  `_shell.classrooms*`, `_shell.people_.$id`) as a 7-ish-color categorical tag, detached from any
  one literal status meaning — check the call site's actual intent before reusing one.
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
  directly (see `StatusPill`/`.chip` above). For a new status pill elsewhere, prefer `StatusPill`
  or a `.chip` variant over inventing another one-off like this.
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
  yet. amber = caution, accent = positive/informational, rose = blocking/error. No indigo/info-toned
  banner exists yet (Callout's `info` variant uses `cm-callout-tone-indigo`, its non-floating
  sibling doesn't); don't invent a fourth tone without a token to back it.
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

- `.evt` + `.evt-{lect,quiz,asgn,proj,oh}` — calendar/dashboard week-strip event chips. All five
  variants currently render identically (accent-soft fill) — the per-type classes exist for when
  that stops being true; don't assume they're visually distinct today.
- `.bar` / `.bar .fill` / `.bar.thin` — progress bars; add `.done` to `.fill` for the completed
  state (a different, untokenized green — see Colors above).
- `.sep` / `.sep-dashed` — horizontal rules between list rows/sections.
- `.row-hover` — subtle hover background for clickable table/list rows.
- `.dot` — a 6px status dot, colored via inline `background`.
