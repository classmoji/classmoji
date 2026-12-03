# Classmoji Design Language

Snapshot as of 2026-12-03. This is a reference, not enforcement — nothing checks it against the
code. A token, component or variant change should update the matching entry here in the same PR;
otherwise the next person (human or AI) trusts a stale answer.

## Summary

`@classmoji/ui-components` is where classmoji's visual language is actually defined — design
tokens, their Tailwind mapping, and the component classes/React components built on them. Skim
the table below to see what each piece is for and what it looks like; the Reference section after
it goes deeper — every color family, every component and variant, each with its own swatch — plus
exact props, file references, and where existing app code has drifted from this.

**The one rule:** if a token already names a color, radius, shadow or type size, use it — never a
new hex value or Tailwind's default palette (`gray-300`, `indigo-500`, etc.).

| What it's for | What it looks like |
|---|---|
| **Brand accent** — the one color for primary actions and active/positive states. Links stay neutral ink; don't reuse it as decoration. | <img alt="A green primary-action button next to a soft accent background" src="./design-assets/accent.png" width="304"> |
| **Typeface** — one sans stack (Mona Sans) for everything: headings, body, code. No separate mono font. | <img alt="The word Classmoji set in the app's one sans typeface" src="./design-assets/type.png" width="417"> |
| **Neutral surfaces & text** — page background, panel/card background, and a text hierarchy (ink-0…ink-4) for ranking emphasis. | <img alt="A page background containing a panel, with five text weights from strong to faint" src="./design-assets/surfaces-text.png" width="392"> |
| **Buttons** — Default for secondary actions, Primary for the one main action in a view, Ghost for low-emphasis or icon-adjacent actions. | <img alt="Default, Primary and Ghost button styles" src="./design-assets/buttons.png" width="349"> |
| **Content-type chips** — a label naming *what kind of thing* something is. In practice only `quiz`/`asgn`/`lect` are ever applied (admin's classroom Coursework tab, the webapp's Regrade Requests table) — `lab`, `proj` and `mod` exist in CSS with no real call site. | <img alt="The three content-type chips actually used in the app: QUIZ, REPO and FORM, each in its own color" src="./design-assets/content-type-chips.png" width="219"> |
| **Status chips** — heavily used, but almost entirely in `apps/admin` as a generic 7-color tag convention, not literal submission status — e.g. `chip-submitted` labels "PENDING" roles and "Export"; `chip-late` labels "banned" and "classroom deleted". | <img alt="Seven status chips with real example labels from apps/admin: Pro, banned, PENDING, OWNER, locked, draft, archived" src="./design-assets/status-chips.png" width="558"> |
| **Cards & panels** — the one surface for any resting block of content. | <img alt="A card with a title and body text, floating above the page background" src="./design-assets/card.png" width="380"> |
| **Callouts (toasts)** — the app's one transient-notification surface: success, error, info, progress. Never build a second toast. | <img alt="Four toast notifications: success, error, info, and an upload in progress with a progress bar" src="./design-assets/callouts.png" width="332"> |
| **Banners** — a standing condition that belongs to the page itself, not a transient one: caution, positive note, or blocking. | <img alt="Three full-width banners: amber caution, green positive note, rose blocking" src="./design-assets/banners.png" width="332"> |
| **Avatars & icons** — user avatars (initials or photo, any hue) plus the app's shared line-icon set. | <img alt="An avatar circle with initials next to four simple line icons" src="./design-assets/avatar-icons.png" width="160"> |
| **Tooltips & popovers** — antd's `Tooltip` for a short one-line hint on hover; `Popover` for real content (and its own controls) on click. | <img alt="A dark tooltip bubble reading Students who already purchased or waived an extension, below an Extension hours label with an info icon" src="./design-assets/tooltip.png" width="352"><br><img alt="A white popover card titled Purchase extension hours with body text, an hour input, and a green Purchase button" src="./design-assets/popover.png" width="302"> |

Every swatch above is shown at its true screenshot size (no upscaling) so real font sizes read
consistently row to row — a swatch with more content is simply wider, not blown up to fill the
column.

A few things worth knowing that don't fit a swatch:

- Everything **not** pictured above — modals, drawers, dropdowns, selects, tables — is antd,
  themed from the same brand values (`apps/webapp/app/config/antd.ts`). That's intentional, not a
  gap. Tooltip and Popover are antd too, but common enough to get their own swatch — see the
  Components table below.
