# LTI

Classmoji is an LTI 1.3 tool that a course opens from its LMS (Canvas or Coursera).

- The rules a change elsewhere in the repo can break are in `AGENTS.md`, "LTI". This file is the detail behind them.
- Grade passback, gradebook sync and the course roster: `docs/lti-grades.md`.
- The audit rows of all of it: `docs/audit.md`, "LTI launches" and "LTI gradebook sync".

Contents:

1. [Where the code lives](#where-the-code-lives)
2. [The registry](#the-registry)
3. [Owner setup](#owner-setup)
4. [Binding and approving a course](#binding-and-approving-a-course)
5. [Platform rules](#platform-rules)
6. [Tool keys](#tool-keys)
7. [The launch](#the-launch)
8. [Who a launch enrols](#who-a-launch-enrols)
9. [Launch-only accounts and learners with no git account](#launch-only-accounts-and-learners-with-no-git-account)
10. [The confined session](#the-confined-session)
11. [Classmoji-accounts mode](#classmoji-accounts-mode)
12. [Undo and "This isn't my account"](#undo-and-this-isnt-my-account)
13. [The removal block](#the-removal-block)
14. [Who may frame Classmoji](#who-may-frame-classmoji)
15. [A launch inside the LMS frame](#a-launch-inside-the-lms-frame)
16. [The class inside the frame](#the-class-inside-the-frame)
17. [The pages reader docked in the webapp](#the-pages-reader-docked-in-the-webapp)
18. [Decks in the frame](#decks-in-the-frame)
19. [Deep linking](#deep-linking)
20. [Coursera plugin items](#coursera-plugin-items)
21. [Learner names](#learner-names)
22. [Address codes and the session epoch](#address-codes-and-the-session-epoch)

## Where the code lives

| What | Where |
|---|---|
| Registry: platforms, installs, course links | `ClassmojiService.lti` (`@classmoji/services/lti`) |
| Launch decisions, enrolment, session rows | `@classmoji/services/lti-launch` |
| Reading and checking claims | `@classmoji/services/lti-claims` |
| HTTP handlers, better-auth endpoints and hooks, cookies | `packages/auth/src/lti/` |
| Linking a Classmoji account | `ltiLink.service.ts`, `packages/auth/src/lti/linkHooks.ts` |
| Undo and report of a link | `ClassmojiService.ltiPairing` |
| The removal block | `ClassmojiService.ltiBlock` |
| Deep linking | `ltiDeepLink.service.ts` |
| Every outbound call to an LMS | `ltiFetch` (`@classmoji/services/lti-fetch`) |
| Framing, frame height, links in the frame, notices | `@classmoji/utils/lti-frame`, `lti-frame-resize`, `lti-keep-in-frame`, `lti-notices` |
| Screens | `apps/webapp/app/routes/lti.*`, `admin.$class.settings.lti*` |
| Platform admin | `apps/admin/app/routes/_shell.ops.lti*` (Ops → LTI) |
| MCP | `apps/mcp/src/tools/lti.ts`, `ltiGradebook.ts` |

## The registry

- `LtiPlatform`: an LMS (issuer, endpoints, `kind` canvas or coursera).
- `LtiInstall`: a client ID and deployment ID on a platform. An owner registers it, a launch proves it, a platform admin approves it.
- `LtiCourseLink`: an LMS course bound to a classroom. Only a launch binds it; a platform admin approves it.
- Partial unique indexes keep one proven install per client and deployment, and one approved link per course.
- Ops → LTI in apps/admin manages platforms, installs (approval), course links (approve, reject, switch off) and Classmoji's tool keys (generate, rotate).

Two switches in code (`lti.service.ts`):

- `LTI_ADMINS_ONLY`: owner setup is open to platform admins only. It gates the setup, never a launch.
- `LTI_CLASSMOJI_ACCOUNTS_READY`: while it is off, Classmoji-accounts mode is neither offered on the bind screen nor approved.

## Owner setup

The surfaces are `admin.$class.settings.lti` (the tab shows only where `ltiOpenTo` allows) and the MCP tools `lti_connections_list`, `lti_install_register`, `lti_install_withdraw`, `lti_course_unbind` and `lti_course_link_update` (`embedded`; `gradebook_sync`, Canvas only).

### Who may use it

- Both surfaces run the shared OWNER gate, then the one rule `ltiSetupRefusal`:
  - the flag, answered as missing;
  - an accepted OWNER (a pending one is refused with `LTI_NOT_ACCEPTED_TEXT`, recorded as `role`);
  - an ACTIVE, non-archived, non-example classroom (`classroom_not_open`, recorded as `feature_off`).
- Writes follow the mutation rule and are refused under View as. The MCP tools are hidden from Ask Moji.
- In a class that is archived or not ACTIVE the OWNER sees its course links and may unlink them, on the web and with `lti_course_unbind`, since a course can serve another class only once it is released. `lti_connections_list` answers `course_links` there with a note. Every other setup action is refused.
- Owner rows are `LTI_CONNECTION`, written by the service for the caller's actor.
- Under View as the two surfaces differ, on purpose. The web screen shows a platform admin the owner's setup read-only and writes a VIEW row (`web:settings.lti.view`). The MCP refuses every LTI setup tool, the list included, to a token minted under View as (`refuseAgentOrViewAs`), as it does the gradebook sync tools.

### What the screen shows

- The screen and `lti_connections_list` list the LTI Advantage permissions an install needs, each with its scope URL and what it is for (`LTI_PERMISSIONS`): scores and line items read only always, line items for gradebook sync, names and roles for the roster.
- They name a linked course by its LMS title beside its course key when the bind launch carried one (`boundCourseTitle`, kept in `bind_launch`). Nothing else of that launch leaves apps/admin.
- The rule of one organization per Coursera course shows only where Coursera is in play (`courseraInPlay`: picked in the form, an install of the owner's, or a course link of the class).
- `ltiLaunchStop` is the one rule for what stops an approved row from above it (the platform off, the install off or not approved). apps/admin and Settings → LTI show it beside the row's state, and `lti_connections_list` as `launch_stop`.
- Turning off a platform, an install or a course link asks first. It says that its launches and scores stop and that open learner sessions end, with no number.

### Registering an install

- A Canvas install is registered with the school's Canvas address (`canvas_host`), typed by the OWNER on the screen or in `lti_install_register`. `registerInstall` checks it with `normalizeCanvasHost`: a bare host name, https implied, no path or port, lower case, at most 253 characters, a public name that is not Classmoji's (`canvas_host_required`, `canvas_host_invalid`). Another kind of platform takes none (`canvas_host_not_canvas`).
- The address is never changed in place. The same owner registering the same install with another address is refused, a racing registration included:
  - `canvas_host_differs`, or `canvas_host_unset` for an install registered with none: both say to withdraw it and register it again;
  - `canvas_host_turned_off` for one a platform admin turned off: it says to ask Classmoji support.
- The registration row says only `canvas_host_set`, never the address. apps/admin shows the address on the install, read only.
- A pending Canvas install with no address proves nothing until it is registered again. The screen says so, and `lti_connections_list` marks it (`needs_canvas_host`). Both read `connectionsForOwner`.
- An owner withdraws only an install they registered, only before its proof launch and while it is switched on (`withdrawInstall`, a DELETE row; `install_disabled` for one a platform admin switched off).
- Pending installs are capped per owner, and on the web per client address too. `request_ip` holds a keyed hash. The MCP applies only the per-owner cap, on purpose: an MCP request comes from the client's own servers, so every user of that client shares its address.

### The Coursera plugin download

- `admin.$class.settings.lti.plugin?link=` downloads the Classmoji plugin for one Coursera course link of the class (`utils/courseraPlugin.server.ts`). Another classroom's link answers as missing and is recorded `other_classroom`. Refused under View as.
- It is a zip of `manifest.json` (the plugin frame's sandbox, and configuration examples naming `/lti/embed` on the webapp's origin and the course link; no macro) and `index.html` (frames only that URL).
- It writes no audit row, since it reads nothing the screen does not show.
- Web only, on purpose: the file is uploaded by hand in Coursera's Plugin Manager, so the MCP has no tool for it.

## Binding and approving a course

- Binding a course is launch-only, on purpose. The launch proves control of the LMS course, so no MCP tool and no web form binds one. Do not add any.
- A bind and an approval need an ACTIVE, non-archived, non-example classroom.
- A course whose link waits for approval says so: a staff launch gets `bind_waiting`, a learner's `class_not_open`.
- A signed-in owner of a class that can take the course gets the bind screen. It names a class of theirs whose link waits (`waitingClassrooms`) and picks it first. Choosing another class deletes their own waiting links of the course to other classes they own, with a DELETE row in each.
- A bind and an approval both lock their classroom's row, then every link of the course (`lockCourseLinks`), before they read or write one. A bind of a course already linked deletes nothing. An approval whose link went while it waited answers `requests_changed`.
- Binding again through another install moves a pending link to the install used and refreshes its `bind_launch`. An approved link never moves (`course_bound`).
- A bind refused for a classroom its screen offered writes ACCESS_DENIED (`lti:bind`) only for `not_owner` and `class_not_open`, and only for the user the screen was issued to (its state names them). A state conflict, crafted input or a post under View as (which never gets a bind screen) records nothing.
- Approvals refuse a switched-off link, install or platform. A course link's approval also needs an approved install.
- A course link's approval deletes the course's other pending links (named in its row) and ends their sessions. apps/admin posts back the requests its page showed for the course (`courseRequestsSeen`: each one's id and last change), and an approval is refused when they differ (`requests_changed`).

## Platform rules

### URLs and calls

- Platform URLs are https on a public DNS name, never a Classmoji host (`normalizeLtiUrl`).
- Every outbound LTI request goes through `ltiFetch`: public addresses only, no redirects, byte caps, and a bearer only to the origin of the URL called, which `lmsCallOrigin` allows. On Workers it goes through `fetch` with redirects refused, as `gitlabFetch` does.
- A platform is Canvas or Coursera (`LTI_PLATFORM_KINDS`, `checkPlatformInput`: any other kind is refused on create and edit), since `/lti/login` can check where only their initiations come from.
- A Coursera platform's issuer, keys URL, token URL and API origin are on coursera.org. Canvas's are free, since schools run it on their own hosts.
- A platform save (create or edit, apps/admin) reads the keys URL first, and writes nothing unless it answers a key set with an RSA signing key. The check is one function, `ltiSigningKeys` (`@classmoji/services/lti-fetch`: at most 50 keys, RSA signing keys only), which a launch's key fetch reads too.

### Which LMS URLs Classmoji calls

- Grade and roster calls go only to a URL from a signed claim, or from the LMS's answer on the host called.
- The URL must be on the install's API origin. For an install on its school's own address outside the platform's pattern, a host the pattern covers is allowed too, since Canvas builds those URLs on the school's primary domain (`lmsCallOrigin`). Each call's bearer goes to that URL's origin.
- Coursera answers tokens on `api.coursera.org` and grade services on `www.coursera.org`, so its platform's API origin is the latter.

### Editing a platform

- An edit form posts back the `updated_at` it was opened with. A platform changed since is refused (`platform_changed`). The row's `changed` is read under the lock.
- The kind and `multi_tenant` (which decides the LMS user keys) are frozen (`kind_frozen`, `multi_tenant_frozen`) once an install of the platform has been proven, or while an LMS user row is keyed by the platform: a classroom or course identity, an `lti` account, a launch block. apps/admin's form shows both as fixed then (`isPlatformFrozen`, the same rule).
- Deleting a proven install (apps/admin, which locks the platform row first) sets the platform's `once_proven` without moving its stamp, so the freeze outlives every install.
- An edit, in one transaction with its audit row, locks the platform row, reads it again under the lock (every decision is made from that read, the refusals included), then locks its installs by id. Then it:
  - moves every proven install's API origin and token URL to the platform's in one statement. A host pattern is completed by the install's pinned host, or, on a Canvas platform, by the install's `canvas_host`, whatever the pattern. There is none when a pinned host does not fit;
  - clears every install's approval when the issuer, auth URL, keys URL, token URL, API origin or `multi_tenant` changes. A session then stands only once an admin approves its install again;
  - ends the platform's launch sessions when the issuer, auth URL, keys URL or `multi_tenant` changes. A token URL or API origin edit deletes none, but it takes the installs' approval back, so their launch sessions end at their next read and launches wait for an approval;
  - moves the platform's `updated_at`. That is the stamp (`platformStamp`) every process keeps its cached platform keys and access tokens under, so nothing cached before an edit is used after it.
- The edit's platform row carries counts and at most `PLATFORM_EDIT_AUDIT_IDS` install ids of each kind.

## Tool keys

Classmoji signs with its own RS256 keys (`@classmoji/auth/lti-tool-key`, table `lti_tool_keys`).

- The private half is sealed under a key derived from `BETTER_AUTH_SECRET`. The public halves are at `GET /lti/jwks.json`, never in better-auth's `jwks`: an LTI key is refused as an access token signer.
- The first key can sign at once. A rotation's key is published at once and can sign after `TOOL_KEY_CACHE_WAIT_MS` (`signs_from`), when the older keys retire (`retired_at`). A retired key stays published for that long again. Nothing signs with a key past `retired_at`.
- The next key made, or the next pick of a signing key, deletes the private half of a key past `retired_at`, through one helper, `dropRetiredPrivateHalves` (`@classmoji/services/lti-tool-key-retire`). `GET /lti/jwks.json` and the admin list write nothing.
- A key sealed under an earlier `BETTER_AUTH_SECRET` does not open: it counts as unable to sign and shows "Cannot sign". After rotating the secret, make a new key (Ops → LTI → Tool keys), which signs at once as no current key can.

## The launch

### Step 1: `/lti/login`

The platform's OIDC initiation. `redirect_uri` is always our fixed `/lti/launch`.

- It sets a signed `__Host-` state cookie per login (`SameSite=None`, 10 minutes, at most five) and redirects to the platform.
- It takes only a POST, never a GET, whose `Origin` is one of the platform's own pages (`initiationOriginAllowed`):
  - Coursera's site, not its plugin host;
  - for Canvas, the origins the client's proven installs pinned. A client with no pin takes exactly `https://<canvas_host>` of an install of it awaiting its proof launch.
- Anything else is refused as `initiation_origin` before a state is made. The notice is:
  - from another https page of a Canvas platform, `other_address` (Classmoji was set up with a different Canvas address, which the notice does not name), or `register_again` when the client's only installs await their proof with no address (`clientHasNoAddress`);
  - else the generic one.

### The unconfirmed Coursera login

Safari sends `Origin: null` for Coursera's form in a tab opened from a page whose referrer policy is `no-referrer` or `same-origin`. So a top-level Coursera POST whose `Origin` is exactly `null` is taken unconfirmed (`initiationOriginAsks`). Framed, it is refused.

- Once verified, its launch is refused with the continue step's notice when no session could change it (`launchBeforeAsking`: `decideLaunch` for a browser with none, writing nothing; a class not open to learners, a blocked key).
- Otherwise it opens nothing (no session, enrolment, pairing, endpoint or proof) until the browser answers "Continue as <name>?" (`confirmPage`, never framed). That holds alike before a staff launch, a bind, a proof and deep linking.
- The name is the token's `name`, else its given and family name (`launchDisplayName`). Format characters and controls other than white space are removed (bidi controls and zero-width spaces among them; the soft hyphen and the zero-width joiner and non-joiner are kept). White space is folded to one space, and the name is cut to 80 characters. It sits in a box that isolates its direction.
- The page names the class the course link opens when the decision leads past every notice, else the LMS course title. A deep linking request always shows the course title.
- The launch is kept as a `confirm` state bound to its Lax [ticket cookie](#the-ticket-cookie) for 10 minutes. The answer is posted from that page to `/lti/confirm` (`handleLtiConfirm`, a same-origin post only).
- The first answer replaces the state with a mark of where it went, so the same browser's later post of it (a double click, two at once) goes there too, whatever it says.
- Continue stores what a confirmed launch would (its ticket, or the picker's state), sends the ticket cookie again with its full lifetime and goes on to it. "Not me" opens nothing (the `not_me` notice). A state that is gone, or another browser's, gets the expired notice.
- The question and each first answer are logged as a code (`[lti] launch unconfirmed: asked`, `continued`, `not_me`).

Referrer policy: Safari gives a new tab the policy of the page that opened it, and every page later loaded there that sends none of its own keeps it. Coursera's pages send none; Canvas's send their own. So these send `Referrer-Policy: strict-origin-when-cross-origin`: Classmoji's pages that open a new tab (`openTabPage`, the plugin card, the pages app's no-session reader page), `/lti/notice`, which opens no tab, and the deep linking response page, whose form posts to the LMS. Boxed class HTML (`apps/content`) sends `strict-origin`: its signed path goes to no host, the content host included.

### Step 2: `/lti/launch`

- It verifies the id_token: RS256 against the platform's keys, `iss`, `aud` (our client ID and no other), `azp` (our client ID when present), `exp`, `iat`, nonce and deployment.
- The keys are fetched only through `ltiFetch`. They are cached per keys URL, used by a platform only if fetched after its last edit, and fetched again after an hour or for an unknown key or a failed signature, at most once a minute per URL, except for the one fetch a platform edit needs.
  - A launch with no keys it may use joins the fetch under way. One whose key is not in its keys while no fetch is allowed waits for the last fetch and is checked once more with its keys, so a class launching as a key changes shares one fetch.
  - While they cannot be read (no connection, a timeout, a 5xx, a rate limit's 403 or 429, a redirect, a page) the cached keys are used until they are four hours old. Then every launch is refused (`keys_unreachable`) until the platform answers. A launch signed with a key they do not hold gets that answer from the start.
  - An answer that they are gone (JSON with no usable key, a 404 or a 410) withdraws the cached keys: they are used for the rest of their hour at most, then launches are refused (`keys_unreachable`) until it gives some. They are not dropped at once, because a launch token with a made-up key can cause that fetch.
- It uses the nonce once, stores a two-minute ticket bound to a Lax [ticket cookie](#the-ticket-cookie), and sends the browser to `/api/auth/lti/continue`.
- A key claim over its column's length (`sub`, `context.id`, the deployment id, the platform guid, the resource link's id) refuses the launch. Nothing is cut.
- The claims carry the platform stamp the token was verified under (`platformStamp`). The enrolment and an install's proof launch refuse (`expired`) a launch whose platform was edited since, whichever state carried its claims. A staff launch so verified refreshes no endpoint.
- The claims carry the time they were verified (`verifiedAt`). `decideLaunch`, the staff landing and every open refuse (`expired`) claims verified more than `LAUNCH_CLAIMS_MAX_AGE_MS` ago (90 minutes). That is past the longest chain of launch states: the launch's ticket and frame check, a handoff to a new tab and its ticket, then Join, link, staff landing and Join.
- Claims and login hints never reach a log line: the webapp's production server (`apps/webapp/server.ts`) logs paths without their query.
- A launch over its rate limit gets the `busy` notice, in the LMS's frame where the launch is framed ([Notices in the frame](#notices-in-the-frame)). A login or launch past its address's limit is refused before anything of it is checked or used up, so the same post works later. The launch limits (in `LTI_LIMITS`) count in fixed one-minute windows, set for a lecture hall on one address: 600 logins and 600 launch requests per address (`/lti/launch`, `/lti/confirm` and `/lti/resume` together), and 3,000 launches per install.
- The steps after it (`LTI_STEP_PATHS`: continue, "Continue as", Join, the staff landing) each allow 1,200 a minute per address (`step_ip`), twice the launch limit, since a launch may reach a step in a later minute than the one it was let in. Past it they answer the `busy` notice (continue shows it in the LMS's frame where the launch is framed) and keep the launch's state for the next try. A request with no well-formed state id, or no ticket cookie for it, gets the `expired` notice and is not counted. better-auth's own limiter is off for these paths. The link screen's steps and the bind keep its default, and its email sign-in and sign-up have the limits every email sign-in has (`packages/auth/src/emailSignInLimits.ts`).

### The ticket cookie

Every ticket and screen state of a launch (bind, Join, "Continue as", staff landing, the picker, the unconfirmed question) is bound to the browser by a random value, the binding, which only that launch's ticket cookie holds (`packages/auth/src/lti/cookies.ts`). The state stores its HMAC, and `readState` compares it.

- Each launch has its own cookie, so launches opened at the same moment in one browser each finish: two LMS tabs, or two Classmoji items in one LMS page. The cookie is named for the binding's public mark (`bindingMark`, 8 hex digits), which the ids of its states start with, so a step finds the one cookie its state is bound to and reads the state with that one alone. The mark opens nothing: a ticket's address is no use in another browser.
- The cookie also carries a keyed hash of the LMS user (`ticketPerson`). A launch by another LMS user in the same browser ends the cookies of the one before it, so their open tickets and screens stop working.
- A browser keeps at most ten (`MAX_TICKET_COOKIES`), each for ten minutes. The oldest end first.
- An unframed launch post is cross-site and carries none of these Lax cookies, so the next step that does carry them does the ending (`staleTicketCookies`): the continue step, the picker, or either answer to "Continue as <name>?". A question left unanswered ends nothing. So ten is not a hard bound: a browser may hold more until one of those steps.
- A launch that waits on a page first (that question, the picker) takes one of sixteen names, so a page that opens launches again and again piles up no more than that.

Known limits:

- Ending goes by person, whichever launch is newer: a step of an earlier launch ends the cookies of another person's later one.
- Two waiting pages may share one of the sixteen names. The later one then ends the earlier.
- Of more than ten items launching at once from one page, those past ten end.

### The proof launch

- A Canvas install's proof launch needs its signed return URL's host to be the install's `canvas_host`, else the `wrong_address` notice (`register_again` for a pending install with none).
- It pins the install's API origin from that address (`provenApiOrigin`): `https://<canvas_host>` on a Canvas pattern platform, the platform's own origin otherwise.

### Step 3: `/api/auth/lti/continue`

`decideLaunch` picks one outcome.

- **A notice.**
- **The owner's bind screen.**
- **A staff member's way in** (`staffLaunchPath`), by their highest accepted role there: the item the launch names, in their own section. A STUDENT gets the learner's landing, anyone else the student home. Signed out, they go through sign-in and back to `/api/auth/lti/staff-landing`, whose address carries an opaque state bound to the launch's cookie, never an item's id.
- **"Continue as …?"**: the browser holds someone else's full session, which is never swapped silently.
- **The learner's confined session** ([below](#the-confined-session)).

How it treats the sessions the browser holds:

- Each cookie jar has its own session. Inside the LMS frame the browser's session is the frame's session cookie alone, and the first-party cookies sent beside it are not read. Elsewhere it is read from every token cookie the browser sends under better-auth's cookie name, a full session before a launch session, so a full session sent beside a launch session is asked about.
- Another learner's launch session the browser holds, in the LMS page's frame or not, is ended without asking: the LMS has just vouched for this learner.
- A relaunch whose jar holds the same learner's live launch session of the same course link refreshes that session. It keeps the row, so its frame copies stay. It gets a new token, so the old one stops working, with the relaunch's address and agent, and its expiry and its copies' move forward. The session is the first such one among those the jar sends, matched by the token it was read under, so of two relaunches at once one refreshes it and the other opens a new session. It is never a test student's, a frame copy, a link session or one viewed as.
- A session that got its token less than two minutes ago (`RELAUNCH_KEEP_TOKEN_MS`, as long as a ticket lasts) is kept with its token and expiry instead. So of two launches at the same moment, the second does not sign out the requests the first has under way. That includes a test student's session when the same person acts (`lti_acting_id`).

Student View:

- A Student View launch in a browser signed in as the class's accepted OWNER, TEACHER or ASSISTANT keeps that sign-in and lands as their staff launch does. This is decided before the learner's checks, under the staff entry rule (`canEnterClassroom` with their role: a LOCKED or archived class with no test student opens to them too). The new tab of a framed Student View does the same.
- That new tab's landing carries a note naming why Student View did not open there (`withStudentViewNote`, `STUDENT_VIEW_NOTES`, `@classmoji/utils/lti-notices`): the browser kept no cookie in the frame, the class is not open, the course link is not set up, or ask the instructor. The staff layout shows it in its banner. A deck's lands as a launch naming no deck.

### Setup and the `/lti` screens

The root loader's `accountSetupRedirect` leaves every `/lti` screen alone, since it would drop the launch. Each screen decides itself (`ltiSetup.test.ts` lists them).

- None asks for a git account.
- The bind and the deep linking picker send a person with no confirmed address or no name to registration and back, and refuse their post.
- The link screen confirms an address by its own code.

## Who a launch enrols

- A learner launch on an approved link pairs the LMS user key with one account. On an LMS-only link that is a launch-only account (`users.lti_created_at`, no email, no git login, an `lti` Account), made on its first launch.
- It becomes a STUDENT of the link's classroom (audited `CLASSROOM_MEMBERSHIP` CREATE, tool `lti:launch`).
- A launch never grants a staff role. Any Instructor role makes a staff launch, its sub-roles (Teaching Assistant included) too.
- A launch with no course role at all is refused as `no_course_role` in `readLaunchClaims`, before anything is written or refreshed, with its own notice (`not_enrolled`). That is no context role and no Instructor sub-role: Canvas launches a concluded enrollment with only `system/person#User`.
- Every learner the LMS vouches for gets in. A platform admin's approval of the install and of the course link is the only list.
- A Canvas launch whose `masquerading_user` custom field is expanded (an admin's "Act as") is refused with its own notice (`act_as`: stop acting, then open the class again), unless it is a Test Student's Learner-only launch (Student View).
- A Canvas launch without that field is refused as `no_act_as_field`, for instructors and learners alike, since it is read before roles. Its notice (`misconfigured`) tells whoever teaches the course to add the field shown under Settings, LTI, and anyone else to tell their instructor. Opening it again fails the same way.

Which classrooms a launch opens:

- A launch opens a classroom by the app's entry rule (`canEnterClassroom`, `@classmoji/utils`), the one the gates read.
- An UNPUBLISHED one opens only to an accepted OWNER's staff launch, refuses every other launch (`class_not_open`) and ends its launch sessions.
- A LOCKED or archived one opens to its members only (`classroomTakesNewcomers`; read-only when LOCKED, by its mutation gates), as the join link refuses those classes. A learner with no STUDENT row there (a pending one counts, and is accepted) gets `class_not_open`. Nothing is made for them, the test student included. The sessions already open stand.
- A signed-in browser refused so gets one ACCESS_DENIED `class_not_open` row (`lti:launch`), as a bind refusal does, only when the person refused is its own user: a staff launch's, or the user a learner launch opens. Another person's launch in that browser, or a Student View refused for the test student, records nothing for the browser's user.

## Launch-only accounts and learners with no git account

- A launch-only account gets no session but a confined one (or a platform admin's View as) and no Account but `lti` (`session.create.before`, `account.create.before`).
- These refuse one (`LaunchOnlyRefusal`): accepting a staff invitation (they get no card for one, and the invitation stays open), the roster add, both student invite claims, `update-school-id` and every address writer. `ClassmojiService.user.update` refuses them an address or a school id.
- `/unlink-account` removes only sign-in accounts (password, Github, Gitlab), never a user's last one (`unlink-account-keeps-sign-in`): better-auth counts every Account, the LMS ones included.

### Repository work

Repo creation, the release job, Sync, Publish (web and MCP `repo_publish`) and a student joining the git organization (`activateMembership`, for that one student: `userId`) read students through `classroomMembership.findStudentsWithGitLogin`.

- It leaves out, in the query, anyone with no git login on the classroom's provider: a launch-only learner, and on a self-managed Gitlab anyone with no account on that server. Its `login` is the username there. Thousands of such learners cost those tasks one read and no provider call.
- A Gitlab classroom's Publish counts the students with a git account but none on its server (`countStudentsWithoutGitLogin`) for its "no Gitlab account connected yet" note.
- A team of learners only (members, none with a git account on the classroom's provider: `team.findTeamIdsWithoutGitMember`) owns no repository: repo creation, the release job, Sync and Publish pass it over. An empty team gets one. The teams of such a repository get repos through Sync once someone with a login joins them.
- The release job publishes a repository nobody can own by itself, with the usual notices, and releases its due assignments in the same run, with no repos. That is an INDIVIDUAL one whose students have no git login on the classroom's provider, or a GROUP one whose tag's teams are all learners only. It does so only in an ACTIVE, non-archived classroom: a locked or archived one keeps such drafts parked, as does a GROUP repository whose tag has no teams yet.
- A repository's publish and unpublish notices go, on every surface (Publish on the web, MCP `repo_publish`, the release job), to the accepted students with a git account at all. `setPublished` reads `notification.getRepositoryNoticeRecipients`, whose filter `HAS_GIT_ACCOUNT` is the one `countStudentsWithoutGitLogin` counts by. A learner with no git account gets none. A student whose account is on another Gitlab server than the classroom's gets it: the notice prompts them to connect.

### What such a learner sees

One rule, `assignmentNeedsGitAccount` (`@classmoji/utils`), covers every student screen and MCP read. Each repository assignment shows its title, dates and that it needs a Github or Gitlab account, with no repository, issue, team, extension or material link.

- Web: `withRepoAccess` rows, the Modules page, the dashboard (daybook cards, Recently viewed), the Assignments page's "Next due", and the calendar: its deadlines and the assignments linked to an event (`getClassroomCalendar`; `resourceDestination` gives such a link nowhere to go). Regrade requests lose their link to the git host. The weekly summary never asks for that work. When there is nothing else to report it says what the work needs, after any work the learner can do.
- MCP: `list_modules` and `list_repos` answer NEEDS_GIT_ACCOUNT with `url` null (SCHEDULED until it opens). `list_repos`, `my_grades` and `my_regrade_requests` give no issue link. `my_recently_viewed`, calendar deadlines and an event's linked assignments carry `needs_git_account`. A team's grades and submission stay readable.

### Staff screens

Staff screens name a learner with no git login by user id.

- People-page paths use `memberPathKey`. MCP `team_members_add` takes `user_ids` (more than 100 is refused) and `team_member_remove` takes `user_id`. A team set's create adds every member by id.
- The team picker takes `userIds`: at most 100 a time, the rest left out and counted in the answer, a person named by id and by login counted once. Same-named students are told apart by login, else email, else the start of their id.
- MCP `get_roster` pages by user id (`cursor`, `limit`, `next_cursor`; `count` is the total).
- An avatar with no login to hash is coloured by user id (`avatarSeed`, `@classmoji/ui-components`).
- An id outside the classroom is refused before any read. Removal by id also takes someone still on the team.
- Someone with no account on the classroom's git server joins and leaves a team in Classmoji only (`noGitAccountUserIds`), with no provider call. The filter is `gitAccountFilter` (`@classmoji/database`): a username from another Gitlab server may be someone else's there.
- The gradebook CSV's `User ID` column is the Classmoji user id.

### Removing one

- A launch accepts its student without any git step, so that alone does not count as having joined the Github organization (`enrolledByLaunchAlone`, which reads the membership's `enrolled_by_launch`).
- The launch sets that flag only on a STUDENT membership it makes. One that was there, pending or not, is a roster add's or the invite link's, and its student leaves like any other.
- It does not set it for someone with another unflagged membership in the same git organization, in any role, a pending one included: that class may have brought them into the organization. Two kinds do not count: a STUDENT membership of a class whose students need no git account (its staff take the git step), and any in a class they own, whose creator's rows are made with no git step.
- A git step that did something (`joinGitOrganization`; not the accept of a student who needs no git account) and `activateMembership` (Github's `member_added`, on Gitlab the activation), an accepted membership included, clear it in every class of that organization (`clearLaunchEnrolment`). The second covers a launched student with no git step of their own: adding them to a team of the class invites them to the organization, and so may its owner by hand. The launch and the clearing take one lock (`lockOrganizationUser`). In `activateMembership` a clearing that fails is logged and the run goes on: the student's classes and repos matter more, and all it costs is that they stay in the organization after a removal.
- A learner with no Github account has no Github step at removal, and no `provider_skipped` code.

## The confined session

A launch's session (`sessions.lti_classroom_id`): 12 hours fixed, a token cookie without Max-Age plus `dont_remember`, never a cookie cache.

### Cookies

- Opened in a new tab, its two cookies are `SameSite=None; Secure` with the cookie Domain, so it reaches the pages and slides hosts too (`launchSessionCookieAttributes`, on the launch's set and on every re-set of the global after-hook). Opened inside the LMS frame, it is the [frame session](#the-frame-session-cookie).
- Every other session's cookies stay `Lax`, a link session's (the link screen's sign-in) included. Over plain http (local dev) they stay as better-auth writes them.
- So another site can send it. `getAuthSession` counts it on a request another site started (`Sec-Fetch-Site: cross-site`) only for a GET or HEAD page or frame navigation. Where the browser sends no `Sec-Fetch-Site`, a request other than GET or HEAD counts only with no `Origin` or one of our own (`crossSiteRefusesConfined`, `packages/auth/src/lti/crossSite.ts`). A refused request reads as signed out and ends nothing.

### Who may read it

- `getAuthSession` returns it only to a caller that passes `allowConfined` (the classroom gates and the student-side readers). Everywhere else it is no session.
- Each read is live (`liveConfinedSession`: the row, its link, install and platform on, no staff powers anywhere).
- The gates admit it in its own classroom only, as STUDENT (`confinedRoles`). Its user is redacted (id, name, image) and its Github token is null.
- In its classroom it hands in, comments and reads its own work through the same routes as any student, while it stands. A signed upload address it was given lasts out its 15 minutes, but nothing is handed in without a live session.

### better-auth paths

The `lti-confined` rule reads every session cookie the request carries. It allows only:

- `/get-session`, redacted: the session's ids, times and its `lti_classroom_id` and `lti_course_link_id` markers, and the user's id, name and image. A link session's answers null;
- `/sign-out`;
- the LTI endpoints (`LTI_ENDPOINT_PATHS`).

A sign-in path ends it and runs signed out. A provider callback is refused and ends nothing.

### Connected apps and the MCP

It connects no app, and neither does a link session or a frame's copy. Each is refused by what the session is, whichever request or dispatch carries it. A rule about confined sessions reads the session acted on (`lti_classroom_id`), not only the request's cookie: a response may set a session its request did not carry.

- `/oauth2/authorize`, an approving consent and `/oauth2/continue` judge the request's session in progress, its cookie cache and its row (`applyAppConnectionRules`).
- The LTI endpoints, and a sign-in naming the link screen, refuse a body that carries `oauth_query` (`refuseOAuthQuery`). oauth-provider keeps that query from any request and resumes it for the session the response sets. So a new endpoint that opens a confined session joins `LTI_ENDPOINT_PATHS`.
- `/oauth2/token` issues nothing for a code or refresh token bound to one (`refuseConfinedGrant`, `invalid_grant`). The consent page refuses it.
- apps/mcp refuses a JWT whose `sid` names one, or whose user is a launch-only account.
- Its MCP use is Ask Moji's and the quiz agent's per-turn token, minted for the confined session (`confinedSessionId`): STUDENT in that classroom only, ended with the session. Each quiz and Ask Moji turn is admitted only while that launch session stands (`grantSessionStands`).
- That token is refused every tool that names no classroom except `CONFINED_UNBOUND_SURFACES` (`apps/mcp/src/mcp/registry.ts`). `whoami`, `my_classrooms` and `classmoji://me` answer a confined viewer no git login. Ask Moji's token reads a hand-in (`my_handin`, `handin_comments_list`) and changes nothing.
- The token's row (`mcp_internal_tokens`: `confined_session_id`, `confined_classroom_id`) holds only while that session stands (`liveConfinedSession`). A token refused because its launch session does not stand ends that session's row, never a link session's.
- So a launch-only learner has no MCP client of their own, on purpose: the MCP parity exception for LMS-only links.

### When it ends

- Its link, install or platform is switched off or unbound, its membership is blocked, or someone signs in on that browser: each deletes the rows and bumps the session epoch.
- Its membership removed, a staff role granted, its classroom unpublished or its install's approval taken back (a platform's token URL or API origin edited) ends it at its next read, which is live and deletes the row.

### On the Lexicon page

A launch session is a student of its own class in the lexicon, on every surface (the Lexicon page and its APIs read it, and `lexiconViewer` takes its classroom), and no member of any other. It reads every term, ticks its own "Know it" and never writes a term. A frame copy reaches the page as it reaches its pages.

- The pages root admits it on `/:classroomSlug/lexicon` only when the address names its own classroom. The route is the one React Router matched, its slug as the route reads it: any case, escaped letters, a trailing slash. A slug holding a NUL or over 2000 characters names no classroom and is not looked up.
- It is no session on another classroom's Lexicon page, or one whose classroom cannot be read, as on another classroom's page (looked up by the decoded id the page route reads) or page index, and under a slug that names no classroom. For the index, or an id that names no page, the root looks the address's slug up for a launch session only.

## Classmoji-accounts mode

`classrooms.lti_learner_accounts = 'classmoji'`, `canvas` platforms only: learners link their own Classmoji account.

- The mode is set only by a bind. The OWNER picks it on the bind screen of a class with no mode and no pending link (offered once `LTI_CLASSMOJI_ACCOUNTS_READY` is on), and the link's approval sets it. No screen or tool changes it.
- A key has at most one launch-only (`lti`) and one linked (`lti-linked`) Account. A launch reads only the one its classroom's mode names.
- The classroom pairing is `lti_classroom_identities`. A cleared `user_id` means undone: the next launch links again.
- Nothing moves work or grades between users.

### The link screen

`/lti/link`. A launch with no pairing there gets a link state (30 minutes) and a `__Host-` nonce cookie (Lax).

**The link session.** A sign-in whose `callbackURL` names that state's link screen (password; Github or Gitlab through the OAuth state's `serverContext`) makes a *link session*. Its row is stamped with the classroom, course link, LMS key and an HMAC of the nonce (`lti_link_nonce`), and expires with the state. Every session reader refuses it (`liveConfinedSession` and `/get-session` answer null, and the `lti-confined` rule refuses every other better-auth path). Only the link endpoints read it.

**The sign-in path.** A `link` code to the account's verified address, made under that state, then the confirm, pairs, enrols and opens the item. A provider sign-in there makes no new account. A refused provider callback there (expired, no account uses that sign-in, any other) redirects back to the link screen with a fixed `error` code it shows as a message (`linkCallbackRefusal`, in `hooks.after`), with no session and no Set-Cookie.

**The create path** (an email sign-up there, no session):

- It records the typed address and the account that sign-up made (`user.create.after`), or the unfinished password-only account it found there and stripped of its password. One `link` code to it verifies the address, finishes that account and links it.
- Either account is finished only if nobody has used it: never signed in (`first_sign_in_at`), no session, membership, OAuth consent or token, internal agent token, Gitlab connection, subscription or Stripe customer, checked again under the user's row lock. A stripped account also has no sign-in method at all.
- The finish ends any app or Gitlab connection in the same transaction and sets the name the sign-up typed.
- An address an account opened by Github, Gitlab or an LMS login holds unconfirmed gets a code too. The right one moves it to a new account (`addressProof.ts`), which is finished and linked. Its id is stored on the link state in the move's transaction, so a new code finishes it when the finish failed. When Github or Gitlab opens classes on the old account, the screen says so once before it opens the class (`classesWith`).
- No other unverified account at that address is sent a code or finished there.
- The code step's answers are the same whether or not an account holds the address. The send reads the account and sends its code after it answers, without awaiting either. The verify checks the code (against the account the state's sign-up made or found) before it reads the account. A right code for an account that cannot be finished by then ends the link (`address_taken`).
- The create form's email box starts with the launch's LMS address on the first signed-out load only (the state's one-use prefill mark).

### Whose LMS login it is

`linkAskFor`, `ltiClaims.ts`. A new way to link goes through the same check.

- Linking asks nothing when the LMS login's email is the Classmoji account's own verified address (case ignored) and the login names the user the token does. A Canvas login's signed state keeps an HMAC of its `login_hint`, compared with the LTI 1.1 user id in the token (`loginNamesUser`; `loginMatches` in the claims, through a frame, a handoff and the Join screen).
- Otherwise nothing links until the learner types, on "Link these accounts?", which shows both accounts:
  - the LMS login's email when it is another address;
  - its name when the login does not name the token's user or the LMS gave no email;
  - both when both hold.
- `askAnswered` takes an email in any case, and forgives a name's case, accents, spacing and punctuation. With no email from the LMS, the page and both emails say so beside the name.
- The sign-in path (password, Github, Gitlab) posts it as `typed` with the confirm. The create path asks `/lti/link/name` about the new address before its sign-up, which is refused for an address not answered for. The step that finishes the account asks again of the address its code proved. A wrong answer asks again.
- "This isn't me" (`/lti/link/cancel`) ends the link as a final refusal does.
- A launch whose token gives neither a name nor an email, or only an email under a login that does not name its user, never links (`linkIdentityRefusal`; the `no_identity` notice: the Canvas tool's privacy level has to be Public). Nor does one whose `email` claim is not a plausible address (`isValidEmail`, shown whole), whatever the name: the `unusable_email` notice.
- The code's email and the notices of a new link name the LMS user (name, email; bounded, escaped, its own quotation marks taken out). The notice always goes to the account's address, and once to the launch's email claim. Each says where to undo it: the account page's Connected accounts, or "This isn't my account" in the account menu of a launch from Canvas. Only the claim's copy is capped, per key and per address.

### Checks on every link step

- Every link step runs the launch's branches again (`linkStillLeads`), and the confirm enrols under the launch's locks (`openLaunch` with `pairWith`). Refused: a launch-only account, and an account with another LMS identity in the class.
- In a LOCKED or archived class the link screen offers sign-in to an existing account only: the sign-up, code send and verify of the create path are refused. The confirm links only an account with a membership row there (`class_not_open` otherwise). Join enrols no one there, and a linked account with no STUDENT row gets `class_not_open` in place of the Join screen. A linked staff user goes on as staff, as anywhere.
- The create path's finish and Join's "This isn't my account" check the platform stamp, under the platform row's lock, before they write (`expired`).
- A wrong code at `code/verify` keeps the link and the screen asks again (`final: false`). Each code checked counts toward the limits on tries. A code dies after five wrong tries and then answers as wrong until a new code is sent.
- On the sign-in path the user's and the IP's limits end the link once reached (`too_many_tries`). On the create path they answer as a wrong code, and only the LMS key's `link_create_verify` (every verify counts) ends it.
- Every other refusal of a link endpoint ends the link: the state, its link sessions and its cookie. The learner opens the class from Canvas again. A request naming a state its cookie doesn't hold ends nothing.
- View as never reaches the link flow. A sign-in or sign-up naming the link screen, the code send and verify, the confirm and the link screen's loader each refuse a browser any of whose live sessions is View as (`requestViewingAs`; an expired row is no session). A View as session is never stamped as a link session. `confinedSessionReaders.manifest.test.ts` pins the endpoints.

### The Join screen

`/lti/join`: the key's linked account is not yet in the class.

- It joins only after the screen names it (masked: `ltiMask.ts`) and says what its staff will see, and only that account. A Join (the learner's, the staff one, and the Join after "Continue as …?") whose key was linked to another account meanwhile enrols no one (`expired`; `openLaunch`'s `expectUser`).
- "This isn't my account" there deletes the key's `lti-linked` Account (audited) and shows the link screen. The Join state holds the launch's claims for its ten minutes, its LMS email included, since that link screen needs it.

What happens to the session the browser holds:

- Anyone else's full session is asked "Continue as …?" first, naming the masked account. Continuing joins, then ends that session.
- Another learner's launch session is ended by the Join itself, without asking.
- The same user's full session is kept when it opens the class (`ownSessionOpens`: they have a Github or Gitlab account, or the class's students need none). When it does not, a launch and a Join ask "Continue as …?" too (`own`: the screen says the class needs a git account unless it is opened from the LMS). Continuing opens a launch session and ends that sign-in. An ordinary session with no git account opens no such class, launched or not.
- Continuing decides the launch first. It signs nobody out when the launch is refused, when that sign-in opens the class by then (it is kept), or when someone other than the person the screen asked about is signed in (`expired`).
- The link screen tells a browser that holds a full session that continuing ends it.
- Apart from that kept session and a refreshed one, every open (a launch, Join, the link confirm and the create path's one step) ends the session the browser holds, and every launch session its own cookie jar sends, before it sets the new one. Inside the LMS frame that jar is the frame's, elsewhere every first-party token cookie. A frame never ends a first-party session, nor a new tab the frame's. "Continue as …?" and a staff launch do the same. A session that fails to end is reported (`lti.session_end`) and the open goes on.

### A linked user with staff powers

- A linked user who holds a staff role anywhere never gets a launch session. They land in their own full session, else after a normal sign-in through `/api/auth/lti/staff-landing`, which lands only that linked user (anyone else gets `signed_in_as_other`). The same holds after a staff user's link confirm.
- Holding a role in the class (an accepted one, or a pending staff one), the class opens on the launched item by that role (`staffLaunchPath`).
- Holding none (no membership, or only a pending STUDENT one), they get the Join screen in that full session (`staffJoinOffer`; a class that takes no newcomers: `class_not_open`). Join adds their STUDENT row as a learner's Join does, with the same audit row and no session, and lands them as that role. "This isn't my account" there removes the key's link to them, as a learner's does, unless the key pairs with them in that class already. Neither choice is taken under View as.
- Any launch whose browser already holds the paired user's own full session keeps that session. Its account menu has no "This isn't my account": it is their own session, and the account page's "This isn't me" does the same.
- An open staff invitation is no role. Until it is accepted, whoever it was sent to launches as anyone else does. A launch session of theirs ends at its next read once they accept.

## Undo and "This isn't my account"

### The learner's report

"This isn't my account" unlinks the pairing, deletes the key's `lti-linked` Account when it names that user, and sends the classroom's OWNERs a bell notice. Allowed in a LOCKED classroom.

- Where it is: the account menu of a launch into a regular account, or the account line above the page in such a launch of an embedded course link, in the LMS's frame or in its own tab (`/lti/report`). "This isn't me" on the account page's linked identity does it for every classroom.
- The webapp's opens a dialog that posts the confirm. The slides deck's link opens a confirm page and carries a token bound to the launch (`reportToken`, `@classmoji/auth/lti-report`: an HMAC of `ConfinedSessionInfo.launchId`, which a frame copy shares with its source). The page refuses a load without it. The confirm posts from that page, in the frame too, where the answer is a page the LMS may frame.
- Both ask the person to type `unlink` (`REPORT_CONFIRM_WORD`, `@classmoji/utils/lti-notices`). One rule, `REPORT_CONFIRM_PATTERN`, is the page's `pattern` and the server's check. The post is refused without it.
- Web only, on purpose (an MCP parity exception). The person acts in their own browser, on the launch it holds or from their own full session on the account page, so an agent never disowns an account for its user.

### The staff undo

`ClassmojiService.ltiPairing`, never under View as.

- Who: the classroom's accepted OWNER (a pending one is refused, recorded as `role`) on the Students page or with MCP `lti_pairing_undo`, or a platform admin in apps/admin (every classroom, also deleting the key's `lti-linked` Account).
- `lti_pairing_undo` is hidden from Ask Moji, and its `remove` needs `confirm: true`. `get_roster` marks the OWNER's undoable rows `lms_linked`.
- While `LTI_ADMINS_ONLY` is on, the OWNER's undo, web and MCP, is not limited to platform admins as the setup tools are. It is the remedy for a wrong link, and a Classmoji-accounts class has pairings only once a platform admin approved its link.
- It clears the pairing, deletes that key and user's course identities and grade targets in that classroom, and ends its launch sessions there. Memberships, work, grades and the user's removal block stay: no undo or report lifts a block.
- It also deletes the key's block rows written for that user, so the account the key is linked to next is not blocked for them (`key_blocks_cleared`). The learner's report keeps them.
- A launch-only account's pairing is never undone.

## The removal block

Removing a student writes launch blocks first (`ClassmojiService.ltiBlock.writeBlockForRemoval`, under the launch's locks), ending their launch sessions in the class at once.

### What it writes

- One row on their account, and one on each LMS login linked to it in the class (`linkedKeys`): the key it pairs with, and the logins staff matched to it on a course roster, a match the sync has since set aside included. Never a login linked to someone else.
- Each person's removal writes its own rows, so letting one back in frees nothing of another's. Removing them again renews the rows' date, which older invitations are held against.
- The block is audited (`STUDENT_ROSTER` UPDATE, `launch_block: 'written'`) before the removal run starts, and stays if the run fails.
- When staff say whose a roster row is, or that it is no one's, its login is freed for a removed student no other row of the class names for it (`freeUnmatchedKeyInTx`; `key_blocks_cleared` on the change's row). A row made again is included, and so is picking the same student again. Never freed: a login a launch proved is theirs (paired here, or linked to their account from any class), nor the student's own account.

### What it stops

- It blocks that account and those logins, not the person, and the copy says so. Someone still in the LMS course could join with a new account, so they are removed there too. That is said only in a class with a course link (`hasCourseLink`). A class with none says a new account could join by the class invite link while it is on.
- A launch by either enrols no one, and the class invite link refuses them.

### Who it covers

- The owner's student view is never removed (`test_student`). The block write refuses it before any change, for the Students page, MCP `roster_remove_student` and the undo's "remove" (`not_removable`).
- A member of the teaching team (any staff row, one whose git step is not done included: `staff_member`, `studentRemovalKind`) removed as a student loses only their STUDENT row and keeps their staff role. They get the block all the same, and "Removed students" lists them as on the teaching team.
- A block has no effect while its user holds a staff row in that class, one whose git step is not done included. `isBlocked` is the read a launch, the link screen, the invite link and every read of a launch session make.
- Once their last staff row there goes the block applies, whichever role was removed first, until the owner lets them back in. Removing a staff role writes nothing again.
- When removing a staff role makes a waiting block apply (no staff row left beyond the ones that leave with it: an OWNER role takes its ASSISTANT row), the web Staff page and MCP `staff_remove` (`launch_block_applies`) say so. They also say when their STUDENT row is there because the removal as a student never finished (`still_enrolled`; `staffRemovalAppliesBlock`).

### Lifting it

- Only the OWNER lifts one: "Let back in" on the Students page, MCP `roster_block_lift` (hidden from Ask Moji, refused under View as), or adding the student back (the roster add, or claiming a roster invite sent after the removal; an earlier one claims nothing, and adding the address again sends it anew).
- A lift is audited `STUDENT_ROSTER` DELETE with `launch_block: 'lifted'`.
- Undoing or reporting an LMS link never lifts one. An undo frees only the LMS logins blocked for that student, never their account.
- `get_roster` lists `removed_students` to the OWNER only.
- A staff invitation last sent before the person was removed there as a student is answered as not open. One sent again after that counts, and their removal block then waits, as for any teaching-team member.

## Who may frame Classmoji

One rule for `frame-ancestors`: `@classmoji/utils/lti-frame`.

A launch session is framed by its course link's platform (`platformFrameOrigins`), plus this deployment's own hosts, since a framed reader frames another and every ancestor is checked (`confinedFrameSources`).

- Coursera: its site and its plugin host (`COURSERA_PLUGIN_HOST_ORIGIN`, seen on one course and not confirmed for every course).
- Canvas: the install's own https API origin, else `https://<tenant>`.
- The list comes from the session's own course link and install (`ConfinedSessionInfo.frameOrigins`), never another classroom's.

**Webapp.** The root middleware (`utils/frameAncestors.server.ts`) answers every response `'none'` with `X-Frame-Options: DENY`, unless:

- its route names its own `frame-ancestors`: the Ask Moji embed, `/lti/embed`, and the LTI pages an LMS frame shows (the platform storage pages, "Open in a new tab", deep linking's Finish answers and response; `packages/auth/src/lti/framePages.ts`);
- or the root loader let a launch session's platform frame it: that session's own classroom's `/student/<slug>` pages.

A page that matches no route gets the same answer from the document entry.

**Pages.** Any site may frame a page. A launch session's pages may be framed only by its platform and our own hosts.

- Every root read that admits a launch session (the reader, its own class's Lexicon page, a form) names that session's sources (`allowConfinedFrame`, `apps/pages/app/utils/frameAncestors.server.ts`), and the root middleware adds them.
- Every other pages response names no `frame-ancestors`: a full session's cookie is `Lax`, so a cross-site frame is signed out.
- The root knows the reader's routes (a page index, a page view, the Lexicon page) by the route React Router matched (`pattern`, `params`), not the raw path. `/api/<x>` with no API route of its own is classroom `api`'s page `<x>`. The API routes are resource routes, which the root loader never runs for.
- A page or Lexicon page whose lookup fails gives a launch session no session.
- The class site (`/_site`) and `_render/page` send their own.

**Slides.** A launch session's decks of its own classroom (slides root loader) list the same sources. The slides viewer and follow views are embeddable. The editor, presenter and speaker views are `'self'`.

## A launch inside the LMS frame

Framed means the browser said so (`Sec-Fetch-Dest: iframe` or `frame`, `isFramedRequest`). A request without the header is treated as unframed. The signal picks cookie attributes and whether a screen offers a new tab, never who gets in.

### The frame session cookie

Framed, the state and ticket cookies are `SameSite=None; Secure; Partitioned` (CHIPS). The confined session has a cookie of its own, `lti_frame_token` (`frameCookieName`: better-auth's prefix and Domain, `SameSite=None; Secure; Partitioned`; on plain http Lax). So a browser that blocks third-party cookies keeps them in the LMS's partition, and a frame never writes or expires a cookie under the names a first-party sign-in uses.

- Only its exact name is read (`readsFrameCookie`): better-auth's token name with `session_token` swapped, so `__Secure-` on https, as better-auth reads `session_token`. A cookie without the prefix is no frame cookie.
- It is read only when its signed token names a live launch session of a course link (`liveFrameSession`: a launch session or a frame's copy; never a full or link session, never one ended or expired). A frame cookie naming anything else reads as signed out.
- The first `hooks.before` rule (`lti-frame-session`, `frameSessionRule`, every path) reads a request carrying it as that session alone. The request's other session cookies are dropped and `dont_remember` is set, so a read never refreshes it. Every reader through `auth.api.getSession` (webapp, pages, slides, collab) finds it so, and `getAuthSession`'s development fallback never reads the first-party cookie beside it.
- A top-level navigation (`Sec-Fetch-Dest: document`) never reads it. A partitioned frame cookie never reaches one, so one that does was stored outside the LMS's partition (Safari 18.5 to 26.1 mishandles `Partitioned`, dropping such a cookie or storing it unpartitioned). Such a request reads its first-party cookies.
- A request with no `Sec-Fetch-Dest` reads it (collab's socket read forwards the cookie header alone), and so does a fetch (`empty`).
- `frameCookieMiddleware` (`@classmoji/auth/server`, in the webapp, pages and slides roots) expires the frame cookie in the response to a top-level request carrying it, and to a request whose frame cookie reads as signed out, unless the response sets it itself. A launch's own steps in the frame (`LTI_FRAMED_STEPS`: `/lti/login`, `/lti/launch`, `/lti/frame-check`, `/api/auth/lti/continue`) leave it, since another launch may just have given that session a new token.
- `frameSessionSetCookies` is its one serializer. An expiry goes out under every variant a browser may hold (with and without the Domain, each with and without `Partitioned`). A set is `Partitioned` only.
- The global after-hook writes such a request's session cookies to the frame cookie only, set or expired (`keepInFrameJar`). A sign-out from the frame ends the frame's session and expires its cookie, and one from a tab ends that tab's.
- A framed launch carrying no frame cookie reads no session from the first-party cookies sent beside it, and opens its own. Other framed requests (`/lti/embed` among them) read first-party `SameSite=None` sessions as any request does.
- A sign-in path from a request read as the frame's session is refused (403, "Open Classmoji in a new tab to sign in."), ending nothing: sign-in pages open in a new tab.

### The frame check

Each step that sets a partitioned cookie in the frame checks that it came back (`frameCheckPage`, framed by the verified launch's platform origins).

- The framed launch answers a page that posts a check to `/lti/frame-check` (`handleLtiFrameCheck`, same-origin posts only; its button only in `<noscript>`) in place of its redirect. So does the continue step once it opens the frame session.
- The check is stored state (`frame-check`, two minutes, `TICKET_TTL_MS`) holding the launch's claims. The form carries its id and binding, and the launch's frame claims signed (`signFrameClaims`: platform, client, deployment, return host).
- Back (the ticket cookie binding that ticket, or the frame cookie naming that session), it goes on. The frame cookie also counts when it names another live launch session of the same user in the same class, not a frame copy (`sessionCameBack`): another launch of theirs at the same moment set it. In a Student View, whose user all of a course's staff share, the same person must act too (`lti_acting_id`). The session the step opened is then left as it is. Not back (a browser that keeps no cookie of ours in the LMS's frame), the ticket is dropped or the session ended, and the frame gets "Open in a new tab", once.
- Its first use replaces it with a mark of where it went (`claimFrameCheck`, a compare-and-swap on the row, which keeps its expiry and holds no claims). So of two posts at once one takes it, and a later post goes on to the same address.
- A post of a check used without its cookie, gone or unknown gets the expired notice, inside the frame the signed frame claims name when the request is framed, never the notice screen's redirect.
- Going on to a deck's viewer, the page's `form-action` also names the slides app's origin (`frameCheckFormAction`), since browsers hold a form's redirects to it.
- It writes no audit row, and the session a failed check ends writes none either, by the maintainers' decision (`docs/audit.md`): opening, refreshing or ending a launch session writes no row of its own. The launch's membership and Student View rows, and those of an unlink or a pairing undo, stand.
- Known limit: two frames in one LMS page launching at the same moment into two different classes share the one frame session cookie, so for the same learner one of them may show "Open in a new tab".

### Canvas platform storage

When the login names `lti_storage_target` (Canvas sends it on every launch), the login page also writes the signed state to the platform's storage.

- It writes with `lti.put_data`, messaged only to the OIDC auth URL's origin. A reply counts only from that frame and origin with the same subject, message id and key.
- The launch reads it back (`lti.get_data`) when the cookie is missing, and posts it to `/lti/launch` from our own origin only (`sameOriginPost`, the one same-origin check of the LTI posts). A post carrying `lti_storage_state` from anywhere else is refused as a missing state.
- The blob is checked as the cookie is: its HMAC, the same state and nonce, its expiry, the nonce used once, the same platform and client.
- The login sets the cookie as well, and a launch that arrives with it never asks the storage.
- Those pages are framed by the origins of every install of that client (`clientFrameOrigins`) and nothing else.

### Open in a new tab

A framed launch gets "Open in a new tab" (`openTabPage`, framed by the verified launch's platform origins; a platform or proven install switched off frames nothing) when it needs:

- a screen that refuses frames: sign-in, bind, "Continue as …?", link, Join, the deep linking picker, a staff launch;
- a notice another session of the browser could have changed (`bySession`): View as, an install awaiting a registrant's proof and the proof's own result, a principal Instructor's course not bound yet, a staff launch into a class closed to all but its owners, and a Student View's learner notices (a class closed to it, not set up, ask your instructor), since a browser signed in as the class's staff lands as their staff launch.

How it works:

- A staff launch, or one of a linked user with staff powers, first ends the frame's launch session, which Student View leaves. It never ends a first-party one.
- The page is a form posting a single-use handoff to `/lti/resume` in a new tab: ten minutes, `<id>.<binding>`, in the body only, never a URL.
- `/lti/resume` takes it only from our own origin: a same-origin post, or a cross-site one whose `Origin` is exactly the webapp's. Safari sends the tab a framed page opens as `cross-site` (`sameOriginPost`'s `fromFramedPage`).
- It binds a fresh first-party Lax ticket and carries on unframed. Those screens keep `frame-ancestors 'none'`.

### Notices in the frame

- A click in the frame after its launch session ended (an undo, a link switched off, a removal) gets the `launch_ended` notice, to open the class from the LMS again, not the sign-in page (the root loader, `inLaunchFrame`).
- A framed refusal is a notice the frame may show (`noticePage`, the same text as `/lti/notice`, `@classmoji/utils/lti-notices`).
- Until the token's claims are verified, one page only frames it (`noticeFrameOrigins`): the page the login came from once the login state names it (`o`), and before that (a login, or a launch post with no readable login state) the page that sent the post. The `busy` notice of a login or launch past its address's limit follows the same rule, from the platform and client the form names, or those of the login state. Once the token is verified, the verified launch's platform frames it.
- At the continue step the frame shows every notice only the claims and Classmoji's records decide (`noticeShowsInFrame`, `@classmoji/services/lti-launch`): platform, install or link not set up or off, a link waiting for approval, a block by key or user, a class not open to a learner, a launch-only account in a Classmoji-accounts class, a refused open. A principal Instructor's launch on a waiting link opens a new tab, since an owner's session could get the bind screen, and so do a Student View's learner notices.
- A refused open's notice is shown as the enrolment gives it, its generic `refused` included (an enrolment that found the account needs Join, or holds staff powers).
- A refusal by `/lti/login`, or by `/lti/launch` because the platform or install is switched off, is framed by `noticeFrameOrigins` only: Coursera's origins, or, for Canvas, the exact origin that sent it, when a proven install of the client pinned it (switched off or not) or the platform's API pattern covers it. No other address of the client is named.
- These go to `/lti/notice`, which a frame does not show:
  - a refusal before the request names a platform, or one whose platform is gone;
  - one whose platform or install is switched off by the continue step;
  - one framed by an origin outside those;
  - a launch post with no readable login state sent by our own storage page (its `Origin` is ours, not the LMS's);
  - a post from another site.

## The class inside the frame

### Which navigation a launch shows

- A launch of an embedded course link that opened the whole class keeps the class's student navigation (the student layout's `launchNav`). It named no item (`launchNamesNoItem`), which is stored on the session as `lti_whole_class` at each launch and relaunch, Student View's included (`ConfinedSessionInfo.wholeClass`).
- That is the sidebar, and on a phone the menu button, which sits in the launch account line so nothing scrolls under it. Each entry is under the role's own gate as top level, and the logo leads to the class's dashboard.
- The class picker, the account row, Help & Feedback (its links leave the class), View as, recent viewers and the feedback banner stay off. The launch account line stays.
- On Canvas that is inside its frame or its new tab, per placement. On Coursera, whose LTI items open in a new tab, a course item naming nothing opens the class with its navigation there. Its plugin frames, each a single item's frame copy, never get it.
- A launch naming an item (found or not), and a frame copy, shows the page alone.
- One browser holds one launch session per course link, so a single item's relaunch in another tab turns a class tab's navigation off at its next load.
- The classroom layout keeps its screen-tall scroll box, so overlays fixed to the screen (drawers, toasts, Ask Moji) fit the visible frame. The launch account line scrolls inside it, above the page (`CommonLayout`), for every launch of an embedded course link.

### Links stay in the frame

In a Canvas launch session shown inside the LMS page, links and `window.open` to our own hosts open in the frame they are in, not a new tab: the partitioned session is signed out in a new tab. The code is `keepOwnLinksInFrame` (`@classmoji/utils/lti-keep-in-frame`), from the webapp, pages and slides roots, when `ConfinedSessionInfo.linksStayInFrame`.

- Inside the LMS page means framed under a top-level page (the last of `location.ancestorOrigins`) that is not one of our hosts. Only the session's platform and our hosts may frame its pages, so that page is the LMS's (a masked `null` one too). The pages reader docked in a webapp opened in its own tab keeps new tabs.
- A browser without `ancestorOrigins` cannot tell the LMS page from our docked reader, so it counts every framed window as inside the LMS page.
- A Coursera launch session's cookies are not partitioned, so its new tabs keep it. A plugin frame's partitioned copy has the first-party session beside it in a new tab.
- Links elsewhere open as written. So do links inside a deck's sandboxed frames (HTML blocks, file embeds) and every link of a public deck, which reads no session.
- In such a session the pages lists open the Lexicon in the peek drawer (`openLexicon`, with the same role ceiling), where a view has one, so the class stays around it.

### The frame's height (Canvas)

`startCanvasFrameFit`, `@classmoji/utils/lti-frame-resize`. Coursera, which documents no such message, and every other platform get nothing of this.

When it runs: a Canvas course link that frames Classmoji (`ConfinedSessionInfo.frameResizeOrigins`, `platformFrameResizeOrigins`; the root's `frameResize`), in a window the browser frames (`window.parent !== window`: the new-tab handoff and the Canvas app's web view get the normal layout).

What it does:

- It asks Canvas its window size (`lti.fetchWindowSize`) and sets the frame's height (`lti.frameResize`) to Canvas's window height less the frame's top offset, Canvas's fixed bottom bar (`footer`) and its assignment footer (`assignment_footer`).
- Where the room is under 480 px (`MIN_FRAME_HEIGHT`: a phone turned sideways) Classmoji fits nothing and Canvas's page scrolls. It sends Canvas's own height as it reckons it (`canvasFrameHeight`: the room its window size answer gives, at least 450 px).
- It asks at once, on its window's resize (at most once per 150 ms, the last always asked), on every in-app navigation that changes the path, and on every navigation inside a docked reader's frame, the peek drawer's included (another page, the Lexicon page, a deck or back from one: `useReaderNavigated`).
- It sends a height on its first answer (the fit or Canvas's own height), then only when it changes. After a navigation it sends `lti.scrollToTop` when Canvas's page is scrolled past the frame's top.
- An answer without a usable offset or scroll position fits with the offset counted as 0 and decides no scroll.
- Messages go only to the parent's origin when it is one of the session's platform origins (the first of `location.ancestorOrigins`; without the list, the one origin when there is one), never `*`. An answer counts only from that origin and the parent window, with a finite height and finite footers.

How Canvas behaves:

- Until it is sent a height, Canvas sizes a full-height tool's frame itself: its window's height less the frame wrapper's top and its page footer (`#footer`), less the module sequence footer (`#sequence_footer`), at least 450 px. A full-screen tool's frame takes a forced height, and a placement height other than "100%" starts at that height.
- Once sent a height it sizes that frame no more. A sent height belongs to the frame's wrapper and outlives the document, and no message takes it back.
- `lti.frameResize` takes `subject` and `height` and finds the frame by the message's source window. Classmoji sends nothing else.

Known limits: where the room is under 450 px the frame (450 px) is taller than the room, so fixed overlays span the whole frame. A Canvas window resized in height alone (Safari's bars showing or hiding included), and a navigation that changes only the query, fit nothing until the next navigation or turn.

## The pages reader docked in the webapp

`PageViewPanel` (the docked reader and the peek drawer) frames the pages app. The first two parts apply in every classroom layout, a launch's or not.

### Keeping the reader's top in view

- A navigation inside its frame (another page, the Lexicon page, a deck or back from one: `useReaderNavigated`, `scrollReaderTopIntoView`) scrolls the layout's scroll box up so the reader's top is in view, with 64 px for the page view's breadcrumb. It never scrolls down.
- The peek drawer, drawn over the layout, is not scrolled. In a Canvas frame its navigations fit the frame.

### Lexicon jumps

- The Lexicon page's jump to a term (`classmoji:page-scroll` with `lexicon: true`, posted before its `lexicon-nav`) counts as the Lexicon page shown. So the reader's top comes into view before the jump, and the nav that follows moves nothing.
- That jump names the entry's place in the Lexicon's document. A Lexicon jump the scroll box cannot reach is held in two cases: it is the jump that brings the Lexicon page into the frame (a frame sized to the page it left, before the Lexicon's height report), or its place lies below the frame's current bottom.
- A held jump lasts until the frame's next height report, whatever its value. With that height on the frame it is taken again, as far as the box scrolls at that height (a term near the end of the Lexicon comes into view, not to the top), and let go. So it never lands on a later change of height (a view switched, a toast, an image).
- A held jump is dropped when the frame shows a page or a deck, or goes back from one, when the reader is pointed at another page, and when the person scrolls the webapp's page (wheel, touch or a scroll key) or presses in it (a scroll bar dragged, middle-click autoscroll). Input inside the frame never reaches it.
- Any other jump the box cannot reach (a term near the end of the Lexicon the frame already shows, a page's outline heading or comment) goes as far as the box scrolls and is not held (`useFrameJump`, `frameJump.ts`).
- The page editor window (`admin.$class.pages_.$pageId`) holds and takes a jump by the same rule. It reads no deck title, and a deck's back arrow loads its frame anew, which drops a held jump.

### When the frame reads no session

- The reader offers "Open this page in a new tab" (`readerPageUrl`: the page's own address, with the panel's role ceiling) when its frame reads no session, in any LMS. A framed `embed=true` GET the pages app would send to sign-in answers a page that posts `classmoji:page-no-session` to the validated parent origin (`noSessionFrameMiddleware`, `apps/pages/app/utils/noSessionFrame.server.ts`), and the panel shows the link in place of its placeholder.
- Inside the LMS page in a launch session whose links stay in the frame (the root's `keepInFrame`, a Canvas launch session, and `insideLmsPage`, the window the root keeps our links in), a new tab would be signed out. There it says "Open this item again from your course." with no link. The same session in its own tab keeps the link.
- The reply shows in view: an auto-height frame drops the height the last document reported (back to its own), and the panel reports a navigation, once, so the reader's top comes into view.
- A placeholder shown for `READER_FALLBACK_MS` gets the link beside it, or by the same rule "This page is taking a while to load." over the course line. The frame stays mounted, and a reader that loads later (a nav, height or Lexicon message from the frame) replaces both.

### Messages from a page in the frame

- A page a kept link loads into the webapp's reader frame (a new document) posts `classmoji:page-nav` like any embedded page. The pages layout loader counts a load into a frame (`Sec-Fetch-Dest: iframe`) as embedded for the bridge's origin, which is WEBAPP_URL's (`embedParentOriginFor`). A kept link to the pages app carries the embed params of the document it leaves (`keptLinkWithEmbedParams`, the pages root's `rewrite`).
- In the browser the bridge posts only when the frame's parent is the webapp (the first of `location.ancestorOrigins`, `bridgeParentOrigin`; a browser without the list, only for an `?embed=true` load). So a page an LMS frames directly posts nothing.
- The layout hands its components the loader's origin on the server and the first render alike, then the one it keeps. Every component that posts to the host (the Lexicon page's arrival jump, the hosted cover and its drag, the outline, the comments) asks `bridgeTarget` for its origin at post time, so the rule holds in that first commit too.

## Decks in the frame

### Fitting the frame

- A deck that is a Canvas launch's own item (`?lti_item=deck`) fits the frame as the class does, from the slides viewer (`useDeckFrameFit`). So does a deck the webapp keeps in that frame: a link from the class's navigation, such as its Modules list, marked `?lti_frame=1` by the webapp root's `rewrite` (`withLmsFrameDeckMark`), but not one from the Ask Moji embed. That deck keeps its back arrow.
- The origins are the ones `assertSlideAccess` hands out for a confined session counted in its own classroom on a course link that frames Classmoji (`frameResizeOrigins`), held while that deck shows.
- Meanwhile the document's root carries `data-lms-frame-fit` (`FRAME_FIT_ATTR`). In a frame under 480 px a vertical pan on the slide scrolls Canvas's page (the slides app's `global.css`; Reveal's own rule takes every pan) while a pan across turns the slide. The slide's text is not selectable there (what a reader types into stays so), since on iOS a pan that starts with the finger resting on text selects it.

### Naming itself to the reader

A deck loaded in the reader's frame names itself (`classmoji:deck-nav`, its id and title, its live title in live editing, again when it changes) and answers its back arrow with `classmoji:deck-back`. Each is posted to its parent only when that parent is the webapp (`@classmoji/utils/deck-back`, `deckBackParent`).

- A browser without `ancestorOrigins` posts them to WEBAPP_URL's origin only for a deck the reader's frame loaded. A kept link to the slides app from the reader's page (an embedded address, or a page whose classroom layout keeps the reader's origin across a pass that dropped the embed params) carries the reader's mark (`cm_reader=1`, `withDeckInReaderMark`, the pages root's `rewrite` with its `keptSlidesOrigin`). The slides loader reads it and the viewer holds it for as long as that deck shows (`useDeckMark`). A parent of another origin receives nothing, and any other deck there posts nothing and its arrow keeps its link.
- Known limits in such a browser: a page loaded as a new document by a link that carried no embed params (a plain link in the page) cannot tell the reader's frame from an LMS's, so its deck links carry no mark. Neither does a deck opened from a deck's link slide. Those decks keep their arrow's link and name nothing to the reader.
- After posting `deck-back` the arrow follows its link when its page has not unloaded within 800 ms (`DECK_BACK_FALLBACK_MS`). So a reader that took no message (no slides app configured, another origin) leaves no dead arrow.

What the webapp does with them:

- It takes either message only from its own frame's window and the slides app's origin (the root's `askMoji.slidesUrl`; none configured, never): a link slide can take that frame to another site.
- `PageViewPanel` names the deck in its header and to its container (the page view's breadcrumb, the peek drawer's accessible name) until the frame shows a page again.
- It gives an `autoHeight` card what its scroll box shows below the card's top (at least 420 px, read once the layout has brought the reader's top into view) in place of the page's height.
- On the back arrow it shows again the page it last showed (from the Lexicon page, the page it was pointed at). The page editor window (`admin.$class.pages_.$pageId`) loads its frame again on its route's page.
- While a deck shows, the student page view and the Pages view tell Ask Moji of the deck by that id (Ask Moji's server resolves it against the classroom, as every viewing), and of nothing when the message named none. The page editor window, which takes no `deck-nav`, keeps its page.

### A launch's own deck

- An LMS launch's own deck (a launch, plugin item or staff landing on a deck: `deckLandingUrl`, marked `?lti_item=deck`) shows no back arrow. The slides loader reads the mark and the viewer holds it for as long as that deck shows (`useDeckMark`), since its slide hash rewrites the address.
- A deck a launch session opens shows the launch's account line above it (`LaunchAccountLine`, `deckLaunchAccount`): the name and the masked account, and for a regular account "This isn't my account", the webapp's `/lti/report` page, which comes back to the deck.

## Deep linking

`LtiDeepLinkingRequest`: a course link's OWNER or TEACHER picks pages, decks, quizzes and file upload assignments to add to the LMS course as resource links (`ltiDeepLink.service.ts`, `/lti/deep-link`, `/lti/deep-link-response`, `/lti/deep-link-finish`).

No MCP tool, on purpose (an MCP parity exception): deep linking is started by the LMS and bound to that launch's browser, like binding a course. An agent has no launch to answer.

### Checking the request

- The request is verified as a launch is.
- Its claims refuse a Learner, a return URL that is not https, an `accept_types` without `ltiResourceLink`, or non-string `data` (`readDeepLinkingClaims`).
- Its target refuses an unlinked course, a link not approved and on, an install not proven and approved, and a return URL off the platform's pinned host (the install's proof launch host, API origin or tenant; `deepLinkTarget`, `returnUrlPinned`).

A refused request gets a notice inside the LMS's frame, one per cause (`deepLinkTarget` says which, `DEEP_LINK_TARGET_NOTICES`):

| Notice | Cause |
|---|---|
| `deep_link_learner` | a learner |
| `deep_link_unsupported` | settings that take no resource links |
| `deep_link_unreadable` | a return URL that is missing, not https or over 2048 characters, or a `data` it cannot echo |
| `deep_link_not_approved` | a platform or install not approved and on |
| `deep_link_not_proven` | an enabled install whose registrant has not yet opened Classmoji from the LMS |
| `deep_link_wrong_address` | a tenant or return URL off the install's pinned address |
| `deep_link_not_set_up` | no approved and enabled course link |
| `deep_link_refused` | anything else |

A rate limit's notice (`busy`) names neither a launch nor items: one sentence answers every limited request.

### Who may pick

- The picker, the tab's response and the frame's Finish need a full session whose accepted role there is OWNER or TEACHER (`deepLinkGate`, `canEditPages`), not View as, in a class that is not archived or an example and that the role may change (the mutation rule: a LOCKED or UNPUBLISHED class only for its OWNER). Not ASSISTANT: placing a class's items in the LMS course is course authoring.
- Each refusal has its own sentence (`DEEP_LINK_REFUSAL_TEXT`) and, for a signed-in person, an ACCESS_DENIED row (`tool: 'web:lti.deep_link'`; `impersonating`, `role`, `class_not_open`, `classroom_locked`, `classroom_unpublished`, or the day's non-member row).
- Signed out, the picker keeps the request's state id in an `HttpOnly` Lax cookie (ten minutes), and the sign-in returns to `/lti/deep-link` with nothing in its address.
- A learner's launch session in that browser counts as signed out there. Its "Sign in to Classmoji" signs that session out first (`/` would send it to the learner's class). A sign-out that fails says so and stays on the picker.

### What it lists and how a launch names it

- It lists the class's pages, decks, quiz assignments (quizzes when visible) and file upload assignments, drafts marked (OWNER and TEACHER see drafts). Each list is the first `DEEP_LINK_LIST_MAX` (500) by title, with a line under a list the class has more for (`capped`). An id of another classroom answers `unknown_item`.
- Items are named as launches name them:
  - a page by `page` slug, one with no slug by `page_id`;
  - a deck by `deck` slug;
  - a quiz by its assignment's `assignment` slug when that slug is used once in the class, otherwise by `quiz_id`;
  - a file upload assignment by the same slug, else its id.
- A launch naming a deck opens its viewer on the slides host (a learner a published deck only) wherever the LMS opens the launch (a new tab on Coursera; Canvas's frame or a new tab, per placement), with no grade.
- A learner who opens a draft's link lands on the class home until it is published.

### The response

- A JWT signed with the tool key (`signDeepLinkResponse`), auto-posted only to the request's own `deep_link_return_url` (form-action that origin only).
- Its claims are exactly `iss` (the client ID), `aud` (the issuer), `iat`, `exp` (five minutes), `jti`, `nonce`, the deployment id, the message type, the version, `content_items` and `data` when the request sent it (`signWithToolKey`, shared with the grade service's client assertion).
- One audit row per signed response: CREATE, `LTI_CONNECTION` on the course link, `tool: 'web:lti.deep_link'`, the item count and ids, for the person who picked.

### Framed

- Canvas posts the items to the window that opened its modal, so the response must come from the frame. The frame keeps its own state bound to its partitioned ticket and offers a new tab plus Finish. The tab signs in, picks and records the picks under the frame's state. The frame's Finish checks the picker's role again, signs, audits and posts.
- A framed Finish with no ticket cookie (a browser that keeps no cookie of ours in the LMS's frame) says in the frame "Your browser couldn't finish adding this. Add it from Chrome, Firefox or a newer Safari." (`deepLinkFinishWithoutTicket`, from a `deep-link-frame` row keyed by the frame's state id holding only what frames it).
- A framed Finish whose state has expired, or was already used, gets the `expired` notice in the frame (`deepLinkFinishExpired`: the Finish form carries the launch's signed frame claims, which name only who may frame it).
- Unframed, the tab posts the response itself.

## Coursera plugin items

`/lti/embed?link=&page=|deck=&item=`. Coursera frames no LTI launch, so a course author makes each page or deck, item by item, either an LTI App Item (a new tab; the only kind that sends a grade, with "Grade to save" on "Latest score": docs/lti-grades.md) or a plugin item, which frames `/lti/embed` through the Classmoji plugin (Settings → LTI).

- A launch session of the course link the URL names goes to the page or deck its slug names in that session's classroom (`resolveEmbedItem`: published, else the class home).
- Anyone else gets one card: Continue (asks the browser for storage access as the tap's first act, then loads it again) and "Open <class> once", the course's LTI item (`item`, a `https://www.coursera.org/` URL only) in a new tab.
- When the browser refuses (the request rejects, or `hasStorageAccess` stays false), the card keeps Continue and shows "Your browser blocked Classmoji here." with "Open this page in a new tab", this item's own `/lti/embed` address (`embedTabUrl`).
- Opened there top level (a request saying `Sec-Fetch-Dest: document`), the card is "Open <class> once" alone (no Continue, no script). A request that does not say so keeps Continue.
- The class is the one the course link opens (`embedClassName`: an approved, enabled link), "Classmoji" for a link that names none. A course link's id is unguessable, so the name goes only to a frame its course's author set up.
- Coursera's hashed user id is never read. The page is framed by Coursera's origins only, and never cached or indexed.

### The plugin frame's copy

`embedSession` in `@classmoji/auth/server`, `ltiLaunch.frameCopyOf`.

- A framed GET over https whose request reads, through the first-party cookies (storage access), a live launch session of the course link the URL names, sets the frame cookie (`lti_frame_token`, Partitioned) holding that session's copy. So the frames of our hosts inside it (the pages reader, a deck) read the session with no storage access of their own.
- A full session, another course link's session, a top-level load, a HEAD and plain http get no copy. A full session gets the card.
- The copy is a session row of its own, never the source's token: the source's user, classroom, course link, LMS key and act-as field and its expiry, marked `lti_source_session_id`. There is one per source (a unique column: a later load whose frame lost its cookie gets the same copy back), and a copy is never copied.
- It ends with its source. The row is deleted with it (a sign-out in the App Item tab, a launch there that replaces the session, any `endLaunchSessions`), and `liveConfinedSession` reads a copy whose source is gone or expired as ended. A relaunch that refreshes the source moves the copy's expiry with it. Ending the copy (a sign-out in the frame) leaves the source.
- A request whose frame cookie reads a launch session of the link is answered with it. One whose frame cookie reads none (its copy ended with its source, or another link's) is read again without it, as a request that sent none, in the same response: the copy of the first-party session replaces the frame cookie, or else the frame cookie is expired. The frame holds one copy at a time.
- No audit row, by the maintainers' decision (`docs/audit.md`, LTI launches): the copy is the same learner's own session for the same classroom and course link, with the same expiry.

## Learner names

`@classmoji/services/learner-name` is the one rule for how a learner's name shows to other learners: forms' roster options and peer reviews, team pages, `list_teams`, page comments, a team hand-in's members and its comments, recent viewers.

- The mode is `ClassroomSettings.learner_name_display`, else first name and initial with a Coursera course link, else full.
- Teaching staff and the person themself see full names. Staff names never shorten. The test student is "Test student". A shortened learner's login is withheld except from a teammate (`namer.login`).
- Names are shortened on the server per viewer. Nothing stored changes.

## Address codes and the session epoch

These serve every user, not only LMS learners.

### Address codes

`ClassmojiService.addressCode`: one service makes every Classmoji address code (`sign-up`, `change-current`, `change-new`, `link`) and the support confirmation link (`support-change`).

- A code: 8 digits, stored as a keyed HMAC in `verification`, single use, 10 minutes, bound to the asking browser by a cookie. A check is one conditional update, so the fifth wrong try burns the code.
- The link: a 32-byte token in the URL fragment, stored as a keyed HMAC beside the new address it names, single use, 24 hours, bound to no browser. A wrong token counts no try on the link (its user id is no secret), only toward the per-IP ceiling.
- Limits live in `address_code_counters`.
- better-auth's email-OTP codes are 8 digits too, stored with the same HMAC.

### Changing a verified address

- In Settings (`_user.settings.general`, refused under View as): a `change-current` and a `change-new` code for the same new address.
- Through apps/admin's Change address, confirmed by the person at `/confirm-address` (no session needed; opening the link changes nothing, confirming is a POST).
  - It is for someone who lost their inbox, after support checked the request outside the app.
  - It is refused for a launch-only account, anyone with staff powers anywhere (platform admins included; an open staff invitation gives none) and an address another account holds (`supportChangeRefusal` of the address code service, read again when the person confirms).
  - The platform row comes first; then the link goes to the new address only.
- In Settings, a new address another account holds is answered "This email is already in use by another account." before either code is used. So is one taken between that check and the write (the unique index).
- Each change mails the old address, claims pending invites for the new one, and writes the person's own platform row: `address.change` from Settings, `address.support_change.confirm` in the confirm's transaction.
- An emailed code may also take an address off an account that holds it unconfirmed, or off a Github or Gitlab account nobody has used, by the table in `packages/auth/src/addressProof.ts`. Its row is `address.proven`, and no `address.change` is written.
- Registration refuses a user who has a verified address everything but a missing name. better-auth's `update-user` takes no address (`update-user-no-address`).

### The session epoch

`users.session_epoch`. better-auth's `session.cookieCache.version` (`sessionCacheVersion`) reads it together with whether the session's row exists (`readSessionEpochFor`). So a cached session whose epoch moved, or whose row is gone, is read again from its row. A session of an account with no verified address is always read from its row.

Every event that ends a user's sessions bumps it with the row deletes (`bumpSessionEpoch`):

- `/sign-out` and `/admin/stop-impersonating` (the deleted row's user, in `session.delete.after`);
- a password reset, and a password change that signs out other sessions;
- `/revoke-session`, `/revoke-sessions` and `/revoke-other-sessions` (in `hooks.after`, once the endpoint has answered);
- a ban;
- an unverified account's reset, and a proven address that clears or leaves an account;
- every end of launch sessions, which goes through one function, `endLaunchSessions` (`@classmoji/services/session-epoch`): a classroom delete; a link, install or platform off; a link unbound or rejected; an approval's deleted sibling links; a platform's issuer, auth URL, keys URL or `multi_tenant` edited; a learner's removal from a classroom or the undo of their LMS pairing in it; and one confined session replaced, signed in over or found not standing.
