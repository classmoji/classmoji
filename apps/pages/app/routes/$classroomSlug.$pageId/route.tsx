import { Pill } from '~/components/ui/Pill.tsx';
import {
  useLoaderData,
  useFetcher,
  useNavigate,
  useOutletContext,
  useBlocker,
  useRevalidator,
} from 'react-router';
import { useAssetMap, useAssetRetry } from '~/hooks/useAssetMap.ts';
import type { AssetSrcSets } from '~/hooks/useAssetSrcSets.ts';
import {
  usePageCommentsController,
  type PageCommentsController,
} from '~/components/comments/usePageCommentsController.ts';
import { PageReader } from '~/components/reader/PageReader.tsx';
import { pageWidthClass } from '~/components/reader/pageWidth.ts';
import {
  DEFAULT_READER_SURFACE,
  ReaderSurfaceContext,
  inAppPageHref,
  type ReaderSurfaceValue,
} from '~/components/reader/readerSurface.ts';
import { CommentsButton, CommentsPanel } from '~/components/comments/CommentsPanel.tsx';
import { PageDiscussion } from '~/components/comments/PageDiscussion.tsx';
import { useState, useEffect, useMemo, useRef, useCallback, lazy, Suspense } from 'react';
import { IconPhoto } from '@tabler/icons-react';
import { bridgeTarget, buildCoverMessage } from '~/routes/$classroomSlug/embedBridge.ts';
import { toast } from 'react-toastify';

import Header from '~/components/layout/Header.tsx';
import HeaderImage from '~/components/editor/HeaderImage.tsx';
import { useCodeExerciseDialog } from '~/components/editor/useCodeExerciseDialog.tsx';
import PageOutline from '~/components/outline/PageOutline.tsx';
import { PageMediaProvider, usePageMedia } from '~/components/editor/media/PageMedia.tsx';
import { fetchMediaDisplayUrl } from '~/components/editor/media/mediaDisplayUrl.ts';
import { useCoverUpload, type LiveCoverTarget } from '~/components/editor/media/useCoverUpload.ts';
import type { UploadCapability } from '@classmoji/services/media/router';
import {
  PreviewBar,
  PendingPreviewBanner,
  NoPreviewNotice,
  ConflictPanel,
} from '~/components/preview/PreviewControls.tsx';
import { diffBlockOps, type BlockOp } from '~/components/editor/blockOpsDiff.ts';
import { useCollabSession } from '~/components/editor/collab/useCollabSession.ts';
import { agentTouchCss } from '~/components/editor/collab/agentTouch.ts';
import { useLiveCover } from '~/components/editor/collab/useLiveCover.ts';
import { PeerAvatar, SyncStatusIndicator } from '~/components/editor/collab/LiveHeaderControls.tsx';
import SaveVersionPopover from '~/components/editor/collab/SaveVersionPopover.tsx';
import {
  LeaveLiveDialog,
  LiveUnavailableNotice,
  LiveUnreachableNotice,
  LiveRejectedBanner,
} from '~/components/editor/collab/LiveNotices.tsx';
import {
  SAVE_VERSION_MESSAGES,
  SAVE_VERSION_SYNC_WAIT_MS,
  SAVE_VERSION_WAIT_MS,
  offerCopyUnsaved,
  applyPageMeta,
  autoReloadAllowed,
  claimStaleReload,
  deriveSyncStatus,
  isCollabMode,
  liveLeaveUnsafe,
  liveUnreachable,
  newSaveVersionRequestId,
  peerLabel,
  rejectionNotice,
  saveMachineryEnabled,
  saveVersionGate,
  saveVersionOutcome,
  type CollabPeer,
  type LiveCheckpoint,
  type PendingSaveVersion,
  type SaveVersionOutcome,
  type SyncStatus,
} from '~/utils/collab.ts';
import { LIVE_PAGE_MESSAGE } from '~/utils/liveGates.ts';
import { createAssetResolver } from '~/utils/liveAssets.ts';
import type { PageEditorHandle } from '~/components/editor/PageEditor.tsx';
import type { EditorLexicon } from '~/components/lexicon/types.ts';
import { LegacyPageNotice } from '~/components/LegacyPageNotice.tsx';
import {
  hasPreviewChanges,
  previewChangesSummary,
  previewHighlightCss,
} from '~/components/preview/previewHighlight.ts';
import {
  opsPathEligible,
  deriveSaveMergeReport,
  deriveSaveConflict,
  fetcherMatchesPage,
  isTermMarkRefusal,
  saveRefusalNotice,
  saveStart,
  termRecoveryBaseline,
  type SaveBaseline,
  type SaveFetcherData,
} from './saveState.ts';

const PageEditor = lazy(() => import('~/components/editor/PageEditor.tsx'));
const BlockNoteViewer = lazy(() => import('~/components/viewer/BlockNoteViewer.tsx'));

// Import server-only code from co-located .server.ts file
export { loader, action, headers } from './route.server.ts';

/**
 * "Choose from media" beside "Add cover": an image the classroom already
 * stores in media, as the cover. Renders nothing where media is unavailable.
 */
function ChooseCoverFromMedia({
  onChoose,
  centered = false,
}: {
  onChoose: (ref: string) => void;
  centered?: boolean;
}) {
  const media = usePageMedia();
  if (!media.canUseMedia) return null;
  return (
    <button
      type="button"
      onClick={async () => {
        const item = await media.choose('IMAGE');
        if (item) onChoose(item.ref);
      }}
      className={
        centered
          ? 'hosted-cover-btn'
          : 'flex items-center gap-1.5 px-2 py-1 text-sm text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800 rounded transition-colors'
      }
    >
      Choose from media
    </button>
  );
}

/** Avatars shown before the rest collapse into "+N" in the floating toolbar — less room than the full header's own (`LiveHeaderControls.tsx`'s `MAX_AVATARS_COMPACT`). */
const MAX_TOOLBAR_AVATARS = 3;

/**
 * Embedded editors have no header: the live-sync status, "Save version" and
 * the comments launcher float as one toolbar instead, top-right — the same
 * row and order the full header shows them in (see Header.tsx), minus the
 * "Saved to GitHub" line, which needs more room than a small floating toolbar
 * has. Unlike the full header, this one has no pill background of its own —
 * it floats directly over the page, so each item carries its own look: the
 * comments launcher stays a round filled button, "Save version" its own
 * filled rounded-rectangle button, and the sync status (peers + cloud label)
 * plain text with no fill or border.
 *
 * `viewportTracking` true anchors it to the live viewport CSS variables
 * (`embedViewport.ts`) instead of plain `position: fixed`, which inside an
 * auto-height embed is fixed to this document's own (now very tall) box —
 * not the browser's viewport, which the host's own scrolling carries this
 * box within.
 */
function EmbeddedFloatingToolbar({
  viewportTracking,
  liveHeader,
  comments,
}: {
  viewportTracking: boolean;
  liveHeader: {
    peers: CollabPeer[];
    syncStatus: SyncStatus;
    onSaveVersion: ((message?: string) => void) | null;
    savingVersion: boolean;
    checkpoint: LiveCheckpoint | null;
    editsSince: boolean;
  } | null;
  comments: PageCommentsController | null;
}) {
  // Nothing here has room once the panel is open: it sits over this same top-right
  // corner, and the avatars/sync/save-version pill (not just the comments toggle)
  // would otherwise peek out from behind it.
  if ((!liveHeader && !comments) || comments?.panelOpen) return null;
  const peers = liveHeader?.peers ?? [];
  const shownPeers = peers.slice(0, MAX_TOOLBAR_AVATARS);
  const hiddenPeers = peers.slice(MAX_TOOLBAR_AVATARS);
  // The button's own label doubles as the "saved to GitHub" status here (no room
  // for a separate indicator, unlike the full header's own): checked only once a
  // checkpoint is known and this session has no edits since it.
  const saved = Boolean(
    liveHeader?.checkpoint && !liveHeader.checkpoint.error && !liveHeader.editsSince
  );
  return (
    <div
      className={`${
        viewportTracking ? 'absolute' : 'fixed top-6'
      } right-3 z-40 flex items-center gap-3`}
      style={viewportTracking ? { top: 'calc(var(--embed-viewport-top, 0px) + 1rem)' } : undefined}
    >
      {liveHeader && (
        <>
          {shownPeers.length > 0 && (
            <div className="flex -space-x-1.5">
              {shownPeers.map(peer => (
                <PeerAvatar key={peer.key} peer={peer} ring={false} size="md" />
              ))}
              {hiddenPeers.length > 0 && (
                <span
                  role="img"
                  aria-label={hiddenPeers.map(peerLabel).join(', ')}
                  title={hiddenPeers.map(peerLabel).join(', ')}
                  className="inline-flex h-7 min-w-7 items-center justify-center rounded-full bg-gray-200 px-1 text-xs font-semibold text-gray-700 dark:bg-neutral-700 dark:text-gray-200"
                >
                  +{hiddenPeers.length}
                </span>
              )}
            </div>
          )}
          {/* Closer together once "Saved" is plain text too (`saved`): read as one
              status, not two pieces of UI with the button's old gap between them. */}
          <div className={`flex items-center ${saved ? 'gap-1' : 'gap-3'}`}>
            <SyncStatusIndicator status={liveHeader.syncStatus} />
            {liveHeader.onSaveVersion && (
              <SaveVersionPopover
                onSave={message => liveHeader.onSaveVersion?.(message || undefined)}
                saving={liveHeader.savingVersion}
                compact
                openDirection="down"
                saved={saved}
              />
            )}
          </div>
        </>
      )}
      {comments && <CommentsButton controller={comments} toolbar />}
    </div>
  );
}

