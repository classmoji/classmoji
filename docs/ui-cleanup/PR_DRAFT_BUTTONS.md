<!--
Running PR description draft for chore/ui-cleanup-button-unification, filled in
per-fix as we go (not collected at the end). Follows .github/PULL_REQUEST_TEMPLATE.md.
When the PR is opened, copy this whole body in as-is once the Screenshots section
below is filled in (see its own note).

This is a SEPARATE file from docs/ui-cleanup/PR_DRAFT.md: this branch was created
off chore/ui-cleanup-misc, so it inherited that file, but PR_DRAFT.md describes
ui-cleanup-misc's own (different) PR. Do not edit PR_DRAFT.md from this branch;
keep this branch's writeup here instead.

Screenshot convention (matches owner-grading-tab, teams-tags, page-steps etc.):
  - commit new PNGs to the `pr-screenshots` branch on the fork (ksalesin/classmoji),
    under ui-cleanup/<fix-slug>/{before,after}[-light|-dark].png, then push:
    `git push fork pr-screenshots`
  - reference them with
    <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/<fix-slug>/<file>.png" width="480">
  - do NOT commit screenshots to this branch itself.

STATUS: ready to open. Covers every commit on the branch through the
`useEvenColumnSpacing` work and the 10-finding code-review pass (HEAD as of
this pass). Screenshots captured and pushed to the fork's pr-screenshots
branch. Still genuinely open, tracked below rather than blocking: Regrade
needs to come back onto the grading tables for real; the feedback board's
own pill-button language and the dead TextEditor.tsx toolbar are open
questions for whoever reviews this PR; the general capitalization item
stays open elsewhere in the app.
-->

> [!IMPORTANT]
> This is the sibling of `chore/ui-cleanup-chip-unification` (#1176) and
> `chore/ui-cleanup-misc`, scoped to buttons, icon-buttons, toggles and links. Also
> **not a full sweep** - several cataloged items remain (see "Not yet done" below).

## What changed?

<!-- One bullet per fix/group, added as each lands. -->

- **Reserved antd's own `<Button>` for genuine antd surfaces only** (Modal, Form,
  Drawer, Popconfirm, Popover, Table `render`, Select `popupRender` footer) and
  migrated every other standalone antd `<Button>` onto the shared
  `@classmoji/ui-components` `Button` - 136 call sites across 65 files, in separate
  commits per area (shared components, pre-classroom/account routes, owner/admin
  classroom routes, assistant/student routes, and `apps/slides`). `danger`/`loading`
  sites and href-rendered anchor buttons were left as antd `Button` (no shared
  equivalent exists yet) and logged for later.
- **Matched `.btn`/`.btn-primary`'s computed metrics to antd's real `Button` exactly**
  (padding, font-size, line-height, font-weight, border-radius, verified live via
  `getComputedStyle`, not approximated) so the two systems stop reading as visibly
  different components side by side. Along the way: new `--btn-bg`/`--btn-border`/
  `--btn-text` tokens, a context-aware default-button fill (white on the page
  background, antd's own gray tint on a surface that's already white), restored
  antd's click "wave" ripple on `.btn` (lost when a button moves off a real antd
  `<Button>`), balanced icon-leading buttons' padding, fixed antd 6's bare-SVG-icon
  vertical alignment regression, and made every real antd `Button`/`Input` read our
  CSS variables instead of its own literals or duplicated color values (`theme={{
  cssVar: true }}` is already on) - so a future token change reaches both systems
  at once. Also folds in the brand-green token fix merged from `chore/ui-cleanup-misc`.
- **Five quick wins from the Button & Link Catalog / Tracker**: the in-module "New
  quiz"/"New assignment" buttons had no `variant="primary"` and rendered as antd's
  plain gray default right next to `ButtonNew`'s green "New module" one level up;
  the module row's "Remove from module" button was icon-only with zero accessible
  name (now has an `aria-label`); antd's dark-mode primary button rendered black
  text on green (a stale `BRAND_TEXT`/`colorTextLightSolid` gap); the progress bar's
  untokenized 4th green (`#2f9b55`/`#4fd47d`) is now `--bar-fill-done`; deleted the
  dead shared `StatCard` (zero real call sites).
