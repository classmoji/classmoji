import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouteLoaderData } from 'react-router';
import { IconExternalLink, IconX } from '@tabler/icons-react';
import { Tooltip } from 'antd';
import { IconButtonSquare } from '~/components/ui/buttons/IconButtonSquare';
import { useDarkMode } from '~/hooks';
import { isDeckBack, readDeckNav } from '@classmoji/utils/deck-back';
import PageFramePlaceholder from './PageFramePlaceholder';
import { linksStayInFrame as linksStayInFrameOf } from './linksStayInFrame';
import { nearestScroller } from './domScroll';
import { useFrameJump } from './frameJump';
import { useReaderNavigated } from '~/components/layout/navigation/readerNavigation';
import {
  buildEmbedUrl,
  buildViewportMessage,
  LEXICON_PAGE_REF,
  LEXICON_TITLE,
  originOf,
  READER_FALLBACK_MS,
  readerPageUrl,
  readPagesMessage,
  type LexiconNavMessage,
  type PageNavMessage,
} from './pageLinks';

/** A reader that loaded replaces the no-session fallback. */
const readerLoaded = (current: 'none' | 'no-session' | 'slow') =>
  current === 'no-session' ? 'none' : current;

/**
 * ONE page reader, two containers.
 *
 * This is the panel from the approved mockups (S5 / S5b): a header row (page
 * title, optional ↗, optional ✕) over an iframe of the pages app in embed
 * mode. The peek drawer and the docked Pages view render the SAME component —
 * the only difference is the box around it, which is the whole point of the
 * design: a linked page and the Pages destination are one surface, so reading
 * one never teaches you a second set of controls.
 *
 * The iframe src is set once per "explicit" navigation and then left alone:
 * once the embedded app follows a hub link, its history belongs to it. Forcing
 * `src` from React state on every render would yank the reader back to where
 * the panel was opened.
 */

export interface PageViewPanelProps {
  /** Origin of the pages app (PAGES_URL), from the loader. */
  pagesUrl: string;
  classSlug: string;
  /** Page id (or site slug) the panel opens on. */
  pageRef: string;
  /**
   * Header title. Updated by nav pings from the embedded document; while the
   * frame shows the class's Lexicon page (`lexicon-nav`) the header names it
   * instead, and ↗ is hidden until the next page.
   */
  title: string;
  /** Where ↗ opens. Omit to hide the button entirely (no site, no fallback). */
  openTarget?: { url: string; isSite: boolean } | null;
  /** Drawer only — renders the ✕ button. */
  onClose?: () => void;
  /** The embedded document navigated itself. */
  onNav?: (message: PageNavMessage) => void;
  /**
   * The embedded document is showing the class's Lexicon page, which is no
   * page: a container that names what is on screen (its own breadcrumb, Ask
   * Moji's viewing entry) names the Lexicon instead until the next `onNav`.
   */
  onLexicon?: (message: LexiconNavMessage) => void;
  /**
   * The embedded document is a deck opened from the page (`deck-nav`), with
   * its title and id (null when the message named none): a container that
   * names what is on screen names the deck until the next `onNav` or
   * `onLexicon`. The title is null when the deck's back arrow puts the page
   * back.
   */
  onDeck?: (title: string | null, id?: string | null) => void;
  /** Escape pressed while focus was inside the iframe. */
  onEsc?: () => void;
  /**
   * Docked only: the class front page. When set and the reader has wandered
   * off it, the header title becomes a "back to the front page" control —
   * "the header title doubles as home" from the S5b notes.
   */
  homeRef?: string | null;
  homeTitle?: string | null;
  variant: 'drawer' | 'docked';
  /**
   * False when the container around this panel already shows the title (a
   * breadcrumb above it, say) — keeps the ↗/✕ action row (still the only
   * place either lives) without a second, redundant title directly under
   * the first. Default true: the drawer and the plain "Pages" hub still
   * need this as their only title.
   */
  showTitle?: boolean;
  /**
   * The host sizes its iframe to the embedded document's own content height
   * instead of giving it a fixed viewport and an internal scrollbar — the
   * card grows to fit the page, the same as the owner/teacher editor's own
   * window. Default false: every other existing caller (the peek drawer)
   * keeps its fixed-height, internally-scrolling box.
   */
  autoHeight?: boolean;
  /**
   * Compute capability as if the viewer's role were no higher than this,
   * regardless of their real session role — see `buildEmbedUrl`'s own doc
   * comment. Omitted = no ceiling (the editor route never sets this).
   */
  roleCeiling?: 'ASSISTANT' | 'STUDENT';
  /** False drops comments entirely — no button, no fetch. Default true. */
  comments?: boolean;
}