/**
 * "Add cover" (and "Choose from media") for a page with no cover yet.
 *
 * A component of its own, rendered inside `PageMediaProvider`, because the
 * upload goes through the storage router with the classroom's media — a hook
 * called in `PageRoute` itself would sit above the provider and see none.
 * It owns `coverFetcher`'s failure toast for the same reason.
 */
function CoverAdder({
  fetcher,
  capability,
  live = null,
  centered = false,
}: {
  fetcher: ReturnType<typeof useFetcher>;
  capability: UploadCapability | null;
  /** Live editing: the cover is set in the live document, not by the action. */
  live?: LiveCoverTarget | null;
  /**
   * The webapp's editor window: a row across the top, centred, in the same place and
   * style as the cover controls it gives way to (`hosted-cover-row` / `hosted-cover-btn`).
   */
  centered?: boolean;
}) {
  const cover = useCoverUpload(fetcher, capability, live);

  return (
    // Editor chrome: no click burst.
    <div
      className={
        centered
          ? 'hosted-cover-row flex w-full items-center justify-center gap-1 py-1.5 text-sm'
          : 'flex items-center gap-2 mb-2'
      }
      data-no-burst=""
    >
      {cover.uploading ? (
        <div className="flex items-center gap-1.5 px-2 py-1 text-sm text-gray-500 dark:text-gray-400">
          <div className="w-4 h-4 border-2 border-gray-400 border-t-transparent rounded-full animate-spin" />
          Uploading...
        </div>
      ) : (
        <button
          type="button"
          onClick={() => {
            const input = document.createElement('input');
            input.type = 'file';
            input.accept = 'image/*';
            input.onchange = (e: Event) => {
              const file = (e.target as HTMLInputElement).files?.[0];
              if (file) cover.upload(file);
            };
            input.click();
          }}
          className={
            centered
              ? 'hosted-cover-btn'
              : 'flex items-center gap-1.5 px-2 py-1 text-sm text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800 rounded transition-colors'
          }
        >
          {!centered && <IconPhoto size={16} />}
          Add cover
        </button>
      )}
      {fetcher.state === 'idle' && !cover.uploading && (
        <ChooseCoverFromMedia
          centered={centered}
          onChoose={ref =>
            live
              ? live.setCover({ url: ref, position: 50 })
              : fetcher.submit(
                  { intent: 'set-header-image', url: ref, position: 50 },
                  { method: 'POST', encType: 'application/json' }
                )
          }
        />
      )}
    </div>
  );
}