- AGENTS.md's **Standard Page Layout** (the list-page header + floating-card recipe) is the other
  written convention in this codebase — see the Card drift note below for how its recipe has
  diverged from what's pictured above.

---

## Reference

Every token, component and known variant, in detail: exact values, props, file references, and a
swatch for each one rather than one per family. This is what the summary above is a skim of.

### Decision order

1. Does `@classmoji/ui-components` export a component for this? Use it (table below).
2. Does a CSS class in `components.css` cover it with no React wrapper yet (`.panel`, `.bar`,
   `.sep`, `.row-hover`, `.dot`, `.evt`, `.cm-banner`)? Apply the class directly.
3. Is it a modal, drawer, dropdown, tooltip, form control, table, or anything else in antd's
   wheelhouse? Use antd — it's themed from the same brand values (`apps/webapp/app/config/antd.ts`
   / `antdDark.ts`), with antd-version-diff patches in `styles/antd.css`.
4. None of the above, styling with Tailwind: use the token-backed utilities (`bg-panel`,
   `text-ink-0`, `border-line-cool`, `bg-mint-bg text-mint-ink border-mint-bord`, …), never the
   default palette (`gray-*`, `indigo-*`, raw hex).
5. A semantic color is needed for a *kind of thing* with no token yet (a new coursework type, a
   new status): pick the nearest existing semantic family (table below) before inventing one. A
   new token is a bigger, deliberate change — propose it rather than improvising a hex value.

### Colors

Every color below has a light and dark value (`tokens.css` `:root` vs `html.dark`); use the
token/class/utility, never the literal hex, so dark mode comes free. Swatches show the light
value only.

| Family | Tokens | Swatch |
|---|---|---|
| **Accent** — The brand green, user-configurable per classroom via the Tweaks panel. Solid `--accent` for primary actions and active/positive states only — links stay neutral ink, and it's never reused as decoration. The **soft** variant (`--accent-soft`/`-soft-2`/`-ink`) is its own separate real usage: `chip-mod`, `chip-inprog`, the calendar's `.evt-{lect,quiz,asgn,proj,oh}` event chips, `.cm-banner-accent`, and `.cm-callout-tone-accent` all render in soft accent, not in any of the content-type families below. | `--accent`/`-hover`/`-soft`/`-soft-2`/`-ink` | <img alt="accent swatch" src="./design-assets/swatch-accent.png" width="110"> |
| **Neutral surfaces & text** — Panel/card background, borders, and the text hierarchy from strongest (`ink-0`, body text) to dimmest (`ink-3`/`-4`, still required to meet contrast). Tailwind: `bg-panel`, `text-ink-2`, `border-line`, `bg-bg-0`…`bg-bg-3`. **`--paper` is not the page background** despite the name — it's a lighter content-area tint (`bg-bg-0`, used in tables/dashboard panels/`SurveyPrompt`). The actual `<body>` background is the separate `--bg-page` token (flat, no gradient; also set directly by `apps/admin`'s own `tailwind.css`, which defines it slightly differently, `#fafafa` vs this package's `#fafaf9`). | `--paper`/`-panel`/`-sidebar`, `--line`/`-2`/`-strong`/`-cool`, `--ink-0`…`-4` | <img alt="panel swatch" src="./design-assets/swatch-neutral-surface.png" width="110"> |
| **mint** — Quiz content; also "done/graded" status | `--mint-bg/-bord/-ink` | <img alt="mint swatch" src="./design-assets/swatch-mint.png" width="110"> |
| **peach** — Assignment/repo content | `--peach-bg/-bord/-ink` | <img alt="peach swatch" src="./design-assets/swatch-peach.png" width="110"> |
| **sky** — Lecture content; also lab content (shares the family) | `--sky-bg/-bord/-ink` | <img alt="sky swatch" src="./design-assets/swatch-sky.png" width="110"> |
| **rose** — Project content; also "late" status | `--rose-bg/-bord/-ink` | <img alt="rose swatch" src="./design-assets/swatch-rose.png" width="110"> |
| **amber** — "Submitted" status | `--amber-bg/-bord/-ink` | <img alt="amber swatch" src="./design-assets/swatch-amber.png" width="110"> |
| **lilac** — Form content in `CourseworkTags.tsx` (via Tailwind utilities — see note below). **The one real Form-type chip, on admin's classroom Coursework tab, actually renders `chip-lect` (sky), not lilac** — the two haven't been reconciled. **Token and Tailwind utilities exist (`bg-lilac-bg` etc., see `theme.css`), but there is no `.chip-lilac`/`.chip-form` class in `components.css` yet and `ChipVariant` doesn't include it.** Follow `CourseworkTags.tsx`'s pattern (or add the missing chip variant) rather than picking a different color for a new Form-type chip. | `--lilac-bg/-bord/-ink` | <img alt="lilac swatch" src="./design-assets/swatch-lilac.png" width="110"> |
| **chip-neutral** — Deliberately colorless — states that don't carry a content-type color: locked, upcoming, ghost/generic | `--chip-neutral-bg/-border/-ink` | <img alt="neutral swatch" src="./design-assets/swatch-neutral.png" width="110"> |
| **Progress bars** — `.bar`/`.bar .fill`/`.fill.done` (progress bars), `.cm-callout-track`/`.cm-callout-fill` (the same look inside a callout) | `--bar-track`; `.fill` is `--accent`, `.fill.done` is a **literal, untokenized** `#2f9b55` (light) / `#4fd47d` (dark) | <img alt="Two progress bars: one partially filled in accent green on a light track, one fully filled in a different, hardcoded done-green" src="./design-assets/progress-bars.png" width="220"> |