/** The shortest card a deck gets in an `autoHeight` reader, in px. */
const DECK_MIN_HEIGHT = 420;

/**
 * The height the reader's scroll box (the window when the page scrolls as a
 * whole) shows below the frame's top (a top scrolled past counts as the
 * box's top), at least `DECK_MIN_HEIGHT`: a deck in an `autoHeight` reader
 * fills what is on screen below it, read after the layout has brought the
 * reader's top into view (`useReaderNavigated`).
 */
export function deckFrameHeight(frame: HTMLElement | null): number {
  if (!frame) return DECK_MIN_HEIGHT;
  const scroller = nearestScroller(frame);
  const usesWindow = scroller === document.documentElement || scroller === document.body;
  const boxTop = usesWindow ? 0 : scroller.getBoundingClientRect().top;
  const boxHeight = usesWindow ? window.innerHeight : scroller.clientHeight;
  const frameTop = Math.max(0, frame.getBoundingClientRect().top - boxTop);
  return Math.max(DECK_MIN_HEIGHT, Math.floor(boxHeight - frameTop));
}

/** `currentRef` while the frame shows the Lexicon page: no page id is this. */
const LEXICON_REF = '#lexicon';

/**
 * What the frame shows first, for a panel pointed at `pageRef`: opened on the
 * Lexicon page, its first `lexicon-nav` is that opening, not a navigation
 * inside the frame, as a page's first `page-nav` is.
 */
const framedRefFor = (pageRef: string) => (pageRef === LEXICON_PAGE_REF ? LEXICON_REF : pageRef);

/** What the frame shows while a deck opened from a page is in it: no page id is this. */
const DECK_REF = '#deck';

/** What the frame shows after it reported no session (`page-no-session`): no page id is this. */
const NO_SESSION_REF = '#no-session';