const PageRoute = () => {
  const loaderData = useLoaderData<typeof import('./route.server.ts').loader>();
  // The class's lexicon for the editors (staff editors only; absent for a
  // reader, whose terms come in the reader payload).
  const editorLexicon = (loaderData as { lexicon?: EditorLexicon | null }).lexicon ?? null;
  const {
    page,
    classroom,
    content,
    coverImage,
    canEdit: canEditRole,
    preview,
    notice,
    noticeAutoMerged,
    noticePreviewKept,
    contentSha,
    resolvedAssets,
    resolvedSrcSets,
    uploadCapability,
    collab,
    liveCheckpoint,
    liveUnavailable,
    legacyNotice,
    legacyReadOnly,
    previewChanges,
    sectionStats,
    // The shared reader's payload, on every path that shows the page
    // read-only (`PageReader` below); null for the editors.
    reader,
    // Our own hosts, for the editors' embed and video blocks (the reader's
    // come in its payload).
    frameHosts,
    codeExercises,
    // The EDITORS' page comments: only for a signed-in member (the key is
    // absent otherwise, and then nothing comment-related is drawn). The
    // reader's are in its payload.
    readerComments,
  } = loaderData;
  // Loading the page again: the reader's refresh (after an unlock, or once on
  // an expired signature) and the editors' asset retry. Resolves once the new
  // loader data is in.
  const revalidator = useRevalidator();
  const revalidateRef = useRef(revalidator.revalidate);
  revalidateRef.current = revalidator.revalidate;
  const revalidatePage = useCallback(async () => {
    await revalidateRef.current();
  }, []);
  // In-app navigation to another page of this classroom, keeping the embed
  // context (embed/parentOrigin/theme) of the webapp's docked and peek views
  // and staying bare in the canonical app — buildEmbeddedPageHref forwards,
  // never forces, `embed`. The page links of the reader and the editors use it.
  const navigate = useNavigate();
  const classroomSlug = classroom.slug;
  const navigatePage = useCallback(
    (pageId: string) => {
      const href = inAppPageHref(classroomSlug, pageId, window.location.search);
      if (href) navigate(href);
    },
    [navigate, classroomSlug]
  );
  const editorRef = useRef<PageEditorHandle | null>(null);
  const { edit: editCodeExercise, dialog: codeExerciseDialog } = useCodeExerciseDialog(
    editorRef,
    page.id,
    codeExercises?.runner ?? null
  );
  // What the editors' blocks read: no link map (their own rendering), this
  // app's navigation, and our hosts for the frame rule (an author's embed
  // shows exactly what readers get).
  const editorSurface = useMemo<ReaderSurfaceValue>(
    () => ({
      ...DEFAULT_READER_SURFACE,
      surface: 'app',
      classroomSlug,
      navigatePage,
      frameHosts: frameHosts ?? null,
      codeExercises: codeExercises ? { ...codeExercises, edit: editCodeExercise } : null,
    }),
    [classroomSlug, navigatePage, frameHosts, codeExercises, editCodeExercise]
  );
  // Stored refs stay in the document; these are the URLs to display them with.
  const assets = useAssetMap(resolvedAssets, page.id);
  // An expired `edit` signature on a stale tab re-resolves once instead of
  // leaving a page of broken images. Off while the reader is shown: it has
  // its own, and one failure must not refresh twice.
  const assetEpoch = useAssetRetry(revalidatePage, !reader);
  // Responsive candidates, keyed by the stored reference and handed to the
  // image and profile blocks through context. A save-merge folds in blocks this
  // client has never seen, and the loader's map has no entry for them — the
  // action ships theirs alongside the merged document, and they are layered on
  // top here until the next load makes them part of the loader payload.
  const [mergedSrcSets, setMergedSrcSets] = useState<AssetSrcSets>({});
  const srcSets = useMemo(
    () => ({ ...(resolvedSrcSets ?? {}), ...mergedSrcSets }),
    [resolvedSrcSets, mergedSrcSets]
  );
  // A media file just placed in the page (an upload, a pick) has no entry in
  // the loader's map yet — the loader only resolves the SAVED document — so its
  // display URL is fetched and remembered before the block or cover gets the
  // reference.
  const placeMedia = useCallback(
    async (ref: string) => {
      assets.remember(ref, await fetchMediaDisplayUrl(page.id, ref));
    },
    [assets, page.id]
  );
  const outletContext = useOutletContext<{
    isEmbedded?: boolean;
    coverHost?: { parentOrigin: string | null } | null;
    viewportTracking?: boolean;
    embedParentOrigin?: string | null;
  }>();
  const isEmbedded = outletContext?.isEmbedded || false;
  // The webapp's editor window draws the cover itself, behind its own chrome;
  // this document then keeps only the controls (see HeaderImage `hosted`).
  const coverHostOrigin = outletContext?.coverHost?.parentOrigin ?? null;
  // The host is reporting where its own scrolling puts this (tall,
  // auto-height) document in the browser's viewport (`parseViewportMessage`),
  // so the floating toolbar below can track it via `useFloatingEmbedTop`.
  // False in every other embed (the peek drawer's fixed-viewport iframe
  // genuinely scrolls inside itself, where plain `position: fixed` already
  // tracks it correctly).
  const viewportTracking = Boolean(outletContext?.viewportTracking);
  // The one origin this document may ask to scroll on its behalf
  // (`CommentsHost`'s click-to-focus, when the host owns scrolling) — see
  // `embedParentOrigin` on `$classroomSlug/route.tsx`'s outlet context.
  const embedParentOrigin = outletContext?.embedParentOrigin ?? null;
  // Preview mode is strictly read-only — editing chrome is suppressed while
  // rendering the pending preview branch (plan §3b).
  const isPreview = Boolean(preview?.active);
  // Comments are on the published page: none on a preview branch (its blocks
  // and text are not what the threads were written on). The editors' only:
  // the reader owns its own controller.
  const comments = usePageCommentsController(page.id, isPreview || reader ? null : readerComments);
  // Live editing switched on but unreachable, with unsaved live edits: the
  // page is shown read-only (the loader explains why below the header). A
  // page git still holds as legacy HTML gets no editor either, live or git
  // (utils/legacyPage.ts: collab refuses its room, and a git save would write
  // the empty document over it); the loader sends no `collab` for it.
  const canEdit = canEditRole && !isPreview && !liveUnavailable && !legacyReadOnly;
  // Live editing (a classroom with collab on): the document is the room's,
  // and none of the git save machinery below runs — no ops diff, chooser,
  // merged adoption, Cmd-S save, unload warning or unsaved tracking.
  const liveMode = canEdit && isCollabMode(collab);
  const saveEnabled = saveMachineryEnabled({ canEdit, collab });
  const { session, state: liveState } = useCollabSession(liveMode ? collab : null);
  const liveRefused = liveMode ? liveState.rejected : null;
  // Blocks an agent just changed: a fading mark in the agent's colour.
  const agentTouchStyles = useMemo(
    () => agentTouchCss(liveState.agentTouches, 'page-editor'),
    [liveState.agentTouches]
  );
  const liveEditable = liveMode && !liveRefused;
  // The title: on a live page only once the room has synced, and never once
  // it refused this session.
  const titleEditable = liveMode ? liveEditable && liveState.hasSynced : canEdit;
  // Title and width changed by someone else on a live page arrive as a room
  // message and apply in place (no reload); otherwise the loader's.
  const liveMeta = liveMode ? liveState.pageMeta : null;
  const { title: pageTitle, width: pageWidth } = applyPageMeta(
    { title: page.title, width: page.width },
    liveMeta
  );
  const widthClass = pageWidthClass(pageWidth);
  const fetcher = useFetcher();
  const titleFetcher = useFetcher();
  const coverFetcher = useFetcher();

  // Save state (explicit saves only)
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const [saveStatus, setSaveStatus] = useState('saved');
  // The diff-at-save baseline, bound to the sha it represents (P1): the
  // NORMALIZED editor document at that sha. Captured from the editor after
  // mount (P2 — same BlockNote normalization on both sides, so untouched
  // stored blocks never emit phantom updates) and re-captured after a
  // merged-adoption remount. `null` until the editor's onReady fires.
  const savedBaselineRef = useRef<SaveBaseline | null>(null);
  // The sha the NEXT editor onReady should pair its snapshot with (the loaded
  // sha, or a merged save's new sha set just before the epoch remount).
  const pendingBaselineShaRef = useRef<string | null>(contentSha);

  // Conflict token (F2, 4b parity with slides): content.json's sha, seeded
  // ONCE from the loader (deliberately not re-synced on revalidation — the
  // editor's content is still what the initial load produced, so refreshing
  // the token mid-edit would let a stale save pass the server's sha check).
  // Refreshed only from a successful save's response; echoed on every save.
  const [contentToken, setContentToken] = useState<string | null>(contentSha);
  // The page id the CURRENT save fetcher exchange was stamped for (P4). The
  // fetcher survives same-route param navigation, so its data is read only
  // while this still matches page.id — otherwise a pending conflict chooser
  // ghosts onto the next page and Apply fires a wrong-page save chain. Set at
  // every save submission; deliberately NOT cleared on navigation (a stale
  // stamp keeps the gate closed on the new page until it saves).
  const saveReportPageIdRef = useRef(page.id);
  // The save answer whose size sentence was last shown: the completion effect
  // below re-runs on other changes, and each answer is shown once.
  const toastedSaveRef = useRef<unknown>(null);
  const fetcherData = fetcher.data as SaveFetcherData | undefined;
  const fetcherMatches = fetcherMatchesPage(saveReportPageIdRef.current, page.id);
  // Phase 7.5: a stale save's 3-way merge hit true collisions — the per-unit
  // report the save-variant conflict chooser renders (gated to this page, P4).
  const saveMergeReport = useMemo(
    () => deriveSaveMergeReport(fetcherData, fetcherMatches),
    [fetcherData, fetcherMatches]
  );
  // True once a save 409'd with NO mergeable report (legacy/fallback path):
  // the page changed underneath this editor session — reload banner (P4-gated).
  const saveConflict = deriveSaveConflict(fetcherData, fetcherMatches, saveMergeReport);
  // The exact content string the last save posted — a chooser re-submit (or
  // auto re-run) carries the SAME document.
  const lastPostedContentRef = useRef<string | null>(null);
  // The serialized ops of the last save when it went down the diff-at-save
  // path (null = it was a whole-document save). A chooser re-submit carries
  // the SAME ops; the whole-doc fallback clears it.
  const lastPostedOpsRef = useRef<string | null>(null);
  // Set when the user chooses Reload from the conflict banner — the banner
  // already warned that unsaved changes are discarded, so skip the browser's
  // beforeunload double-prompt.
  const skipUnloadWarningRef = useRef(false);

  // The document the editor mounts from. Normally the loader's content; after
  // a merged save (7.5) it becomes the server's MERGED document and the epoch
  // bump remounts the editor — its local copy lacked the folded-in concurrent
  // changes, and a fresh token over a stale document would clobber them on
  // the next save.
  const [editorDoc, setEditorDoc] = useState(content);
  const [editorEpoch, setEditorEpoch] = useState(0);
  // Navigating to a different page keeps this component mounted (same route,
  // new params) — re-seed the per-page editing state (React's sanctioned
  // render-time reset for prop-derived state), including the pending
  // save/conflict UI (P4) so nothing ghosts across pages.
  //
  // Leaving the reader for an editor on the SAME page is the same reset: the
  // reader's loader data carries no editor document (`content` is null while
  // `reader` is set), so staff who opened `?preview=1` directly and then
  // discard or leave the preview must mount the editor from the document the
  // loader now sends, never from the null it sent before.
  const lastPageIdRef = useRef(page.id);
  const lastShownReaderRef = useRef(Boolean(reader));
  if (lastPageIdRef.current !== page.id || lastShownReaderRef.current !== Boolean(reader)) {
    lastPageIdRef.current = page.id;
    lastShownReaderRef.current = Boolean(reader);
    setEditorDoc(content);
    setEditorEpoch(0);
    setContentToken(contentSha);
    savedBaselineRef.current = null;
    pendingBaselineShaRef.current = contentSha;
    lastPostedContentRef.current = null;
    lastPostedOpsRef.current = null;
    setHasUnsavedChanges(false);
    setSaveStatus('saved');
  }

  // Client-only flag — prevents BlockNote from rendering during SSR
  const [isClient, setIsClient] = useState(false);

  // Detect dark mode
  const [darkMode, setDarkMode] = useState(false);

  // Title editing state
  const [isEditingTitle, setIsEditingTitle] = useState(false);
  const [titleValue, setTitleValue] = useState(pageTitle || 'Untitled');

  // Explicit save — called by Cmd/Ctrl+S or Save button
  const handleSave = useCallback(() => {
    if (!saveEnabled || !editorRef.current) return;

    const currentContent = editorRef.current.getContent();
    const currentContentStr = JSON.stringify(currentContent);

    const baseline = savedBaselineRef.current;
    const start = saveStart(baseline, currentContentStr, fetcher.state !== 'idle');
    if (start !== 'post') {
      if (start === 'saved') {
        setHasUnsavedChanges(false);
        setSaveStatus('saved');
      }
      return;
    }

    // Preserved for the save-merge chooser and the whole-doc fallback: a
    // conflict re-submit must carry the SAME document that produced the report.
    lastPostedContentRef.current = currentContentStr;
    // Stamp this exchange with the current page (P4).
    saveReportPageIdRef.current = page.id;

    // Diff-at-save: post only the CHANGED blocks as ops — but ONLY when the
    // baseline we diff against is the document the conflict token names (P1
    // pairing guard). The server replays the ops onto base_sha, so a desynced
    // baseline (e.g. a cover write advanced the token past this document)
    // would replay onto the wrong base and silently clobber concurrent edits —
    // fall back to the whole-document save (always correct) instead. Any
    // anomaly in the diff itself (duplicate ids, cross-scope move, complex
    // reorder) also yields null → the whole-document save (the 7.5 path).
    let ops: BlockOp[] | null = null;
    if (opsPathEligible(baseline, contentToken)) {
      try {
        ops = diffBlockOps(JSON.parse(baseline.content), currentContent);
      } catch {
        ops = null;
      }
    }

    if (ops && ops.length === 0) {
      // Canonically identical (only serialization order differs) — nothing to
      // commit; re-pin the baseline to the exact current string.
      savedBaselineRef.current = { sha: contentToken, content: currentContentStr };
      setHasUnsavedChanges(false);
      setSaveStatus('saved');
      return;
    }

    setSaveStatus('saving');
    if (ops) {
      const opsStr = JSON.stringify(ops);
      lastPostedOpsRef.current = opsStr;
      fetcher.submit(
        // base_sha: the token names the exact document the ops were diffed
        // against; content_sha rides along as the CAS token (same value).
        { intent: 'save', ops: opsStr, base_sha: contentToken, content_sha: contentToken },
        { method: 'POST', encType: 'application/json' }
      );
      return;
    }

    lastPostedOpsRef.current = null;
    fetcher.submit(
      // content_sha: the conflict token the action CAS-checks the write
      // against (null = content.json doesn't exist yet → creation).
      { intent: 'save', content: currentContentStr, content_sha: contentToken },
      { method: 'POST', encType: 'application/json' }
    );
  }, [saveEnabled, fetcher, contentToken, page.id]);
  // Held by ref: after a term-mark refusal the completion effect saves again
  // once the person has taken the marks off (when those marks were the only
  // change, that save finds nothing to post and the page reads as saved).
  const handleSaveRef = useRef(handleSave);
  handleSaveRef.current = handleSave;

  // Apply the save-merge chooser's decisions (Phase 7.5): re-submit the SAME
  // posted content with one {id, choose} per conflict and the report's
  // ours_sha pin. The editor is still mounted, so prefer its live document
  // (the server re-validates the conflict set either way).
  const handleApplySaveResolutions = useCallback(
    (resolutions: Array<{ id: string; choose: 'ours' | 'theirs' }>) => {
      if (!saveMergeReport) return;
      // Stamp the resolution exchange with the current page (P4).
      saveReportPageIdRef.current = page.id;

      // Ops-save conflict: the re-submit carries the SAME ops (the server
      // re-materializes theirs = base + ops and re-validates the set).
      if (lastPostedOpsRef.current) {
        setSaveStatus('saving');
        fetcher.submit(
          {
            intent: 'save',
            ops: lastPostedOpsRef.current,
            base_sha: contentToken,
            content_sha: contentToken,
            resolutions: JSON.stringify(resolutions),
            ...(saveMergeReport.oursSha ? { ours_sha: saveMergeReport.oursSha } : {}),
          },
          { method: 'POST', encType: 'application/json' }
        );
        return;
      }

      const current = editorRef.current?.getContent();
      const content = current ? JSON.stringify(current) : lastPostedContentRef.current;
      if (!content) return;
      lastPostedContentRef.current = content;
      setSaveStatus('saving');
      fetcher.submit(
        {
          intent: 'save',
          content,
          content_sha: contentToken,
          resolutions: JSON.stringify(resolutions),
          ...(saveMergeReport.oursSha ? { ours_sha: saveMergeReport.oursSha } : {}),
        },
        { method: 'POST', encType: 'application/json' }
      );
    },
    [fetcher, contentToken, saveMergeReport, page.id]
  );

  // A `code`-bearing refusal: a chooser re-submit hit a stale ours_sha pin or
  // a changed conflict set, or an ops save's base didn't match
  // (OPS_BASE_MISMATCH). Either way the recovery is the same: ONE plain
  // whole-document re-run with the SAME posted content — it either lands
  // (possibly merged) or produces a FRESH report. Bounded: a plain whole-doc
  // save never answers with `code`, so this runs at most once per attempt.
  useEffect(() => {
    // Only recover the fetcher exchange that belongs to THIS page (P4) — a
    // stale code-bearing refusal from another page must not fire a save here.
    if (saveReportPageIdRef.current !== page.id) return;
    if (fetcher.state !== 'idle') return;
    if (!fetcher.data?.code || fetcher.data?.conflict) return;
    const content = lastPostedContentRef.current;
    if (!content) return;
    lastPostedOpsRef.current = null;
    saveReportPageIdRef.current = page.id;
    setSaveStatus('saving');
    fetcher.submit(
      { intent: 'save', content, content_sha: contentToken },
      { method: 'POST', encType: 'application/json' }
    );
  }, [fetcher.state, fetcher.data, fetcher, contentToken, page.id]);

  // Track editor changes (mark unsaved, but don't auto-save)
  const handleEditorChange = useCallback(
    (document: unknown) => {
      if (!saveEnabled) return;

      const currentContentStr = JSON.stringify(document);
      // Compared against the normalized baseline (P2) — an unchanged document
      // stringifies identically on both sides, so it never marks unsaved.
      if (savedBaselineRef.current?.content === currentContentStr) return;

      setHasUnsavedChanges(true);
      setSaveStatus('unsaved');
    },
    [saveEnabled]
  );

  /**
   * BlockNote's theme follows the `dark` CLASS, not `prefers-color-scheme`.
   *
   * The class is what root.tsx's boot script maintains — from the OS, and from
   * the `?theme=` the webapp passes when it frames this page — and, since
   * `tailwind.css` declares `@custom-variant dark`, it is also what every
   * `dark:` utility of the chrome around the editor keys on. Reading the media
   * query here instead put the page's whole CONTENT surface on a different
   * signal from everything around it, so a light-themed embed on a dark-mode
   * machine drew a dark editor inside a light page. The observer keeps up with
   * the OS listener the script attaches when no `?theme=` was given.
   */
  useEffect(() => {
    setIsClient(true);
    const root = document.documentElement;
    const sync = () => setDarkMode(root.classList.contains('dark'));
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);

  // Update title when page changes
  useEffect(() => {
    setTitleValue(pageTitle || 'Untitled');
    setIsEditingTitle(false);
  }, [page.id, pageTitle]);

  // Post-accept/discard success notice (round-tripped via redirect param).
  // Keyed on notice+sha so each accept is handled exactly once — the stripped
  // URL param leaves `notice` in the loader data until the next revalidation,
  // and a second accept can arrive with the same notice string but a new sha.
  const handledNoticeRef = useRef<string | null>(null);
  useEffect(() => {
    if (!notice) {
      handledNoticeRef.current = null;
      return;
    }
    const noticeKey = `${notice}:${contentSha ?? ''}`;
    if (handledNoticeRef.current === noticeKey) return;
    handledNoticeRef.current = noticeKey;
    if (notice === 'preview-accepted') {
      // The post-accept redirect revalidated the loader, so `content` and
      // `contentSha` are the freshly merged main document — but the mounted
      // editor still shows its pre-merge copy. Adopt through the epoch-remount
      // protocol (baseline recaptured by onReady, same as a merged save).
      // Skipped when this session has unsaved edits: remounting would discard
      // them, and the next save's 3-way merge reconciles them against the new
      // main instead.
      // Live: nothing to adopt — the accept went into the live document, which
      // every open editor already has.
      if (!liveMode && !hasUnsavedChanges) {
        pendingBaselineShaRef.current = contentSha;
        savedBaselineRef.current = null;
        setEditorDoc(content);
        setEditorEpoch(epoch => epoch + 1);
        setContentToken(contentSha);
        setSaveStatus('saved');
      }
      toast.success(
        noticeAutoMerged
          ? `Preview merged —${noticeAutoMerged} change${noticeAutoMerged === 1 ? '' : 's'} merged automatically; changes are now live.`
          : 'Preview merged —changes are now live.'
      );
      if (noticePreviewKept) {
        toast.info('The preview is still listed. Discard it when you no longer need it.');
      }
    } else if (notice === 'preview-discarded') {
      toast.success('Preview discarded.');
    }
    // Strip the params so a refresh doesn't re-toast
    const url = new URL(window.location.href);
    url.searchParams.delete('notice');
    url.searchParams.delete('auto_merged');
    url.searchParams.delete('preview_kept');
    window.history.replaceState({}, '', url);
  }, [
    notice,
    noticeAutoMerged,
    noticePreviewKept,
    content,
    contentSha,
    hasUnsavedChanges,
    liveMode,
  ]);

  // Baseline capture is the editor's onReady (P2), not the raw loader JSON —
  // see handleEditorReady below.

  // Track save completion
  useEffect(() => {
    // Only settle the fetcher exchange that belongs to THIS page (P4).
    if (saveReportPageIdRef.current !== page.id) return;
    if (fetcher.state === 'idle' && fetcher.data?.success) {
      const newSha =
        typeof fetcher.data.sha === 'string' && fetcher.data.sha ? fetcher.data.sha : null;
      if (Array.isArray(fetcher.data.merged_content)) {
        // Semantic save-merge (7.5): the committed document is the MERGE of
        // this editor's content and concurrent server-side changes — adopt it
        // (remount) so the editor matches the fresh token, and tell the user.
        // The NORMALIZED baseline for the adopted doc is captured by the
        // editor's onReady after the epoch remount, paired with the new sha.
        pendingBaselineShaRef.current = newSha;
        // Blocks folded in from main are new to this client — seed their
        // display URLs before the remount, or those images paint broken.
        const merged = fetcher.data.resolved_assets;
        if (merged && typeof merged === 'object') {
          for (const [ref, url] of Object.entries(merged as Record<string, string>)) {
            assets.remember(ref, url);
          }
        }
        const mergedSets = fetcher.data.resolved_src_sets;
        if (mergedSets && typeof mergedSets === 'object') {
          setMergedSrcSets(current => ({ ...current, ...(mergedSets as AssetSrcSets) }));
        }
        setEditorDoc(fetcher.data.merged_content);
        setEditorEpoch(epoch => epoch + 1);
        const n = fetcher.data.merged_with_concurrent;
        if (typeof n === 'number' && n > 0) {
          toast.success(`Saved — merged with ${n} concurrent change${n === 1 ? '' : 's'}.`);
        }
      } else {
        // No adoption/remount: pin the baseline directly to the committed sha.
        // The content is the exact string posted (the normalized editor doc at
        // save time) — not a re-read of the live editor, which may already
        // contain post-save typing.
        const committed =
          lastPostedContentRef.current ??
          (editorRef.current ? JSON.stringify(editorRef.current.getContent()) : null);
        if (committed !== null) {
          savedBaselineRef.current = { sha: newSha, content: committed };
        }
      }
      // Refresh the conflict token — content.json's new sha after our save.
      if (newSha) {
        setContentToken(newSha);
      }
      setHasUnsavedChanges(false);
      setSaveStatus('saved');
    } else if (fetcher.state === 'idle' && (fetcher.data?.error || fetcher.data?.conflict)) {
      // P9: a code-bearing refusal that is NOT a conflict (OPS_BASE_MISMATCH /
      // OPS_MALFORMED) is being auto-recovered by the whole-document fallback
      // effect above — keep showing 'saving' for the recovery round-trip, not
      // 'error' (the two effects fire in the same commit).
      if (fetcher.data?.code && !fetcher.data?.conflict) return;
      // A save refused for its size or its content says so, beside the failed
      // status. One refused for a term mark first offers to unmark the words
      // whose term was deleted, and saves again once they are unmarked.
      const notice = saveRefusalNotice(fetcher.data);
      if (notice && toastedSaveRef.current !== fetcher.data) {
        toastedSaveRef.current = fetcher.data;
        const recover = isTermMarkRefusal(fetcher.data)
          ? editorRef.current?.recoverUnknownTerms
          : undefined;
        if (recover) {
          // The marks this save adds, against the document the last
          // successful save or load holds, are looked for first.
          void recover(termRecoveryBaseline(savedBaselineRef.current)).then(outcome => {
            if (outcome === 'removed') handleSaveRef.current();
            else if (outcome === 'unavailable') toast.error(notice);
          });
        } else {
          toast.error(notice);
        }
      }
      // Conflict (409) keeps hasUnsavedChanges true — the chooser/banner
      // offers a way out; the editor content is preserved until the user
      // decides.
      setSaveStatus('error');
    }
  }, [fetcher.state, fetcher.data, page.id, assets]);

  // NOTE (P1): we deliberately do NOT advance the conflict token to the cover
  // write's sha. savePageCoverImage folds the cover into main's CURRENT blocks,
  // which may include a concurrent editor's edits this session never saw;
  // adopting its sha as our base would let the next save replay against a
  // document this editor isn't derived from and silently clobber those edits.
  // Leaving the token at the loaded sha makes the next save a 3-way merge
  // (base = what this editor loaded), which folds the cover in AND preserves
  // the concurrent edits — the cover is already committed to main regardless.
  //
  // Cover-image failures (incl. the F5 409 "page changed — try again") are
  // toasted by `CoverAdder`'s upload hook, which owns `coverFetcher` — the
  // cover flow has no inline status indicator of its own.

  // Cmd/Ctrl+S to save (the git editor only: a live page has nothing to save)
  useEffect(() => {
    if (!saveEnabled) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 's') {
        e.preventDefault();
        handleSave();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [saveEnabled, handleSave]);

  // Warn before closing with unsaved changes (the git editor only)
  useEffect(() => {
    if (!saveEnabled) return;

    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      if (hasUnsavedChanges && !skipUnloadWarningRef.current) {
        e.preventDefault();
        e.returnValue = '';
      }
    };

    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [saveEnabled, hasUnsavedChanges]);

  // Title editing handlers
  const saveTitle = () => {
    const trimmed = titleValue.trim();
    if (trimmed && trimmed !== pageTitle) {
      titleFetcher.submit(
        { intent: 'update-title', title: trimmed },
        { method: 'POST', encType: 'application/json' }
      );
    }
    setIsEditingTitle(false);
  };

  const cancelTitleEdit = () => {
    setTitleValue(pageTitle || 'Untitled');
    setIsEditingTitle(false);
  };

  // Reload from the save-conflict banner: discard this session's unsaved
  // changes and pick up the latest content + a fresh conflict token.
  const handleConflictReload = useCallback(() => {
    skipUnloadWarningRef.current = true;
    window.location.reload();
  }, []);

  // Baseline capture (P2): once the editor has mounted (or remounted after a
  // merged adoption), snapshot its NORMALIZED document as the diff-at-save
  // baseline, paired with the sha it represents. Same BlockNote normalization
  // on both diff sides, so untouched stored blocks never emit phantom updates.
  // Stable identity (reads refs only) so a remounted editor captures it once.
  const handleEditorReady = useCallback((document: unknown) => {
    savedBaselineRef.current = {
      sha: pendingBaselineShaRef.current,
      content: JSON.stringify(document),
    };
  }, []);

  // ── Live editing ───────────────────────────────────────────────────────────

  // A session that ended. A closed room (flag off, page deleted) reloads the
  // route at once. A stale one (the document was reseeded since this page
  // loaded) reloads only when this browser has no edits the server has not
  // acknowledged, and only once per room, so a disagreement between the
  // loader and the server cannot loop. Everything else waits for the person.
  const [autoReloadSkipped, setAutoReloadSkipped] = useState(false);
  const liveLocalUnsynced = liveState.localUnsynced;
  useEffect(() => {
    if (!liveRefused || !collab) return;
    if (rejectionNotice(liveRefused).action !== 'reload') return;
    if (!autoReloadAllowed(liveRefused, liveLocalUnsynced)) {
      setAutoReloadSkipped(true);
      return;
    }
    if (liveRefused === 'reload') {
      window.location.reload();
      return;
    }
    let storage: Storage | null = null;
    try {
      storage = window.sessionStorage;
    } catch {
      storage = null;
    }
    if (claimStaleReload(storage, collab.room)) window.location.reload();
    else setAutoReloadSkipped(true);
    // Decided once, when the session ends: later edits cannot happen (the
    // editor is read-only once refused).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveRefused, collab]);

  // A live page never reloads on its own, so news the loader carries — above
  // all a preview an agent just left or someone accepted — is fetched again
  // when the room says the preview changed, and (as a fallback for a message
  // missed while away) whenever the tab comes back into view.
  const liveRevalidator = useRevalidator();
  const liveRevalidatorRef = useRef(liveRevalidator);
  liveRevalidatorRef.current = liveRevalidator;
  const refreshLoader = useCallback(() => {
    const revalidator = liveRevalidatorRef.current;
    if (revalidator.state !== 'idle') return;
    void revalidator.revalidate();
  }, []);
  useEffect(() => {
    if (!liveMode) return;
    const onVisible = () => {
      if (document.visibilityState === 'visible') refreshLoader();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [liveMode, refreshLoader]);
  const previewChangedSeq = liveState.previewChangedSeq;
  useEffect(() => {
    if (liveMode && previewChangedSeq > 0) refreshLoader();
  }, [liveMode, previewChangedSeq, refreshLoader]);

  // Edits the server never acknowledged are lost on reload; before that, the
  // person can take them along as text.
  const handleCopyUnsaved = useCallback(async () => {
    const text = editorRef.current?.getMarkdown?.() ?? '';
    try {
      await navigator.clipboard.writeText(text);
      toast.success('Copied. Paste it back after reloading.');
    } catch {
      toast.error('Couldn’t copy. Select the text on the page and copy it yourself.');
    }
  }, []);

  // Until the room arrives the page is shown read-only; only after a grace
  // period does it say the live editor could not be reached.
  const [connectClock, setConnectClock] = useState(0);
  const waitingForRoom = liveMode && !liveState.hasSynced && !liveRefused;
  useEffect(() => {
    if (!waitingForRoom) return;
    const timer = window.setInterval(() => setConnectClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [waitingForRoom]);
  const showUnreachable =
    liveMode &&
    liveUnreachable({
      hasSynced: liveState.hasSynced,
      refused: Boolean(liveRefused),
      status: liveState.status,
      elapsedMs: liveState.openedAt ? connectClock - liveState.openedAt : 0,
    });

  // The cover lives in the live document. Until the room has synced, the
  // loader's cover stands in for it.
  const liveCover = useLiveCover(
    liveMode ? (session?.doc ?? null) : null,
    liveState.hasSynced,
    coverImage
  );
  const shownCover = liveMode ? liveCover.cover : coverImage;
  // Absent reads as 'inset' — the traditional boxed cover, rendered inline
  // here like any page outside the embed, so the host is told there is none.
  // 'glass' draws the cover full-bleed behind the host's own chrome.
  const coverStyle = shownCover?.style ?? 'inset';
  // Tell the host which cover to draw. Posted when it changes, and `null` when
  // the page has none, its style is 'inset' (this document draws it inline
  // instead), or this document goes away, so a stale one never stays.
  const hostedCoverUrl =
    coverStyle === 'glass' && shownCover?.url
      ? (assets.displayUrl(shownCover.url) as string)
      : null;
  const hostedCoverPosition = shownCover?.position ?? 50;
  // Each post asks `bridgeTarget` for its origin: the first runs before the
  // layout has read the frame's parent.
  useEffect(() => {
    if (!coverHostOrigin || typeof window === 'undefined' || window.parent === window) return;
    const target = bridgeTarget(coverHostOrigin);
    if (!target) return;
    window.parent.postMessage(
      buildCoverMessage({
        classroomSlug: classroom.slug,
        pageId: page.id,
        url: hostedCoverUrl,
        position: hostedCoverPosition,
      }),
      target
    );
  }, [coverHostOrigin, classroom.slug, page.id, hostedCoverUrl, hostedCoverPosition]);
  useEffect(() => {
    if (!coverHostOrigin || typeof window === 'undefined' || window.parent === window) return;
    return () => {
      const target = bridgeTarget(coverHostOrigin);
      if (!target) return;
      window.parent.postMessage(
        buildCoverMessage({
          classroomSlug: classroom.slug,
          pageId: page.id,
          url: null,
          position: 50,
        }),
        target
      );
    };
  }, [coverHostOrigin, classroom.slug, page.id]);
  // "Add cover" is offered to editors, on a page with no cover (live: once the room has synced).
  const showAddCover =
    !shownCover?.url && canEdit && (!liveMode || (liveEditable && liveState.hasSynced));
  const liveCoverTarget = useMemo<LiveCoverTarget | null>(
    () =>
      liveEditable
        ? { pageId: page.id, setCover: liveCover.setCover, remember: assets.remember }
        : null,
    [liveEditable, page.id, liveCover.setCover, assets.remember]
  );
  // The windowed host's toggle between its full-bleed cover and the
  // traditional inset one: re-submits the same cover with only `style`
  // changed. Offered only where there is a host to switch away from.
  //
  // The live path takes effect in this browser immediately (a local Yjs
  // transact). The non-live path is a round trip that commits to GitHub, so
  // it has a real, user-visible delay with no inline status indicator of its
  // own (see the cover-flow note above) — show a loading toast for it and
  // settle it once the request lands, so the click isn't left looking inert.
  const styleToastRef = useRef<string | number | null>(null);
  const handleChangeCoverStyle = useCallback(
    (style: 'glass' | 'inset') => {
      if (!shownCover?.url) return;
      const position = shownCover.position ?? 50;
      if (liveCoverTarget) {
        liveCoverTarget.setCover({ url: shownCover.url, position, style });
        return;
      }
      styleToastRef.current = toast.loading('Updating cover style…');
      coverFetcher.submit(
        { intent: 'set-header-image', url: shownCover.url, position, style },
        { method: 'POST', encType: 'application/json' }
      );
    },
    [shownCover, liveCoverTarget, coverFetcher]
  );
  useEffect(() => {
    const toastId = styleToastRef.current;
    if (!toastId || coverFetcher.state !== 'idle') return;
    styleToastRef.current = null;
    if (coverFetcher.data && 'error' in coverFetcher.data && coverFetcher.data.error) {
      toast.update(toastId, {
        render: 'Could not update the cover style.',
        type: 'error',
        isLoading: false,
        autoClose: 4000,
      });
    } else {
      toast.update(toastId, {
        render: 'Cover style updated.',
        type: 'success',
        isLoading: false,
        autoClose: 2000,
      });
    }
  }, [coverFetcher.state, coverFetcher.data]);
  // Assets that arrive after the page loaded (a peer's image, an agent's
  // file, an accepted preview, a push made on GitHub) are not in this
  // browser's display map. On a live page a miss is asked for, in batches.
  const liveAssetResolver = useMemo(
    () =>
      createAssetResolver({
        pageId: page.id,
        onResolved: ({ assets: urls, srcSets: sets }) => {
          for (const [ref, url] of Object.entries(urls)) assets.remember(ref, url);
          if (Object.keys(sets).length > 0) {
            setMergedSrcSets(current => ({ ...current, ...sets }));
          }
        },
      }),
    [page.id, assets]
  );
  const liveResolveFileUrl = useCallback(
    async (url: string) => {
      const known = assets.displayUrl(url);
      if (known !== url) return known;
      return (await liveAssetResolver.resolve(url)) ?? url;
    },
    [assets, liveAssetResolver]
  );

  // The cover is drawn as a CSS background, outside BlockNote: it asks itself.
  const [, setCoverUrlTick] = useState(0);
  const shownCoverRef = shownCover?.url ?? null;
  useEffect(() => {
    if (!liveMode || !shownCoverRef) return;
    if (assets.displayUrl(shownCoverRef) !== shownCoverRef) return;
    let cancelled = false;
    void liveAssetResolver.resolve(shownCoverRef).then(url => {
      if (cancelled || !url) return;
      assets.remember(shownCoverRef, url);
      setCoverUrlTick(tick => tick + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [liveMode, shownCoverRef, assets, liveAssetResolver]);

  // "Save version": a checkpoint of the live document now, once this
  // browser's edits are on the server (it waits for them, briefly). The
  // request being accepted is not the version being saved: the toast waits
  // for the room's checkpoint message naming this request (up to
  // SAVE_VERSION_WAIT_MS, "Saving version…" until), unless the server says at
  // once that there was nothing to save.
  const versionFetcher = useFetcher<{
    success?: boolean;
    error?: string;
    requestId?: string;
    alreadySaved?: boolean;
  }>();
  const handledVersionRef = useRef<unknown>(null);
  const [pendingVersion, setPendingVersion] = useState<PendingSaveVersion | null>(null);
  // Asked for while this browser's edits were on their way: sent once they
  // arrive, and only for the page it was asked on.
  const [queuedVersion, setQueuedVersion] = useState<{
    message?: string;
    since: number;
    pageId: string;
  } | null>(null);
  // The id of the request in flight, and its answer if the room's message
  // beat the action's reply.
  const inflightVersionIdRef = useRef<string | null>(null);
  const earlyVersionOutcomeRef = useRef<SaveVersionOutcome | null>(null);
  const announceVersion = useCallback((outcome: SaveVersionOutcome | 'unconfirmed') => {
    if (outcome === 'saved' || outcome === 'already-saved') {
      toast.success(SAVE_VERSION_MESSAGES[outcome]);
    } else {
      toast.error(SAVE_VERSION_MESSAGES[outcome]);
    }
  }, []);
  useEffect(() => {
    if (versionFetcher.state !== 'idle' || !versionFetcher.data) return;
    if (handledVersionRef.current === versionFetcher.data) return;
    handledVersionRef.current = versionFetcher.data;
    const data = versionFetcher.data;
    const early = earlyVersionOutcomeRef.current;
    const inflight = inflightVersionIdRef.current;
    inflightVersionIdRef.current = null;
    earlyVersionOutcomeRef.current = null;
    // Asked on a page this view has since left: nothing to say here.
    if (inflight === null) return;
    if (!data.success) {
      toast.error(data.error ?? 'The version could not be saved. Try again.');
    } else if (data.alreadySaved) {
      announceVersion('already-saved');
    } else if (early && data.requestId) {
      announceVersion(early);
    } else {
      setPendingVersion({ id: data.requestId ?? null, since: Date.now() });
    }
  }, [versionFetcher.state, versionFetcher.data, announceVersion]);
  const liveCheckpointSeq = liveState.lastCheckpoint?.seq ?? null;
  // Checked on each new message, and again when a request becomes pending (a
  // message that arrived in between is not lost): matching is by id, so a
  // second look at the same message is harmless, and a repeated answer for a
  // settled request finds nothing pending.
  useEffect(() => {
    const checkpoint = liveState.lastCheckpoint;
    if (!checkpoint) return;
    const inflight = inflightVersionIdRef.current;
    if (!pendingVersion) {
      // Answered before the action replied: kept for the reply.
      if (inflight) {
        earlyVersionOutcomeRef.current =
          saveVersionOutcome(checkpoint, { id: inflight, since: Date.now() }) ??
          earlyVersionOutcomeRef.current;
      }
      return;
    }
    const outcome = saveVersionOutcome(checkpoint, pendingVersion);
    if (!outcome) return;
    setPendingVersion(null);
    announceVersion(outcome);
    // The message by its number; `lastCheckpoint` changes only with it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveCheckpointSeq, pendingVersion, announceVersion]);
  // Another page in the same view: nothing asked on the last one carries over.
  useEffect(() => {
    setPendingVersion(null);
    setQueuedVersion(null);
    inflightVersionIdRef.current = null;
    earlyVersionOutcomeRef.current = null;
  }, [page.id]);
  useEffect(() => {
    if (pendingVersion === null) return;
    const timer = window.setTimeout(
      () => {
        setPendingVersion(null);
        announceVersion('unconfirmed');
      },
      Math.max(0, pendingVersion.since + SAVE_VERSION_WAIT_MS - Date.now())
    );
    return () => window.clearTimeout(timer);
  }, [pendingVersion, announceVersion]);
  const submitSaveVersion = useCallback(
    (message?: string) => {
      const requestId = newSaveVersionRequestId();
      inflightVersionIdRef.current = requestId;
      earlyVersionOutcomeRef.current = null;
      versionFetcher.submit(
        { intent: 'save-version', requestId, ...(message ? { message } : {}) },
        { method: 'POST', encType: 'application/json' }
      );
    },
    [versionFetcher]
  );
  const liveSyncStatus = deriveSyncStatus(liveState);
  const offlineVersionMessage = 'You’re offline. Save a version once you’re back online.';
  const handleSaveVersion = useCallback(
    (message?: string) => {
      const gate = saveVersionGate(liveSyncStatus);
      if (gate === 'offline') toast.error(offlineVersionMessage);
      else if (gate === 'wait') setQueuedVersion({ message, since: Date.now(), pageId: page.id });
      else submitSaveVersion(message);
    },
    [liveSyncStatus, submitSaveVersion, page.id]
  );
  // A queued version goes as soon as everything here has synced; offline, or
  // still not synced after SAVE_VERSION_SYNC_WAIT_MS, the person is told.
  useEffect(() => {
    if (!queuedVersion) return;
    if (queuedVersion.pageId !== page.id) {
      setQueuedVersion(null);
      return;
    }
    if (liveSyncStatus === 'synced') {
      setQueuedVersion(null);
      submitSaveVersion(queuedVersion.message);
      return;
    }
    if (liveSyncStatus === 'offline') {
      setQueuedVersion(null);
      toast.error(offlineVersionMessage);
      return;
    }
    const timer = window.setTimeout(
      () => {
        setQueuedVersion(null);
        toast.error('Your latest edits haven’t reached the server yet. Try again.');
      },
      Math.max(0, queuedVersion.since + SAVE_VERSION_SYNC_WAIT_MS - Date.now())
    );
    return () => window.clearTimeout(timer);
  }, [queuedVersion, liveSyncStatus, submitSaveVersion, page.id]);
  const savingVersion =
    versionFetcher.state !== 'idle' || pendingVersion !== null || queuedVersion !== null;

  const canSaveVersion = liveEditable && liveState.hasSynced;
  const liveHeader = liveMode
    ? {
        peers: liveState.peers,
        syncStatus: liveSyncStatus,
        onSaveVersion: canSaveVersion ? handleSaveVersion : null,
        savingVersion,
        // The room's latest message, else what the loader read.
        checkpoint: liveState.lastCheckpoint ?? liveCheckpoint ?? null,
        // Changed since: what this session saw, else what the loader knew.
        editsSince:
          liveState.editedSinceCheckpoint ||
          (!liveState.lastCheckpoint && Boolean(liveCheckpoint?.editsSince)),
      }
    : null;

  // Cmd/Ctrl+S on a live page: never the browser's "save page"; a version.
  useEffect(() => {
    if (!liveMode) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 's') {
        e.preventDefault();
        if (canSaveVersion && !savingVersion) handleSaveVersion();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [liveMode, canSaveVersion, savingVersion, handleSaveVersion]);

  // Leaving while this browser's edits have not reached the server (or while
  // it is offline) could lose them: warn on unload, and hold in-app
  // navigation for a choice.
  const liveUnsafe =
    liveMode &&
    liveLeaveUnsafe({
      hasSynced: liveState.hasSynced,
      refused: Boolean(liveRefused),
      syncStatus: liveSyncStatus,
    });
  useEffect(() => {
    if (!liveUnsafe) return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [liveUnsafe]);
  const leaveBlocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      liveUnsafe &&
      (currentLocation.pathname !== nextLocation.pathname ||
        currentLocation.search !== nextLocation.search)
  );
  // Once everything has synced, a held navigation goes ahead by itself.
  useEffect(() => {
    if (leaveBlocker.state === 'blocked' && !liveUnsafe) leaveBlocker.proceed();
  }, [leaveBlocker, liveUnsafe]);

  // The rendered preview marks the blocks it adds or edits (never a diff).
  const previewHighlightStyle =
    isPreview && previewChanges && hasPreviewChanges(previewChanges)
      ? previewHighlightCss(previewChanges, 'preview-highlight')
      : null;
  const previewSummary = isPreview && previewChanges ? previewChangesSummary(previewChanges) : null;

  // The page's header (not when embedded: the host draws its own), with the
  // comments button among its actions.
  const headerPage =
    pageTitle === page.title && pageWidth === page.width
      ? page
      : { ...page, title: pageTitle, width: pageWidth };
  const renderHeader = (actions: React.ReactNode) => (
    <Header
      classroom={classroom}
      page={headerPage}
      saveStatus={saveEnabled ? saveStatus : undefined}
      hasUnsavedChanges={saveEnabled ? hasUnsavedChanges : undefined}
      canEdit={canEdit}
      onSave={saveEnabled ? handleSave : undefined}
      live={liveHeader}
      actions={actions}
    />
  );

  // Preview-branch chrome (staff only — `preview` is null otherwise). Keyed
  // on page.id so the preview fetcher's conflict state resets on same-route
  // navigation (P4) instead of ghosting onto the next page.
  const previewChrome = (
    <>
      {preview?.active && (
        <PreviewBar
          key={page.id}
          preview={preview}
          isEmbedded={isEmbedded}
          changesSummary={previewSummary}
        />
      )}
      {preview?.missing && <NoPreviewNotice />}
      {preview && !preview.active && preview.exists && (
        <PendingPreviewBanner key={page.id} preview={preview} />
      )}
    </>
  );
  // Staff notices for a page shown read-only: live editing unreachable, or a
  // page git still holds as legacy HTML.
  const staffNotices = (
    <>
      {canEditRole && liveUnavailable && (
        <LiveUnavailableNotice isEmbedded={isEmbedded} viewportTracking={viewportTracking} />
      )}
      {legacyNotice && <LegacyPageNotice layout="bar" isEmbedded={isEmbedded} />}
    </>
  );

  // The page read-only — students, signed-out readers of a public page, and
  // staff on a preview branch or while the editor is withheld: the shared
  // reader, with this app's header, notices, refresh and navigation.
  if (reader) {
    return (
      <PageMediaProvider classroomId={classroom.id} enabled={false} place={placeMedia}>
        <PageReader
          payload={reader}
          page={{ id: page.id, title: pageTitle, width: pageWidth, is_draft: page.is_draft }}
          surface="app"
          classroomSlug={classroom.slug}
          onRefresh={revalidatePage}
          navigatePage={navigatePage}
          codeExercises={codeExercises}
          embedded={isEmbedded}
          embedParentOrigin={embedParentOrigin}
          viewportTracking={viewportTracking}
          renderHeader={isEmbedded ? undefined : renderHeader}
          notices={
            <>
              {previewChrome}
              {staffNotices}
            </>
          }
          preview={
            isPreview
              ? {
                  css: previewHighlightStyle,
                  coverChanged: Boolean(previewChanges?.coverChanged),
                }
              : null
          }
        />
        <PageOutline viewportTracking={viewportTracking} />
        {/* Open when the editor was withheld: it keeps what was written. */}
        {codeExerciseDialog}
      </PageMediaProvider>
    );
  }

  return (
    <PageMediaProvider
      classroomId={classroom.id}
      // Picking from media is for editors of a classroom whose media is
      // available; the provider still hands the upload path the classroom id,
      // so a server redirect to media works even when the capability did not.
      enabled={canEdit && Boolean(uploadCapability?.media)}
      place={placeMedia}
    >
      <ReaderSurfaceContext.Provider value={editorSurface}>
        {!isEmbedded && renderHeader(comments ? <CommentsButton controller={comments} /> : null)}
        {isEmbedded && (liveHeader || comments) && (
          <EmbeddedFloatingToolbar
            viewportTracking={viewportTracking}
            liveHeader={liveHeader}
            comments={comments}
          />
        )}
        {comments && (
          <CommentsPanel
            controller={comments}
            embedded={isEmbedded}
            viewportTracking={viewportTracking}
          />
        )}
        <PageOutline viewportTracking={viewportTracking} />

        {previewChrome}

        {/* Save-merge chooser (Phase 7.5): a stale save hit true collisions —
          pick a side per block, then the same content re-submits with the
          choices. The editor (and lastPostedContentRef) preserve the document
          until the resolution completes. */}
        {liveMode && liveRefused && (
          <LiveRejectedBanner
            reason={liveRefused}
            isEmbedded={isEmbedded}
            viewportTracking={viewportTracking}
            autoReloading={!autoReloadSkipped && rejectionNotice(liveRefused).action === 'reload'}
            onCopyUnsaved={
              offerCopyUnsaved({
                refused: true,
                hasSynced: liveState.hasSynced,
                localUnsynced: liveState.localUnsynced,
              })
                ? handleCopyUnsaved
                : null
            }
          />
        )}
        {showUnreachable && (
          <LiveUnreachableNotice isEmbedded={isEmbedded} viewportTracking={viewportTracking} />
        )}
        {staffNotices}

        {leaveBlocker.state === 'blocked' && (
          <LeaveLiveDialog
            offline={liveSyncStatus === 'offline'}
            onStay={() => leaveBlocker.reset()}
            onLeave={() => leaveBlocker.proceed()}
          />
        )}

        {saveEnabled && saveMergeReport && (
          <div className={`sticky ${isEmbedded ? 'top-0' : 'top-12'} z-30 shadow-lg`}>
            <ConflictPanel
              variant="save"
              units={saveMergeReport.units}
              autoMerged={saveMergeReport.autoMerged}
              oursSha={saveMergeReport.oursSha}
              busy={fetcher.state !== 'idle'}
              onApply={handleApplySaveResolutions}
              onDiscard={handleConflictReload}
            />
          </div>
        )}

        {/* Save-conflict notice (F2): the last save 409'd — content.json changed
          under this editor session (another editor, an MCP apply). Amber, same
          visual language as the preview chrome. */}
        {saveEnabled && saveConflict && (
          <div
            data-testid="save-conflict-banner"
            className={`sticky ${isEmbedded ? 'top-0' : 'top-12'} z-30`}
          >
            <div className="border-y border-amber-300 dark:border-amber-700/70 bg-amber-50/95 dark:bg-amber-950/90 backdrop-blur px-4 sm:px-6 lg:px-8 py-2">
              <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                {fetcherData?.live ? (
                  /* The classroom switched to live editing while this tab had
                   unsaved edits: they can only be carried over by hand. */
                  <div className="text-sm text-amber-900 dark:text-amber-100">
                    <span className="font-semibold">
                      {fetcherData.message ?? LIVE_PAGE_MESSAGE}
                    </span>{' '}
                    <span className="text-amber-700 dark:text-amber-300">
                      Your unsaved changes here are not in the live page. Copy them before you
                      reload.
                    </span>
                  </div>
                ) : (
                  <div className="text-sm text-amber-900 dark:text-amber-100">
                    <span className="font-semibold">
                      This page changed since you opened it — reload to get the latest before
                      saving.
                    </span>{' '}
                    <span className="text-amber-700 dark:text-amber-300">
                      Your unsaved changes here will be discarded.
                    </span>
                  </div>
                )}
                <div className="flex items-center gap-2">
                  {fetcherData?.live && (
                    <button
                      type="button"
                      onClick={handleCopyUnsaved}
                      data-testid="save-conflict-copy"
                      className="rounded px-3 py-1 text-sm font-medium transition-colors text-amber-900 ring-1 ring-amber-400 hover:bg-amber-100 dark:text-amber-100 dark:ring-amber-600 dark:hover:bg-amber-900/60"
                    >
                      Copy my changes
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={handleConflictReload}
                    className="rounded px-3 py-1 text-sm font-medium transition-colors bg-amber-600 text-white hover:bg-amber-700 dark:bg-amber-500 dark:text-amber-950 dark:hover:bg-amber-400"
                  >
                    Reload
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {shownCover?.url && (
          <HeaderImage
            imageUrl={assets.displayUrl(shownCover.url) as string}
            position={shownCover.position ?? 50}
            editMode={liveMode ? liveEditable && liveState.hasSynced : canEdit}
            pageId={page.id}
            uploadCapability={uploadCapability}
            live={liveCoverTarget ? { storedUrl: shownCover.url, target: liveCoverTarget } : null}
            highlighted={isPreview && Boolean(previewChanges?.coverChanged)}
            coverStyle={coverStyle}
            onChangeCoverStyle={coverHostOrigin ? handleChangeCoverStyle : undefined}
            hosted={
              coverHostOrigin && coverStyle === 'glass'
                ? { classroomSlug: classroom.slug, parentOrigin: coverHostOrigin }
                : null
            }
            suppressHoverMenu={comments?.panelOpen}
          />
        )}

        {/* In the editor window, "Add cover" is a row across the top, where the cover's
            own controls are, so the title sits in the same place with or without one. */}
        {coverHostOrigin && showAddCover && (
          <CoverAdder
            centered
            fetcher={coverFetcher}
            capability={uploadCapability}
            live={liveCoverTarget}
          />
        )}

        {/* In the editor window the text sits a little left of centre, so it reads as left
            aligned rather than perfectly centred. The room is reserved on the right, so the
            column centres in what is left: it shifts only when there is slack, and a narrow
            window can't push it off the left edge. A small extra left inset (on top of the
            column's own responsive padding below) keeps it from reading flush against the
            card's edge now that the card itself has no padding of its own. With the comments
            panel open there is no slack to center in any more (the panel already took the
            room on the right): the left inset stays, and the column drops its own max-width
            to fill what's left. On the right, `comments.css` already pads <body> (from `md`
            up, the same breakpoint the panel stops being a bottom sheet) by the panel's own
            width plus a 1rem gap before it — the same 1rem as our own left inset — so no
            right padding of our own is added here: adding one would double that 1rem gap on
            the right only, exactly the asymmetry this was meant to fix. */}
        <div
          className={
            coverHostOrigin ? (comments?.panelOpen ? 'pl-4' : 'pl-4 pr-[min(7rem,8vw)]') : undefined
          }
        >
          <div
            className={`mx-auto px-4 sm:px-6 lg:px-8 pb-16 ${comments?.panelOpen ? '' : widthClass} ${shownCover?.url || coverHostOrigin ? 'mt-12' : 'mt-16'}`}
          >
            <div>
              {/* "Add cover" button — always visible in edit mode when no image */}
              {!coverHostOrigin && showAddCover && (
                <CoverAdder
                  fetcher={coverFetcher}
                  capability={uploadCapability}
                  live={liveCoverTarget}
                />
              )}

              {titleEditable && isEditingTitle ? (
                <input
                  type="text"
                  value={titleValue}
                  onChange={e => setTitleValue(e.target.value)}
                  onBlur={saveTitle}
                  onKeyDown={e => {
                    if (e.key === 'Enter') saveTitle();
                    if (e.key === 'Escape') cancelTitleEdit();
                  }}
                  autoFocus
                  // The same box as the title it replaces (48px type on a 56px line box, 4px 8px
                  // padding, pulled out by the same margins), so nothing below it moves.
                  className="!text-5xl !font-bold text-gray-900 dark:text-white block w-[calc(100%+1rem)] bg-transparent border-none outline-none focus:ring-0 rounded px-2 py-1 -mx-2 -mt-1 mb-6"
                  style={{
                    fontSize: '3rem',
                    fontWeight: 700,
                    lineHeight: '3rem',
                    height: '3.5rem',
                    boxSizing: 'border-box',
                  }}
                  placeholder="Untitled"
                />
              ) : (
                <h1
                  className={`text-5xl font-bold text-gray-900 dark:text-white mb-6 ${titleEditable ? 'page-title-editable cursor-text hover:bg-gray-50 dark:hover:bg-gray-800 rounded px-2 py-1 -mx-2 -my-1' : ''}`}
                  onClick={() => titleEditable && setIsEditingTitle(true)}
                >
                  {pageTitle || 'Untitled'}
                </h1>
              )}
            </div>

            {page.is_draft && (
              <Pill hue="honey" className="mb-2">
                Draft
              </Pill>
            )}

            {/* The page's own open threads (page-level), above every host:
            viewer, git editor and live editor alike. */}
            {comments && (
              <PageDiscussion
                controller={comments}
                pageLevelOnLoad={readerComments?.pageLevel ?? 0}
              />
            )}

            <div className="mt-2">
              {!isClient ? (
                /* SSR placeholder — BlockNote requires browser APIs */
                <div className="flex items-center justify-center py-12">
                  <div className="text-gray-500 dark:text-gray-400">Loading content...</div>
                </div>
              ) : liveMode ? (
                /* Live editor: mounted once the room's document has arrived */
                // `session.room === collab.room`: after a navigation the loader
                // names the new room one render before the effect opens it, and
                // the editor must never bind to the previous page's document.
                session && collab && session.room === collab.room && liveState.hasSynced ? (
                  <Suspense
                    fallback={
                      <div className="flex items-center justify-center py-12">
                        <div className="text-gray-500 dark:text-gray-400">Loading editor...</div>
                      </div>
                    }
                  >
                    {agentTouchStyles && (
                      <style data-testid="agent-touch-styles">{agentTouchStyles}</style>
                    )}
                    <PageEditor
                      key={session.room}
                      ref={editorRef}
                      initialContent={null}
                      pageId={page.id}
                      darkMode={darkMode}
                      resolveFileUrl={liveResolveFileUrl}
                      srcSets={srcSets}
                      displayUrl={assets.displayUrl}
                      onAssetUploaded={assets.remember}
                      uploadCapability={uploadCapability}
                      editable={liveEditable}
                      collab={{ doc: session.doc, provider: session.provider, user: collab.user }}
                      sectionStats={sectionStats ?? null}
                      comments={comments?.bridge ?? null}
                      classroomSlug={classroom.slug}
                      embedParentOrigin={embedParentOrigin}
                      viewportTracking={viewportTracking}
                      lexicon={editorLexicon}
                    />
                  </Suspense>
                ) : (
                  /* Until the room arrives: the page as the loader read it, read-only. */
                  <Suspense
                    fallback={
                      <div className="flex items-center justify-center py-12">
                        <div className="text-gray-500 dark:text-gray-400">Loading content...</div>
                      </div>
                    }
                  >
                    <div data-testid="live-pre-sync">
                      <BlockNoteViewer
                        key={`${page.id}:${assetEpoch}:pre-sync`}
                        content={content}
                        darkMode={darkMode}
                        resolveFileUrl={assets.resolveFileUrl}
                        srcSets={srcSets}
                        displayUrl={assets.displayUrl}
                        pageId={page.id}
                      />
                    </div>
                  </Suspense>
                )
              ) : (
                /* Editor for instructors (a reader is shown by PageReader above) */
                <Suspense
                  fallback={
                    <div className="flex items-center justify-center py-12">
                      <div className="text-gray-500 dark:text-gray-400">Loading editor...</div>
                    </div>
                  }
                >
                  <PageEditor
                    key={`${page.id}:${editorEpoch}`}
                    ref={editorRef}
                    initialContent={editorDoc}
                    pageId={page.id}
                    darkMode={darkMode}
                    onChange={handleEditorChange}
                    onReady={handleEditorReady}
                    resolveFileUrl={assets.resolveFileUrl}
                    srcSets={srcSets}
                    displayUrl={assets.displayUrl}
                    onAssetUploaded={assets.remember}
                    uploadCapability={uploadCapability}
                    // P5: block editing while the save-merge chooser is open so no
                    // edits are silently discarded when the resolved merge remounts
                    // the editor. The chooser is the way forward (Apply / Reload).
                    editable={!saveMergeReport}
                    sectionStats={sectionStats ?? null}
                    comments={comments?.bridge ?? null}
                    classroomSlug={classroom.slug}
                    embedParentOrigin={embedParentOrigin}
                    viewportTracking={viewportTracking}
                    lexicon={editorLexicon}
                  />
                </Suspense>
              )}
            </div>
          </div>
        </div>
      </ReaderSurfaceContext.Provider>
      {codeExerciseDialog}
    </PageMediaProvider>
  );
};

export default PageRoute;