The family says **what kind of thing** something is, not how urgent it is. A new coursework type
or status with no fit among the above is a genuine gap, not a signal to grab an unused hex like
`#D4A289` (see the `CourseworkTags.tsx` drift note below) — extend the token file instead.

**Other literal (non-token) colors still in real use**, exposed as Tailwind utilities in `theme.css`
but not derived from any token: `bg-lightGray`/`text-lightGray` (`#f9f9f9`) backs three standalone
auth-adjacent page backgrounds (`join.$code`, `oauth.consent`, `site-return`) — a flat gray outside
the `--paper`/`--bg-page` system entirely. `text-mist` (`#656d76`) has exactly one real call site
(`UserThumbnailView.tsx`). `border-iron` (`#d0d7de`) has **zero** real call sites — only a dead
dark-mode override rule in `global.css` for a class nothing applies.

**Shadows & radius** (no swatch of their own — visible on the Card and Callout swatches below) —
`--shadow-card` (resting surfaces), `--shadow-float` (popovers/floating callouts, aliased as
`--shadow-lg`), `--r-sm`(4)/`-md`(8)/`-lg`(12)/`-xl`(14)/`-2xl`(16).

### Type

| Typeface | Swatch |
|---|---|
| **Typeface** — One stack, `--font-sans` (Mona Sans Variable), for everything — headings, body, code, and `--font-mono` too (mono was dropped; the app is unified on one font). `--font-display` adds serif fallbacks for display-only use. | <img alt="The word Classmoji set in the app's one sans typeface" src="./design-assets/type.png" width="380"> |

`theme.css` trims Tailwind's default scale down roughly one step (`text-base` is 15px, not 16px)
to match the app's 17px root font size — don't assume Tailwind's stock `text-*` px values apply
here. The full scale (every step `theme.css` defines, not just a sample):

| Step | rem | px |
|---|---|---|
| `text-xs` | 0.6875rem | 11px |
| `text-sm` | 0.8125rem | 13px |
| `text-base` | 0.9375rem | 15px |
| `text-lg` | 1.0625rem | 17px |
| `text-xl` | 1.1875rem | 19px |
| `text-2xl` | 1.375rem | 22px |
| `text-3xl` | 1.625rem | 26px |
| `text-4xl` | 2rem | 32px |
| `text-5xl` | 2.5rem | 40px |
| `text-6xl` | 3.25rem | 52px |
| `text-7xl` | 4rem | 64px |
| `text-8xl` | 5rem | 80px |
| `text-9xl` | 6.5rem | 104px |

<img alt="The full type scale from xs/11px through 9xl/104px, each step shown as sample text" src="./design-assets/type-scale.png" width="260">

No letter-spacing/tracking token exists anywhere in `theme.css`/`tokens.css` — tracking is always
ad hoc per element (`tracking-wide`, `tracking-wider`, `tracking-tight`, `tracking-[0.06em]`), never
tokenized.

#### Headers & labels

There is no shared heading component (`PageHeader` was removed per AGENTS.md and must not be
reintroduced; no `SectionHeader` exists either) — every category below is a real, repeated styling
pattern found across the app, not a component to import.

