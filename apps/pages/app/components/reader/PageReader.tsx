import { Pill } from '~/components/ui/Pill.tsx';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { CommentsButton, CommentsPanel } from '~/components/comments/CommentsPanel.tsx';
import { PageDiscussion } from '~/components/comments/PageDiscussion.tsx';
import { usePageCommentsController } from '~/components/comments/usePageCommentsController.ts';
import { useAssetMap, useAssetRetry } from '~/hooks/useAssetMap.ts';
import { useReaderSectionsState } from '~/hooks/useReaderSections.tsx';
import { ReaderTerms } from '~/components/lexicon/ReaderTerms.tsx';
import { TermRenderContext, type TermRenderValue } from '~/components/lexicon/termRender.ts';
import type { LexiconCards } from '~/components/lexicon/types.ts';
import { useLexiconKnown } from '~/components/lexicon/useLexiconKnown.ts';
import { buildEmbeddedLexiconHref } from '~/routes/$classroomSlug/embedBridge.ts';
import { hashTarget } from '~/utils/headingAnchors.ts';
import type { ReaderPayload, ReaderSurfaceKind } from '~/utils/readerPayload.ts';
import { toastNotify, type ReaderNotify } from './notify.ts';
import { pageWidthClass } from './pageWidth.ts';
import { ReaderCover } from './ReaderCover.tsx';
import {
  ReaderSurfaceContext,
  type PageCodeExercises,
  type ReaderSurfaceValue,
} from './readerSurface.ts';

import '~/styles/page-reader.css';
import '~/styles/lexicon.css';
import '@classmoji/ui-components/styles/code-exercise.css';

/** A payload without `terms` (a hand-written fixture): no cards, one stable object. */
const NO_TERMS: LexiconCards = Object.freeze({}) as LexiconCards;

const BlockNoteViewer = lazy(() => import('~/components/viewer/BlockNoteViewer.tsx'));

/**
 * PageReader — what a reader of a page sees, on every surface: the cover, the
 * title, the draft chip, the page's discussion and comments, and the document
 * in the read-only BlockNote viewer, in the page's width.
 *
 * It does NOT depend on a router (nothing in its module graph imports
 * `react-router`; `tests/unit/page-reader-graph.spec.ts` holds it to that), so
 * the same component can be mounted by the pages app's page route, by a small
 * client island on the class site, and by the MCP's page render. Everything a
 * router used to provide comes from the host:
 *   - `onRefresh` loads the page again (after an unlock, or once when a signed
 *     URL has expired). The app passes its loader revalidation and resolves
 *     with nothing (the new payload arrives as the `payload` prop); a host
 *     without a router resolves with the new payload, which replaces the
 *     content and section state in one update. A rejection is a failure (the
 *     unlock is reported as not opened).
 *   - `navigatePage` moves to another page of the classroom client-side (the
 *     app); without it the page links are plain links.
 *   - `notify`, `apiBase` and `downloadOrigin`: how failures are told and
 *     where the API and the download route live.
 *
 * The reader's own state lives here, not in the viewer (which is rebuilt on an
 * asset retry): this reader's ticks and unlocks, the comments controller, the
 * display-URL map and its one retry, and dark mode (`html.dark`).
 */

export interface PageReaderPage {
  id: string;
  title: string | null;
  width: number | null;
  is_draft: boolean;
}

