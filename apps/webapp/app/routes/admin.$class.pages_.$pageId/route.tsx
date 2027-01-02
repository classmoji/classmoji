import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { IconChevronDown, IconEyeOff, IconLink, IconLock, IconWorld } from '@tabler/icons-react';
import { useFetcher, useLocation, useNavigate, useRouteLoaderData } from 'react-router';
import { Dropdown, Select } from 'antd';
import dayjs from 'dayjs';
import { ClassmojiService, pageShareUrlFor } from '@classmoji/services';
import { Pill, useCallout } from '@classmoji/ui-components';
import { assertClassroomAccess } from '~/utils/helpers';
import { useDarkMode } from '~/hooks';
import { BreadcrumbTrail, RecentViewers } from '~/components';
import { navFromItem } from '~/utils/navFrom';
import { RecentViewersContext } from '~/components/layout/navigation/CommonLayout';
import { useAskMojiViewing } from '~/components/features/ask-moji/viewing';
import { isDeckBack } from '@classmoji/utils/deck-back';
import {
  buildEmbedUrl,
  buildViewportMessage,
  nextFrameHeight,
  originOf,
  pageFrameAllow,
  readPagesMessage,
  useFrameJump,
  LEXICON_TITLE,
  PageFramePlaceholder,
  type PageNavMessage,
} from '~/components/features/pages';
import type { Route } from './+types/route';

/**
 * A page's editor, inside the webapp's own layout: the left menu stays, and the
 * editor fills the same white card the pages list does. The editor itself is
 * still the pages app (`?embed=true`, which hides its own header), framed here
 * the way the docked reader frames it.
 *
 * Served under both /admin and /teacher (which re-exports it). The URL is the
 * one the list, the modules and the notifications already link to.
 */
