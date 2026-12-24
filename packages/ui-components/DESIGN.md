# Classmoji Design Language

Reference, not enforcement — nothing checks it against the code. When a change touches a token,
component or variant, ask whether this file should be updated too; don't update it without asking.
It is a snapshot of the current design system, not a revision history — describe only what exists
today, never what changed, replaced, or used to be. The goal is the minimum an agent or person with
fresh eyes needs to work correctly and consistently within the current system, nothing about how it
got here.

An illustrated, human-readable twin of this content (screenshots, Do/Don't pairs) lives in a
separate artifact and is not kept in sync word-for-word with this file — this file is the terse
agent-facing reference; that one is the human-facing docs page. Don't assume the two say the same
thing; trust this file for exact tokens/classes/props when writing code.

**The one rule:** if a token already names a color, radius, shadow or type size, use it — never a
new hex value or Tailwind's default palette (`gray-300`, `indigo-500`, etc.).

## Decision order

1. Does `@classmoji/ui-components`, or an app-local component the Components section below lists
   (each tagged `app-local` with its own path — `apps/webapp/app/components/ui/`,
   `components/features/`, and similar), cover this? Use it.
2. Does a CSS class in `components.css` cover it with no React wrapper yet (`.sep`,
   `.row-hover`, `.dot`, `.cm-banner`)? Apply the class directly.
3. Is it a modal, drawer, dropdown, tooltip, form control, table, or anything else in antd's
   wheelhouse? Use antd — themed from the same brand values (`apps/webapp/app/config/antd.ts` /
   `antdDark.ts`), with antd-version-diff patches in `styles/antd.css`.
4. None of the above, styling with Tailwind: use token-backed utilities (`bg-panel`, `text-ink-0`,
   `border-line-cool`, `bg-mint-bg text-mint-ink border-mint-bord`, …), never the default palette
   (`gray-*`, `indigo-*`, raw hex).
5. A semantic color is needed for a *kind of thing* with no token yet (a new coursework type, a
   new status): pick the nearest existing semantic family (Colors below) before inventing one. A
   new token is a bigger, deliberate change — propose it, don't improvise a hex value.

This order applies to moved code too, not only new code: when porting, extracting or refactoring
existing code into a new file or component, run it through this order rather than carrying its
look forward unexamined. Code written before a shared component existed, or that simply missed it,
does not become correct by being moved.

The reverse direction matters too: if writing or touching a third (or second, for something
costly to get wrong — a hover/focus/dark-mode treatment, say) near-identical hand-rolled instance
of the same visual pattern across files, stop and extract a real shared component instead of
adding a fourth copy. Don't wait to be asked, and don't rely on being caught — duplicated styling
drifts silently (one copy gets fixed, the others don't) until someone happens to compare them side
by side.

Everything **not** covered below (modals, drawers, dropdowns, selects, tables) is antd, themed from
the same brand values — intentional, not a gap. AGENTS.md's **Standard Page Layout** recipe (list
page header + floating-card) is the other written UI convention in this codebase, built on
`PageTitle` and `Panel` directly (Components below).

Pick a component by what it's documented to be *for*, never by what it merely looks like. Two
components can render near-identically (a pill-shaped link vs. a pill-shaped button) while being
scoped to unrelated uses — read the Components entry's stated scope before reusing it somewhere
that only matches its appearance.

## Colors

Every family has a light and dark value (`tokens.css` `:root` vs `html.dark`); use the
token/class/utility, never the literal hex, so dark mode comes free.

- **`--accent`** (and `-hover`) — the brand green, user-configurable per classroom (Tweaks panel).
  Solid accent is for primary actions, active/positive states, and plain text links (`TextLink`,
  Components below); it's never reused as decoration. A row's own name/title (`RowTitleLink`) and
  nav chrome (`BackButton`, `BackNavLink`) stay on ink tokens instead — only a genuine stand-alone
  link uses accent. `BreadcrumbTrail`'s own crumbs are the one nav-chrome exception: they render via
  `TextLink` (accent, underline on hover), the same look as any other in-prose link; its `BackButton`
  chevron still defaults to ink, overridden to `hover:text-accent` so it matches the crumb beside it.
  **Soft variant** (`--accent-soft`/`-soft-2`/`-ink`) has its own
  real usage beyond buttons/callouts: `.cm-banner-accent` — it doesn't belong to a content-type
  family below.
- **Neutral surfaces & text**: `--paper`/`-panel`/`-sidebar`, `--line`/`-2`/`-strong`/`-cool`,
  `--ink-0`…`-4` (strongest, body text, to dimmest, still required to meet contrast). Tailwind:
  `bg-panel`, `text-ink-2`, `border-line`, `bg-bg-0`…`bg-bg-2`. **`--paper` is not the page
  background** despite the name — it's a lighter content-area tint (`bg-bg-0`; tables, dashboard
  panels, `SurveyPrompt`). The real `<body>` background is `--bg-page` (flat, no gradient).
  `apps/admin`'s own `tailwind.css` deliberately re-overrides `--bg-page`/`--paper`/`--nav-hover`/
  `--line`/`--line-cool`/`--line-strong` to read neutral gray instead of the shared palette's blue
  tint — same tokens, intentionally different values there, not drift.