const PageViewPanel = ({
  pagesUrl,
  classSlug,
  pageRef,
  title,
  openTarget,
  onClose,
  onNav,
  onLexicon,
  onDeck,
  onEsc,
  homeRef = null,
  homeTitle = null,
  variant,
  showTitle = true,
  autoHeight = false,
  roleCeiling,
  comments = true,
}: PageViewPanelProps) => {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [loaded, setLoaded] = useState(false);
  // The reader's own origin, so the embedded app can verify who embedded it.
  // Read lazily: `window` does not exist during the server render.
  const [parentOrigin, setParentOrigin] = useState<string | null>(null);
  useEffect(() => setParentOrigin(window.location.origin), []);
  // The card grows to fit this (`autoHeight`): null until the embedded
  // document's first height report, which is also when the loading skeleton
  // gives way to the real page — a known height is what makes that safe.
  const [frameHeight, setFrameHeight] = useState<number | null>(null);
  useEffect(() => setFrameHeight(null), [pageRef]);
  // A `page-scroll` from the frame (`useFrameJump`): a Lexicon jump the
  // frame is too short for is held until its next height report.
  const { jump: jumpTo, drop: dropJump, heightReported } = useFrameJump(frameRef);
  useEffect(() => dropJump(), [pageRef, dropJump]);

  // The app's RESOLVED appearance, handed to the iframe so it matches the app
  // rather than the OS. `isDarkMode` has already collapsed 'system' to a
  // boolean, so this is only ever 'light' or 'dark'.
  const { isDarkMode } = useDarkMode();
  const theme = isDarkMode ? 'dark' : 'light';

  // The page the panel has been EXPLICITLY pointed at. Distinct from wherever
  // the embedded app has since navigated itself: re-deriving src from the
  // latter on every nav ping would fight the reader's own history.
  const [targetRef, setTargetRef] = useState(pageRef);
  // Where the reader actually IS, which only nav pings can tell us — the iframe
  // is cross-origin, so its location is otherwise invisible from here.
  const [currentRef, setCurrentRef] = useState(pageRef);
  // Bumped to force a reload when the src string would be unchanged (sending a
  // wandered-off reader back to a home page it was originally opened on).
  const [reloadNonce, setReloadNonce] = useState(0);
  // Set while the frame shows the class's Lexicon page, which is no page:
  // the header names it and ↗ (a page's link) is hidden until a page again.
  const [lexiconTitle, setLexiconTitle] = useState<string | null>(null);
  // Set while the frame shows a deck opened from the page: the header names
  // the deck and ↗ (the page's link) is hidden until a page again.
  const [deckTitle, setDeckTitle] = useState<string | null>(null);
  // The page the reader last showed (the page a deck in the frame was opened
  // from), for the deck's back arrow. The Lexicon page is no page: the page
  // the panel was pointed at stands in for it.
  const shownRef = useRef(pageRef);
  useEffect(() => {
    shownRef.current = currentRef === LEXICON_REF ? targetRef : currentRef;
  }, [currentRef, targetRef]);
  // What the frame shows (a page's id, `LEXICON_REF` or `DECK_REF`), as its
  // messages tell it: a message naming something else is a navigation inside
  // the frame, which the layout answers (`useReaderNavigated`: the reader's
  // top in view, and Canvas's page at the frame's top).
  const framedRef = useRef(framedRefFor(pageRef));
  const rootRef = useRef<HTMLDivElement>(null);
  const readerNavigated = useReaderNavigated();

  // Re-point when the container asks for a different page (a second link
  // clicked while the drawer is open, or a deep-link navigation).
  useEffect(() => {
    framedRef.current = framedRefFor(pageRef);
    setTargetRef(pageRef);
    setCurrentRef(pageRef);
    setLexiconTitle(null);
    setDeckTitle(null);
    setLoaded(false);
  }, [pageRef]);

  // "Open this page in a new tab" in place of a reader that cannot load here:
  // `no-session` when the frame reports it read no session (the pages app's
  // answer to a frame it would send to sign-in, which no frame shows), `slow`
  // when the placeholder has shown for READER_FALLBACK_MS. `slow` only adds
  // the link beside the placeholder; a reader that loads later (a nav, height
  // or Lexicon message from the frame) replaces both.
  const [fallback, setFallback] = useState<'none' | 'no-session' | 'slow'>('none');
  // Inside the LMS page, in a session whose links stay in its frame
  // (`keepInFrame`, a Canvas launch session), a new tab would be signed out,
  // and the root keeps the link in this window (`keepOwnLinksInFrame`, by the
  // same `insideLmsPage`): both fallbacks send the reader back to the course
  // instead of to a new tab. The same session in its own tab keeps the link.
  // Read in the browser only: a fallback shows only after the frame's reply
  // or the timer.
  const rootData = useRouteLoaderData('root') as
    | { keepInFrame?: unknown; askMoji?: { slidesUrl?: string | null } }
    | undefined;
  const linksStayInFrame = linksStayInFrameOf(rootData?.keepInFrame);
  // The slides app: only its deck viewer, in this frame, names a deck or asks
  // for the page back.
  const slidesUrl = rootData?.askMoji?.slidesUrl ?? null;

  // Held back until the origin is known so the iframe loads exactly once —
  // rendering a src-without-parentOrigin first would cost a wasted page load
  // and a flash, and the bridge would be dead for that first document.
  const src = parentOrigin
    ? buildEmbedUrl({
        pagesUrl,
        classSlug,
        pageRef: targetRef,
        parentOrigin,
        theme,
        autoHeight,
        roleCeiling,
        comments,
      })
    : null;

  const pagesOrigin = originOf(pagesUrl);

  // Holds the latest viewport-poster below, so a layout change reported from
  // *inside* the frame (a height change) can trigger an immediate re-post too,
  // not only this window's own scroll/resize.
  const postViewportRef = useRef<() => void>(() => {});

  // Nav + Escape pings from the embedded document. Every one is checked against
  // the pages origin, this exact frame, and this classroom before it is
  // believed — see readPagesMessage.
  useEffect(() => {
    const handle = (event: MessageEvent) => {
      // No frame yet means nothing of ours can legitimately be talking, and the
      // source check below would be vacuous — refuse rather than half-check.
      const frameWindow = frameRef.current?.contentWindow;
      if (!frameWindow) return;

      // A deck opened from the page in this frame asks for the page back
      // (its back arrow): the reader shows again the page it was on.
      if (isDeckBack(event, frameWindow, slidesUrl)) {
        dropJump();
        framedRef.current = shownRef.current;
        readerNavigated(rootRef.current);
        setTargetRef(shownRef.current);
        setCurrentRef(shownRef.current);
        setLexiconTitle(null);
        setDeckTitle(null);
        onDeck?.(null);
        setReloadNonce(n => n + 1);
        setLoaded(false);
        return;
      }
      const deckNav = readDeckNav(event, frameWindow, slidesUrl);
      if (deckNav) {
        dropJump();
        if (framedRef.current !== DECK_REF) {
          framedRef.current = DECK_REF;
          readerNavigated(rootRef.current);
        }
        setDeckTitle(deckNav.title);
        // A deck reports no height: a card sized to the page it left would
        // give it that page's height. It takes the visible height instead.
        if (autoHeight) setFrameHeight(deckFrameHeight(frameRef.current));
        onDeck?.(deckNav.title, deckNav.id);
        return;
      }

      const message = readPagesMessage(event, { pagesOrigin, frameWindow, classSlug });
      if (!message) return;
      if (message.type === 'classmoji:page-no-session') {
        // The frame now holds the no-session page, not the document it
        // showed: a held jump goes, the card drops that document's height
        // (it takes the placeholder's, so the reply sits in view, not in the
        // middle of a page-tall card), and the reader's top is brought into
        // view as for any navigation in the frame.
        dropJump();
        if (framedRef.current !== NO_SESSION_REF) {
          framedRef.current = NO_SESSION_REF;
          readerNavigated(rootRef.current);
        }
        if (autoHeight) setFrameHeight(null);
        setFallback('no-session');
        return;
      }
      if (message.type === 'classmoji:page-esc') {
        onEsc?.();
        return;
      }
      if (message.type === 'classmoji:page-height') {
        setFallback(readerLoaded);
        setFrameHeight(message.height);
        heightReported();
        // The card just reflowed (or is about to): last frame's viewport
        // slice is stale the instant the frame grows or shrinks — re-post
        // once the reflow has committed.
        requestAnimationFrame(() => postViewportRef.current());
        return;
      }
      if (message.type === 'classmoji:page-scroll') {
        // A click inside the (autoHeight) frame that needs OUR scrolling to
        // move, because its own `scrollIntoView` cannot reach across this
        // cross-origin boundary into our scroll container — see the matching
        // handler in admin.$class.pages_.$pageId/route.tsx.
        if (!frameRef.current) return;
        // The Lexicon page's jump to a term comes before its `lexicon-nav`:
        // the navigation is answered here, before the jump, so the nav that
        // follows does not undo it. That arrival jump may find the frame
        // sized to the page it left.
        const arrival = message.lexicon && framedRef.current !== LEXICON_REF;
        if (arrival) {
          framedRef.current = LEXICON_REF;
          readerNavigated(rootRef.current);
        }
        jumpTo(message, { arrival });
        return;
      }
      if (message.type === 'classmoji:lexicon-nav') {
        if (framedRef.current !== LEXICON_REF) {
          framedRef.current = LEXICON_REF;
          readerNavigated(rootRef.current);
        }
        setFallback(readerLoaded);
        setCurrentRef(LEXICON_REF);
        setLexiconTitle(message.title || LEXICON_TITLE);
        setDeckTitle(null);
        onLexicon?.(message);
        return;
      }
      // Only a nav ping moves the header; a cover message is for hosts that ask for it.
      if (message.type !== 'classmoji:page-nav') return;
      dropJump();
      if (framedRef.current !== message.pageId) {
        framedRef.current = message.pageId;
        readerNavigated(rootRef.current);
      }
      setFallback(readerLoaded);
      setCurrentRef(message.pageId);
      setLexiconTitle(null);
      setDeckTitle(null);
      onNav?.(message);
    };
    window.addEventListener('message', handle);
    return () => window.removeEventListener('message', handle);
  }, [
    pagesOrigin,
    slidesUrl,
    autoHeight,
    classSlug,
    onNav,
    onLexicon,
    onDeck,
    onEsc,
    readerNavigated,
    jumpTo,
    dropJump,
    heightReported,
  ]);

  // Tell the embedded (autoHeight) page where this panel's own scrolling
  // currently puts its box in the browser's viewport, so its floating
  // controls (the comments launcher) can track where the user is actually
  // looking. Posted synchronously on every scroll/resize, no rAF throttle —
  // see the matching effect in admin.$class.pages_.$pageId/route.tsx for why.
  useEffect(() => {
    if (!autoHeight || !pagesOrigin) return;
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
  }, [autoHeight, pagesOrigin, classSlug, loaded]);

  const goHome = useCallback(() => {
    if (!homeRef) return;
    dropJump();
    setTargetRef(homeRef);
    setCurrentRef(homeRef);
    setLexiconTitle(null);
    setDeckTitle(null);
    // The reader wandered off inside the iframe, so `src` may already be the
    // home URL. Changing the iframe's key is what actually re-mounts it.
    setReloadNonce(n => n + 1);
    setLoaded(false);
  }, [homeRef, dropJump]);

  // A new frame (another page, Home, a theme change) starts over.
  const frameKey = `${targetRef}:${theme}:${reloadNonce}`;
  useEffect(() => setFallback('none'), [frameKey]);
  const placeholderShown = !loaded || (autoHeight && frameHeight === null);
  useEffect(() => {
    if (!placeholderShown || !src) return;
    const timer = setTimeout(
      () => setFallback(current => (current === 'none' ? 'slow' : current)),
      READER_FALLBACK_MS
    );
    return () => clearTimeout(timer);
  }, [placeholderShown, src, frameKey]);
  // The page the frame was pointed at: a frame that never loaded is still there.
  const newTabUrl = readerPageUrl({ pagesUrl, classSlug, pageRef: targetRef, roleCeiling });
  const newTabFallback = linksStayInFrame ? (
    <p className="text-sm text-ink-2">Open this item again from your course.</p>
  ) : (
    <a
      href={newTabUrl}
      target="_blank"
      rel="noopener noreferrer"
      className="text-sm text-accent underline"
    >
      Open this page in a new tab
    </a>
  );

  const isDocked = variant === 'docked';
  // Driven by where the reader IS, not by where the panel was pointed — the two
  // diverge the moment a hub link is clicked, which is exactly when this
  // control needs to appear.
  const canGoHome = isDocked && !!homeRef && currentRef !== homeRef;

  const showingLexicon = lexiconTitle !== null;
  // Opened on the Lexicon, the frame shows it before its first `lexicon-nav`.
  // A deck over it is a deck, as the drawer's scrim reads it.
  const closesLexicon = (showingLexicon || currentRef === LEXICON_PAGE_REF) && !deckTitle;
  const shownTitle = deckTitle ?? lexiconTitle ?? title;
  const shownOpenTarget = showingLexicon || deckTitle !== null ? null : openTarget;

  const hasActions = Boolean(shownOpenTarget?.url || onClose);
  // Nothing to show at all: a container that supplies its own title (a
  // breadcrumb) AND has no ↗/✕ for this panel to carry (the docked
  // deep-link page, once its caller passes `showTitle={false}`) gets no bar,
  // not an empty one.
  const showHeader = showTitle || hasActions;

  return (
    <div
      ref={rootRef}
      className={autoHeight ? 'flex flex-col' : 'flex h-full min-h-0 flex-col'}
      data-cm-page-panel={variant}
    >
      {/* Header: title + actions. Matches the mockup's peek-head in both
          containers; the docked one simply has no ✕. */}
      {showHeader && (
        <div className="flex items-center gap-2 border-b border-stone-200 px-4 py-2.5 dark:border-neutral-800">
          {!showTitle ? (
            <span className="min-w-0 flex-1" />
          ) : canGoHome ? (
            // Docked, off the front page: a flat two-level "Home › {current}"
            // crumb. "Home" navigates the iframe back to the front page (goHome);
            // the current title is the terminal, non-interactive crumb. The peek
            // drawer never reaches here — it passes no homeRef, so canGoHome is
            // false and it keeps the plain title below.
            <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1.5 text-sm">
              <button
                type="button"
                onClick={goHome}
                title={`Back to ${homeTitle || 'the front page'}`}
                className="flex-none font-semibold text-gray-500 hover:text-gray-900 dark:text-gray-400 dark:hover:text-white"
              >
                Home
              </button>
              <span aria-hidden="true" className="flex-none text-gray-400 dark:text-gray-600">
                ›
              </span>
              <span
                aria-current="page"
                className="truncate font-semibold text-gray-700 dark:text-gray-200"
              >
                {shownTitle}
              </span>
            </nav>
          ) : (
            <h2 className="truncate text-sm font-semibold text-gray-700 dark:text-gray-200">
              {shownTitle}
            </h2>
          )}

          <div className="ml-auto flex flex-none items-center gap-1.5">
            {shownOpenTarget?.url ? (
              <Tooltip
                title={shownOpenTarget.isSite ? 'Open on the course website' : 'Open full page'}
                placement="bottom"
              >
                <IconButtonSquare
                  href={shownOpenTarget.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  label={shownOpenTarget.isSite ? 'Open on the course website' : 'Open full page'}
                  icon={<IconExternalLink size={15} strokeWidth={1.9} />}
                />
              </Tooltip>
            ) : null}

            {onClose ? (
              <Tooltip title="Close (Esc)" placement="bottom">
                <IconButtonSquare
                  onClick={onClose}
                  label={closesLexicon ? 'Close Lexicon' : 'Close page preview'}
                  icon={<IconX size={15} strokeWidth={1.9} />}
                />
              </Tooltip>
            ) : null}
          </div>
        </div>
      )}

      {/* Body: the page itself — autoHeight grows the card to fit it instead
          of scrolling inside a fixed box. */}
      <div className={autoHeight ? 'relative' : 'relative min-h-0 flex-1'}>
        {fallback === 'no-session' ? (
          <div className="absolute inset-0 z-10 flex flex-col items-center justify-center bg-paper py-12 text-center">
            <p className="font-medium text-ink-1">This page can&rsquo;t open here.</p>
            <div className="mt-1">{newTabFallback}</div>
          </div>
        ) : (
          placeholderShown && (
            <>
              <PageFramePlaceholder />
              {fallback === 'slow' ? (
                <div className="absolute inset-x-0 bottom-0 z-20 bg-paper p-4 text-center">
                  {/* Inside the LMS page the line gives no link, so it says why first. */}
                  {linksStayInFrame ? (
                    <p className="mb-1 text-sm text-ink-1">This page is taking a while to load.</p>
                  ) : null}
                  {newTabFallback}
                </div>
              ) : null}
            </>
          )
        )}
        {src ? (
          <iframe
            // Theme is in the key so a live light/dark toggle re-mounts the
            // cross-origin iframe (its only channel for a theme change is the
            // src), repainting the reader to match.
            key={frameKey}
            ref={frameRef}
            src={src}
            title={shownTitle || 'Page'}
            // Cross-origin frames need this for the code blocks' Copy buttons.
            allow="clipboard-write"
            onLoad={() => setLoaded(true)}
            style={autoHeight ? { height: frameHeight ?? 420 } : undefined}
            className={
              autoHeight
                ? 'w-full border-0 bg-white dark:bg-neutral-900'
                : 'h-full w-full border-0 bg-white dark:bg-neutral-900'
            }
          />
        ) : null}
      </div>
    </div>
  );
};

export default PageViewPanel;