export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const { class: classSlug, pageId } = params;

  // Named: with no resourceType this fell back to 'CLASSROOM_ACCESS', the
  // catch-all that says nothing about what was refused. 'PAGES' is the
  // vocabulary the pages list, its mutations and the MCP page tools use.
  const { classroom } = await assertClassroomAccess({
    request,
    classroomSlug: classSlug!,
    allowedRoles: ['OWNER', 'TEACHER'],
    resourceType: 'PAGES',
    attemptedAction: 'open_page_editor',
  });

  // The page comes from this classroom's own row, never from the URL alone: a
  // page of another classroom is a 404 here, as it is in the pages app.
  const page = await ClassmojiService.page.findById(pageId!, {
    includeClassroom: false,
    includeCreator: true,
    includeLinks: true,
  });
  if (!page || page.classroom_id !== classroom.id) {
    throw new Response('Page not found', { status: 404 });
  }

  // What the header row says about the page: its status, author, last change
  // and what it is linked to. Each
  // target carries enough to navigate there (id, title, which kind of row),
  // deduped by that id/kind pair rather than by title alone.
  const linkedTo = (() => {
    // `includeLinks` adds the linked rows; the service's return type does not say so.
    const links = (page.links ?? []) as Array<{
      repository?: { id: string; title: string } | null;
      assignment?: { id: string; title: string } | null;
    }>;
    const seen = new Set<string>();
    const targets: Array<{ id: string; title: string; type: 'repository' | 'assignment' }> = [];
    for (const link of links) {
      const target = link.repository
        ? { id: link.repository.id, title: link.repository.title, type: 'repository' as const }
        : link.assignment
          ? { id: link.assignment.id, title: link.assignment.title, type: 'assignment' as const }
          : null;
      if (!target) continue;
      const key = `${target.type}:${target.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push(target);
    }
    return targets;
  })();
  const status: 'draft' | 'public' | 'private' = page.is_draft
    ? 'draft'
    : page.is_public
      ? 'public'
      : 'private';

  // Arriving from the Modules tree (ModuleCard) names the module it was
  // opened from, so the breadcrumb can show the real trail ("Modules /
  // {module} / {page}") instead of the generic "Pages" header — see the same
  // check in student.$class.pages_.$pageId's loader. Loaded, not trusted
  // blindly: a hand-edited id for another classroom's module, or an
  // unpublished one, answers with no module here, same as sending none.
  const url = new URL(request.url);
  const moduleId = url.searchParams.get('moduleId');
  const trailModule = moduleId ? await ClassmojiService.module.findById(moduleId) : null;
  const module =
    trailModule && trailModule.classroom_id === classroom.id && trailModule.is_published
      ? { id: trailModule.id, title: trailModule.title }
      : null;

  // Arriving from the "Instructions" link on an assignment's own page (the
  // assignment detail route's `instructionsPage` link) names that assignment,
  // so the breadcrumb leads back to it directly instead of the generic Pages
  // list — the one place a teacher actually clicked from. Takes priority over
  // `module` (the two never co-occur in practice: each link sets only its own
  // param), same validate-don't-trust shape as the module lookup above; a
  // draft assignment still counts, unlike a draft module, since OWNER/TEACHER
  // routinely open a REPO assignment's instructions page before publishing it.
  const assignmentId = url.searchParams.get('assignmentId');
  const trailAssignment = assignmentId
    ? await ClassmojiService.assignment.findByIdInClassroom(assignmentId, classroom.id)
    : null;
  // The assignment page's own breadcrumb (`navFromItem`) only reads `from`
  // off ITS OWN url, so without carrying it through here too, going
  // Grading -> assignment -> Instructions -> back lands on a bare assignment
  // url and that breadcrumb silently resets to its Modules default. Passed
  // through raw: `navFromItem` on the far end re-validates it against the
  // real nav items, so a stale or hand-edited value is no riskier than having
  // none at all.
  const assignmentFrom = assignmentId ? url.searchParams.get('from') : null;
  const assignment = trailAssignment
    ? { id: trailAssignment.id, title: trailAssignment.title, from: assignmentFrom }
    : null;

  // Neither a more specific assignment nor module context: the generic
  // `?from=<section>` convention (e.g. the dashboard's Recently Viewed card),
  // re-validated against real nav items same as every other reader of it.
  const fromNav = !assignment && !module ? navFromItem(url.search) : null;

  // The address the header's "Copy link" copies: the class site's when the
  // site serves this classroom, else the pages app's (`pageShareUrlFor`, the
  // rule the MCP's `share_url` reads too). Built as if published: whether
  // the button shows is the header's decision, by the status it displays.
  const shareUrlFor = await pageShareUrlFor(classroom, classroom.slug);
  const shareUrl = shareUrlFor({
    id: page.id,
    slug: page.slug ?? null,
    is_draft: false,
    is_public: page.is_public,
  });

  return {
    page: {
      id: page.id,
      title: page.title,
      status,
      shareUrl,
      updatedAt: new Date(page.updated_at).toISOString(),
      createdBy: page.creator?.name ?? null,
      linkedTo,
    },
    pagesUrl: process.env.PAGES_URL || 'http://localhost:7100',
    module: assignment ? null : module,
    assignment,
    fromNav,
  };
};

// Draft=Honey (not yet committed), Public=Mint (fully open/active), Private=
// Indigo (closest fit to its own real meaning — "restricted, not public" —
// and the hue closest to the blue this used before).
const STATUS_TAG = {
  draft: { hue: 'honey', label: 'Draft' },
  private: { hue: 'indigo', label: 'Private' },
  public: { hue: 'mint', label: 'Public' },
} as const;

const PageEditorWindow = ({ loaderData, params }: Route.ComponentProps) => {
  const { page, pagesUrl, module, assignment, fromNav } = loaderData;
  const classSlug = params.class!;
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const rolePrefix = pathname.split('/')[1];
  const listPath = `/${rolePrefix}/${classSlug}/pages`;
  const modulesPath = `/${rolePrefix}/${classSlug}/modules`;
  const assignmentPath = assignment
    ? `/${rolePrefix}/${classSlug}/assignments/${assignment.id}${assignment.from ? `?from=${assignment.from}` : ''}`
    : null;
  const fromNavPath = fromNav ? `/${rolePrefix}/${classSlug}${fromNav.link}` : null;
  // Arrived from a module or an assignment's own "Instructions" link: the
  // breadcrumb's first crumb and the back arrow both lead back there instead
  // of Pages — "back to where you clicked from", matching the
  // student/assistant reader's same breadcrumb.
  const crumbPath = assignmentPath ?? (module ? modulesPath : (fromNavPath ?? listPath));

  // Status changes through the Pages list's own action: the
  // same gate (owner and teacher, writable classroom), the same classroom-bound
  // update and the same audit rows. The loader revalidates afterwards, and the
  // control shows the pending value meanwhile.
  // Who has viewed this page lately: drawn in the header, at the right.
  const recentViewers = useContext(RecentViewersContext);

  const fetcher = useFetcher<{ error?: string }>();
  const update = (field: 'status', value: string) =>
    fetcher.submit(
      { pageId: page.id, field, value: String(value) },
      { method: 'post', action: listPath }
    );
  const pending = (field: string) =>
    fetcher.formData?.get('field') === field ? String(fetcher.formData.get('value')) : null;
  const status = (pending('status') ?? page.status) as typeof page.status;

  const callout = useCallout();
  const copyLink = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      // The clipboard is permission-gated and blocked in some contexts: say so,
      // with the address, rather than claim a copy that did not happen.
      callout.show({
        variant: 'error',
        title: 'Could not copy the link.',
        message: url,
        // Stays until closed, so there is time to copy the address by hand.
        persistent: true,
      });
      return;
    }
    callout.show({ variant: 'success', title: 'Page link copied', autoDismissMs: 2000 });
  };

  const frameRef = useRef<HTMLIFrameElement>(null);
  const windowRef = useRef<HTMLDivElement>(null);
  const [loaded, setLoaded] = useState(false);
  // The card grows to fit the embedded document (`autoHeight`): its reported
  // content height, in px. Null until its first report, which is also when
  // the loading skeleton (keyed to `loaded` too) gives way to the real page —
  // a known height is what makes that safe to show at full size.
  const [frameHeight, setFrameHeight] = useState<number | null>(null);
  // The webapp's own origin, so the embedded app can verify who framed it.
  // Read after mount: `window` does not exist during the server render.
  const [parentOrigin, setParentOrigin] = useState<string | null>(null);
  useEffect(() => setParentOrigin(window.location.origin), []);

  // The app's resolved appearance; the iframe's only channel for it is its src.
  const { isDarkMode } = useDarkMode();
  const theme = isDarkMode ? 'dark' : 'light';

  // The page the frame was loaded with. A page link followed INSIDE the editor
  // moves this route to that page (below), so the header's status control
  // acts on the page on screen; the frame is already showing it, so it
  // keeps its document instead of loading it again. Any other change of page
  // (the breadcrumb, the browser's back button) loads the frame anew.
  const navigatedInFrame = useRef<string | null>(null);
  const [framePageId, setFramePageId] = useState(page.id);
  // Bumped to load the frame anew on the page it shows (a deck's back arrow).
  const [frameNonce, setFrameNonce] = useState(0);
  useEffect(() => {
    if (navigatedInFrame.current === page.id) return;
    navigatedInFrame.current = null;
    setFramePageId(page.id);
  }, [page.id]);

  // The iframe itself remounts on either (its `key` below) — the new page's
  // card must not briefly show the one it replaced at the wrong height.
  useEffect(() => setFrameHeight(null), [framePageId, theme, frameNonce]);
  // A `page-scroll` from the frame (`useFrameJump`): a Lexicon jump the frame
  // is too short for is held until its next height report, and let go with
  // the document it was for.
  const { jump: jumpTo, drop: dropJump, heightReported } = useFrameJump(frameRef);
  useEffect(() => dropJump(), [framePageId, theme, frameNonce, dropJump]);

  // Where the editor is, which only its nav pings can tell (the frame is
  // cross-origin): following a page link inside it changes the title here.
  const pageIdRef = useRef(page.id);
  pageIdRef.current = page.id;
  const [current, setCurrent] = useState({ pageId: page.id, title: page.title });
  useEffect(() => setCurrent({ pageId: page.id, title: page.title }), [page.id, page.title]);
  // Set while the frame shows the class's Lexicon page (`lexicon-nav`), which
  // is no page: the header names it and drops the page's own controls (its
  // status, dates and links, and its recent readers) until the
  // frame is on a page again.
  const [lexiconTitle, setLexiconTitle] = useState<string | null>(null);
  // Whether the frame shows the Lexicon page, as its messages tell it, for the
  // jump that brings the Lexicon page in (posted before its `lexicon-nav`).
  const lexiconShownRef = useRef(false);
  const showLexicon = useCallback((title: string | null) => {
    lexiconShownRef.current = title !== null;
    setLexiconTitle(title);
  }, []);
  useEffect(() => showLexicon(null), [page.id, showLexicon]);
  const onLexicon = lexiconTitle !== null;
  useAskMojiViewing(onLexicon ? null : { kind: 'page', id: current.pageId, title: current.title });

  // The page's shareable address: the browser's address bar shows this admin
  // screen, not the page. Shown for a Public or Private page (Private copies
  // the members-only link), never for a Draft, by the status displayed above;
  // and not while the frame has moved to another page and this loader has not
  // caught up, when it would still be the last page's; nor while a status
  // change is saving, since the link differs between Public (the slug) and
  // Private (the id) and this loader has not run again yet.
  const shareUrl =
    status === 'draft' || pending('status') !== null || current.pageId !== page.id
      ? null
      : page.shareUrl;

  // The page's cover, drawn behind the whole screen's chrome. The editor frame
  // owns it (add, change, reposition, remove) and sends it out.
  const [cover, setCover] = useState<{ url: string; position: number } | null>(null);

  // Tells the layout a cover is behind it, so the left menu goes frosted too.
  const hasCover = Boolean(cover);
  useEffect(() => {
    if (!hasCover) return;
    document.documentElement.dataset.pageCover = 'true';
    return () => {
      delete document.documentElement.dataset.pageCover;
    };
  }, [hasCover]);

  // The window's distance from the top of the screen, for its glass gradient (global.css
  // `--win-top`): re-measured when the window resizes (a banner above it appearing or going
  // away resizes it), when the screen does, and when anything scrolls.
  useEffect(() => {
    const el = windowRef.current;
    if (!el) return;
    let frame = 0;
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        el.style.setProperty('--win-top', `${el.getBoundingClientRect().top}px`);
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, { capture: true, passive: true });
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, { capture: true });
    };
  }, []);

  const pagesOrigin = originOf(pagesUrl);
  // The slides app: only its deck viewer, in this frame, asks for the page back.
  const rootData = useRouteLoaderData('root') as
    | { askMoji?: { slidesUrl?: string | null } }
    | undefined;
  const slidesUrl = rootData?.askMoji?.slidesUrl ?? null;
  // Holds the latest viewport-poster below, so a layout change reported from
  // *inside* the frame (a height change) can trigger an immediate re-post too,
  // not only the host's own scroll/resize.
  const postViewportRef = useRef<() => void>(() => {});
  const onMessage = useCallback(
    (event: MessageEvent) => {
      const frameWindow = frameRef.current?.contentWindow;
      if (!frameWindow) return;
      // A deck opened from the page in this frame asks for the page back (its
      // back arrow): the frame loads again the page this route is on.
      if (isDeckBack(event, frameWindow, slidesUrl)) {
        setFramePageId(pageIdRef.current);
        showLexicon(null);
        setFrameNonce(n => n + 1);
        setLoaded(false);
        return;
      }
      const message = readPagesMessage(event, { pagesOrigin, frameWindow, classSlug });
      if (!message) return;
      if (message.type === 'classmoji:page-cover') {
        // Only the page on screen's cover counts, so a late message from the one
        // just left can't put its image up.
        setCover(message.url ? { url: message.url, position: message.position } : null);
        return;
      }
      if (message.type === 'classmoji:page-height') {
        setFrameHeight(current => nextFrameHeight(frameRef.current, current, message.height));
        heightReported();
        // The card just reflowed (or is about to): last frame's viewport slice
        // is stale the instant the frame grows or shrinks — a cover style
        // toggle, an image loading in. Re-post once the reflow has committed,
        // so a toast triggered right after doesn't pick up a stale position.
        requestAnimationFrame(() => postViewportRef.current());
        return;
      }
      if (message.type === 'classmoji:page-scroll') {
        // A click inside the frame (a comment thread, a page-outline heading,
        // a Lexicon term) that needs OUR scrolling to move, because its own
        // `scrollIntoView` cannot reach across this cross-origin boundary into
        // our scroll container (`buildScrollMessage`, apps/pages'
        // embedBridge.ts). We know our real viewport size; the frame only
        // knows where in its own (tall) document the target sits. The
        // Lexicon page's jump comes before its `lexicon-nav`: before that nav,
        // it is the jump that brings the Lexicon page in.
        jumpTo(message, { arrival: message.lexicon && !lexiconShownRef.current });
        return;
      }
      if (message.type === 'classmoji:lexicon-nav') {
        showLexicon(message.title || LEXICON_TITLE);
        setCover(null);
        return;
      }
      if (message.type !== 'classmoji:page-nav') return;
      const nav = message as PageNavMessage;
      dropJump();
      showLexicon(null);
      setCurrent(previous => ({ pageId: nav.pageId, title: nav.title || previous.title }));
      // Another page, opened by a link inside the editor: this route follows it,
      // so its loader reloads the header (status, dates) for that
      // page, and the status control changes the page on screen.
      if (nav.pageId !== pageIdRef.current) {
        navigatedInFrame.current = nav.pageId;
        navigate(`${listPath}/${nav.pageId}`);
      }
    },
    [
      pagesOrigin,
      slidesUrl,
      classSlug,
      listPath,
      navigate,
      jumpTo,
      dropJump,
      heightReported,
      showLexicon,
    ]
  );
  useEffect(() => {
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [onMessage]);

  // Tell the embedded page where this window's own scrolling currently puts
  // its (tall, auto-height) box in the browser's viewport, so its floating
  // controls (the comments launcher, the live-sync pill) can track where the
  // user is actually looking — `position: fixed` inside the frame is fixed to
  // the FRAME's own rendering box, which this window's scrolling carries
  // bodily now that the frame has no internal viewport of its own. The
  // embedded side answers nothing back; this is fire-and-forget.
  //
  // Posted synchronously on every scroll/resize, no `requestAnimationFrame`
  // throttle: the browser already coalesces native scroll events to roughly
  // one per paint, so the extra rAF hop was a full frame of pure added latency
  // between the user's scroll and the floating toolbar/toast catching up —
  // visible as a stutter/lag during a fast continuous scroll even though a
  // single big jump looks fine.
  useEffect(() => {
    if (!pagesOrigin) return;
    const post = () => {
      const frameEl = frameRef.current;
      const contentWindow = frameEl?.contentWindow;
      if (!frameEl || !contentWindow) return;
      const rect = frameEl.getBoundingClientRect();
      contentWindow.postMessage(
        buildViewportMessage({
          classroomSlug: classSlug,
          visibleTop: -rect.top,
          visibleBottom: window.innerHeight - rect.top,
        }),
        pagesOrigin
      );
    };
    postViewportRef.current = post;
    post();
    window.addEventListener('resize', post);
    window.addEventListener('scroll', post, { capture: true, passive: true });
    return () => {
      window.removeEventListener('resize', post);
      window.removeEventListener('scroll', post, { capture: true });
    };
    // `loaded` re-runs this once the (possibly just-remounted) frame's
    // document is ready to receive it, instead of waiting for the next
    // scroll or resize to deliver the first position.
  }, [pagesOrigin, classSlug, loaded]);

  // Loaded once per page and theme (a theme change re-mounts the frame through
  // the key). Held back until the origin is known so it loads exactly once.
  const src = parentOrigin
    ? buildEmbedUrl({
        pagesUrl,
        classSlug,
        pageRef: framePageId,
        parentOrigin,
        theme,
        coverHost: true,
        autoHeight: true,
      })
    : null;

  return (
    <div className="flex flex-col relative">
      {/* The page's cover: a band across the very top of the screen, behind the
          top bar, the left menu and the top of the editor window. It fades out
          at its lower edge. Fixed, under the page's own content (z-10) and the menu (z-30); decorative. */}
      {cover && (
        <img
          key={cover.url}
          src={cover.url}
          alt=""
          aria-hidden="true"
          className="cm-cover-in pointer-events-none fixed inset-x-0 top-0 z-0 w-full object-cover"
          style={{
            // As tall, for its width, as the cover in the old editor (288px across
            // its ~1090px page: about 3.8:1), so the same share of the photo shows.
            height: 'clamp(256px, 26.4vw, 480px)',
            objectPosition: `center ${cover.position}%`,
            maskImage: 'linear-gradient(to bottom, black 65%, transparent)',
            WebkitMaskImage: 'linear-gradient(to bottom, black 65%, transparent)',
          }}
        />
      )}

      {/* Over a cover the header and the editor are ONE window (glass at the top,
          turning solid where the cover ends); without one they are two, as before. */}
      <div
        ref={windowRef}
        // Always the same box, so a cover arriving fades the glass and the edge in
        // instead of rebuilding the page (see `.cm-cover-window` in global.css).
        className={`cm-cover-window relative z-10 flex flex-col overflow-hidden rounded-2xl ring-1 cm-cover-fade ${
          cover ? 'ring-black/15 dark:ring-black/40' : 'ring-transparent'
        }`}
      >
        {/* The header's text is in its final place and ink from the first frame, with or
            without a cover: it doesn't animate when one arrives. */}
        <div className={`cm-cover-glass relative z-10 w-full pt-1 pb-px ${cover ? 'px-4' : ''}`}>
          <div className="flex items-start justify-between gap-3">
            {/* Breadcrumb, as on a repository's detail page */}
            <BreadcrumbTrail
              onBack={() => navigate(crumbPath)}
              backLabel={
                assignment
                  ? 'Back to assignment'
                  : module
                    ? 'Back to Modules'
                    : fromNav
                      ? `Back to ${fromNav.label}`
                      : 'Back to Pages'
              }
              items={[
                {
                  key: 'root',
                  label: assignment
                    ? assignment.title
                    : module
                      ? 'Modules'
                      : (fromNav?.label ?? 'Pages'),
                  to: crumbPath,
                },
                ...(!assignment && module ? [{ key: 'module', label: module.title }] : []),
                {
                  key: 'current',
                  label: lexiconTitle ?? current.title,
                  className: 'font-semibold text-ink-1 truncate max-w-[28rem]',
                },
              ]}
              action={
                !onLexicon && (
                  <Pill hue={STATUS_TAG[status].hue} className="ml-1">
                    {STATUS_TAG[status].label}
                  </Pill>
                )
              }
            />
            {!onLexicon && recentViewers && recentViewers.viewers.length >= 2 && (
              <div className="hidden sm:flex shrink-0 pt-1.5">
                <RecentViewers
                  viewers={recentViewers.viewers}
                  groupByRole={recentViewers.groupByRole}
                />
              </div>
            )}
          </div>

          {/* Meta line, as on a repository's detail page */}
          {!onLexicon && (
            <div className="flex flex-wrap items-center gap-x-6 gap-y-1 mb-4 text-sm text-ink-3">
              {page.createdBy && (
                <span>
                  Created by <span className="text-ink-1 font-medium">{page.createdBy}</span>
                </span>
              )}
              <span>
                Updated{' '}
                <span className="text-ink-1 font-medium">
                  {dayjs(page.updatedAt).format('MMM D, YYYY, h:mm A')}
                </span>
              </span>
              <span className="inline-flex items-center gap-2">
                Status
                <Select
                  value={status}
                  size="small"
                  aria-label="Page status"
                  classNames={{ popup: { root: 'cm-cover-popup' } }}
                  style={{ width: 110 }}
                  onChange={value => update('status', value)}
                  options={[
                    {
                      value: 'draft',
                      label: (
                        <span className="flex items-center gap-1">
                          <IconEyeOff size={14} /> Draft
                        </span>
                      ),
                    },
                    {
                      value: 'private',
                      label: (
                        <span className="flex items-center gap-1">
                          <IconLock size={14} /> Private
                        </span>
                      ),
                    },
                    {
                      value: 'public',
                      label: (
                        <span className="flex items-center gap-1">
                          <IconWorld size={14} /> Public
                        </span>
                      ),
                    },
                  ]}
                />
              </span>
              {shareUrl && (
                <button
                  type="button"
                  title={shareUrl}
                  onClick={() => copyLink(shareUrl)}
                  className="inline-flex items-center gap-1 text-ink-3 hover:text-ink-1"
                >
                  <IconLink size={14} className="shrink-0" />
                  Copy link
                </button>
              )}
              {page.linkedTo.length > 0 && (
                <Dropdown
                  trigger={['click']}
                  placement="bottomLeft"
                  menu={{
                    items: page.linkedTo.map(target => ({
                      key: `${target.type}:${target.id}`,
                      label: target.title,
                    })),
                    onClick: ({ key }) => {
                      const target = page.linkedTo.find(t => `${t.type}:${t.id}` === key);
                      if (!target) return;
                      const href =
                        target.type === 'repository'
                          ? `/${rolePrefix}/${classSlug}/repos/${encodeURIComponent(target.title)}`
                          : `/${rolePrefix}/${classSlug}/assignments/${target.id}`;
                      navigate(href);
                    },
                  }}
                >
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 text-ink-3 hover:text-ink-1"
                  >
                    Linked to
                    <IconChevronDown size={13} className="shrink-0" />
                  </button>
                </Dropdown>
              )}
            </div>
          )}
        </div>

        {fetcher.data?.error && (
          <div
            role="alert"
            className={`relative z-10 mb-3 text-sm text-red-600 dark:text-red-400 ${cover ? 'px-4' : ''}`}
          >
            {fetcher.data.error}
          </div>
        )}

        <div
          className={`relative z-10 overflow-hidden rounded-2xl ring-1 ring-inset cm-cover-fade-card ${
            // Over a cover it is the lower part of the one window (clear, so the glass
            // layer shows through); otherwise its own white card.
            cover ? 'bg-transparent ring-transparent' : 'bg-panel ring-line'
          }`}
          // The frame's height too: a frame with the whole screen takes no room
          // here, and this window would scroll to its top.
          style={{ minHeight: Math.max(420, frameHeight ?? 0) }}
        >
          {(!loaded || frameHeight === null) && <PageFramePlaceholder lines={2} />}
          {src ? (
            <iframe
              key={`${framePageId}:${theme}:${frameNonce}`}
              ref={frameRef}
              src={src}
              title={(lexiconTitle ?? current.title) || 'Page'}
              allow={pageFrameAllow(pagesUrl, slidesUrl)}
              onLoad={() => setLoaded(true)}
              // Sized to the document's own reported content height (`autoHeight`
              // in the embed URL, `classmoji:page-height` messages) instead of a
              // fixed viewport: the card grows with the page, and this window's
              // own scroll (CommonLayout's content area) carries it — no second,
              // inner scrollbar, same as Classmoji's other large cards. 420px
              // (the card's floor) until the first report arrives.
              style={{ height: `${frameHeight ?? 420}px` }}
              className="block w-full border-0 bg-transparent"
            />
          ) : null}
        </div>
      </div>
    </div>
  );
};

export default PageEditorWindow;