- No more untokenized literal colors remain in `theme.css`'s `@theme` block — the three
  standalone auth-adjacent page backgrounds (`join.$code`, `oauth.consent`, `site-return`) use
  `bg-[var(--bg-page)]` directly, and `UserThumbnailView.tsx`'s one muted caption uses `text-ink-3`.
- **Progress bars**: no shared class — `OperationPanel.tsx` and admin's `Chart.tsx` each hand-roll
  their own fill with `bg-accent`/`var(--bar-track)` directly. `--bar-track` is still a real token
  (the track color); nothing else is. Same look inside a callout: `.cm-callout-track`/
  `.cm-callout-fill`.
- **Shadows & radius**: `--shadow-card` (resting surfaces), `--shadow-float` (popovers/floating
  callouts, aliased `--shadow-lg`); `--r-sm`(4)/`-md`(8)/`-lg`(12)/`-xl`(14)/`-2xl`(16).

### The pill color system

Every status, role and content-type badge reads one of an 8-hue token set (Neutral, Honey, Mint,
Amber, Rose, Indigo, Orchid, Teal), each a light/dark `bg`/`ink` pair in `tokens.css` as a literal
`oklch()`. Reference the named variable (`var(--mint-bg)`) or its Tailwind utility
(`bg-mint-bg`/`text-mint-ink`) — never copy the raw `oklch()` value into component code. Teal is
scoped to Lab/Section wherever that kind is badged (`EventChip`'s month view, the dashboard
daybook's meeting cards) and never offered for anything else. A hue says **what kind of thing or
state** something is, never how urgent it is; a new status or kind with no fit here is a real
gap — extend the token file, don't borrow an unrelated hue or a raw hex.

Every badge is `Pill` (Components below) — one shape: borderless, fully rounded, content's own
case, never forced lowercase, never ALL CAPS. A filter or suggestion a person clicks (not just
reads) adds `.pill-button` to a hue class: neutral at rest,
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
| Teal | `--teal-bg/-bord/-ink` | Lab, Section wherever that kind is badged (`EventChip`'s month view, the daybook's meeting cards). Never offered elsewhere. |

Content-type coursework tags (`CourseworkTypeTag`/`CourseworkStatusPill`, Components below) read
only three of these hues — `REPO`/`QUIZ`/`FORM` are the only real assignment types. The EventChip
column is a separate
taxonomy (calendar event kinds, not coursework); its "Lecture" and coursework's own
"scheduled/in-progress" meaning both happen to live on Indigo without naming the same category.

Light mode: every hue's bg is a flat opaque color, not an alpha tint — the alpha value blended once
over `--panel` (white) — so a pill reads pixel-identical on the plain app background but doesn't go
translucent over a tinted card. Dark mode is genuinely alpha-blended, with each hue's own exception:
standard 13%, Amber 15% (its ink needs more contrast), Mint 18%, Honey 23% (highest — yellow's
native lightness is nearly invisible at the standard recipe otherwise). `.pill-mint`'s own light
fill is `oklch(96.5% 0.035 128.7)`, a touch darker than `--mint-bg` itself — the shared token
(matched to antd's real "Published" green) reads almost white at Pill's small borderless size.

Role badges (Owner=Rose, Teacher=Orchid, Assistant=Indigo, Student=Mint, Pending=Honey) share one
mapping through `RolePill` (Components below).

## Type

One font stack, Mona Sans, for everything — headings, body, code. The app's own type scale is not
Tailwind's stock sizes (the root font is larger, and `theme.css` remaps `text-*`); check
`theme.css`/`tokens.css` rather than assuming a default Tailwind size applies.

**Headers & labels** — each role below is either a shared component or a repeated pattern; find the
real file for exact classes rather than copying one from here.

- **Page title (list)** — `PageTitle`. The one shared heading, for every list-page route's `<h1>`.
- **Page title (detail/record)** — a larger, bolder title for a single record's own page (a
  student report, an assignment page). No shared component.
- **Sub-entity title** — same weight as a list title but truncates, for a secondary entity's own
  name (a quiz, a team).
- **Modal title** — sentence case, for a custom modal header that doesn't use antd `Modal`'s own
  `title` prop.
- **Section header** — same look as a modal title, for a labeled section inside a panel.
- **Table column header** — antd's own default styling; we don't restyle it.
- **Form label** — a small sentence-case label, from a global reset plus antd's own `Form.Item`
  label styling.
- **Eyebrow / category label** — `Eyebrow`. Small, ALL CAPS, structural/categorical only — never
  for a title, name, or sentence.

Title Case for titles and names, sentence case for labels and headers, ALL CAPS only for a small
structural eyebrow — never on anything a person reads as a title or sentence. `Pill` forces no
case of its own.

## Components

Each entry names what it's for and where to find it: one or two sentences, purpose and scope
only. Never a prop list, a literal class name or utility string, or any other styling detail, not
even as an illustrative example — that belongs only in the component's own code, which is where an
entry should send a reader who needs it. An entry this long, or that quotes a class name, is wrong
regardless of how accurate its content is; shorten it instead of fixing it in place.

- **`Panel`** (`packages/ui-components/src/Panel`) — the base resting content surface; reach for it
  for any new panel/card-like area, including in `apps/slides`. A cluster of dashboard/analytics
  widgets still renders via antd `Card` instead — don't copy that for new work.
- **`Pill`** (`packages/ui-components/src/Pill`) — the one badge shape, for every status, role,
  type and count label. See the hue table above for what each hue means;
  `CourseworkTypeTag`/`CourseworkStatusPill` (`apps/webapp/app/components/features/assignments/
  CourseworkTags.tsx`) are its content-type and status wrappers for student coursework rows.
  `apps/pages` keeps its own CSS-mirroring copy since it can't load `components.css`.
- **`RolePill`** (`packages/ui-components/src/RolePill`) — a membership role as a `Pill`, with the
  role→hue mapping built in. A handful of admin screens use a generic categorical pill instead,
  with their own per-screen hue lookup.
- **`LetterGradePill`** (`packages/ui-components/src/LetterGradePill`) — a letter grade as a
  `Pill`, with the letter→hue mapping built in (by base letter, so a plus or minus keeps its
  letter's hue). Use it wherever a letter grade is shown, so the gradebook and the letter grade
  mapping settings agree; `letterGradeHue` gives the hue alone.
- **`Button`** — any button outside a genuine antd surface (a Modal, Form, Drawer, Popconfirm,
  Popover, Table, or Select). Variants: default, primary, ghost, danger — danger only for a
  standalone destructive action with no antd surface to carry it.
- **`ButtonNew`** (`apps/webapp/app/components/ui/buttons/ButtonNew.tsx`) — the "create a new X"
  primary action, sentence case ("New module", never "Create New Module").
- **`PageTitle`** / **`Eyebrow`** (`apps/webapp/app/components/ui/display/`) — see Headers & labels
  above.
- **`SectionRule`** (`apps/webapp/app/components/ui/display/SectionRule.tsx`) — a labeled divider
  inside a form or modal, optionally with a leading numbered step.
- **`SeeAllLink`** (`apps/webapp/app/components/ui/links/SeeAllLink.tsx`) — a card or section's
  trailing "See all" link.
- **`InlineNotice`** (`apps/webapp/app/components/ui/feedback/InlineNotice.tsx`) — a small inline
  warning/error text box, form- or page-local — smaller in scope than `.cm-banner` below.
- **Popconfirm** (antd) — every real confirm dialog wraps its description and uses `.btn`/`.btn-sm`
  for its own buttons rather than antd's small-button look.
- **Clickable rows and custom controls** — use a real `<button>`/`<a>` unless the control must wrap
  its own nested interactive child.
- **Delete vs. Remove** — "Remove" detaches something without destroying it; "Delete" destroys it.
  Pick based on what actually happens to the target.
- **`TextLink`** (`apps/webapp/app/components/ui/links/TextLink.tsx`) — a stand-alone inline link,
  not a row's own name (see `RowTitleLink`).
- **`RowTitleLink`** (same folder) — a row's own name, standing in for a View action; a row's name
  is the View action wherever nothing else already claims a click there.
- **`RowActionAnchor`** (`apps/webapp/app/components/ui/buttons/RowActionAnchor.tsx`) — a row
  action that must be a real `<a>` (a download, or another app's own origin).
- **`ListRow`** (`apps/webapp/app/components/ui/lists/ListRow.tsx`) — a compact list row (leading
  icon/avatar, title/caption, one trailing action) for a plain list, not a data table row; `ItemRow`
  (modules editor) and `StudentModuleCard`'s own row are their own, more specialized versions for
  what this doesn't cover (drag handles, a status pill, table-like columns).
- **Toggle switch** — always antd's own `Switch`, themed to the app accent. Never hand-roll one.
- **`SearchInput`** (`apps/webapp/app/components/ui/inputs/SearchInput.tsx`) — the one search box,
  wrapping antd `Input`.
- **`ImportedBadge`** (`apps/webapp/app/components/features/repositories/ImportedBadge.tsx`) — a
  read-only badge for coursework imported from GitHub Classroom, never a live Classmoji grade.
- **Grading status** (`EmojisDisplay`/`GradeBadges`,
  `apps/webapp/app/components/features/grading/`) — a graded submission's grade(s) as plain emoji,
  growing slightly on hover; staff additionally see a small numbered corner badge. No pill, no
  percentage.
- **Emoji grading picker** (`EmojiGradeOptions`/`EmojiGrader`, same folder) — the classroom's
  emoji scale as a row of clickable options, shared by the hover-triggered popover (`EmojiGrader`)
  and the gradebook's own inline picker.
- **`PageFramePlaceholder`** (`apps/webapp/app/components/features/pages/PageFramePlaceholder.tsx`)
  — a loading skeleton drawn over an embedded page iframe before it reports loaded.
- **`Spinner`** (`apps/slides/app/components/Spinner.tsx`, not in the shared package) — a small
  spinning-icon loading indicator; the webapp has no shared equivalent.
- **`TableActionButtons`** (`apps/webapp/app/components/ui/buttons/TableActionButtons.tsx`) — a
  table row's trailing action column (View/Edit/Delete/Autograde); Delete alone is red and goes
  through a real confirm.
- **`RowActionButton`** (same folder) — a custom row action passed as `TableActionButtons`'
  children.
- **`FolderTabBar`** / **`FolderTabs`** (`apps/webapp/app/components/ui/FolderTabs.tsx`) —
  page-section navigation that owns its own connected content panel below it.
- **`SegmentedControl`** (`apps/webapp/app/components/ui/SegmentedControl.tsx`) — a compact
  filter/toggle row sitting inline over content that's already there, not page-section navigation
  (see `FolderTabBar`).
- **`NavIconButton`** / **`ProfilePillTrigger`** (`apps/webapp/app/components/layout/navigation/`)
  — the topbar's icon-only nav button and its profile-pill trigger; header-chrome specific.
- **`DisclosureChevronButton`** (`apps/webapp/app/components/ui/buttons/`) — a row or group's own
  expand/collapse toggle.
- **`IconMore`** (same folder) — a "more actions" kebab meant to sit inside an antd `Dropdown`
  trigger.
- **`IconButtonSquare`** (same folder) — a small, bordered, icon-only square ("panel chrome"), not
  a row action or topbar control.
- **`ModalCloseButton`** (same folder) — a custom (non-antd) modal's own header "X".
- **`BackButton`** (same folder) — a breadcrumb's "back to X" chevron, paired with a sibling `Link`
  naming the destination.
- **`BackNavLink`** (`apps/webapp/app/components/ui/links/BackNavLink.tsx`) — a standalone "← Back
  to X" link, chevron and label together, for when nothing else names the destination.
- **`BannerDismissButton`** (`apps/webapp/app/components/ui/buttons/BannerDismissButton.tsx`) — a banner
  or toast's dismiss "X".
- **`Avatar`** (`packages/ui-components/src/Avatar`) — user avatars, initials or image,
  color-hashed from login/name. Admin and the quiz chat each keep their own separate avatar
  component.
- **`AvatarStack`** (`apps/webapp/app/components/ui/display/AvatarStack.tsx`) — a row of
  overlapping avatars with a trailing "+N" overflow.
- **`BreadcrumbTrail`** (`apps/webapp/app/components/ui/links/BreadcrumbTrail.tsx`) — a list or
  detail page's own header back-link + crumb trail, not topbar nav.
- **`Callout`** (`CalloutProvider`/`CalloutSlot`/`useCallout`) — the app's one transient
  notification surface (toasts, save confirmations, background-job progress). Never build a second
  one.
- **Icon library** (`IconHome`, `IconCalendar`, …) — use for new UI. `@tabler/icons-react` is still
  used directly across most of the existing app — don't mix the two within one view.
- **`Logo`** — brand mark only, deliberately off the app's font stack. Don't "fix"
  it to match body type.
- **antd `Tooltip`** — a short, one-line hover hint. Use `Popover` instead if the content needs
  more than one line or its own controls.
- **antd `Popover`** — a titled card with real content (text, inputs, a button), anchored to a
  trigger.
- **`clickBurst`** (`@classmoji/ui-components/click-burst`) — infrastructure, installed once per
  app root; not normally called directly.
- **`Sandpack*`, `upload` (`uploadMultipart`), `mediaOptions`** — functional subsystems (code
  sandboxes, media upload, video options) that happen to live in this package; not part of the
  visual language.

## Plain CSS classes with no React wrapper

- `.sep` / `.sep-dashed` — horizontal rules between list rows/sections.
- `.row-hover` — hover background for a clickable table/list row.
- `.dot` — a small status dot.
- `.cm-banner` / `.cm-banner-{amber,accent,rose}` — a standing, page-level condition, not a
  transient one. Distinct from `InlineNotice` above, which is smaller and form/page-local.

## Theme readiness: token inventory and open decisions

Reference for whoever designs a swappable colour-theme system. Today the whole customization
surface is the webapp's Tweaks panel (`apps/webapp/app/components/features/tweaks/
TweaksSection.tsx`): light, dark or system appearance, and one accent colour. Nothing else is
swappable, and no theme mechanism exists.

### Token inventory

Counted against `styles/tokens.css`, the one source of values (`theme.css` only maps tokens onto
Tailwind utility names). A light and dark value of one token is one colour. A **base** colour is
one a theme would have to supply; a **derived** one is an alias or a step of a base.

| Category | Base tokens | Count |
| --- | --- | --- |
| Brand and status | `--accent`, `--danger` | 2 |
| Logo | `--cm-logo-ink` (deliberately off-system) | 1 |
| Neutral surfaces | `--paper`, `--paper-2`, `--panel`, `--panel-tint`, `--panel-hover`, `--sidebar` | 6 |
| Page surfaces | `--bg-page`, `--bg-page-over` | 2 |
| Lines | `--line`, `--line-2`, `--line-strong`, `--line-cool` | 4 |
| Ink | `--ink-0` … `--ink-4`, `--ink-ghost`, `--ink-ghost-hover` | 7 |
| Button chrome | `--btn-bg`, `--btn-border`, `--btn-text`, `--btn-primary-text` | 4 |
| Misc surfaces | `--nav-hover`, `--bar-track` | 2 |
| Neutral chip | `--chip-neutral-bg`, `--chip-neutral-border`, `--chip-neutral-ink` | 3 |
| Quoted code and question text | `--code-quote-bg`, `--code-quote-border`, `--code-quote-inline-bg`, `--code-quote-inline-ink`, `--question-body-ink` | 5 |
| Seven hues | `--{mint,honey,amber,rose,indigo,orchid,teal}-{bg,bord,ink}` | 21 |
| Amber's emphasized fill | `--amber-bg-strong` | 1 |
| Categorical (identity) palette | `--cat-{mint,honey,amber,rose,indigo,orchid}` | 6 |

Derived, so not something a theme supplies separately:

- `--accent-hover`, `--accent-soft`, `--accent-soft-2`, `--accent-ink`, `--danger-hover`: steps of
  their base.
- `--burst-color` (aliases `--accent`; `.btn-primary` and `.btn-danger` override it with literals
  tuned to read against the button's own fill, one pair per mode).
- `--btn-hover-bg`, `--btn-hover-border`, `--mint`, `--rose`, `--amber`, `--bg-0`…`--bg-2`,
  `--shadow-sm`/`-md`/`-lg`: plain aliases.
- `--sidebar-hover`: an alpha wash of `--ink-0`'s own RGB.
- Aliases in one mode only, on purpose: `--line-cool` (aliases `--line` here; `apps/admin`
  overrides it), `--chip-neutral-bg-strong` (aliases `--chip-neutral-bg` in light,
  `--chip-neutral-border` in dark), `--amber-bg-strong` (a literal in light, `--amber-bord` in
  dark), `--code-quote-ink` (`inherit` in light).

### Colour sources outside `tokens.css`

A theme swap that only replaces `tokens.css` values does not reach these.

- **antd seed colours.** `apps/webapp/app/config/antd.ts` and `antdDark.ts` hold literal hex for
  antd's seed colours (primary, success, link, warning, error, info) and for the neutrals antd
  needs, because antd derives ramps from a seed and breaks on a CSS variable.
  `apps/webapp/app/config/__tests__/antdSeedColors.test.ts` guards the seeds against `tokens.css`.
  antd's dark neutral scale (`--cm-antd-neutral-*` in the webapp's `global.css`) is close to, but
  not equal to, the `--panel`/`--ink-*` scale; reconciling them is undecided.
- **`apps/admin`'s neutral override.** `apps/admin/app/styles/tailwind.css` overrides `--bg-page`,
  `--paper`, `--nav-hover`, `--line`, `--line-cool` and `--line-strong` (and `--panel` in dark)
  for a gray look. It adds no tokens. It is a working example of "a block that overrides a named token
  subset", the shape a theme file would likely take.
- **`apps/pages` and `apps/slides`.** Neither loads `theme.css`. Slides is built on stock Tailwind
  colours; pages has its own neutral palette and a hand copy of some shared tokens, guarded by
  `apps/pages/tests/unit/shared-token-copy.spec.ts`. Slides' presenter surfaces are fixed dark by
  design.
- **Identity colours.** Avatars, cursor colours and contributor bars pick a hue by hashing a seed
  (`categoricalHue`, `CATEGORICAL_HEX` in `@classmoji/utils`; `CATEGORICAL_FILL_BG` here;
  `packages/collab/src/color.ts`). Cursor colours are one hex per hue in both modes on purpose.
  `apps/slides`' `PLACEHOLDER_ACCENTS` is a separate palette on purpose.

### Decisions needed before a theme system is built

1. **What a theme swaps.** Accent and neutrals only (today's Tweaks panel, widened), or the 21-value
   hue system too. This decides what a theme file must contain and how much of pages and slides
   comes into scope.
2. **Whether `apps/admin`'s override block is the mechanism.** Build on "a `:root` / `html.dark`
   block overriding a named token subset", or design something else.
3. **antd's dark neutrals.** Keep the separate `--cm-antd-neutral-*` scale or move antd onto
   `--panel`/`--ink-*` (a visible change across every antd surface in dark mode).

Already decided: antd's seed values stay hand-synced literals under the test above, not generated
from `tokens.css`.