export interface PageReaderProps {
  payload: ReaderPayload;
  page: PageReaderPage;
  surface: ReaderSurfaceKind;
  /** The page's classroom (for in-app page hrefs). */
  classroomSlug?: string | null;
  onRefresh?: () => Promise<ReaderPayload | void>;
  navigatePage?: ((pageId: string) => void) | null;
  notify?: ReaderNotify;
  apiBase?: string;
  downloadOrigin?: string;
  /** In a frame with no header: the comments button floats, the panel starts at the top. */
  embedded?: boolean;
  /**
   * The host's header, given the comments button to put in its actions (null
   * when there is none, or when it floats because the page is embedded).
   * Without a header the button floats.
   */
  renderHeader?: (commentsButton: ReactNode | null) => ReactNode;
  /** Host notices between the header and the cover (a staff preview's bars, notices). */
  notices?: ReactNode;
  /** A rendered staff preview: its highlight CSS and whether the cover changed. */
  preview?: { css: string | null; coverChanged: boolean } | null;
  /** Called once the document is on screen. */
  onReady?: () => void;
  /**
   * The host draws the page's cover and title itself, in its own column (the
   * class site, whose server-rendered chrome keeps them in the first paint):
   * the reader then renders only the page discussion and the document, with
   * no cover, no title, no draft chip and no column of its own.
   */
  bodyOnly?: boolean;
  /**
   * Passed straight through to `BlockNoteViewer`/`CommentsHost`'s own props
   * of the same name (never read here with `useOutletContext`: this
   * component must stay router-free, since it also mounts in the reader
   * island and the class site). Omitted: click-to-focus on a comment stays
   * within this document's own viewport.
   */
  embedParentOrigin?: string | null;
  viewportTracking?: boolean;
  /** Where the page's code exercises run; omitted, they show their code. */
  codeExercises?: PageCodeExercises | null;
}

const NO_REFRESH = () => Promise.reject(new Error('This page cannot be loaded again here.'));

function LoadingContent() {
  return (
    <div className="flex items-center justify-center py-12">
      <div className="text-gray-500 dark:text-gray-400">Loading content...</div>
    </div>
  );
}

/** The payload in effect: the host's, or the one a refresh returned for it. */
interface RefreshedPayload {
  /** The host payload and page this refresh answered; another one replaces it. */
  base: ReaderPayload;
  pageId: string;
  payload: ReaderPayload;
}