<img alt="Seven real heading and label examples stacked: a page title, a detail-page title, a modal title, a section header, a table column header, a form label, and an uppercase eyebrow label" src="./design-assets/headings.png" width="380">

| Role | Styling | Case |
|---|---|---|
| **Page title (list)** — The current, token-based convention — e.g. `admin.$class.staff/route.tsx`, `admin.$class.forms/route.tsx`, `admin.$class.calendar/route.tsx`. See Known Drift below: about half the app's list pages still use the older literal-gray convention instead. | `text-lg font-semibold text-ink-1` (17px/600) | Title Case |
| **Page title (detail/record)** — A single record's own page — e.g. `admin.$class.students_.$login/route.tsx`, `admin.$class.assignments_.$id/route.tsx`. | `text-2xl font-bold text-ink-1 truncate` (22px/700) | Title Case or a literal value (e.g. a username) |
| **Sub-entity title** — Same weight/size as a list page title, but truncates — e.g. a quiz name (`admin.$class.quizzes_.$quizId.tsx`) or team name. | `text-lg font-semibold text-ink-1 truncate` (17px/600) | Title Case or a literal value |
| **Modal title** — antd `Modal`'s own `title` prop varies in practice (a plain string, or `title={null}` with a custom in-body header) — where a custom header is used, this is its look (`SupportModal.tsx`, `MediaUploadDialog.tsx`). | `text-lg font-semibold text-ink-0` (17px/600) | Sentence case |
| **Section header** (inside a panel/card) — Ad hoc per component, no shared element — e.g. `CalendarShell.tsx`, `SurveyPrompt.tsx`. `.panel-head` (`components.css`) defines a header/body split but has zero real call sites — dead CSS. | `text-lg font-semibold text-ink-0` (17px/600), same look as a modal title | Sentence case |
| **Table column header** — Plain strings passed to antd `Table`'s `columns[].title` (e.g. `'Assignment'`, `'Last push'`, `'Grade'`) — no custom CSS override exists for `.ant-table-thead`. | antd's own default styling — unstyled by this design system | Title Case |
| **Form label** — A global `label { font-size: 0.8125rem; }` reset (`apps/webapp/app/styles/global.css`) backs every plain `<label>` and antd `Form.Item label="..."` string. | `block text-sm font-medium text-ink-1 mb-1` (13px/500) | Sentence case |
| **Eyebrow / category label** — Nav section headers (`CommonLayout.tsx`), module-group dividers, stat/analytics labels (`GitHubStatsPanel.tsx`, `AssignmentHeatmap.tsx`), card eyebrows (`SupportModal.tsx`, `TweaksSection.tsx`) — always a small, structural/categorical label, never primary content. | `text-xs font-semibold uppercase tracking-wide text-ink-3` (11px/600, sometimes `text-ink-4`) | ALL CAPS |

**Title Case vs sentence case vs ALL CAPS — the rule that actually holds across the app:**
uppercase + letter-spacing is reserved for small (11–13px) structural or categorical labels that
name *a kind of thing* — nav groups, stat labels, content-type chips (`.chip`'s own
`text-transform: uppercase`) — never for anything a person reads as a title, name or sentence.
Status chips are the deliberate exception that proves it: `components.css` explicitly overrides
`.chip-locked`/`.chip-upcoming`/`.chip-inprog`/`.chip-submitted` back to
`text-transform: none; font-weight: 500` — a *status*, unlike a *content type*, stays sentence
case. Everything else — page titles, modal titles, table headers, form labels — stays Title Case
or sentence case; there is no other legitimate use of ALL CAPS in the app.

### Components

