# Classmoji Design Language

Reference, not enforcement — nothing checks it against the code. A
token, component or variant change updates the matching entry here in the same PR. An illustrated,
human-readable twin of this content (screenshots, Do/Don't pairs) lives in a separate artifact and
is not kept in sync word-for-word with this file — this file is the terse agent-facing reference;
that one is the human-facing docs page. Don't assume the two say the same thing; trust this file
for exact tokens/classes/props when writing code.

**The one rule:** if a token already names a color, radius, shadow or type size, use it — never a
new hex value or Tailwind's default palette (`gray-300`, `indigo-500`, etc.).

## Decision order

1. Does `@classmoji/ui-components` export a component for this? Use it (Components below).
2. Does a CSS class in `components.css` cover it with no React wrapper yet (`.bar`,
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
page header + floating-card) is the other written UI convention in this codebase; see the Panel
entry below for how it's diverged from this package.

## Colors

Every family has a light and dark value (`tokens.css` `:root` vs `html.dark`); use the
token/class/utility, never the literal hex, so dark mode comes free.

- **`--accent`** (and `-hover`) — the brand green, user-configurable per classroom (Tweaks panel).
  Solid accent is for primary actions and active/positive states only; links stay neutral ink, and
  it's never reused as decoration. **Soft variant** (`--accent-soft`/`-soft-2`/`-ink`) has its own
  real usage beyond buttons/callouts: the calendar's `.evt-{lect,quiz,asgn,proj,oh}` week-strip
  event chips (all five still render identically — the per-type classes exist for when that stops
  being true) and `.cm-banner-accent` — neither belongs to a content-type family below.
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

### The pill color system

Every status, role and content-type badge reads one of a 7-hue token set (Neutral, Honey, Mint,
Amber, Rose, Indigo, Orchid), each a light/dark `bg`/`ink` pair in `tokens.css` as a literal
`oklch()` (copy values verbatim — never reconvert or approximate). Teal is an 8th hue scoped to
`EventChip`'s month view (Lab/Section) and never offered elsewhere. A hue says **what kind of thing
or state** something is, never how urgent it is; a new status or kind with no fit here is a real
gap — extend the token file, don't borrow an unrelated hue or a raw hex.

One shape now, not two: `Pill` (see Components below) — borderless, fully rounded, content's own
case, no forced lowercase. `Chip`, `StatusChip` and the bordered `.chip`/`.chip-<hue>`/
`.chip-status` CSS are gone entirely — real call sites (chiefly `apps/admin`'s role and status
tags) moved onto `Pill`; `StatusChip` itself had zero real call sites even before removal. A filter
or suggestion a person clicks (not just reads) adds `.pill-button` to a hue class: neutral at rest,
Indigo once chosen, taller than a plain badge so it's easier to hit. `apps/pages` can't load
`components.css`; it keeps its own CSS-mirroring copy (`.cm-pill`, `apps/pages/app/styles/
tailwind.css`) — change both together.

| Hue | Token | Meaning |
| --- | --- | --- |
| Neutral | `--chip-neutral-bg/-border/-ink` | not active / default / inactive (e.g. Closed coursework) |
| Honey | `--honey-bg/-bord/-ink` | not submitted / not started / draft; Pending role; (EventChip) Assessment; (TokensLog) Purchase |
| Mint | `--mint-bg/-bord/-ink` | active / positive / done / submitted / published; Quiz content; Student role |
| Amber | `--amber-bg/-bord/-ink` | warning + late; Repo/assignment content; (EventChip) Review Session |
| Rose | `--rose-bg/-bord/-ink` | danger / error / denied; Owner role; (EventChip) Deadline; (TokensLog) Removal |
| Indigo | `--indigo-bg/-bord/-ink` | informational / scheduled / preparing / in-progress / in-review; Assistant role; (EventChip) Lecture; (TokensLog) Refund |
| Orchid | `--orchid-bg/-bord/-ink` | special / Pro / adjusted / late-waived; Form content; Teacher role; (EventChip) Office Hours |
| Teal | `--teal-bg/-bord/-ink` | `EventChip`'s month view only — Lab, Section. Never offered elsewhere. |

Content-type coursework tags (`CourseworkTypeTag`, Components below) read only three of these hues
— `REPO`/`QUIZ`/`FORM` are the only real assignment types. Don't read the EventChip column as a
second content-type mapping: "Lecture" there names a calendar event kind, not coursework, and
shares Indigo with coursework's own "scheduled/in-progress" meaning only by coincidence of an
earlier, never-wired chip taxonomy (Lecture/Project/Module/Lab "content" chips) that this cleanup
removed along with `Chip`/`StatusChip`.

Light mode: every hue's bg is a flat opaque color, not an alpha tint — the alpha value blended once
over `--panel` (white) — so a pill reads pixel-identical on the plain app background but doesn't go
translucent over a tinted card. Dark mode is genuinely alpha-blended, with each hue's own exception:
standard 13%, Amber 15% (its ink needs more contrast), Mint 18%, Honey 23% (highest — yellow's
native lightness is nearly invisible at the standard recipe otherwise). `.pill-mint`'s own light
fill is `oklch(96.5% 0.035 128.7)`, a touch darker than `--mint-bg` itself — the shared token
(matched to antd's real "Published" green) reads almost white at Pill's small borderless size.

Role badges (Owner=Rose, Teacher=Orchid, Assistant=Indigo, Student=Mint, Pending=Honey) share one
mapping through `RolePill` (Components below) — see there for which surfaces import it directly
and which keep their own thin wrapper.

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

**Headers & labels** — `PageTitle` (`apps/webapp/app/components/ui/display/PageTitle.tsx`,
Components below) is the one shared heading component, for the list-title role only. `PageHeader`
isn't merely discouraged, it's deleted outright — removed in the same commit that extracted
`PageTitle`; no `SectionHeader` exists either. Every other role below is still a real, repeated
styling pattern found across the app, not a component to import:

- **Page title (list)** — `PageTitle`: `text-lg font-semibold text-ink-1` (17px/600), Title Case.
  **Resolved**: the old half-the-app literal-gray drift (`text-base font-semibold text-gray-600
  dark:text-gray-400`) is gone — 38 call sites now use `PageTitle`, zero remaining instances of the
  old pattern anywhere in `apps/webapp`. AGENTS.md's Standard Page Layout recipe itself now names
  `PageTitle`, not a literal class string.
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
- **Eyebrow / category label** — `Eyebrow` (Components below): `text-xs font-semibold uppercase
  tracking-wide text-ink-3` (11px/600), ALL CAPS. Nav section headers (`CommonLayout.tsx`),
  module-group dividers, stat/analytics labels (`GitHubStatsPanel.tsx`, `AssignmentHeatmap.tsx`),
  card eyebrows (`SupportModal.tsx`, `TweaksSection.tsx`) — always a small, structural/categorical
  label, never primary content.

**Title Case vs sentence case vs ALL CAPS**, the rule that actually holds: uppercase + letter-
spacing is reserved for small (11–13px) structural or categorical labels — nav groups, stat labels
— never for anything a person reads as a title, name or sentence. `Pill` forces no case of its
own — it renders whatever label text the caller passes, almost always Title Case in practice
(`Owner`, `Scheduled`, `Quiz`) and never ALL CAPS. Everything else (page titles, modal titles,
table headers, form labels) stays Title Case or sentence case; there is no other legitimate ALL
CAPS use.

## Components

- **`Panel`** (`packages/ui-components/src/Panel`) — any resting content surface, the base visual
  unit of the app; replaced `Card`, which is now deleted (zero real importers when removed, along
  with `apps/webapp/app/components/ui/cards/CardContainer.tsx`, also zero call sites). Props:
  `children`, `className`, `padding?` (inline style — avoids Tailwind class-order collisions),
  `elevated?` (adds `--shadow-card`, for a panel floating over other content), `as?`
  (`'div'`\|`'section'`\|`'aside'`, default `'div'`), ref-forwarded, plus native div attributes.
  Implemented as Tailwind arbitrary-value classes against the raw CSS vars
  (`bg-[var(--panel)] ring-1 ring-[var(--line)]`), not the theme-registered `bg-panel`/`ring-line`
  utilities, so it also renders correctly in `apps/slides` (which never loads `theme.css`). Carries
  **no padding of its own** — every caller supplies it via `className` or `padding`. AGENTS.md's
  Standard Page Layout recipe now names `Panel` directly (`className="p-5 sm:p-6
  min-h-[calc(100vh-10rem)]"`), not a literal Tailwind-gray class string.
  **Open drift, bigger than before**: a whole cluster of dashboard/analytics widgets
  (`TAOpsTable.tsx`, `AtRiskStudents.tsx`, `MyDayQueue.tsx`, `AssignmentHeatmap.tsx`,
  `ThroughputSparkline.tsx`, `StreakBadge.tsx`, `OwnVsClassHistogram.tsx`,
  `StatsGradingProgress.tsx`) use antd's own `<Card>` plus a surviving local `CardHeader.tsx`
  (`apps/webapp/app/components/ui/cards/`, a plain `<h1>` header strip) as their resting surface —
  none of these were touched by the `Card`→`Panel` migration. `StatsCard.tsx` is a separate case:
  it was never the deleted `Card` to begin with — it imports antd's `Card` directly, wrapped with
  `hover:shadow-lg`/`border-t-2 border-t-primary` and other hand-tuned classes, including
  `primary-200`/`primary-900` utilities `theme.css` never defines (silently falling back to
  Tailwind's raw default indigo). None of this cluster re-themes correctly if `--panel`/
  `--line-cool` ever change; use `Panel` for any new surface.
  Separately, `apps/webapp/app/components/ui/display/StatCard.tsx` (singular — a different file)
  renders `.stat-card`/`-value`/`-label`, none of which are defined anywhere in the repo's CSS; it
  appears unstyled, confirm before reusing it.
- **`Pill`** (`packages/ui-components/src/Pill`) — the one badge shape, for every status, role,
  type and count label app-wide. Props: `hue` (`PillHue`: `neutral`\|`honey`\|`mint`\|`amber`\|
  `rose`\|`indigo`\|`orchid` — no Teal, `EventChip`'s month view only), `children`, plus native span
  attributes, ref-forwarded. Renders `.pill .pill-<hue>` (`components.css`); for a clicked filter or
  suggestion, add `.pill-button` alongside the hue class. `apps/pages` keeps its own identical local
  `Pill` (`apps/pages/app/components/ui/Pill.tsx`) reading `.cm-pill`/`.cm-pill-<hue>` instead, since
  it can't load `components.css` — same props, same hues, a separate CSS copy to keep in sync by
  hand. `CourseworkTypeTag`/`CourseworkStatusPill`
  (`apps/webapp/app/components/features/assignments/CourseworkTags.tsx`) are this component's own
  real content-type and status wrappers for student coursework rows (Assignments page, dashboard's
  Up Next card) — REPO=Amber, QUIZ=Mint, FORM=Orchid for type; see that file's own
  `STATUS_PILL_HUE` for the status mapping (Submitted/Published=Mint, Not submitted/Not
  started/Draft=Honey, Scheduled/Preparing/In progress=Indigo, Closed=Neutral).
- **`RolePill`** (`packages/ui-components/src/RolePill`) — a membership role as a `Pill`, wrapping
  it with the role→hue mapping baked in. Props: `role` (`OWNER`\|`TEACHER`\|`ASSISTANT`\|`STUDENT`\|
  `PENDING`), `label?` (defaults to the role's own Title Case label, `"Pending invite"` for
  `PENDING`). The webapp's landing cards (`components/features/landing/RolePill.tsx`, a thin local
  wrapper translating its own `LandingRole` union, which spells pending `'PENDING INVITE'` with a
  space for back-compat, onto this component's `role`) and admin's `ui.tsx` (imported directly,
  aliased `SharedRolePill` to avoid colliding with that file's own exported `RolePill` wrapper) now
  genuinely import the same component. Pages' `CommentItem.tsx` `RoleBadge` is the one holdout —
  it can't import a React component across the self-contained service boundary (see Service
  Isolation, AGENTS.md) — but reads the same hue mapping by hand.
  A generic categorical tag with no single status meaning (used almost entirely inside `apps/admin`:
  `_shell.ops.activity`, `_shell.feedback`, `_shell.classrooms*`, `_shell.people_.$id`) now picks its
  hue through a per-call-site `Record<string, PillHue>` lookup (e.g. `STATUS_HUE`, `TYPE_HUE`)
  rather than a named class — check the call site's own lookup table for what a given hue actually
  means there before reusing it elsewhere.
- **`Button`** — any button outside a genuine antd surface. `variant`: `default`\|`primary`\|
  `ghost`\|`danger`. No `size` prop — pass `className="btn-sm"` for the compact size (an orthogonal
  size modifier, stackable on any variant, not a fourth variant). Default (secondary) is transparent
  fill at rest; hover fills with `--btn-hover-bg`/border `--btn-hover-border` — the exact same
  values as the sign-in page's own provider buttons (`signInStyles.ts`'s `optionButton`:
  `hover:bg-panel-hover hover:border-line-strong`) and as dark mode's own hover tokens, a light,
  cool gray, not a tinted or translucent one. Text color never changes on hover. `.btn-primary`
  and `.btn-danger` are the two solid-fill variants (white text, 1px border the same color as the
  fill) — `danger` is for a standalone destructive action with no antd surface to carry it (a
  settings-page "Delete account", not a table row's Delete, which stays on
  `TableActionButtons`/`RowActionButton`'s own hardcoded red, and not an outlined/non-solid danger
  look, which this variant doesn't cover — leave that case on real antd `Button danger` for now).
  Both set `--burst-color` to a dark ink (light mode) / a light one (dark mode) so the click-burst
  animation stays visible against the filled background — primary in the brand green family,
  danger in Tailwind's red-900/red-200.

  Every `.btn` restores a CSS-only "wave" ring on `:active` (antd's own native Wave effect is lost
  once a button migrates off real antd `<Button>`), except `.btn-primary`/`.btn-danger` themselves,
  which already get a background change on click: a ring grows outward from nothing (0 width, 20%
  `--burst-color` alpha) to wide and fully faded (6px, 0% alpha) over 650ms, the same shape as
  antd's own real Wave (which grows and fades together, not a flat-opacity ring popping in then
  shrinking back) but slower. The same recipe, same duration, backs `.search-wave` — a search bar's
  own click-into wave (`SearchInput`, triggered on focus rather than press-release, via a `::after`
  overlay so it never fights antd's own, separate, sustained focus ring on the same element).
  `.search-wave` is scoped to search bars specifically, not every antd `Input` — a form field that's
  tabbed through repeatedly is a noisier case than a search box someone deliberately clicks into.

  **antd's own `<Button>` is reserved for a genuine antd surface**: a Modal body/footer, a Form
  (lexically — `Form.Item` layout alone counts, no `onFinish`/validation required), a Drawer, a
  Popconfirm trigger, a Popover, a Table `render`, a Select `popupRender` footer. Everywhere else,
  use this component. Accepted exceptions, not violations: an `href`-rendered anchor (this
  component can't render `<a>`), `loading`/`size="large"` (props this component doesn't support),
  and an outlined/non-solid `danger` look (this component's own `danger` variant is solid-fill
  only — see below). antd's Button and Input read this package's own CSS variables rather than
  duplicated literals (`styles/antd.css`'s `.ant-btn-color-default`/`.ant-btn-color-primary`/
  `.ant-input-outlined` rules point antd's internal tokens at `--btn-*`/`--accent-hover`) — one
  source of truth for both systems' hover/active colors, not two to keep in sync by hand. Two
  antd/`.btn` collisions to know about before reusing `.btn`/`.btn-primary`/`.btn-danger` on a real
  antd component or a real `<a>` for the first time: antd's own `:hover` background rule on a real
  `Button` outranks a plain `.btn-danger:hover` class on specificity, so the fix needs a scoped
  `!important`; and a real `<a>`'s antd-injected, unlayered `a:hover { color }` reset beats
  `.btn-primary`/`.btn-danger`'s own un-redeclared hover color, so both restate `color: #fff`
  directly on their own `:hover` rule rather than relying on the base rule's color to carry over.
- **`ButtonNew`** (`apps/webapp/app/components/ui/buttons/ButtonNew.tsx`, app-local) — the "create a
  new X" primary action: `Button variant="primary"` + a leading `IconPlus`, sentence case ("New
  module", "New quiz", "New staff member" — never Title Case or "Create New X"). `action?` (omit
  for a form submit button instead of a click handler). Can't render a real anchor (`Button`
  doesn't support `href`) — where the destination is a true link, not a click handler, use a real
  `<a className="btn btn-primary">` directly instead of this component (e.g. opening a new-form
  drawer that needs right-click/middle-click to keep working).
- **`PageTitle`** (`apps/webapp/app/components/ui/display/PageTitle.tsx`, app-local, ref-forwarded)
  — the list-page `<h1>` (see Headers & labels above); props are just native heading attributes.
  Replaced the dead, zero-call-site `PageHeader` it deleted outright, after the list-title
  convention drifted twice with no shared component to stop it (`RegradeRequestsTable`'s own
  `text-ink-2`, the owner dashboard's `text-ink-0`).
- **`Eyebrow`** (`apps/webapp/app/components/ui/display/Eyebrow.tsx`, app-local) — the small ALL-CAPS
  category label (see Headers & labels above). Props: `as?` (`'div'`\|`'span'`\|`'h2'`\|`'h3'`\|
  `'li'`, default `'div'`), plus native element attributes. Reinvented at 14+ call sites with no
  backing component before extraction (`StatsCard.tsx`, `RecentViewers.tsx`, `ModuleCard.tsx`,
  `StudentModuleCard.tsx`, `admin.$class.students_.$login`, `admin.$class.ask-moji.$feedbackId`,
  `RetroTabsCard.tsx`, …), two of them on a slightly different `tracking-wider` — standardized on
  `tracking-wide`.
- **`SectionRule`** (`apps/webapp/app/components/ui/display/SectionRule.tsx`, app-local) — an
  `Eyebrow` plus a `h-px flex-1 bg-line` filler rule, for a labeled divider inside a form or modal.
  Props: `title` (required), `step?` (a leading numbered badge; omit for a flat, unnumbered
  section), plus div attributes. Replaced `AssignmentFormModal`'s own "Section" pattern and
  `GradingStatsDrawer`'s byte-for-byte copy of it (that file's own comment named the duplication
  before extraction).
- **`SeeAllLink`** (`apps/webapp/app/components/ui/links/SeeAllLink.tsx`, app-local) — a card or
  section's trailing "See all" link. Props: `variant?` (`'pill'`\|`'underline'`, default `'pill'`),
  `icon?` (trailing arrow, default `true`), plus all `Link` props. Two genuinely distinct looks kept
  on purpose, not unified: `pill` is a ring+rounded-full chip look (`WeeklyCalendarCard.tsx`,
  `RetroTabsCard.tsx`); `underline` is accent-colored underlined text (`UpNextCard.tsx`) — both
  coexisted on the same student dashboard before extraction, and still do by design.
- **`InlineNotice`** (`apps/webapp/app/components/ui/feedback/InlineNotice.tsx`, app-local,
  ref-forwarded) — a form- or page-local colored text box, warning or error only. Props: `tone`
  (`'warning'`\|`'error'`, required — no `accent`/other tones), `padding?` (inline style, default
  `'0.5rem 0.75rem'`, same class-order-collision reasoning as `Panel`'s), plus div attributes.
  Deliberately distinct from `.cm-banner` below (a bigger, page-level standing condition in 3 tones)
  and from a form field's own validation text (`Error.tsx`) or a transient toast (`Callout` below) —
  this is specifically the smaller, inline, warning/error-only case. Replaced 10 independent
  hand-rolled copies across `ActiveClassLimitNotice.tsx`, `QuizAttemptGradePanel.tsx`,
  `FreePlanCopyNotice.tsx`, `join.$code`, `_user.select-organization`, `setup`, `gitlab.setup`,
  `oauth.consent`, `QuizAssignmentPanel.tsx`, `FormStaff.tsx`.
- **Popconfirm** (antd, not this package) — every real confirm dialog's description wraps instead
  of stretching to fit one line (`styles={{ root: { maxWidth: 260-300 } }}`), and its Cancel/OK
  buttons are `.btn`/`.btn-sm`, not antd's own bare `size="small"` look:
  `cancelButtonProps={{ className: 'btn btn-sm' }}`, `okButtonProps={{ className: 'btn btn-sm
  btn-primary' }}` (or `btn-danger`, keeping antd's own `danger: true` alongside the className —
  dropping it for the className alone puts the button back on antd's green primary hover classes
  instead of red). `TableActionButtons`' own delete confirm uses the same recipe.
- **Clickable rows and custom controls**: a real `<button>`/`<a>` whenever nothing else inside it
  needs its own click target — a `<div role="button">` with hand-rolled `tabIndex`/`onKeyDown` is a
  real accessibility gap when a native element would do just as well. Keep the ARIA custom-widget
  pattern (`div[role="button"]` + `tabIndex={0}` + `onKeyDown` activating on Enter/Space) only when
  the control genuinely wraps a nested interactive child a native `<button>` can't legally contain
  (a row with its own drag handle, toggle, or dismiss button inside it) — not as a default.
- **Delete vs. Remove**: "Remove" is for a person, or for an entity detached from something
  without being destroyed (an assignment unlinked from a module, a class site detached from its
  subdomain); "Delete" is for an entity actually destroyed. Not about reversibility or how the verb
  sounds — about what the target is and whether it still exists afterward.
- **`TextLink`** (`apps/webapp/app/components/ui/links/TextLink.tsx`, app-local, barrel-exported) —
  plain inline "clickable text that isn't a button": a stand-alone link, not a row's own name/title
  (see `RowTitleLink` below). Polymorphic like `IconButtonSquare`: a real `<Link>` given `to`, a
  real `<a>` given `href`, otherwise a `<button>` for a non-navigating action styled the same way.
  `text-accent` at rest, underline appears on hover — one rule for every plain text link in the app,
  replacing at least four previously-unreconciled families (literal blue, ink-at-rest, always-on
  underline, hover-only underline). `important` applies the color with `!important`, for the rare
  antd-table context whose own unlayered `a { color }` rule would otherwise win (most don't need
  it — check live before assuming a given table does). Two cases are deliberately **not**
  `text-accent`: a link inside an amber/warning banner (clashes with the banner's own tone — use
  `text-ink-1 underline underline-offset-2 hover:text-ink-0`, permanent underline since it no longer
  inherits link styling from surrounding prose) and the breadcrumb trail beside a `BackButton`
  chevron (nav chrome is its own category, matching the chevron's own color rather than the link
  family).
- **`RowTitleLink`** (same folder) — a row's own name/title, standing in for a separate View
  action: same polymorphic shape as `TextLink`, but plain `text-ink-1`, no hover underline — the
  row's own background hover (antd's row hover in a table, a card's own `hover:bg`) is the "this
  opens something" cue instead. Exports `rowClickProps(onClick)` for a compound click target (an
  avatar+name block, say) too wide for the text-wrapping shape itself. Not interchangeable with a
  genuine stand-alone link (`TextLink`) or with `PageLink` (a page's peek-vs-new-tab behavior,
  styling-agnostic — pass `RowTitleLink`'s classes into its `className` for this look). The
  underlying rule, settled once and applied app-wide: **a row's name is the View action** wherever
  nothing else already claims a click there (no expand toggle, no dropdown) — an explicit View
  button beside it is then redundant and should go. Where a row genuinely has more than one
  possible destination with no single clean mapping (e.g. a regrade row whose View opens either a
  quiz-attempt drawer or the submission on Github/Gitlab, not "the assignment" the title names),
  keep the title plain and give each destination its own labeled control instead of forcing one
  onto the name.
- **`RowActionAnchor`** (`apps/webapp/app/components/ui/buttons/RowActionAnchor.tsx`, app-local) —
  a row action that must be a real `<a>`, not `RowActionButton`'s `<div role="button">`: a download,
  or a route on another app's own origin (slides, pages), where right-click/middle-click/new-tab
  need to keep working. Same look as `RowActionButton` (icon left of label, gray-to-ink), `!important`
  colors for the same reason `TextLink`'s `important` prop exists. `newTab` adds
  `target="_blank" rel="noopener noreferrer"` for a link to another app's origin; omit it for a
  same-tab in-app navigation. Replaced the previously-separate, near-byte-identical
  `FormActionLink`/`SlideActionLink` one-offs.
- **Toggle switch** — always antd's own `Switch`, themed to the app accent
  (`apps/webapp/app/config/antd.ts`/`antdDark.ts`). `size="small"` for an inline/list-row toggle,
  default size for a standalone settings-panel row. Don't hand-roll a custom toggle.
- **`SearchInput`** (`apps/webapp/app/components/ui/inputs/SearchInput.tsx`, app-local) — the one
  search box, wrapping antd `Input`. Props: `query`, `setQuery`, `placeholder?`, `ariaLabel?`,
  `describedBy?`, plus a typed passthrough `...rest` (`allowClear`, `data-testid`, `data-tour`, …)
  spread onto the underlying antd `Input` — added so the 3 remaining hand-rolled search inputs
  (`ContributorBreakdown`'s contributor-link modal, `GradesTable`'s roster search, admin's pages
  list search) could migrate onto it without losing a prop they needed. Its click-into-focus
  `.search-wave` effect is documented under `Button` above.
- **`ImportedBadge`** (`apps/webapp/app/components/features/repositories/ImportedBadge.tsx`,
  app-local, default export) — a read-only badge for coursework imported from GitHub Classroom
  (stored on `GitRepo.metadata`), never a live Classmoji grade. Prop: `metadata` (unknown — parsed
  defensively). Shows real points when an autograding scale existed, else a commit count, else
  "Imported"; an antd `Tooltip` reveals grade/points/commits/submitted/passing detail. Renders
  `Pill hue="neutral"` plus a GitHub icon. Was two byte-for-byte identical files (one per grading
  table route, `SubmissionsTable.tsx` under both `admin.$class.repos_.$title` and
  `admin.$class.assignments_.$id`) before being deduped here.
- **`PageFramePlaceholder`** (`apps/webapp/app/components/features/pages/PageFramePlaceholder.tsx`,
  app-local, default export) — a loading skeleton drawn *over* an embedded page iframe before it
  reports loaded: a cover-image block, a title block, then `lines?` (default 3) thin text-line bars,
  `animate-pulse`, `aria-hidden`. For the webapp's embedded page iframe specifically
  (`PageViewPanel.tsx`, `admin.$class.pages_.$pageId`), not a generic loading-spinner case.
- **`Spinner`** (`apps/slides/app/components/Spinner.tsx`, **apps/slides-local**, not
  `packages/ui-components`) — a small spinning-icon loading indicator. Props: `className?` (default
  `h-4 w-4`, sizing/color), `label?` (default `"Loading…"`, visually-hidden `role="status"` text;
  pass `null` when the surrounding UI already announces the loading state, to avoid a double
  screen-reader announcement). `.cm-spinner` (`apps/slides/app/styles/tailwind.css`) swaps the spin
  for an opacity fade under `prefers-reduced-motion: reduce`. Call sites: `RevealPresenter.tsx`,
  `RevealSlides.tsx`, `SlideOverview.tsx`, `FormPending.tsx`. The webapp has no equivalent shared
  component — `ImportProgressBanner.tsx` still defines its own unrelated inline `Spinner` helper.
- **`TableActionButtons`** (`apps/webapp/app/components/ui/buttons/TableActionButtons.tsx`,
  app-local) — a table row's trailing action column: `onView`/`onEdit`/`onDelete`/`onAutograde`.
  Tabler icon (17px) + an always-visible label; gray, darkening on hover, for everything except
  Delete, which alone is red and goes through a real confirm (antd `Popconfirm` by default,
  `skipDeleteConfirm` to fire immediately, or a caller's own dialog when the state genuinely needs
  one — never no confirmation at all). `deleteLabel` (default `"Delete"`) follows the Delete vs.
  Remove rule above. A `Dropdown` "more actions" kebab is an accepted alternative for a row with a
  long, role-gated action list (e.g. `RepositoriesTable.tsx`) — a different shape of row, not a
  violation of this pattern.
- **`RowActionButton`** (same folder) — a custom action alongside those (pass as
  `TableActionButtons`' `children`): `icon`, `label` (always visible — never icon-only, never
  tooltip-only), `onClick` or `popconfirmProps`, `color`: `default`\|`positive` (green, for an
  action that completes or approves something, e.g. "Resolve"). Delete's red stays hardcoded on
  `TableActionButtons` itself; don't add a third color without a real new case.
- **`FolderTabBar`** / **`FolderTabs`** (`apps/webapp/app/components/ui/FolderTabs.tsx`, app-local —
  note the file name doesn't match the commit title) — a "file folder" look: overlapping, rounded-top
  tabs (`rounded-t-2xl`, tabs overlap with `-ml-2`) connecting edge-to-edge into a content panel
  below. `FolderTabBar` (named export) is the controlled primitive — props `tabs`
  (`{key, label, count?, danger?, dataTour?}[]`), `activeKey`, `onChange`, `className?`,
  `dataTour?` — just the tab row, for when the parent owns both the active key and its own content
  panel. `FolderTabs` (default export) is the convenience wrapper that also manages its own state
  and renders the connected panel (`rounded-2xl rounded-tl-none bg-panel border border-line p-5
  sm:p-6`): props `items` (`FolderTabDef & {children, extra?}`), `defaultActiveKey?`,
  `panelClassName?`. Migrated 5 hand-rolled tab strips: `_user.settings`,
  `admin.$class.dashboard/GradingTabsCard.tsx`, `admin.$class.modules_.$module`,
  `admin.$class.settings`, `student.$class.quizzes`, `student.$class.dashboard/RetroTabsCard.tsx`.
- **`SegmentedControl`** (`apps/webapp/app/components/ui/SegmentedControl.tsx`, app-local) — the
  pill-track filter/tab row and the two-option toggle-switch-style control, one component:
  `variant`: `'tabs'` (default — `role="tablist"`/`"tab"`, `aria-selected`, ring-1 active state,
  optional count badges) or `'toggle'` (`aria-pressed`, no tablist role, no counts, a visibly
  different size/look). Don't force one variant's look onto the other's use case. A genuinely
  different widget from `FolderTabBar` above, not an alternate skin of the same one: this is a
  compact filter/toggle sitting *inline over content that's already there*
  (`AssignmentsTabsCard.tsx`; the Github/Gitlab `'toggle'` in `_user.create-classroom`; the
  submission filter in `admin.$class.assignments_.$id`), where `FolderTabBar` is page-section
  navigation that owns its own connected content panel below it.
- **`NavIconButton`** / **`ProfilePillTrigger`**
  (`apps/webapp/app/components/layout/navigation/`, app-local) — the topbar's icon-only nav button
  and its profile-pill dropdown trigger, shared between the signed-in header (`UserHeader.tsx`) and
  the landing page's own header (`AppBar.tsx`). Header-chrome specific; don't reach for these
  outside a page header. (The package used to also ship a wider `IconButton` for this same job —
  deleted, zero call sites anywhere in webapp, admin or slides once `NavIconButton` took over; if
  another app ever needs an icon-only ghost button outside a page header, build it fresh from a
  real call site rather than reviving the old one.)
- **`DisclosureChevronButton`** (`apps/webapp/app/components/ui/buttons/`, app-local) — a row or
  group's own expand/collapse toggle (not a `Dropdown` trigger that opens a menu — a different
  control; `GradesReleasedControl`'s own chevron stays separate). `expanded`, `onClick`, `label`.
  Collapsed points right, expanded points down — the one direction convention, app-wide.
- **`IconMore`** (same folder) — a "more actions" kebab meant to sit inside an antd `Dropdown` as
  its trigger child: forwards both `ref` and `onClick` (antd clones its trigger child to wire
  these in; a bare component that drops them never opens the menu) and stops its own click
  propagation, so it works inside an otherwise-clickable row. `label`.
- **`IconButtonSquare`** (same folder) — a small, bordered, icon-only square: the "panel chrome"
  look (e.g. a preview panel's open-in-new-tab and close controls), not a row action or a topbar
  control. Polymorphic like `TextLink`: a real `<a>` given `href`, a real `<button>` otherwise.
  `label`, `icon`. Wrap in antd `Tooltip` at the call site for hover text beyond `label` itself.
- **`ModalCloseButton`** (same folder) — a custom (non-antd) modal's own header "X", for a modal
  that isn't a real antd `Modal` (which has its own built-in close icon already). `onClick`,
  `label?` (default `"Close"`), `disabled?`.
- **`BackButton`** (same folder) — a breadcrumb's "back to X" chevron, preceding a `Link` that
  names the destination — just the icon, so it needs its own `label` as its accessible name.
  `onClick`, `label`, `size?`, `className?` (override the default ink-token hover color only when
  the breadcrumb's sibling `Link`/text hasn't itself migrated to that convention yet, so the
  chevron doesn't visually split from a label it sits beside).
- **`BackNavLink`** (`apps/webapp/app/components/ui/links/BackNavLink.tsx`, app-local,
  barrel-exported) — a standalone "← Back to X" link or button, chevron and label as one clickable
  unit. Not `BackButton` above (that's icon-only, paired with a separate sibling `Link` naming the
  destination) — this is for when nothing else names the destination. Same dual-mode shape as
  `TextLink`, but ink-token color + a Tabler `IconChevronLeft`, since "go back" reads as page chrome
  rather than inline prose. `important` for the same antd-anchor-reset reason as `TextLink`'s own
  prop.
- **`BannerDismissButton`** (same folder) — a banner or toast's dismiss "X": same box size and
  icon everywhere (see `.cm-banner` below), color left to the caller via `className` since it has
  to match that banner's own background tint (neutral, error, accent, …) rather than one forced
  color across all of them. `onClick`, `className?`.
- **`Avatar`** (`packages/ui-components/src/Avatar`) — user avatars, initials or image. Props:
  `login?`, `image?`, `name?`, `seed?` (overrides the color-hash seed — e.g. so a TA shown beside
  their own student record doesn't collide-color with themselves), `size?` (default 32),
  `className?`, `ringClassName?` (ring shown only on an image avatar; default `ring-1 ring-gray-200
  dark:ring-gray-700`). This is the former `UserAvatar.tsx`'s real look (a hash of login/name/seed
  into one of 8 named Tailwind fill colors — `pink-500`, `orange-500`, `teal-500`, `indigo-500`,
  `fuchsia-500`, `green-500`, `blue-500`, `rose-500` — not `oklch`; up to 2 initials, word-boundary
  filtered so `"Avery (TA)"` reads `"A"` not `"A("`; a broken-image fallback back to initials),
  ported into the shared component wholesale: `UserAvatar.tsx` had 9 real call sites and the shared
  `Avatar` had zero, so `UserAvatar`'s behavior won, its file is deleted, and `Avatar`'s API changed
  to match it — the `initials`/`src`/`hue`(default 285)/`size`(default 24) shape this package
  shipped before is gone. Left alone on purpose: `QuizChat.tsx`'s own inline avatar helper (wraps
  antd's `Avatar` with one fixed accent color for a one-person chat bubble, a different job) and
  `apps/admin`'s own local `Avatar` in `ui.tsx` (consistent with admin's established pattern of
  re-skinning tokens rather than sharing React components with webapp).
- **`AvatarStack`** (`apps/webapp/app/components/ui/display/AvatarStack.tsx`, app-local) — a row of
  overlapping avatars with a trailing "+N" overflow circle. Props: `users` (`{id, login?, name?,
  avatarUrl?, tooltip?}[]`), `overflow?`, `size?` (default 28); wraps each user's `Avatar` in an
  antd `Tooltip`, overlapping via negative margins with a hover-to-front z-index trick. Extracted
  because `AvatarGroup.tsx` (`apps/webapp/app/components/features/teams/`, team member lists) and
  `RecentViewers.tsx` (`apps/webapp/app/components/features/presence/`, the Notion-style live
  presence indicator) each built this exact shell independently before — both are now thin wrappers
  delegating to it (`AvatarGroup` at size 40; its own overlap/stacking look came from matching
  `RecentViewers`' pre-existing one, not the other way round).
- **`BreadcrumbTrail`** (`apps/webapp/app/components/ui/links/BreadcrumbTrail.tsx`, app-local,
  default export) — a page header's "← Back to X" plus a `/`-separated crumb trail, for a list or
  detail page's own header — not topbar nav. Props: `backLabel`, `onBack`, `items`
  (`{key, label, to?, className?}[]` — omit `to` for a non-interactive crumb), `action?` (rendered
  after the trail, e.g. a Published/Draft `Pill`), `className?`. Renders a leading `BackButton` +
  the crumb chain on ink tokens. Converged 5 of 6 hand-rolled instances across
  `student.$class.pages_.$pageId`, `student.$class.assignments_.$id`, `admin.$class.pages_.$pageId`,
  `admin.$class.students_.$login`, `admin.$class.assignments_.$id` onto admin's already-consistent
  look (two of the six — student pages/assignments — used literal gray plus a chevron icon or a
  literal `›`, real drift now gone). `PageViewPanel.tsx`'s own 2-level "Home › Current" breadcrumb
  is deliberately left alone — a different widget, not a 6th duplicate. This package's own, older
  `Breadcrumb` component (a topbar-style trail with a classroom dot, slug and trailing action slot)
  is deleted: it had zero real call sites ever, under any implementation — not replaced by
  `BreadcrumbTrail`, which is an unrelated component built for a different job.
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
  sibling doesn't); don't invent a fourth tone without a token to back it. A dismissible instance
  uses `BannerDismissButton` (above) for the "X", colored to the banner's own tone via its own
  `className`. Distinct from `InlineNotice` above: this is the bigger, page-level standing banner
  (3 tones, no React wrapper); `InlineNotice` is a smaller, warning/error-only, form- or page-local
  text box — their real call sites don't overlap.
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