export function PageReader({
  payload,
  page,
  surface,
  classroomSlug = null,
  onRefresh,
  navigatePage = null,
  notify = toastNotify,
  apiBase = '',
  downloadOrigin = '',
  embedded = false,
  renderHeader,
  notices = null,
  preview = null,
  onReady,
  bodyOnly = false,
  embedParentOrigin = null,
  viewportTracking = false,
  codeExercises = null,
}: PageReaderProps) {
  // A refresh that came back with a payload (a host with no router) replaces
  // content AND section state in one update — the unlock settles on a new
  // `readerSections` identity — until the host hands over another payload or
  // another page.
  const [refreshed, setRefreshed] = useState<RefreshedPayload | null>(null);
  const current =
    refreshed && refreshed.base === payload && refreshed.pageId === page.id
      ? refreshed.payload
      : payload;
  const payloadRef = useRef(payload);
  payloadRef.current = payload;
  const pageIdRef = useRef(page.id);
  pageIdRef.current = page.id;
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;

  const refresh = useCallback(async () => {
    const run = onRefreshRef.current ?? NO_REFRESH;
    const base = payloadRef.current;
    const pageId = pageIdRef.current;
    const next = await run();
    if (next && pageIdRef.current === pageId) setRefreshed({ base, pageId, payload: next });
  }, []);

  // This reader's ticks and unlocks. Here, not in the viewer, so a viewer
  // rebuild (asset retry) never drops an unlock in flight.
  const sections = useReaderSectionsState(page.id, current.readerSections, current.signInUrl, {
    refresh,
    notify,
    apiBase,
  });
  // Stored refs stay in the document; these are the URLs to display them with.
  const assets = useAssetMap(current.assets, page.id);
  // An expired signature on a stale tab re-resolves once instead of leaving a
  // page of broken images; the epoch rebuilds the viewer with the new map.
  // Only where the host can load the page again: with nothing to refresh
  // from (the MCP's page render) a failed image must not rebuild the viewer
  // under a measurement.
  const assetEpoch = useAssetRetry(refresh, Boolean(onRefresh));
  // Comments: only for a member who may read them (the key is absent otherwise).
  const comments = usePageCommentsController(page.id, current.readerComments, {
    apiBase,
    notify,
  });

  // The lexicon: the cards of the terms the shipped document marks (a mark
  // whose id is not among them draws as plain text), and this reader's
  // "Know it" ticks. Read from `current`: an unlock's refresh brings the
  // terms of the body it adds.
  const lexiconCards = current.terms ?? NO_TERMS;
  const canKnow = current.lexicon?.canKnow === true;
  const known = useLexiconKnown({ pageId: page.id }, lexiconCards, canKnow, { apiBase, notify });
  const termRender = useMemo<TermRenderValue>(
    () => ({ mode: 'reader', terms: lexiconCards }),
    [lexiconCards]
  );
  const hasTerms = Object.keys(lexiconCards).length > 0;
  // A term's entry on the Lexicon page, for a member in the app (the payload
  // decides who: never a class site, a render or a reader with no role),
  // keeping the embed context of this address as page links do. Built when a
  // card draws it, in the browser.
  const lexiconHref = useMemo(
    () =>
      surface === 'app' && current.lexicon?.canOpenPage === true && classroomSlug
        ? (termId: string) =>
            buildEmbeddedLexiconHref(
              classroomSlug,
              typeof window === 'undefined' ? '' : window.location.search,
              termId
            )
        : null,
    [surface, current.lexicon?.canOpenPage, classroomSlug]
  );
  const [readerRoot, setReaderRoot] = useState<HTMLDivElement | null>(null);

  // BlockNote's theme follows the `dark` CLASS on <html> (the boot script's
  // and the host's, from the OS or a `?theme=`), the signal every `dark:`
  // utility around the reader keys on too.
  const [isClient, setIsClient] = useState(false);
  const [darkMode, setDarkMode] = useState(false);
  useEffect(() => {
    setIsClient(true);
    const root = document.documentElement;
    const sync = () => setDarkMode(root.classList.contains('dark'));
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);

  // Once the document is on screen: go to the heading the address names (once
  // per page — a viewer rebuilt by an asset retry must not pull the reader
  // back), and tell the host.
  const [ready, setReady] = useState(false);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const scrolledFor = useRef<string | null>(null);
  const handleMounted = useCallback(() => {
    if (scrolledFor.current !== pageIdRef.current) {
      scrolledFor.current = pageIdRef.current;
      if (window.location.hash) hashTarget(window.location.hash)?.scrollIntoView();
    }
    setReady(true);
    onReadyRef.current?.();
  }, []);

  const surfaceValue = useMemo<ReaderSurfaceValue>(
    () => ({
      surface,
      links: current.links ?? {},
      scheduleHref: current.scheduleHref ?? null,
      downloadOrigin,
      apiBase,
      classroomSlug,
      navigatePage,
      frameHosts: current.frameHosts ?? null,
      codeExercises,
    }),
    [
      surface,
      current.links,
      current.scheduleHref,
      downloadOrigin,
      apiBase,
      classroomSlug,
      navigatePage,
      current.frameHosts,
      codeExercises,
    ]
  );

  const cover = current.coverImage;
  const coverUrl = cover?.url ? assets.displayUrl(cover.url) : null;
  const commentsButton = comments ? <CommentsButton controller={comments} /> : null;
  const floatingButton = comments && (embedded || !renderHeader);

  return (
    <ReaderSurfaceContext.Provider value={surfaceValue}>
      <TermRenderContext.Provider value={termRender}>
        {renderHeader ? renderHeader(embedded ? null : commentsButton) : null}
        {floatingButton && comments && (
          <CommentsButton controller={comments} floating viewportTracking={viewportTracking} />
        )}
        {comments && (
          <CommentsPanel
            controller={comments}
            embedded={embedded}
            viewportTracking={viewportTracking}
          />
        )}
        {notices}

        <div
          ref={setReaderRoot}
          className="page-reader"
          data-reader-surface={surface}
          {...(ready ? { 'data-reader-ready': 'true' } : {})}
        >
          {coverUrl && !bodyOnly && (
            <ReaderCover
              imageUrl={coverUrl}
              position={cover?.position ?? 50}
              highlighted={Boolean(preview?.coverChanged)}
            />
          )}

          <div
            className={
              // In the embedded, autoHeight card (the webapp's own window around
              // this reader) the text sits a little left of centre, matching the
              // owner/teacher editor window: room is reserved on the right for
              // the page outline menu, so the column centres in what is left —
              // see the same comment, in more detail, on the editor's wrapper in
              // $classroomSlug.$pageId/route.tsx. Not for bodyOnly (the class
              // site draws its own chrome) or the peek drawer / class site /
              // MCP render (none of them report viewportTracking).
              viewportTracking && !bodyOnly
                ? comments?.panelOpen
                  ? 'pl-4'
                  : 'pl-4 pr-[min(7rem,8vw)]'
                : undefined
            }
          >
            <div
              className={
                bodyOnly
                  ? undefined
                  : `mx-auto px-4 sm:px-6 lg:px-8 pb-16 ${comments?.panelOpen ? '' : pageWidthClass(page.width)} ${coverUrl ? 'mt-12' : 'mt-16'}`
              }
            >
              {!bodyOnly && (
                <div>
                  <h1 className="text-5xl font-bold text-gray-900 dark:text-white mb-6">
                    {page.title || 'Untitled'}
                  </h1>
                </div>
              )}

              {page.is_draft && !bodyOnly && (
                <Pill hue="honey" className="mb-2">
                  Draft
                </Pill>
              )}

              {/* The page's own open threads (page-level), above the document. */}
              {comments && (
                <PageDiscussion
                  controller={comments}
                  pageLevelOnLoad={current.readerComments?.pageLevel ?? 0}
                />
              )}

              <div className={bodyOnly ? undefined : 'mt-2'}>
                {!isClient ? (
                  /* SSR placeholder — BlockNote requires browser APIs */
                  <LoadingContent />
                ) : (
                  <Suspense fallback={<LoadingContent />}>
                    {preview?.css && <style>{preview.css}</style>}
                    <div className={preview?.css ? 'preview-highlight' : undefined}>
                      <BlockNoteViewer
                        // The epoch rebuilds the viewer after a 403 retry — BlockNote
                        // asks for a file URL once per mount, so a refreshed map only
                        // reaches it through a remount. Safe here and only here: the
                        // viewer holds no unsaved state, the editor does.
                        key={`${page.id}:${assetEpoch}`}
                        content={current.content}
                        darkMode={darkMode}
                        resolveFileUrl={assets.resolveFileUrl}
                        srcSets={current.srcSets}
                        displayUrl={assets.displayUrl}
                        pageId={page.id}
                        mediaDownloads={current.mediaDownloads}
                        downloadOrigin={downloadOrigin}
                        readerSections={sections}
                        comments={comments?.bridge ?? null}
                        headingAnchors
                        // The MCP's page render shows every toggle's body.
                        togglesOpen={surface === 'render'}
                        onMounted={handleMounted}
                        classroomSlug={classroomSlug ?? undefined}
                        embedParentOrigin={embedParentOrigin}
                        viewportTracking={viewportTracking}
                      />
                    </div>
                  </Suspense>
                )}
              </div>
            </div>
          </div>
        </div>
        {hasTerms && (
          <ReaderTerms
            container={readerRoot}
            cards={lexiconCards}
            known={known}
            lexiconHref={lexiconHref}
          />
        )}
      </TermRenderContext.Provider>
    </ReaderSurfaceContext.Provider>
  );
}

export default PageReader;