| Component | Variants / key props | Swatch |
|---|---|---|
| `Card` — any resting content surface, the base visual unit of the app | `padding?` | <img alt="A card with a title and body text, floating above the page background" src="./design-assets/card.png" width="180"> |
| `Chip` — small uppercase content-type/status label | `variant`: `quiz`\|`asgn`\|`mod`\|`lab`\|`late`\|`ghost` | <img alt="The three content-type chips actually used" src="./design-assets/content-type-chips.png" width="180"> (status chips: see Summary) |
| `Button` — any button that isn't inside antd's surface (modal footers, forms, etc. — use antd's own `Button` there, themed to match) | `variant`: `default`\|`primary`\|`ghost` | <img alt="Default, Primary and Ghost button styles" src="./design-assets/buttons.png" width="180"> |
| `IconButton` — icon-only utility buttons (topbar: GitHub, bell, settings) | `label` (required — used for both `title` and `aria-label`), `icon` | <img alt="A ghost icon-only button showing a bell glyph" src="./design-assets/icon-button.png" width="100"> |
| `Avatar` — user avatars with initials or an image | `initials`, `src`, `hue` (OKLCH hue, default 285), `size` (default 24) | <img alt="An avatar circle with initials" src="./design-assets/avatar-icons.png" width="160"> |
| `Breadcrumb` — topbar breadcrumb trail | `classroomSlug`, `classroomHue?`, `trail`, `action?` | <img alt="A breadcrumb trail: a colored dot, classroom slug, then a path of segments" src="./design-assets/breadcrumb.png" width="180"> |
| `StatusBadge` — assignment-status pill in grading/assignment UI specifically | `state`: `graded`\|`open`\|`upcoming`, `emoji?`, `pct?` | <img alt="Three status badges: a graded emoji pill, an open dot pill, and an upcoming chip" src="./design-assets/status-badges.png" width="180"> |
| `EmojiScale` — the emoji grading picker | `grades: {emoji,pct,label}[]`, `picked?`, `onPick` | <img alt="A row of emoji options with one lifted and highlighted as picked" src="./design-assets/emoji-scale.png" width="180"> |
| `Callout` (`CalloutProvider`/`CalloutSlot`/`useCallout`) — **the app's one transient notification surface** (its own doc comment's words): toasts, save confirmations, background-job progress | variant: `success`\|`error`\|`info`\|`progress` | <img alt="Four toast notifications: success, error, info, and an upload in progress with a progress bar" src="./design-assets/callouts.png" width="180"> |
| `.cm-banner` / `.cm-banner-{amber,accent,rose}` — a *standing* condition that belongs to the page, not a transient one (Callout's non-floating sibling, same type/spacing) | — (no React wrapper yet) | <img alt="Three full-width banners: amber caution, green positive note, rose blocking" src="./design-assets/banners.png" width="180"> |
| Icon library (`IconHome`, `IconCalendar`, …, or `Icon.home`) — new UI built as part of the redesign | `size?` (default 16), `strokeWidth?` (default 1.75) | <img alt="Four simple 16px line icons" src="./design-assets/avatar-icons.png" width="160"> |
| `Logo` / `LogoIcon` — brand mark only | `variant`: `full`\|`icon`\|`text`, `size`: `xs`\|`sm`\|`md`\|`lg`\|`xl`\|number | <img alt="The apple icon next to the lowercase classmoji wordmark" src="./design-assets/logo.png" width="180"> |
| antd `Tooltip` — a short, one-line hint on hover (e.g. explaining what a label or icon means; `InfoTooltip.tsx`: an info-circle icon wrapped in `Tooltip`) | `title`, `placement` | <img alt="A dark tooltip bubble below an Extension hours label with an info icon" src="./design-assets/tooltip.png" width="180"> |
| antd `Popover` — a titled card with real content: explanatory text, inputs, a button, anchored to a trigger (`TokenExtensionPopover.tsx`: `trigger="click"`, a titled card with a `Space.Compact` input and a primary `Button`) | `title`, `content`, `trigger`, `placement` | <img alt="A white popover card titled Purchase extension hours with body text, an hour input, and a green Purchase button" src="./design-assets/popover.png" width="180"> |
| `clickBurst` (`@classmoji/ui-components/click-burst`) — infrastructure, installed once per app root | — | — (an animation; no static swatch) |
| `Sandpack*`, `upload` (`uploadMultipart`), `mediaOptions` — functional subsystems (embedded code sandboxes, multipart media upload, video option UI) that happen to live in this package for reuse | — | — |

Notes, per component above:

- **Card** — see the Card drift note below; this is the *only* correct "card" look, and three other card-shaped things in the codebase don't match it.
- **Chip** — the `Chip` React component itself has no real call site anywhere in the app; every actual usage (listed under Known Drift below) applies the raw `chip chip-X` CSS classes directly, bypassing the component and its TS union entirely. The CSS (`components.css`) defines more variants than that union exposes — `lect`, `proj`, `locked`, `upcoming`, `inprog`, `submitted`, `done` all exist as `chip chip-X` classes usable directly (`<span className="chip chip-done">`) until someone extends `ChipVariant` — the next consumer should do that rather than leave it stale. `.chip-upcoming` (sentence case) and `StatusBadge`'s "Upcoming" (which literally renders `chip chip-ghost`, so it comes out upper-cased) are two different looks for the same word; worth reconciling.
- **Button** — no `size` prop; pass `className="btn-sm"` for the compact size. `.btn-primary` sets `--burst-color` to a dark ink so the click-burst animation stays visible on the filled green background.
- **IconButton** — always ghost-styled (`.btn .btn-ghost`); `label` is not optional, it's the accessible name.
- **Avatar** — the component always sets size via inline style, which overrides the bare `.avatar` CSS class's own 28px default; use the `size` prop, don't rely on the class alone.
- **Breadcrumb** — inline-styled, ported verbatim from the design source rather than Tailwind-ified yet; match its existing look if extending it, don't introduce a third breadcrumb style.
- **StatusBadge** — narrow, purpose-built component (ported from one screen), not a general status-pill primitive. Its "upcoming" state renders `chip chip-ghost` directly (see the Chip note above). For a new status pill elsewhere, prefer a `.chip` variant over inventing another one-off like this.
- **EmojiScale** — grading-feature-specific, not a general-purpose control.
- **Callout** — never build a second toast/snackbar; call `useCallout().show({...})`. `error` and `persistent` callouts don't auto-dismiss; others do (success: 4s). `CalloutSlot` takes `placement="top"` (default) or `"top-right"` (for stacking beside something else fixed at the top, via `--callout-stack-offset`).
- **`.cm-banner`** — amber = caution, accent = positive/informational, rose = blocking/error. No `sky`/info-toned banner exists yet; don't invent a fourth tone without a token to back it.
- **Icon library** — a second icon set, `@tabler/icons-react`, is used directly across most of the existing app (e.g. `CourseworkTags.tsx`, `ButtonNew.tsx`). Don't mix the two within one view; their stroke weights read differently side by side. Use this package's set only when building or matching redesigned UI; otherwise match whatever the surrounding screen already uses.
- **Logo** — deliberately off the app's font stack; the wordmark sets `fontFamily: 'Fredoka, sans-serif'` directly, not `--font-sans`. That's intentional brand identity, not drift; don't "fix" it to match body type.
- **antd `Tooltip`** — not a `@classmoji/ui-components` export; antd's own component, themed from `apps/webapp/app/config/antd.ts`. Dark spotlight bubble is antd's default look, left unthemed. If the content needs more than one line or its own controls, use `Popover` instead.
- **antd `Popover`** — also antd, not this package. The card picks up the shared `antd.css` shadow restoration (`.ant-popover-container`) and the theme's primary color on any `Button` inside it — including the known accent hex mismatch (the swatch's "Purchase" button is `#1f883d`, not `--accent`'s `#21883d` — see the tracker for the fix).
- **`clickBurst`** — auto-plays on every control click app-wide (colored via `--burst-color`); not normally called directly.
- **`Sandpack*` / upload / `mediaOptions`** — not part of the visual language; no design guidance needed here.

### Plain CSS classes with no React wrapper

- `.panel` / `.panel-body` — composable layout primitive; `.card` is a same-look alias kept for
  existing callers. Prefer the `Card` component for new code. `.panel-head` is also defined (a
  header/body split `Card` doesn't model) but has zero real call sites — dead CSS; a section header
  inside a panel today is just ad hoc text (see the Type section's Headers & labels table), not
  this class.
- `.evt` + `.evt-{lect,quiz,asgn,proj,oh}` — calendar/dashboard week-strip event chips. All five
  variants currently render identically (accent-soft fill) — the per-type classes exist for when
  that stops being true; don't assume they're visually distinct today.
- `.bar` / `.bar .fill` / `.bar.thin` — progress bars; add `.done` to `.fill` for the completed
  state (a different green, legible against the track).
- `.sep` / `.sep-dashed` — horizontal rules between list rows/sections.
- `.row-hover` — subtle hover background for clickable table/list rows.
- `.dot` — a 6px status dot, colored via inline `background`.

### Known drift (don't copy these — match the token/component instead)

- **Chips are an `apps/admin` convention wearing a cross-app name.** Content-type chips
  (`chip-quiz`/`chip-asgn`/`chip-lect`) have exactly two real call sites: admin's classroom
  Coursework tab (`_shell.classrooms_.$slug/route.tsx`'s `TYPE_CHIP` map) and the webapp's
  Regrade Requests table (`RegradeRequestsTable.tsx`); `chip-lab`/`chip-proj`/`chip-mod` have none.
  Status chips (`chip-done`/`-late`/`-submitted`/`-inprog`/`-locked`/`-upcoming`/`-ghost`) are
  heavily used, almost entirely inside `apps/admin` (`components/ui.tsx`'s role badges,
  `_shell.ops.activity`, `_shell.feedback`, `_shell.classrooms*`, `_shell.people_.$id`) — and there
  they've become a generic 7-color categorical tag, detached from any literal status meaning:
  `chip-submitted` labels the `PENDING` role and the `Export` action; `chip-late` labels a banned
  person and a deleted classroom; `chip-inprog` labels the `OWNER` role. Before adding a new chip
  usage, check whether "submission status" or just "one of 7 generic tag colors" is the actual
  intent — they're no longer the same thing in practice.
- <a id="card"></a>**Three other "card" looks compete with `Card`.** AGENTS.md's Standard Page
  Layout recipe wraps list pages in `rounded-2xl bg-white dark:bg-neutral-900 ring-1
  ring-stone-200 dark:ring-neutral-800` — literal Tailwind grays, not `var(--panel)`/
  `var(--line-cool)`/`var(--shadow-card)`. `apps/webapp/app/components/ui/cards/CardContainer.tsx`
  uses `border-gray-300 dark:border-neutral-700 bg-white dark:bg-neutral-800`.
  `apps/webapp/app/components/shared/stats/StatsCard.tsx` wraps antd's `<Card>` with
  `border-gray-100` mixed with `primary-50`/`primary-200`/`primary-900` utilities — only
  `primary-50` (and `-100`/`-500`/`-600`/`-700`) is actually accent-token-backed (`theme.css`);
  `primary-200` and `primary-900` aren't defined there, so they silently fall back to Tailwind's
  raw default indigo, not the accent token the rest of the component implies. None of the three
  card looks will re-theme correctly if `--panel` or `--line-cool` ever change. Use `Card` (or
  `.card`/`.panel`) for any new surface.
- **Two independent status-color systems bypass the chip tokens entirely.**
  `apps/webapp/app/components/features/assignments/CourseworkTags.tsx`'s `STATUS_PILL_STYLE` and
  `apps/webapp/app/components/ui/display/Label.tsx` each invent their own palette (`indigo-500`,
  `stone-500`, a raw `#D4A289`/`#619462`, `green-600`/`red-600`/`sky-600`) instead of reusing
  `chip-late`/`chip-done`/`chip-submitted`/`chip-locked`/etc. The same file's `TYPE_TAG_STYLE`,
  right next to it, *does* use the tokens correctly (`bg-peach-bg text-peach-ink`, …) — that's the
  pattern to copy, not the status pills beside it.
- **A third button family.** `ButtonNew.tsx` and other call sites use antd's `<Button>` directly
  where `.btn`/`Button` (this package) would do — not wrong (antd is themed on-brand), but pick
  one per screen rather than mixing antd buttons and `.btn` buttons in the same view.
- **A correct one-off, for contrast:** `apps/webapp/app/components/ui/buttons/ButtonIcon.tsx` is
  app-local (not in this package) but uses the tokens properly (`border-line`, `bg-panel`,
  `hover:bg-panel-hover`, `text-ink-2`) — this is what a local one-off should look like when no
  shared component covers the case yet.
- `apps/webapp/app/components/ui/display/StatCard.tsx` renders `.stat-card`/`.stat-card-value`/
  `.stat-card-label` — none of those classes are defined anywhere in the repo's CSS. It appears
  unstyled; confirm before reusing it.
- **List-page titles are mid-migration between two conventions.** AGENTS.md's Standard Page Layout
  spec says `text-base font-semibold text-gray-600 dark:text-gray-400` (15px, literal gray) — still
  true for roughly half the app's list routes (e.g. `admin.$class.modules`, `admin.$class.assignments`,
  `student.$class.repos`, `student.$class.pages`). The other half have moved to a newer,
  token-based look, `text-lg font-semibold text-ink-1` (17px, larger, uses `--ink-1` instead of a
  literal gray) — e.g. `admin.$class.staff`, `admin.$class.forms`, `admin.$class.calendar`,
  `admin.$class.tokens`, `admin.$class.teams`, `admin.$class.students`. New list pages should use
  the token-based convention (see the Type section's Headers & labels table); AGENTS.md's own spec
  is the one that's now behind.