- Migrated 2 more clear antd-`Button` violations (`QuizSandbox.tsx`'s "Continue in
  the sandbox below", `StepImportModules.tsx`'s "Select Repositories") onto the
  shared `Button`, and fixed a regression the Input border-matching fix introduced
  (it over-matched `.ant-input-outlined`, which is still present when focused, so
  focusing a search input lost antd's own darker active border - excluded the
  focused state).
- Matched "Add Students" to every other "New X" button's icon/capitalization
  convention (Tabler `IconPlus`, sentence case, was antd's `PlusCircleOutlined` +
  Title Case), sentence-cased the "New Page" button's label to match its own
  destination modal (already "New page"), and migrated `RepoActions`' dead,
  unreferenced "Open Project" icon-only antd `Button` to the shared system anyway
  rather than leaving dead antd code around.
- **Settled the Tracker's "Delete" vs. "Remove" drift** with one rule: "Remove" for
  a person, or an entity detached without being destroyed; "Delete" for an entity
  actually destroyed. ~60 sites inspected, 14 fixed to match (Danger Zone's
  classroom delete, team/module/assignment delete confirms, a team tag, the admin
  activity log, autograding-test delete, letter-grade reset, a batch-import row);
  a few intentionally left as "Remove" under the second half of the rule (detaching
  a module item or a class site without destroying it). Gave `TableActionButtons` a
  `deleteLabel` prop (default "Delete") so its one hardcoded label could flex for the
  team-member-removal call site, which needed "Remove" for a person.
- **Unified table row actions onto `TableActionButtons`/`RowActionButton`**, the quiz
  table's existing look (icon + always-visible label, gray-to-ink hover, Delete
  alone red with a real confirm): promoted the quiz-local `ActionButton` into a
  shared `RowActionButton` (dropping a tooltip-only pattern and a dead
  `var(--green-500)` color prop that doesn't exist as a token), then migrated every
  hand-rolled row-action column onto the pair across `admin.$class.staff`,
  `StudentsTable`, `admin.$class.forms`, `admin.$class.pages`,
  `admin.$class.settings.media`, `RepositoriesTable`, `AssignmentsTable`,
  `AutogradingTestsTable`, `EmojiMapping`/`LetterGradeMapping` (a real safety fix,
  not just style - deleting a grade mapping now asks for confirmation instead of
  firing immediately), and `TokensLog`'s purchase-cancellation Cancel (same safety
  fix). Deleted two more dead components found along the way (`ButtonIcon.tsx`,
  `ButtonFilter.tsx`) and migrated 6 more raw `<button>`s onto the shared `Button`
  (the root error boundary, "Connect Github", Gitlab setup's submit, the OAuth
  consent Deny/Approve pair, GitLabSignIn's "Continue", `UserHeader`'s "Help &
  Feedback"). Added `RowActionButton`'s `color="positive"` variant plus keyboard
  activation (Enter/Space), used for `RegradeRequestsTable`'s Resolve rows.
- **Extracted 6 new shared components** for patterns that were each independently
  hand-rolled 2-6 times: `SegmentedControl` (the assignments tabs, the assignment
  page's submission filter, and the create-classroom provider switch's pill-shaped
  toggle); `NavIconButton`/`ProfilePillTrigger` (the signed-in header and the
  logged-out landing header's identical icon button and profile-pill dropdown
  trigger); `IconMore` (a "more actions" kebab duplicated byte-for-byte between
  `ModuleCard` and `RepositoriesTable`, plus a third straggler found afterward in
  the assignment page, migrated in a follow-up commit); `IconButtonSquare`
  (`PageViewPanel`'s open-in-new-tab and close controls, hand-rolled twice as
  different elements); `ModalCloseButton` (6 byte-for-byte identical "Gmail-style"
  SVG close buttons: `EditEventModal`, `AddEventModal`, `admin.tokens.new`,
  `admin.students.add`, `admin.pages.new`, `FormModule`'s autograding-test
  sub-modal); `BackButton` (a fresh sweep found 10 near-identical "Back to X"
  breadcrumb chevrons, not the 7 originally cataloged - migrated 9, see "Not yet
  done" for the one left and the two left un-recolored on purpose). Replaced 3
  hand-rolled toggle switches (`TweaksSection`'s two preference toggles, the
  notifications page's per-row email toggle) with antd's own already-themed
  `Switch` instead of building a new component, since it already covered the look.
- **Settled two Tracker "decisions needed" items**: row actions always show icon +
  visible label now, no icon-only/tooltip-only (the `hideViewText`/`hideDeleteText`
  escape hatches stay in `TableActionButtons`' code, just unused, in case this gets
  revisited); and link color is neutral ink at rest, accent on hover, no resting
  underline (fixed the forms list's own internal self-contradiction between its
  Title and Responses-count columns as the first real case). Superseded below once
  the full link-color decision was revisited - see the `TextLink` bullet.
- **`div[role="button"]` accessibility sweep**: audited every real occurrence of a
  `div` standing in for a button. Two had no nested interactive content and
  genuinely needed no `div` at all - `TableActionButtons`' View/Edit/Autograde/Delete
  (which were missing `tabIndex`/`onKeyDown` entirely, a real keyboard gap) and
  `StudentModuleCard`'s expand/collapse header - both now real `<button>`s.
  `ModuleCard`, `ClassroomCard`, `NotificationBell`'s per-row trigger and
  `RepositoryAssignmentsTable`'s group header all stay `div[role="button"]` on
  purpose: each wraps a genuinely nested interactive child (a drag handle +
  `Switch`, a pin button, a dismiss button, `TableActionButtons` itself) that a
  native `<button>` can't legally contain, and all four already carry correct
  `tabIndex`/`onKeyDown` - the standard ARIA custom-widget pattern, not drift.
  Migrated the staff page's "Remove" `div[role="button"]` onto `RowActionButton` in
  the same pass. Also consolidated `RowActionButton`'s and `TableActionButtons`'
  hover-color classes, byte-for-byte duplicated between them, into one shared
  `rowActionColors.ts`.
  `ModuleCard.quizRows.test.tsx` queried `[role="button"]` only - widened to
  `button, [role="button"]` since `TableActionButtons` now renders real buttons.
- **Popconfirm width/button-class sweep, app-wide**: every antd `Popconfirm` sized
  itself to fit its description on one line (400-600px+) and left its Cancel/OK
  buttons on antd's own `size="small"` look, not the shared `.btn`. Fixed with a
  width cap (260-300px, wraps the description) plus `.btn`/`.btn-sm`/`.btn-danger`
  or `.btn-primary` classes on `okButtonProps`/`cancelButtonProps`, starting with
  `TableActionButtons`' own delete confirm (24+ tables) then every other real
  `Popconfirm` found by sweep - modules, quizzes, grade-scale resets, website
  settings, staff co-owner, final grades, invite-link reset, and 6 spots in
  `apps/slides`. Two antd-collision bugs turned up pairing the shared classes with
  antd's own component for the first time: a destructive confirm button went green
  on hover instead of red (dropping antd's own `danger` prop for the className
  alone put it back on antd's primary/green hover classes - fixed by keeping both),
  then didn't darken on hover at all (antd's own hover-background rule outranks a
  plain class selector on specificity - fixed with a scoped `!important` on
  `.btn-danger:hover`, matching `.btn-primary`'s own darken-on-hover). Two
  `Modal.confirm()` calls and one real `<Modal>` were left alone - a different
  sizing model entirely.
- **`.btn-primary`/`.btn-danger` text going black on hover over a real `<a>`**:
  found while porting the feedback-board announcement banner's "Open the board"
  button (its own hand-rolled `<Link>` with literal Tailwind, not pixel-identical
  to the other "New X" buttons) onto a real `<a>` on `.btn`/`.btn-primary` -
  `ButtonNew` can't render an anchor, and this link needs to be one, the same
  accepted exception `GradesTable`'s Export CSV link already uses. `.btn-primary`
  had only ever sat on a `<button>` before, so this was the first real `<a>` to use
  it - antd injects its own unlayered `a:hover { color }` rule at higher
  specificity (0,1,1) than `.btn-primary`'s un-redeclared color (0,1,0), so the
  text silently went black on hover. Fixed by restating `color: #fff` on
  `.btn-primary:hover` directly (and `.btn-danger:hover`, the same risk), confirmed
  live.
- Thinned the ghost and user-circle icons' stroke very slightly (`stroke={1.75}`),
  asked for live.
- **Added `Button`'s `danger` variant** (`.btn-danger`, same solid-fill shape as
  `.btn-primary`, its own click-burst color so the ripple doesn't default to green)
  and migrated the 2 real standalone antd `<Button type="primary" danger>` sites
  that aren't a Popconfirm/Modal/Drawer trigger (so not covered by the antd-surface
  exception): Danger Zone's classroom Delete and `ProBilling.tsx`'s Cancel plan.
  Left on antd, deliberately: `ProBilling`'s outlined (non-primary) danger button
  (no shared equivalent - that variant is solid-fill only) and the module route's
  two Popconfirm-trigger danger buttons (exempt under the existing rule).
- **Grading-cells redesign** (`RepositoryAssignmentsTable.tsx`'s Grading tab and the
  per-assignment page's `SubmissionsTable.tsx`): the Grade/Assign cell read as a
  neutral ink label even though both only show while something needs attention.
  Went through several iterations, asked about live each time, and ended up fully
  reversed from where it started - the shared `GradingCallToAction` component
  (orange "to grade"/"to assign" text) that was built, fixed (a cloned-trigger
  ref/props bug that broke its click handler inside antd's `Popover`), and
  corrected (font-weight) was then scrapped entirely and deleted outright, barrel
  export included. **Final design**: the Grade cell's ungraded state is
  `EmojiGrader`'s own default trigger, a light-gray `IconGhost2` under a
  controlled "Grade" `Tooltip` that now closes the instant the grade popover
  opens; the Grader cell's unassigned state is a light-gray filled circle
  (`bg-gray-200/70 dark:bg-gray-700/70`, sized to `UserAvatar`'s 22px) plus "none
  assigned" text; Regrade moved out of the grade cell entirely into its own
  `RowActionButton` (`IconRotate`, "Regrade"), navigating straight to that
  submission's open regrade request. **Corrected in a later commit on this
  branch**: that Regrade button turned out to overlap the Grader column's own
  content on a graded row with an open regrade request (garbled, not just
  tight), flagged live with a screenshot — pulled out of both grading tables
  entirely, along with the now-dead `openRegrades` loader plumbing in both
  routes, rather than patched in place. Regrade is not on either grading
  table's row at all right now; it needs to come back for real, with room
  that doesn't collide with Grader (see "Not yet done"). A separate, real bug
  caught along the way:
  the per-assignment page's Delete button had its own one-off light-red hover box
  instead of the plain darker-red hover text every other table uses - finished
  migrating it onto `TableActionButtons` (`onDelete`, `skipDeleteConfirm` since the
  row's own richer `modal.confirm` already confirms). Also: 3 distinct feedback-
  bubble icons now instead of 2 confusingly-overlapping ones -
  `SubmissionFeedbackButton`'s unwritten state moved to `IconMessagePlus` (the
  intuitive "give feedback" read), written state keeps `IconMessageFilled`, and
  feedback that lives on a Github/Gitlab issue (`IssueFeedbackIcon`,
  `StudentFeedbackLine`'s compact bubble) moved to a third, `IconMessageShare`
  (dropping the separate `IconArrowUpRight` that used to sit beside it, now
  redundant with the glyph's own "goes elsewhere" read). Still open:
  `StaffNoteButton`'s unrelated private note still shares `IconMessagePlus` with
  the now-correct "give feedback" read, in the same row - the original two-things-
  one-icon collision moved rather than fully resolved.
- **Sync vs. Publish decision**: Sync (push updated content to a repository's
  already-created student repos) and Publish were offered side by side on an
  assignment row as if the same kind of action, but Sync's own confirm targets the
  repository, not the assignment, and a repository can back more than one
  assignment - asked about live. Decided: Sync lives only where it actually
  operates (`RepositoriesTable.tsx`, unchanged); Assignments keeps only Publish.
  `ModuleCard.tsx`'s assignment rows lose Sync once published (Edit and the
  overflow menu remain). The flat `admin.$class.assignments` list's only per-row
  action had been Sync - rather than leave it with nothing, brought it to parity
  with the other top-level tabs instead: Edit (opens the same `AssignmentFormModal`
  drawer in place for a REPO/FORM assignment that `RepositoriesTable.tsx` already
  uses, instead of navigating to the per-assignment page and reopening it via
  `?edit=1`; a quiz assignment still navigates, since it has no such drawer) plus
  Publish (owner-only; the `teacher` re-export of that route carries no action at
  all). Two follow-on fixes, both confirmed live: widening Actions to fit Edit+
  Publish side by side had pushed the table past its card (the Assignment column
  absorbs leftover space in the fixed-layout table, so a too-narrow Actions column
  was quietly stealing room from the total) - widened Actions to `w-44`, which
  fits both with no horizontal scrollbar; and the Actions column's header/content
  alignment (see the next bullet).
- **View action convention**: a row's own name is now the View action wherever
  nothing else already claims the click, removing the redundant explicit View
  button it sat beside. Migrated `StudentsTable`, `admin.$class.staff`,
  `TeamsTagTable` (the name's click now carries the exact permission gating the
  old button had; `UserThumbnailView`/`TeamThumbnailView` gained an optional
  `onClick`), `admin.$class.quizzes` (name is View, Edit stays separate - different
  destination), `admin.$class.pages` (Title was already a real `<Link>` to the
  same place), `repos_.$title/LinkedPages.tsx`, and `RepositoriesTable.tsx`
  (confirmed live that clicking a repository's name does NOT toggle its expand
  chevron - a separate column does - so the folder name now carries View). The
  assistant grading tab's "View assignment" text link (a group header whose own
  click already toggles the group) became View with an eye icon in the same
  `TableActionButtons` style, then had its vertical centering fixed in a follow-up.
  **Left unchanged, each for a stated reason**: `RegradeRequestsTable.tsx` (View
  opens one of two different destinations, no single clean mapping to the title);
  admin's and the student's `*.slides/route.tsx` (one address serves a deck, a
  file download or a link redirect - the title alone can't say which);
  `repos_.$title/RepoActions.tsx` (zero real call sites, a pre-existing dead
  component). Extracted the "page link" convention this created (ink text, as a
  row's own View action, hand-rolled identically 3 times) into a shared
  `RowTitleLink` (`apps/webapp/app/components/ui/links/`, barrel-exported like
  `TextLink`): a real `<Link>`/`<a>` given `to`/`href`, otherwise a real `<button>`
  (native keyboard semantics, no manual `role`/`onKeyDown`). Migrated the quiz
  name, `LinkedPages`' title, `RepositoriesTable`'s folder name, plus two more
  found to predate it - `AssignmentsTable.tsx`'s Assignment column and the Pages
  list's Title column (both gained an `important` prop for their antd-table
  context). `RowTitleLink` dropped its initial `hover:underline` rule once that
  class turned out not to actually render anything (and the no-underline look is
  what's preferred anyway) - the dead `ROW_LINK_HOVER_UNDERLINE` export and its two
  consumers in `UserThumbnailView`/`TeamThumbnailView` were deleted; those two also
  got refactored onto `RowTitleLink`'s exported `rowClickProps(onClick)` primitive
  for their own compound avatar+name markup. Students' Assignment rows in the
  module card view were the one kind missing their bold "Assignment:" kind prefix
  (every other kind shows one) - fixed to match, flagged live rather than found by
  grep. A follow-up sweep found and fixed the remaining row-action regressions
  this left in its wake: `admin.$class.modules_.$module` and the flat assignments
  list's own row actions onto `TableActionButtons` in the right View → Edit →
  Sync/Publish → Delete order (was Sync/Publish-before-Edit), and a handful of
  leftover literal `sky-600` link colors caught in the same pass (not the
  app-wide sweep below, which was its own later, separate pass).
- **Forms list title/responses/actions convention**: the Title column used
  `TextLink` (accent-green) instead of the ink `RowTitleLink` convention
  Quizzes/Pages/Repositories already use for a row's own name, and doubly so since
  it already led to the same `/edit` URL as a separate Edit button in Actions -
  flagged live. Title moved onto `RowTitleLink`; the redundant Edit button removed
  from Actions. The Responses count was also its own link with no stated reason a
  count should be clickable - now plain text, with a real "View responses" anchor
  added to Actions instead. "Open" renamed "Preview" (what it actually does).
- **Student-facing row-action parity sweep**: audited every action a student can
  take in a row/table, not just navigation. The student Assignments page's Extend
  (`TokenExtensionPopover`'s trigger) and Request regrade/resubmit, and the student
  Quiz list's per-attempt Review/Resume/View action, all predated the
  `TableActionButtons`/`RowActionButton` convention. The quiz attempt action (a
  bare antd `Button` with ant-design icons) moved onto `RowActionButton` (Tabler
  icons) inside `TableActionButtons`, left-aligned to match every other real
  Actions column (antd's default, which this table's own prior right-alignment
  had broken) - fixed in both the admin/teacher flat Assignments list and the
  student Assignments page, which share `AssignmentsTabsCard.tsx`, plus a missing
  "Actions" header added. Request regrade (a hand-styled real `<Link>`, reasoned
  at first as a necessary exception like `RegradeRequestsTable`'s own View link -
  but that reasoning doesn't hold here, since the link posts react-router `state`
  a fresh/new-tab load can't see anyway) moved onto `RowActionButton` too, and
  shortened to "Request regrade" (a verb, like every other action label - it had
  drifted to the noun phrase "Regrade/resubmit" at one point and was caught and
  reverted). Its real anchor styling had also silently lost the row-action gray to
  antd's own unlayered global anchor-color reset (the same root cause
  `AssignmentFormModal`'s "Join a team" button comment already names) - fixed with
  the `!` modifier. Extend's trigger stays a real `<button>` (antd's `Popover`
  clones it for its own trigger wiring, which `RowActionButton` doesn't support),
  but now matches the row's other actions. A third or more non-delete action in a
  row now gets an `IconMore` overflow menu rather than staying inline unbounded -
  formalized as a rule and swept across every real `TableActionButtons`/
  `RowActionButton` call site.
- The per-assignment page's solid green `Button variant="primary"` "Edit
  assignment" read as the page's main call-to-action for what's actually a
  routine "open the edit drawer" - flagged live. Tried moving it beside the
  assignment title (gray-to-ink icon+label, sized to the `text-2xl` title); then
  reverted - the primary button beside "Assign graders" is the preferred look
  after all. Audited every other `variant="primary"` Button near a page header for
  the same pattern: all are genuine create/submit actions, nothing else to revisit.
- **Extracted `TextLink` and unified link color app-wide**: decided, after
  reviewing real examples live, on `text-accent` at rest with underline on hover -
  the family with the strongest existing real precedent
  (`_user.settings.general/route.tsx`'s "Change" link). This superseded an earlier,
  narrower fix to the forms list's Title/Responses columns that had used neutral-
  ink-at-rest instead; both were redone to match. `TextLink`
  (`apps/webapp/app/components/ui/links/`, barrel-exported) is polymorphic like
  `IconButtonSquare` - a real `<Link>` given `to`, a real `<a>` given `href`,
  otherwise a `<button>` for a non-navigating action styled the same way - plus an
  `important` prop for the one antd-table context proven to need `!important`
  (`admin.forms`; the other antd-table links render correctly without it,
  re-confirmed live before assuming otherwise). 11 real call sites migrated:
  `StepImportModules.tsx`, `TimeZoneSection.tsx`, `settings.website/route.tsx` ×3
  (including its two Pro-gated "Upgrade/Restore" links, which also lost their
  always-on underline to match), `admin.forms/route.tsx` ×2, both
  `SubmissionsTable.tsx` files' repo/issue links, and
  `_user.settings.general/route.tsx`'s own real example (its local `linkButton`
  const deleted). **Followed up with an exhaustive grep sweep** of every literal,
  un-tokenized `sky-*`/`blue-*` Tailwind class on clickable text across every app -
  ~20 more real call sites found and fixed: genuine links onto `TextLink`
  (`AutogradingResultCard.tsx`'s "View run", `settings.content/route.tsx`'s repo
  link, `settings.ai/route.tsx`'s "Upgrade to enable it",
  `student.repos_.$repo.team/route.tsx`'s "Back to dashboard",
  `_user.import-classroom`'s result/docs links, `ask-moji.$feedbackId/route.tsx`'s
  two Markdown/citation link renderers); in-app table-title navigation onto the
  "page link" convention (`admin.slides/route.tsx`'s deck title, `ResourceLink.tsx`'s
  `LIST_LINK_CLASS`, the calendar modal's shared link style, both kept their antd
  `!important`); one banner link (`QuizAssignmentPanel.tsx`'s "Add a module")
  recolored to ink + permanent underline, matching the dashboard-banner precedent
  below rather than risking a color clash; one stray
  `focus-visible:outline-sky-500` (`GradesReleasedControl.tsx`'s dropdown chevron)
  moved to `outline-accent`. **Deliberately left alone, flagged rather than
  guessed**: `apps/pages`'s `LinkedText.tsx`/`CommentsPanel.tsx`/`CommentItem.tsx`
  still have real sky-/blue- linked text, but that app is a genuinely separate
  design system (its own Notion-style tokens) - recoloring it means defining a new
  token for an app this effort doesn't own, a bigger call than a mechanical swap.
  A few more sky-/blue- sightings confirmed NOT links and left untouched
  (decorative icons, chip/badge colors, a non-clickable "has a meeting link"
  indicator, informational extension-hour notes, two of slides' own boxed icon
  buttons). **Two cases needed their own call rather than a blind migration to
  `text-accent`**: the dashboard banner link ("Go to Settings" inside the
  repo-visibility warning) stays `text-ink-1 underline underline-offset-2
  hover:text-ink-0` - ink, not accent, since accent-green would clash inside an
  amber warning banner, with a permanent underline since it no longer inherits
  color from surrounding prose; and the 2 student-facing breadcrumb links
  (`student.$class.pages_.$pageId`, `student.$class.assignments_.$id`) migrated
  onto `TextLink`/accent after all, with their paired `BackButton` chevrons
  (previously kept on literal gray specifically to match these labels) gaining a
  `className` override of `hover:text-accent` too, so chevron and label stay
  matched instead of splitting into two colors - this resolves what an earlier
  status line on this draft listed as still-open. Also migrated antd's `<Button
  type="link"` hybrid everywhere it appeared standalone: `AutogradingTestsTable.tsx`
  onto `TableActionButtons`, `ProBilling.tsx`'s "View all" onto the shared `Button`
  (ghost), `TokensLog.tsx`'s "Cancel" onto `TableActionButtons`' `onDelete`/
  `deleteLabel="Cancel"` (which also adds a confirmation step it previously
  lacked). Two test files mocking the `~/components` barrel
  (`formsListTeamsLink.test.tsx`, `gradeCellFeedback.test.tsx`) needed `TextLink`/
  `RowActionAnchor` added to their mocks, and `ResourceLink.test.tsx` needed its
  asserted classes updated - all caught by running the suite, not by inspection.
- **Consolidated `FormActionLink`/`SlideActionLink` into one shared
  `RowActionAnchor`** (`apps/webapp/app/components/ui/buttons/`, barrel-exported):
  near-byte-identical real `<a>`s needed for a true navigable/middle-clickable
  link, asked for live once their near-duplication came up. Same look as
  `RowActionButton`, same `!important` colors both one-offs needed; a `newTab`
  prop (default off) adds `target="_blank" rel="noopener noreferrer"` for a link
  to another app's own origin (slides). `SlideActionLink.tsx` deleted outright
  (both real call sites migrated); `FormActionLink`'s local function deleted from
  the forms route. The forms route's own "Preview" anchor deliberately stays off
  `RowActionAnchor` - it needs its own `title`/`aria-label` the shared component
  doesn't take.
- **Export CSV, the third incompatible implementation**: `apps/pages`'s
  `forms/admin/responses.tsx` was the one "Export CSV" still not matching the
  other two (already fixed earlier in this effort). It has to stay a true
  `<form method="post">` submit (a fetcher would intercept the download response),
  and `apps/pages` can't import the shared `Button`/`.btn` directly (Service
  Isolation, AGENTS.md) - so rather than reusing `.btn` literally, its exact
  metrics and `--btn-border`/`--btn-text`/`--btn-hover-bg`/`--btn-hover-border`
  values are copied in locally as a new `.export-btn` class
  (`apps/pages/app/styles/tailwind.css`), the same way `.page-outline` already
  copies that package's grays nearby. Confirmed pixel-for-pixel live against the
  two reference buttons, both modes.
- **Icon-only buttons, round 2** (from this same tracker section, found live and by
  a fresh sweep): the topbar "ghost icon button" entry turned out partly stale -
  `UserHeader.tsx`/`AppBar.tsx` were already consolidated onto one shared
  `NavIconButton` before this pass, which already defaults `aria-label` to
  `title`, so that entry's accessibility gap is no longer live; `OperationPanel.tsx`'s
  minimize/close pair is already internally byte-identical to itself, a smaller
  panel-chrome-sized variant rather than true drift, left as-is. The one real,
  still-live gap was `NotificationBell.tsx`: its trigger had an inline `style`
  object with zero hover state, and its per-row dismiss button was unstyled too -
  both now use real Tailwind classes matching the topbar's own `hover:bg-nav-hover`
  language. Extracted `RepoProjectLink` (`apps/webapp/app/components/features/
  repositories/`) for the "Open Project" icon-only antd Button duplicated
  byte-for-byte between both real `SubmissionsTable.tsx` files (the third
  "copy," `RepoActions.tsx`, is the pre-existing dead component noted elsewhere) -
  kept icon+Tooltip-only on purpose, a space-constrained satellite link in a
  240px column, not a true Actions-column row action the always-visible-label
  rule applies to. Extracted `DisclosureChevronButton`
  (`apps/webapp/app/components/ui/buttons/`) for `GradesTable.tsx`'s column-group
  toggle and `ReadOnlyModulesTree.tsx`'s tree-collapse toggle, near-duplicated
  outside antd's own Table expand-icon slot - standardized on GradesTable's own
  pre-existing convention (Right=collapsed, Down=expanded), correcting a real
  inconsistency where `ReadOnlyModulesTree.tsx` had the opposite. Left alone on
  purpose: `GradesReleasedControl.tsx`'s dropdown-trigger chevron (opens a menu, a
  different semantic control, not just a visual near-match) and the
  `Leaderboard.tsx`/`CalendarShell.tsx` pagination-arrow inconsistency (reviewed
  and asked about live - `Leaderboard.tsx` is a bounded, disableable page clicker,
  `CalendarShell.tsx` an unbounded date-nav control beside "Today" that's never
  disabled; forcing one visual onto the other would repeat the dropdown-chevron
  mistake, so both stay as intentionally distinct widgets, no code change).
  Extracted `BannerDismissButton` (`apps/webapp/app/components/ui/buttons/`) for
  3 unrelated banner dismiss "X" implementations with no two sharing a size,
  padding, or icon source (`admin.$class.dashboard/route.tsx`,
  `_user.select-organization/route.tsx`, `FeedbackLaunchBanner.tsx`) - a shared
  `h-7 w-7 rounded-md` box and Tabler `IconX`, with color/hover left to each
  caller's own `className` since the 3 banners are neutral-gray, error-red and
  accent-green respectively and forcing one tint would clash. All migrated and
  confirmed live in both modes. 4 test files' `~/components` mocks
  (`GradesTable.toggles/.walk/.panel/.quizItems.test.tsx` for
  `DisclosureChevronButton`; `gitlabAccept.test.ts`/`landingPayload.test.ts` for
  `BannerDismissButton`) needed the new exports added - caught by running the
  suite. Also confirmed stale-and-already-resolved: the "more actions" kebab's
  3rd independent copy (`admin.$class.assignments_.$id/route.tsx`, now migrated
  onto `IconMore`) and `admin.$class.settings.media/route.tsx`'s Download button
  (already a `RowActionButton` with an always-visible label from the earlier
  row-action rollout, not icon-only as the catalog still claimed).
- A stale `@classmoji/ui-components` test mock was found and fixed:
  `RegradeRequestsTable.test.tsx` and `remapSelections.test.tsx` each fully
  replaced the package's mock (stubbing only `useCallout`), which silently
  dropped `Button` once `EmojiMapping.tsx`/`RegradeRequestsTable.tsx` started
  rendering it (an earlier, unrelated commit) - both suites were failing with
  "No Button export is defined on the mock" before this pass touched either file.
  Switched both to `importOriginal`, keeping every real export and overriding
  only `useCallout`.
- **Tuned the secondary-button click wave, and extended it to search bars**:
  asked for live after comparing the quizzes page's real antd "Clear My
  Attempts" button (whose native antd Wave is noticeably subtler than `.btn`'s
  CSS recreation) - slowed the ring from 450ms to 650ms and lowered its press
  alpha from 35% to 20%, so it grows from near-nothing to a wide, fully-faded
  ring instead of popping to a solid 4px ring and shrinking back, matching the
  shape of antd's own real Wave more closely. Also corrected `--btn-hover-bg`/
  `--btn-hover-border` (light mode): previously its own warm-neutral, barely-
  visible translucent tint, reasoned at the time as friendlier to a button
  sitting on `--bg-page` - replaced with the exact values dark mode already
  used and the sign-in page's own provider buttons use
  (`var(--panel-hover)`/`var(--line-strong)`), a visibly light gray fill,
  asked for live by comparing the two side by side. Extended the same wave
  recipe to a search bar's own click-into feedback (`SearchInput`'s new
  `.search-wave` class): a `::after` overlay triggered by a CSS `animation` on
  antd's own focused class, so it never fights antd's separate, sustained
  focus ring on the same element, and restarts cleanly every time the field
  regains focus; scoped to search bars specifically; asked for live.
- Three more small, live-flagged fixes: a module tree row's "View team"/"Join
  a team" was a bordered `.btn.btn-sm` sitting beside otherwise-plain row
  actions - restyled as one (icon + gray-to-ink text, no border; `!` on every
  color class since the real `<a>` this `Link` renders needs it, same reason
  `RowActionAnchor`'s own colors are `!important`). The student team page's
  "Leave Team" (a real antd `<Button type="primary" danger>`, no `.btn`
  classes, not a Popconfirm/Modal/Drawer trigger, and needing `loading` which
  the shared `Button` doesn't support) lightened on hover instead of
  darkening - paired with `.btn.btn-danger` for the same fix already applied
  elsewhere, keeping it on antd for the prop support. The support modal's
  option rows (`SupportModal.tsx`) folded into the button system: border/
  hover now read `--btn-border`/`--btn-hover-bg`/`--btn-hover-border` (a new
  `.support-option` class) instead of their own `ring-1`/`hover:bg-nav-hover`,
  text drops `font-semibold` for `.support-option`'s own 500 weight, and the
  radius settles on `rounded-lg` (tried `.btn`'s own `rounded-md` first, too
  tight for this taller row - asked for a middle ground between that and the
  original `rounded-xl`) - all while keeping the row's own sizing and
  icon-trailing layout, which doesn't fit `.btn`'s single-line shape.
- Two more live-flagged fixes: the "Update student repositories" form's
  (`FormModule.tsx`) Discard button was the shared `Button`'s `variant="ghost"`
  - borderless, 400-weight, no wave - sitting beside a `variant="primary"`
  Update; dropped the `ghost` variant so it renders plain `.btn` instead,
  picking up the current bordered/hover-token/wave secondary treatment like
  every other Discard-style action on this branch. A quiz's attempts table
  (`admin.$class.quizzes_.$quizId.tsx`) had its own bordered antd
  `<Button type="default" size="small" icon={<IconEye />}>View</Button>` for
  an in-progress attempt row's Actions cell - replaced with `RowActionButton`
  (icon + label, no border, gray-to-ink on hover), matching every other
  table's row actions instead of standing out as its own pill.
- A fresh-eyes cloud audit (a general-purpose agent with no prior context,
  pointed at this branch, the component-layer-adoption plan and this draft,
  asked for a comprehensive list of button/link violations/recommendations)
  found 5 real, previously-unflagged gaps, worked through one at a time:
  `ProBilling.tsx`'s "View all" was logged in both this draft and the Tracker
  as already migrated onto the shared `Button` - it wasn't, still raw antd
  `Button type="link"` (every other button in that file correctly used the
  aliased `AppButton`, only this one didn't) - migrated onto `variant="ghost"`,
  matching the original minimal-emphasis look. Two more `TextLink` stragglers
  in `admin.$class.students_.$login` ("Edit" school ID, "Grade now") migrated;
  `StaffNoteButton.tsx`'s private-note icon's literal blue checked against
  precedent (`EventCard.tsx`, `RecentViewers.tsx` already use the exact same
  hex pair) and left as an existing informal convention, not drift - just
  named once instead of repeated per button state. The shared package's
  `IconButton` component, still genuinely zero call sites anywhere (webapp,
  admin, slides) with `NavIconButton` already doing its exact documented job,
  deleted outright rather than migrated onto - keeping an unused component
  around with docs implying it's live was the actual bug. Back-navigation
  found still split 5-6 ways beyond `BackButton`'s own 9 sites (found by
  switching icon-library search terms - Tabler's `IconChevronLeft` import
  can't catch a lucide or literal-character reinvention): a `TextLink` with a
  literal "←" character, a `Link` with no icon at all, a lucide `ArrowLeftIcon`
  button, a lucide `ChevronLeftIcon` link - consolidated onto new `BackNavLink`
  (ink-token color + Tabler `IconChevronLeft`, same dual-mode shape as
  `TextLink` - not the same component as `BackButton`, which is icon-only and
  precedes a separate sibling `Link`). The same audit also found this branch's
  own scope boundary: apps/admin's, apps/slides', and apps/pages' own button/
  link surfaces are largely untouched - see "Not yet done" below, now with
  specifics rather than a general note.
- **Re-ran `/code-review`, fixed its 10 findings**: ref/props forwarding gaps in
  `ProfilePillTrigger`/`IconMore`; `RowActionButton`'s keyboard handler now
  dispatches a real `.click()` so it reaches antd's cloned `Popconfirm`
  trigger; two row actions use `disabled` instead of `pointer-events-none`.
- **`useEvenColumnSpacing`** (`apps/webapp/app/hooks/`), asked for live:
  measures each column's real content width via a hidden `tableLayout="auto"`
  render, then sets explicit widths/`scroll.x` so antd's stretch-to-fill scales
  real sizes, not guessed ones. Applied to both grading tables' submission rosters.

## Why?

A concurrent, sibling effort to `chore/ui-cleanup-chip-unification`: the same
"reinvented three times instead of reused" problem, scoped to buttons, icon-buttons,
toggles and links specifically, following the Button & Link Catalog and the UI
Cleanup Tracker's own findings.

## Related Issue

Fixes #

## Depends on

Independent of its siblings `chore/ui-cleanup-misc` and
`chore/ui-cleanup-chip-unification` (#1176); this branch separately merged in
`chore/ui-cleanup-misc`'s brand-green token fix (needed before this branch's own
antd-metrics-matching work could be verified against real computed values).

## Screenshots (if UI changes)

<!-- Pushed to the fork's pr-screenshots branch, ui-cleanup/button-unification/,
     per the established workflow. Light mode only; dark mode was checked live
     throughout (see the Checklist) but not separately screenshotted here. -->

**Light mode:**

| | |
| --- | --- |
| **Row actions, unified** (`admin.$class.staff` etc.) — icon + always-visible label, gray-to-ink hover. | **A row's own name is the View action** (Students list) — no separate View button beside it. |
| <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/button-unification/01-antd-shared-button-toolbar.png" width="480"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/button-unification/03b-students-list-row-name-hover.png" width="480"> |
| **Repositories folder list** — same row-name-is-View convention. | **`TextLink`** (Settings → General) — accent at rest, underline on hover. |
| <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/button-unification/03a-repos-list-row-name-hover.png" width="480"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/button-unification/04-textlink-candidate-timezone.png" width="480"> |
| **Popconfirm width/button-class fix** (module item Remove) — narrow, shared `.btn` classes. | **Same fix, a Delete confirm** (a repository). |
| <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/button-unification/05a-remove-from-module-dialog.png" width="480"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/button-unification/05b-repo-delete-popconfirm.png" width="480"> |
| **`DisclosureChevronButton`, expanded** (gradebook column group). | **Same control, collapsed** — right when collapsed, down when expanded, both views now agree. |
| <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/button-unification/06a-gradebook-chevron-expanded.png" width="480"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/button-unification/06b-gradebook-chevron-collapsed.png" width="480"> |
| **`NotificationBell`'s hover fix** — a real `hover:bg-nav-hover`, matching the rest of the topbar. | **Grading queue — ungraded row.** Ghost-icon Grade trigger, gray-circle unassigned Grader, no Regrade button. |
| <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/button-unification/08-notification-bell-hover.png" width="480"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/button-unification/02a-grading-queue-cell-states.png" width="480"> |
| **Grading queue — the "Grade" tooltip**, closing the instant the grade popover opens. | **Grading queue — graded row.** Column widths measured from real content (`useEvenColumnSpacing`), not a guessed number. |
| <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/button-unification/02b-grading-queue-grade-tooltip.png" width="480"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/button-unification/02c-grading-queue-graded-state.png" width="480"> |
| **Per-assignment roster, same spacing fix** — all seven columns, Student through Delete. | **Assignments list — `RowActionButton`.** Edit + Publish, replacing the old raw blue Sync link. |
| <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/button-unification/09-submissions-table-columns.png" width="480"> | <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/button-unification/10-assignments-list-rowactionbutton.png" width="480"> |
| **Module page — per-item Remove `Popconfirm`.** Same narrow shape, same shared classes. | |
| <img src="https://raw.githubusercontent.com/ksalesin/classmoji/pr-screenshots/ui-cleanup/button-unification/12-module-item-remove-popconfirm.png" width="480"> | |

**Dark mode:**

Checked live throughout as each visual change landed (see the Checklist); not
separately screenshotted here.

## How to test

1. Open any admin page with a toolbar or form (e.g. `admin/:class/modules`,
   `admin/:class/settings`) and confirm buttons look like one consistent system -
   the shared `Button`/`.btn` and any remaining real antd `Button` (inside a Modal,
   Drawer, Popconfirm, etc.) should be visually indistinguishable at rest and on
   hover, in both light and dark mode.
2. Try deleting/removing a classroom (Danger Zone), a team, a module, and a FORM
   assignment - each should now consistently say "Delete" for the entity itself.
   Try removing a student from a team - that one should still say "Remove".
3. Open any table with row actions (Students, Repositories, Assignments, Teams,
   Autograding tests, the token ledger) - View/Edit/Delete should show icon +
   visible label (no icon-only), Delete should be the only red one with a real
   confirm, and deleting an emoji/letter-grade mapping should now ask for
   confirmation instead of firing immediately.
4. Open the Modules page, click "New quiz"/"New assignment" inside a module - both
   should be solid green primary buttons, not gray.
5. Open any custom modal with a header "X" close button (e.g. the calendar's Add/
   Edit Event modals, Extension Tokens "new", Students "add", Pages "new", a
   repository form's autograding-test modal) - all should look and behave
   identically; Pages "new"'s should disable while a page is being created.
6. Check a page's breadcrumb "back" chevron on a repository, module, page, student
   report, assignment, or quiz detail page, and the same on a student's page/
   assignment detail view - all should navigate back to the right place with a
   working `aria-label`. The 2 student-facing ones should now match their
   breadcrumb label's accent-on-hover color too.
7. On the admin Forms list, check the Title column (ink-colored, via `RowTitleLink`,
   no longer a redundant Edit button beside it) and the Responses column (plain
   text now, not a link - a separate "View responses" anchor lives in Actions
   instead). Neither should be the old blue-at-rest link.
8. Click a row's own name/title in Students, Staff, Teams, Quizzes, Pages, and the
   Repositories folder list - it should navigate (the same destination the old
   explicit View button went to), with no separate View button left beside it.
9. On the flat Assignments list and inside a Module, confirm an assignment row
   only offers Edit + Publish (no Sync) once published - Sync should still work
   from the Repositories tab on that assignment's repository.
10. On the Grading tab and a per-assignment page's submissions table: an ungraded
    row's Grade cell should show a plain light-gray ghost icon (not colored text)
    under a "Grade" tooltip that closes as soon as you click it; an unassigned
    Grader cell should show a gray filled circle + "none assigned"; Regrade should
    be its own icon+label action, separate from the grade cell.
11. Toggle the two Tweaks preferences and a notification's email switch - all three
    should be antd's themed `Switch`, not a custom pill.
12. In dark mode, open any page with an antd primary button and confirm its label
    text is white, not black.
13. Spot-check a handful of plain text links across the app (Settings pages'
    "Change"/"Upgrade" links, `_user.import-classroom`'s result link, Ask Moji's
    citation links, `AutogradingResultCard`'s "View run") - all should be
    accent-green at rest, with an underline that only appears on hover.
14. Open a Popconfirm delete/remove confirmation in a few different places
    (a module item, a quiz, a grade-scale reset, a website-settings toggle, a
    slides deck) - the popup should wrap narrowly instead of stretching wide, its
    buttons should look like the shared small button system, and a destructive
    confirm button should darken (not lighten, and never turn green) on hover.
15. Check the dashboard's repo-visibility warning banner's dismiss "X", the
    Select Organization page's join-failure banner's dismiss "X", and the
    feedback-board announcement banner's dismiss "X" - all three should be the
    same rounded-square shape with the same Tabler X icon, each keeping its own
    banner's tint (neutral gray, red, accent green).
16. Check the gradebook's module-group expand/collapse chevron and the read-only
    module tree's expand/collapse chevron - both should point right when
    collapsed and down when expanded (the tree view previously had this
    backwards).
17. Hover the notification bell's trigger icon and a notification row's dismiss
    "X" in the topbar - both should now show a visible hover background, matching
    the rest of the topbar's icon buttons.
18. On a repository's submissions table and an assignment's submissions table,
    hover the small "Open Project" icon beside a repo's name (when it has a linked
    project) - should show an "Open Project" tooltip and open the project in a new
    tab, identical in both places.

## Checklist

- [x] Tests added/updated (if applicable) - `quizzesScreen.test.ts`'s `~/components`
      mock updated for `RowActionButton`; two tests that hardcoded old
      "Remove"/"removes" copy updated for the Delete/Remove rule;
      `RegradeRequestsTable.test.tsx`/`remapSelections.test.tsx`'s stale
      `@classmoji/ui-components` mocks fixed to keep the real `Button` export;
      `formsListTeamsLink.test.tsx` (`RowActionAnchor`), `gradeCellFeedback.test.tsx`
      (`TextLink`), 4 `GradesTable.*.test.tsx` files (`DisclosureChevronButton`),
      and `gitlabAccept.test.ts`/`landingPayload.test.ts`
      (`BannerDismissButton`) each needed the new shared component added to their
      `~/components` mock; `ModuleCard.quizRows.test.tsx`'s selector widened to
      `button, [role="button"]` once `TableActionButtons` started rendering real
      buttons; `ResourceLink.test.tsx`'s asserted classes updated for the link-
      color sweep; `_index/__tests__/{verifyScreen,appConnectionSignIn,
      unreachable}.test.tsx`'s `~/components` mocks needed `BackNavLink` added;
      `gradeCellFeedback.test.tsx` needed `useEvenColumnSpacing` added too.
      Full suite passes (same 10 pre-existing, unrelated failures as baseline
      throughout - `QuizAttemptGradePanel.test.tsx`'s late-shield tests and a
      few others), tsc clean, lint/format clean, confirmed per-commit throughout.
- [x] Dark mode support added (if UI changes) - every visual change (antd/.btn
      metrics, the dark-mode black-text-on-primary fix, components extracted) was
      checked in both themes as it landed.
- [x] Documentation updated (if needed) - this draft, the Tracker, and
      `packages/ui-components/DESIGN.md` (on `docs/ui-design-language`, where it
      actually lives - not checked into this branch) all kept current as of the
      fresh-audit follow-through.
- [x] Ready for review.

### Not yet done (tracked in the UI Cleanup Tracker, not forgotten)

- The feedback board's own "pill" button language (7 call sites) - flagged as a
  deliberate-sub-brand-or-not question for whoever reviews this PR, not fixed here.
- The rich-text `TextEditor.tsx` toolbar - confirmed dead (zero real call sites);
  delete or confirm near-term use before investing further.
- ~~Same destructive action, different visual weight on the same page~~ - **done**:
  the page-level Delete and the per-item Remove (`admin.$class.modules_.$module/
  route.tsx`) now both read `Button variant="danger" className="btn-sm"`,
  matching the Popconfirm's own `okButtonProps` look instead of antd's two
  unreconciled danger weights.
- ~~antd's primary `Button` rendering black text in dark mode~~ - **done**: added
  `colorTextLightSolid: '#ffffff'` to `apps/webapp/app/config/antdDark.ts`'s
  `Button` theme, the same override the light theme already had. The shared
  `.btn-primary` was never affected (always hardcodes `color: #fff`).
- **Regrade needs to come back for real.** Pulled from both grading tables
  entirely (see the grading-cells bullet above) after its `RowActionButton`
  turned out to overlap the Grader column's own content on a graded,
  regrade-requested row - not patched in place, since there's nowhere left in
  that cell to put it without the same collision. Planned for a future UI
  cleanup PR, once there's room for it that doesn't collide with Grader.
- **`RepositoryAssignmentsTable.tsx`'s Contributions column reads tight** next to
  "Not calculated" now that `useEvenColumnSpacing` sizes it to its real,
  currently-rendered content - a real tradeoff of measuring from what's on
  screen right now rather than the column's full eventual content (a computed
  stat, once contributions exist). Flagged live, not fixed here.
- The general capitalization item (sentence case vs Title Case vs lowercase for
  otherwise-comparable labels) stays open elsewhere in the app, beyond the one
  example this draft originally cited ("to grade" vs "Grade" - no longer
  applicable, since `GradingCallToAction` and its lowercase text were deleted in
  the grading-cells redesign above).
- **apps/admin's own button/link surface** - left untouched on purpose. Its own
  `BTN_XS`/`BTN_PRIMARY_XS` constants (`ui.tsx`) hand-reinvent `.btn.btn-sm`,
  which its `tailwind.css` already imports and simply never reaches for; 15+
  more one-off buttons across `_shell`, `root.tsx`, `_shell.ops.delivery`,
  `_shell.ops.gitlab`; a third pagination implementation (`Pager`, beyond the
  two already decided to stay separate - not re-litigated here); its own
  unmigrated back-navigation (`PageHeader.back`) and a row-title-link
  convention that adds a hover-underline `RowTitleLink` deliberately dropped.
  A fuller apps/admin pass is its own separate effort - possibly the planned
  component-layer-adoption branch, since admin is a real dependent of
  `packages/ui-components` that branch's own scope already names.
- **apps/slides' icon-button family** - also left untouched. `SlideToolbar.tsx`'s
  local `ToolbarButton` (~25 live call sites) uses literal colors, not design
  tokens - the live twin of webapp's dead `TextEditor.tsx` toolbar. Five raw
  hand-written `<svg>` X icons duplicate `ModalCloseButton`'s exact glyph
  (`SlideOverview.tsx`, `SlideThumbnail.tsx`, two in `$slideId/route.tsx`),
  one of them a genuinely unaudited 4th banner-dismiss candidate
  (`$slideId/route.tsx`'s save-conflict banner). Slides already imports from
  `packages/ui-components` (unlike apps/pages), so the right fix is likely
  promoting `ModalCloseButton`/`BannerDismissButton` there rather than
  hand-rolling slides-local copies - a call worth making deliberately, not
  as a drive-by.
- **apps/pages' Forms feature** (`forms/admin/list.tsx`,
  `forms/admin/teams/list.tsx`, `forms/fill/fill.tsx`) has its own extensive,
  never-flagged literal-blue-link family (row titles, action icons, a "View"
  label) - distinct from the already-known comments subsystem
  (`LinkedText.tsx`/`CommentsPanel.tsx`/`CommentItem.tsx`), and never hand-
  matched to the shared look the way `.export-btn` already did for the CSV
  button. Left for a follow-up rather than guessed at.

---

💡 **First-time contributor?** Welcome! Don't worry if you're not sure about something - we're here to help. Feel free to ask questions in the comments!
