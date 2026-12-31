import { Pill } from '@classmoji/ui-components';
import { recordMutationRefusal } from '@classmoji/auth/refusal-audit';
import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { gitWeb } from '@classmoji/utils';
import { reportError } from '@classmoji/utils/error-report';
import { useLoaderData, useFetcher, useRevalidator, data, redirect } from 'react-router';
import { Tooltip, Popconfirm } from 'antd';
import getPrisma from '@classmoji/database';
import { ContentService } from '@classmoji/content';
import { assertSlideAccess } from '@classmoji/auth/server';
import { auditActor } from '@classmoji/auth/audit-actor';
import { auditLabel, auditResolutions } from '@classmoji/services/audit-label';
import {
  ClassmojiService,
  isCommitTooLargeRefusal,
  uploadRefusalStatus,
} from '@classmoji/services';
import {
  DeckConflictError,
  DeckOpsBaseMismatchError,
  DeckParseError,
  PreviewResolutionError,
  acceptDeckPreview,
  deckOpsPayloadSchema,
  discardDeckPreview,
  generateDeckHtml,
  getDeckPreviewStatus,
  isDeckSlide,
  loadDeck,
  parseSlidesFragment,
  previewBranchName,
  resolveDeckPreviewConflicts,
  saveDeck,
  splitDeckConflicts,
  saveDeckFromOps,
  saveDeckWithMerge,
  slideFileService,
  slideService,
  deckHtmlForViewer,
  type DeckJson,
  type DeckShaSource,
  type DeckThemeUrls,
  type MergeResolution,
} from '@classmoji/services/slides';
import {
  DOCUMENT_SAVE_MAX_BYTES,
  DOCUMENT_SAVE_MAX_LABEL,
  REPO_REST_MAX_BYTES,
  REPO_REST_MAX_LABEL,
  repoFileTooLargeMessage,
} from '@classmoji/utils/repo-limits';
import { isSafeReturnPath, safeReturnPath } from '@classmoji/utils/return-path';
import { isInReaderDeck, isLaunchItemDeck, isLmsFrameDeck } from '@classmoji/utils/deck-back';
import { deckBackClick, useDeckFrameFit, useDeckMark, useDeckNav } from '~/utils/deckBack';
import { deckLaunchAccount } from '~/utils/launchAccount.server';
import LaunchAccountLine from '~/components/LaunchAccountLine';
import {
  ID_LIST_MAX_BYTES,
  MULTIPART_FORM,
  MULTIPART_OVERHEAD_BYTES,
  UploadTooLargeError,
  formMediaType,
  parseJsonWithin,
  readLimitedFormData,
  textOverBytes,
  uploadBodyLimit,
} from '@classmoji/utils/upload-limit';
import { SandpackRenderer } from '@classmoji/ui-components/sandpack';
import { uploadMultipart } from '@classmoji/ui-components/upload';
import {
  UploadReroute,
  afterMediaFailure,
  deckUploadErrorMessage,
  editorMediaOptions,
  placeDeckAsset,
  type UploadFailure,
} from '~/utils/mediaUpload';
import { playableMediaUrl } from '~/utils/mediaClient';
import { canonicalMediaUrls, deliveryHostOf } from '~/utils/mediaRefs';
import { canonicalFrames, type EditorFrames } from '~/utils/editorFrames';
import { refuseIfFramedCrossOrigin } from '~/utils/revealHardening';
import {
  createPendingFileDeletes,
  type PendingFileDeletes,
} from '~/components/blocks/pendingFileDeletes';
import { deleteHtmlBlockFile } from '~/utils/htmlBlockClient';
import { useToast, useUser } from '~/hooks';
import { diffDeckSnapshots, extractDeckSnapshot, type DeckSnapshot } from '~/utils/deckOpsDiff';
import { getThemeUrls } from '~/utils/themeService.server';
import { loadUploadCapability } from '~/utils/uploadCapability.server';
import { askMojiHostData } from '~/utils/askMoji.server';
import { deckCodeExercises } from '~/utils/codeExercises.server';
import {
  deckSaveExerciseFault,
  exercisesOfOps,
  exercisesOfSlides,
} from '~/utils/codeExerciseSaveCheck.server';
import CodeExerciseMounts from '~/components/blocks/CodeExerciseMounts';
import {
  appFrameHosts,
  deckAccessFor,
  deckDeliveryContext,
  readDeckText,
  resolveDeckAssets,
  resolveDeckMedia,
  resolveDeliveryThemeUrls,
  resolveReadThemeUrls,
  gitBlobSha,
} from '~/utils/deckDelivery.server';
import { displayDeckContent, settleSaveRefresh } from '~/utils/deckViewContent';
import {
  deckOnlyMessage,
  nonDeckHeaders,
  slideFileUnavailable,
  slideLinkRedirect,
} from '~/utils/slideKind';
import { canonicalStoredPath } from '~/utils/slideDocumentAccess';
import {
  deckImagePathsOrNull,
  isSnippetFileId,
  isThemeFileId,
  isThemeType,
} from '~/utils/deckFiles';
import { DECK_READ_INTENTS, classroomWriteRefusal } from '~/utils/classroomWrites';
import { recordAudit } from '~/utils/audit.server';
import {
  DECK_CHECKPOINT_REQUEST_ID,
  acceptDeckPreviewLive,
  type LiveDeckMerge,
  deckCollabData,
  fetchLiveDeck,
  liveEditingEnv,
  notifyPreviewChanged,
  previewChangedSlides,
  readDeckCheckpoint,
  readEditorName,
  requestDeckCheckpoint,
} from '~/utils/collab/collab.server';
import { VERSION_NOTE_MAX } from '~/components/collab/SaveVersionPopover';
import { CollabRequestError } from '~/utils/collab/env.server';
import RevealSlides, { type RevealSlidesHandle } from '~/components/RevealSlides';
import { useDeckCollab } from '~/components/collab/useDeckCollab';
import CollabHeaderControls from '~/components/collab/CollabHeaderControls';
import SlideCollabOverlay from '~/components/collab/SlideCollabOverlay';
import LivePointers from '~/components/collab/LivePointers';
import type { SlideAgentTouch } from '~/components/SlideOverview/SlideGrid';
import { CollabRejectedBanner } from '~/components/collab/CollabNotices';
import LiveLeaveDialog from '~/components/collab/LiveLeaveDialog';
import LiveLeaveGuard from '~/components/collab/LiveLeaveGuard';
import LockDescriptions from '~/components/collab/LockDescriptions';
import SlideConflictNotice from '~/components/collab/SlideConflictNotice';
import {
  claimStaleReload,
  deriveSyncStatus,
  SAVE_VERSION_WAIT_MS,
  isCollabMode,
  newSaveVersionRequestId,
  saveVersionAnswer,
  whenLocalEditsSent,
  liveLeaveRisk,
  presentUrlAfterSave,
  mayAutoReloadStale,
  rejectionNotice,
} from '~/utils/collab/collab';
import { BRIDGE_ORIGIN, NOT_SAVED_MESSAGE, type DeckBridge } from '~/utils/collab/DeckBridge';
import type { EditLiveSlide } from '~/utils/codeExerciseSave';
import { PREVIEW_CHANGED_CLASS } from '~/utils/collab/previewHighlight';
import type { CollabNotesBinding } from '~/components/SlideNotesPanel';
import SlideToolbar from '~/components/SlideToolbar';
import SlideNotesPanel from '~/components/SlideNotesPanel';
import AskMojiHost, { useRevealFlatIndex } from '~/components/askMoji/AskMojiHost';
import { deckViewing } from '~/components/askMoji/askMojiProtocol';
import OrphanedImagesModal from '~/components/OrphanedImagesModal';
import { ElementSelectionProvider } from '~/components/properties/ElementSelectionContext';
import PropertiesPanel from '~/components/properties/PropertiesPanel';
import SlideOverview from '~/components/SlideOverview';
import ImageResizeHandles from '~/components/ImageResizeHandles';
import BlockHandles from '~/components/BlockHandles';
import {
  PreviewBar,
  PendingPreviewBanner,
  NoPreviewNotice,
  ConflictPanel,
  MergeProgress,
  type ConflictUnit,
  type OrderConflict,
} from '~/components/preview/PreviewControls';

/**
 * The in-app URL for a file in a classroom's content repo. Everything the
 * editor shows a user goes through the content proxy route (`/content/…`),
 * never straight to GitHub: the proxy serves private repos and the content
 * delivery layer, and fixes MIME types. A raw.githubusercontent.com link, which
 * is what the ContentService hands back, is a broken image the moment the repo
 * is private — which is how the "clean up unused images" thumbnails went blank.
 */
const contentProxyUrl = (orgLogin: string, repo: string, path: string) =>
  `/content/${orgLogin}/${repo}/${path}`;

// Loader to fetch slide metadata and content from database/GitHub
export const loader = async ({
  params,
  request,
  url: pageUrl,
}: {
  params: Record<string, string | undefined>;
  request: Request;
  url?: URL;
}) => {
  const { slideId } = params;
  if (!slideId) throw new Response('Missing slideId', { status: 400 });
  const url = new URL(request.url);
  const mode = url.searchParams.get('mode');
  // The back link's target: a path on this app's own origin, or none (the
  // back link then keeps its default).
  const returnUrl = safeReturnPath(url.searchParams.get('returnUrl'), null);
  // An LMS launch's own item (`deckLandingUrl`): the viewer is the top of the
  // LMS page's frame, with nothing to go back to, so it shows no back arrow.
  const launchItem = isLaunchItemDeck(url);
  // A deck the webapp's page reader loaded in its frame (a kept link from a
  // page there): the viewer's tie to the reader in a browser that cannot name
  // the frame's parent.
  const inReader = isInReaderDeck(url);
  // A deck the webapp kept in the LMS page's frame (a link from the class's
  // own navigation, `withLmsFrameDeckMark`): the top of that frame, which it
  // fits as a launch's own deck does, with its back arrow kept.
  const lmsFrame = isLmsFrameDeck(url);

  // Fetch slide from database with classroom and git_organization
  const slide = await getPrisma().slide.findUnique({
    where: { id: slideId },
    include: {
      classroom: {
        include: {
          git_organization: true,
        },
      },
    },
  });

  if (!slide) {
    throw new Response('Slide not found', { status: 404 });
  }

  // Authorization: check view access (supports public, private, and draft slides)
  const {
    canEdit,
    canPresent,
    canViewSpeakerNotes,
    membership,
    userId,
    accessGrantedVia,
    frameResizeOrigins,
    launchId,
  } = await assertSlideAccess({
    request,
    slideId,
    slide,
    accessType: 'view',
  });

  // Fire-and-forget: record the slide view for presence tracking
  // Use the user's actual membership role (OWNER, STUDENT, etc.)
  if (userId && slide.classroom_id) {
    Promise.resolve().then(() => {
      ClassmojiService.resourceView.recordView({
        resourcePath: `slides/${slideId}`,
        userId,
        classroomId: slide.classroom_id,
        viewedAsRole: membership?.role || null,
      });
    });
  }

  // ── Not a deck ─────────────────────────────────────────────────────────────
  // A FILE slide is a download and a LINK slide is a redirect, and both are
  // decided HERE: after `assertSlideAccess` has admitted this viewer (draft,
  // private-with-membership, share code and public all behave exactly as they
  // do for a deck) and before a single line of the deck machinery below, which
  // would 400 a link for having no git organization and serve a deck's
  // `index.html` that a file slide never had.
  //
  // `?mode=edit` gets no special case on purpose. Every kind takes this branch
  // before `mode` is consulted, which is what guarantees the reveal.js editor
  // cannot be opened on something that is not a deck.
  if (!isDeckSlide(slide)) {
    if (slide.kind === 'LINK') {
      return slideLinkRedirect(slide.source_url);
    }

    // The signed URL only — NOT `openSlideFile`, which would read the whole
    // document out of GitHub just to find out it has somewhere better to send
    // the viewer. When there is no delivery layer to sign against, the bytes
    // are served by `/{slideId}/download`, which is a resource route precisely
    // because a route with a component cannot return raw bytes: React Router
    // parses a non-redirect Response from a loader into route data.
    const signed = await slideFileService.slideDownloadUrl(slide);
    if (signed.ok) {
      return new Response(null, {
        status: 302,
        headers: nonDeckHeaders({ Location: signed.url }),
      });
    }
    // The GitHub stream behind `/download` exists only for a document that is
    // IN GitHub; a media-backed one has nothing there to stream.
    if (signed.reason === 'delivery_off' && !slide.media_id) {
      return new Response(null, {
        status: 302,
        headers: nonDeckHeaders({ Location: `/${encodeURIComponent(slideId)}/download` }),
      });
    }

    console.warn(`[slides] No download for file slide ${slideId}: ${signed.reason}`);
    // The same builder `/{slideId}/download` refuses with, so the two surfaces
    // give one answer — headers included.
    throw slideFileUnavailable();
  }

  // Get git org login for GitHub API and content URLs
  const gitOrgLogin = slide.classroom?.git_organization?.login;
  if (!gitOrgLogin) {
    throw new Response('Git organization not configured for this classroom', { status: 400 });
  }

  // Content repo is STORED and user-editable — never re-derived from the namespace.
  const repo = slide.classroom.content_repo;
  // The stored folder in canonical form, so the read and the `/content/` URL
  // below are the one spelling the proxy serves.
  const filePath = `${canonicalStoredPath(slide.content_path)}/index.html`;

  // `?mode=edit` is an editor's: for anyone else it is the ordinary view read
  // below (cleaned and signed), as if the param were not there.
  const editMode = mode === 'edit' && canEdit;

  // ── Preview branches (plan §3b) ────────────────────────────────────────────
  // `?preview=1` renders the singleton `preview/<content_path>` branch instead
  // of main. Staff-gated to the EDIT tier (same gate as fetch-latest): viewers
  // without edit access never pay the GitHub status call and the param is
  // silently ignored for them. Edit mode always works on main.
  const wantsPreview = url.searchParams.get('preview') === '1' && !editMode;
  // NOTE: this route once also read `?preview=true` — a DIFFERENT param value,
  // set by the index's thumbnail iframe, which shortened the deck read and
  // skipped the compare probe below. The index draws stored images now, so
  // nothing produces that value against this route and the flag is gone. The
  // identically-named flag in `deckDelivery.server.ts` is `/follow`'s, and is
  // about the speaker view's layout — unrelated.

  // Post-accept/discard success notice, round-tripped via redirect (staff only).
  const rawNotice = url.searchParams.get('notice');
  const notice =
    canEdit && (rawNotice === 'preview-accepted' || rawNotice === 'preview-discarded')
      ? rawNotice
      : null;
  // Semantic-merge accepts also round-trip how many changes auto-merged
  // (Phase 7) so the success toast can mention them.
  const rawAutoMerged = url.searchParams.get('auto_merged');
  const noticeAutoMerged =
    notice === 'preview-accepted' && rawAutoMerged && /^\d+$/.test(rawAutoMerged)
      ? Number(rawAutoMerged)
      : null;

  let previewStatus: {
    exists: boolean;
    commits_ahead?: number;
    oldest_commit_at?: string;
  } | null = null;
  if (canEdit) {
    try {
      previewStatus = await getDeckPreviewStatus(slide);
    } catch (e: unknown) {
      // A GitHub hiccup must not 500 the deck — degrade to "no preview".
      console.error('[slides] Failed to check preview status:', e);
      previewStatus = { exists: false };
    }
  }

  const previewBranch = previewBranchName(slide.content_path);
  const previewActive = Boolean(canEdit && wantsPreview && previewStatus?.exists);
  // Staff asked for a preview but no branch exists → render main with a notice.
  const previewMissing = Boolean(canEdit && wantsPreview && !previewStatus?.exists);

  // ── Live editing ───────────────────────────────────────────────────────────
  // A flagged classroom's editors edit the LIVE deck on the collab server
  // instead of reading and saving deck.json. Not while showing a preview.
  const liveEnv = canEdit && userId ? liveEditingEnv(slide.classroom) : null;
  const collab =
    liveEnv && userId && !previewActive
      ? await deckCollabData({ env: liveEnv, slideId, userId })
      : null;
  // The header's "saved to GitHub" line until the room's own messages arrive.
  const liveCheckpoint = collab ? await readDeckCheckpoint(slideId).catch(() => null) : null;

  // The deck VIEWER is the one EDITING surface, so it is the only one that can
  // mint the short-lived `edit` bucket: staff, and a staff read of the preview
  // BRANCH, get it. Every other reader here takes the DECK's own visibility —
  // `month` for a public deck, `week` for the rest. This is the reason a signed
  // URL cannot live in the deck.
  const deliveryCtx = deckDeliveryContext(
    slide,
    gitOrgLogin,
    repo,
    deckAccessFor('viewer', { canEdit, previewActive }, slide)
  );

  // The editor's frames: a frame of ours is shown through `/<slideId>/frame/…`
  // (a redirect to a fresh signature), so the editor never holds a signed URL.
  // Editors only, and only where the content service serves the classroom;
  // otherwise frames are shown as stored.
  const contentOrigin = process.env.CONTENT_DELIVERY_ORIGIN || null;
  const editorFrames: EditorFrames | null =
    canEdit && deliveryCtx?.frames
      ? {
          slideId: slide.id,
          deckFolder: deliveryCtx.frames.deckFolder,
          classroomId: slide.classroom_id,
          repoLogin: gitOrgLogin,
          repo,
          ourHosts: appFrameHosts(),
          contentOrigin,
        }
      : null;

  // The provider's own diff UI for the pending preview (branch segment
  // URL-encoded — preview branch names contain slashes).
  const diffUrl = gitWeb({
    provider: slide.classroom.git_organization?.provider,
    login: gitOrgLogin,
    base_url: slide.classroom.git_organization?.base_url,
    git_namespace: slide.classroom.git_namespace,
  }).contentCompare(repo, 'main', previewBranch);

  // Two reads, and the split is deliberate.
  //
  // EDIT mode keeps the contents API (skipCache), and must: it reads a PREVIEW
  // BRANCH when one is active, and preview branches are not in the asset map at
  // all — nothing there has a sha to sign. It also seeds the save conflict
  // token, which has to be the sha of the file on the branch being written.
  // Staff-only and low volume, so the API call per open is affordable.
  //
  // VIEW mode reads through the delivery layer by sha (see below), which is
  // what makes a save visible the moment it returns instead of whenever GitHub
  // Pages finishes rebuilding.
  let slideContent: string | null = null;
  let contentError: string | null = null;
  let usedApiFallback = false;
  let contentResult: { content: string; source: string; sha?: string | null } | null = null;
  // The IDENTITY of the deck the VIEW-MODE read resolved, and only that read.
  // Edit mode and the preview branch generate their document from deck.json, so
  // they name no index.html object and leave this null — as does the CDN
  // fallback, which serves a path and reports no object id. Null therefore
  // means "cannot tell what this is", which is what the client must assume.
  let deckSha: string | null = null;

  // Conflict token for the editor (Phase 4b): the sha of the deck's SOURCE OF
  // TRUTH — deck.json once it exists (materialized by the first dual-write
  // save), else the legacy index.html.
  let contentSha: string | null = null;
  let shaSource: DeckShaSource = 'legacy_html';

  // Live editing renders the editor from the live deck — no edit-mode read.
  if (editMode && !collab) {
    // Phase 4c: deck.json-first read for edit mode. skipCache is REQUIRED —
    // this read both renders the editor and seeds the conflict token; the
    // per-process 60s cache has no cross-instance invalidation, so a cached
    // read on another Fly instance could silently revert an MCP write.
    let deckLoadFailed = false;
    try {
      const loaded = await loadDeck(slide, { skipCache: true });
      if (loaded.sha_source === 'deck') {
        // deck.json exists: render server-side with the SAME generator +
        // theme-URL resolution the save path uses, so this document matches
        // the index.html artifact the last save committed — exactly, unless
        // that save predates the runtime-paint strip (#361), in which case
        // this render is the cleaned one and the stored artifact catches up
        // on the next save.
        // Theme links are signed even in edit mode: they live in <head> and
        // the editor posts back only the <div class="slides"> fragment, so
        // they can never round-trip into a stored document. Image URLs are
        // deliberately NOT signed here for exactly the opposite reason.
        const themeUrls = await resolveDeliveryThemeUrls(
          loaded.deck,
          gitOrgLogin,
          repo,
          deliveryCtx
        );
        contentResult = {
          content: generateDeckHtml(loaded.deck, {
            title: slide.title,
            themeUrls,
            includeNotes: true,
          }),
          source: 'api',
        };
        contentSha = loaded.sha;
        shaSource = 'deck';
      } else {
        // deck.json absent (legacy deck): do NOT serve generate(parse(html)) —
        // a parse-lossy legacy deck must not silently canonicalize on READ; it
        // only converts through a SAVE. Keep loadDeck's sha token (index.html)
        // and serve the raw file below.
        contentSha = loaded.sha;
        shaSource = 'legacy_html';
      }
    } catch (e: unknown) {
      // DeckParseError (malformed deck.json / unparseable legacy html) or a
      // transient API failure — fall back to the raw index.html read below.
      deckLoadFailed = true;
      const message = e instanceof Error ? e.message : String(e);
      console.warn('[Loader] Deck-first read failed, serving raw index.html:', message);
    }

    if (!contentResult) {
      // Raw index.html via API (legacy decks + deck-read failures) — the
      // pre-4c edit path, unchanged. API-first ensures fresh content after saves.
      try {
        const result = await ContentService.getContent({
          orgLogin: gitOrgLogin,
          repo,
          path: filePath,
          skipCache: true,
        });
        if (result) {
          contentResult = { content: result.content, source: 'api' };
          if (!contentSha) contentSha = result.sha;
        }
      } catch (e: unknown) {
        // Fall back to CDN if API fails
        const message = e instanceof Error ? e.message : String(e);
        console.log('[Loader] API fetch failed, falling back to CDN:', message);
      }

      // 4b token logic for the deck-read failure path: deck.json's sha
      // supersedes the index.html sha as the conflict token — a malformed
      // deck.json still yields a 'deck' token (overwriting it on the next
      // save is the recovery path). loadDeck's success branches above have
      // already resolved the deck-first token, so this only runs on failure.
      if (deckLoadFailed) {
        try {
          const deckMeta = await ContentService.getMeta({
            orgLogin: gitOrgLogin,
            repo,
            path: `${slide.content_path}/deck.json`,
            skipCache: true,
          });
          if (deckMeta) {
            contentSha = deckMeta.sha;
            shaSource = 'deck';
          }
        } catch (e: unknown) {
          // Keep the legacy token; a stale token surfaces as a save-time 409, not data loss.
          const message = e instanceof Error ? e.message : String(e);
          console.warn('[Loader] deck.json meta check failed, keeping legacy token:', message);
        }
      }
    }
  }

  // Preview mode: render the preview branch's deck server-side through the
  // SAME generator + theme-URL resolution the save path uses — actual themes,
  // Sandpack, layout. API-path only: the CDN serves main, so students can
  // never reach a preview through it. Notes rules below are unchanged (the
  // canViewSpeakerNotes strip applies to this content too).
  // Live classrooms review a preview as the rendered deck with the slides it
  // changes (against where it branched) outlined — no diff.
  let previewChangedIds: string[] | null = null;
  if (previewActive && !contentResult) {
    try {
      const loaded = await loadDeck(slide, { ref: previewBranch, skipCache: true });
      if (liveEnv) {
        previewChangedIds = await previewChangedSlides({ slide, preview: loaded.deck });
      }
      const themeUrls = await resolveDeliveryThemeUrls(loaded.deck, gitOrgLogin, repo, deliveryCtx);
      contentResult = {
        content: generateDeckHtml(loaded.deck, {
          title: slide.title,
          themeUrls,
          includeNotes: true,
        }),
        source: 'api',
      };
    } catch (e: unknown) {
      // Unreadable preview (parse failure / API hiccup): fall through to the
      // live deck below rather than 500ing the viewer.
      const message = e instanceof Error ? e.message : String(e);
      console.warn('[Loader] Preview-branch read failed, serving live deck:', message);
    }
  }

  // Live deck, for everyone: read by SHA through the delivery layer.
  //
  // This replaces a three-way split — staff read the contents API, students
  // read the CDN, thumbnails read the CDN — that existed entirely because
  // GitHub Pages lags a save by minutes and rapid saves can ERROR its builds.
  // Addressing the file by sha makes that question go away, so the split goes
  // with it, and the surfaces stop being able to disagree about what the
  // current deck is.
  //
  // Cost moves in the right direction on both remaining ones: no GitHub call
  // for the deck TEXT, where staff used to spend an installation-token read per
  // view and students waited out a Pages build. Deck text only — a deck on a
  // shared theme still resolves its theme URLs through `getThemeUrls`, which
  // does reach GitHub (pre-existing, and its own follow-up).
  //
  // The third reader is gone entirely: the index drew one iframe of this route
  // per deck and needed its own capped, CDN-pinned rule to keep twenty of them
  // off the org installation's shared rate limit. It draws stored images now,
  // so there is one kind of read here — one a person is waiting on.
  if (!contentResult) {
    contentResult = await readDeckText(slide, gitOrgLogin, repo, filePath, 'viewer');
  }

  if (contentResult) {
    slideContent = contentResult.content;
    deckSha = contentResult.sha ?? null;
    // Kept for the client-side fallback's own bookkeeping. It now means "the
    // delivery layer could not answer and GitHub did", which is a narrower
    // thing than it used to be — `worker` is the ordinary case and `cdn` the
    // last rung of the ladder.
    usedApiFallback = contentResult.source === 'api';

    // Sign the deck's image references — but never for the document the editor
    // is about to load. Entering edit mode always re-reads through
    // `fetch-latest` (which signs nothing but `media://` references), so
    // restricting this to non-edit reads keeps repo references unsigned in the
    // editor. A media reference is the one exception, because it has no proxy
    // to load through; `saveDeck` turns a signed media URL back into the
    // reference on the way to the commit.
    if (!editMode) {
      slideContent = await resolveDeckAssets(slideContent, deliveryCtx, {
        classroomId: slide.classroom_id,
      });
    } else {
      // The editor's one exception: `media://` references are signed, because
      // they have no proxy to load through. See `resolveDeckMedia`.
      slideContent = await resolveDeckMedia(slideContent, deliveryCtx);
    }

    // Speaker notes (`<aside class="notes">`) only for callers allowed them,
    // hidden slides only for the deck's editors (#436). The client hides
    // hidden slides in view mode as well, but a payload a student can read
    // must not carry them; the editor's copy keeps them so a save cannot drop
    // them. The `/content` proxy applies the same rule to the stored document.
    if (slideContent) {
      slideContent = deckHtmlForViewer(slideContent, { canEdit, canViewSpeakerNotes });
    }
  } else {
    contentError = 'Failed to load slide content';
  }

  // PERFORMANCE: Themes and snippets are now loaded on-demand via action
  // This reduces initial page load from 15-25 API calls to just 1-2
  // See action handlers: 'list-themes', 'list-snippets', 'get-theme-content'
  // The component uses useFetcher to load these when the user opens the theme picker
  //
  // EXCEPTION: If the slide uses a shared theme, we pre-load just that one theme
  // so that view mode displays correctly (lazy-loading only triggers in edit mode)
  let preloadedSharedTheme: {
    id: string;
    name: string;
    libCssUrl?: string;
    customThemeUrl?: string;
    bodyClasses?: string;
  } | null = null;
  if (slideContent) {
    const themeMatch = slideContent.match(/data-theme="shared:([^"]+)"/);
    if (themeMatch) {
      const themeName = themeMatch[1];
      try {
        const themeUrls = await resolveDeliveryThemeUrls(
          { theme: `shared:${themeName}` } as DeckJson,
          gitOrgLogin,
          repo,
          deliveryCtx
        );
        if (!themeUrls) throw new Error(`No theme URLs for ${themeName}`);
        preloadedSharedTheme = {
          id: `shared:${themeName}`,
          name: themeName
            .split('-')
            .map((w: string) => w.charAt(0).toUpperCase() + w.slice(1))
            .join(' '),
          libCssUrl: themeUrls.libCssUrl ?? undefined,
          customThemeUrl: themeUrls.customThemeUrl ?? undefined,
          bodyClasses: themeUrls.bodyClasses as string,
        };
      } catch (e: unknown) {
        const message = e instanceof Error ? e.message : String(e);
        console.warn(`Could not preload shared theme "${themeName}":`, message);
      }
    }
  }

  // What this classroom's uploads can do — where the editor sends a video or a
  // file too large for the repository (`storageTargetFor`). Resolved ONLY for
  // editors: nobody else uploads, and this loader is on the hot path for every
  // student opening every slide, so the Pro and usage reads would be pure cost
  // for them. Every upload route re-derives it from the file it receives.
  const uploadCapability = canEdit
    ? await loadUploadCapability(slide.classroom, 'deck editor')
    : null;

  // The Ask Moji launcher: accepted members of the deck's classroom who were
  // let in as members (never public or share-code access). See
  // utils/askMoji.server.ts.
  const askMoji = await askMojiHostData({ userId, accessGrantedVia, slide });

  // An LMS launch's session: whose account it opened, and "This isn't my
  // account" (components/LaunchAccountLine.ts).
  const webappUrl = process.env.WEBAPP_URL || 'http://localhost:3000';
  const launchAccount = await deckLaunchAccount({
    launchId,
    userId,
    deckAddress: pageUrl ?? url,
    webappUrl,
    slidesUrl: process.env.SLIDES_URL,
  });

  return {
    // What the viewer reads of the slide. The classroom's organization is
    // `gitOrgLogin` below; the present route carries what presenting needs.
    slide: { id: slide.id, title: slide.title, classroom_id: slide.classroom_id },
    uploadCapability,
    // The host signed media URLs are minted on, for the editor's diff (see
    // `canonicalMediaUrls`). Editors only, like the capability above.
    mediaDeliveryHost: canEdit ? deliveryHostOf(process.env.CONTENT_DELIVERY_ORIGIN) : null,
    // The deck's frames in the editor (see above), and the content service
    // origin (legacy html blocks are shown through its preview frame).
    editorFrames,
    contentOrigin,
    codeExercises: await deckCodeExercises(request, slide),
    // The deck folder, for the html block panel's file paths (editors only).
    deckFolder: canEdit ? canonicalStoredPath(slide.content_path) : null,
    slideContent,
    contentError,
    repo,
    gitOrgLogin, // Needed for lazy-loading themes/snippets
    // Pre-load the specific shared theme this slide uses (if any)
    // Full theme list is still lazy-loaded when entering edit mode
    customThemes: [],
    sharedThemes: preloadedSharedTheme ? [preloadedSharedTheme] : [],
    snippets: [],
    cssThemes: [],
    webappUrl,
    launchAccount,
    // Ask Moji (all null/false unless this viewer gets the launcher).
    askMojiEnabled: askMoji.askMojiEnabled,
    askMojiOrigin: askMoji.askMojiOrigin,
    classroomSlug: askMoji.classroomSlug,
    // Auto-enter edit mode if ?mode=edit is in URL (useful for new slides where CDN hasn't caught up)
    autoEdit: editMode,
    // Indicate if we fell back to API (CDN wasn't available yet)
    usedApiFallback,
    // index.html's blob sha for the view-mode read (null when this read could
    // not name an object). The client matches it against the sha a save just
    // committed to know its loader refresh has actually landed.
    deckSha,
    // Conflict token (edit mode only; null in view mode): sha of the deck's
    // source of truth + which file it came from. The client echoes it back on
    // every save so saveDeck can 409 instead of clobbering a concurrent write.
    content_sha: contentSha,
    sha_source: shaSource,
    // Return URL for back navigation (from webapp query param)
    returnUrl,
    launchItem,
    inReader,
    // A Canvas launch's own deck, or one the webapp kept in Canvas's frame:
    // the top of that frame, given the origins the server trusts for the
    // launch, to fit the frame to Canvas's window.
    frameResize: launchItem || lmsFrame ? (frameResizeOrigins ?? null) : null,
    // Authorization flags from assertSlideAccess
    canEdit,
    canPresent,
    canViewSpeakerNotes,
    // User's role in the classroom
    userRole: membership?.role || null,
    // Post-accept/discard notice (staff only; null otherwise)
    notice,
    noticeAutoMerged,
    // Live editing (flagged classroom + edit access); null keeps the git editor.
    collab,
    liveCheckpoint,
    // Live classrooms: slides the pending preview changes (outlined in the preview view).
    previewChangedIds,
    // Preview state is staff-only; students/anonymous always get null.
    preview: canEdit
      ? {
          active: previewActive,
          missing: previewMissing,
          exists: Boolean(previewStatus?.exists),
          commitsAhead: previewStatus?.commits_ahead ?? 0,
          oldestCommitAt: previewStatus?.oldest_commit_at ?? null,
          diffUrl,
        }
      : null,
  };
};

// Action to save slide content or fetch fresh content from GitHub API
/**
 * Record a just-written `.slidesthemes/` file in the asset map.
 *
 * These four writes used to need nothing: the map only served IMAGES, and a
 * theme's css reached the browser through the `/content/...` proxy, which read
 * GitHub directly. Text goes through the map now, so a snippet or custom theme
 * saved here and not recorded serves its PREVIOUS bytes until the push webhook
 * lands — the author edits a theme, reloads, and sees the old one.
 *
 * A folder-based shared theme would need a full sync instead: it is addressed
 * by its FOLDER's tree sha. Nothing here writes one; these paths are flat
 * files, so their own blob sha is the whole answer.
 *
 * Never throws — the file is already committed, and the next sync writes the
 * same row.
 */
async function recordThemeFile(
  slide: { classroom_id?: string | null },
  path: string,
  sha: string,
  content: FormDataEntryValue
): Promise<void> {
  if (!slide.classroom_id) return;
  await ClassmojiService.contentAssets.recordContentAsset(slide.classroom_id, {
    path,
    sha,
    size: Buffer.byteLength(String(content)),
  });
}

/**
 * A theme file changed, so every card in the classroom is now a picture of the
 * OLD theme. Ask for new ones.
 *
 * This is the case the render task's idempotence check cannot see. It asks "has
 * this deck's `index.html` moved?" — and a theme edit moves nothing inside any
 * deck while changing how all of them look, so every deck would answer "no" and
 * keep its stale card until somebody happened to edit it. Hence `force`.
 *
 * Fire and forget, and NEVER awaited: the theme is committed and recorded by the
 * time this runs, and a Trigger.dev outage must not turn a successful theme save
 * into an error on an author's screen. The services helper swallows its own
 * failures.
 */
function refreshClassroomCards(slide: { classroom_id?: string | null }, themeName: string): void {
  void ClassmojiService.deckThumbnail.enqueueClassroomThumbnails(slide.classroom_id, {
    themeName,
    force: true,
  });
}

/**
 * Forget `.slidesthemes/` paths the repo no longer has.
 *
 * The mirror of `recordThemeFile`, and needed for the same reason: blobs are
 * content-addressed and immutable, so a row that outlives its file keeps
 * serving that file's last bytes out of R2. A renamed snippet would answer
 * under BOTH names until the next full sweep, and a deleted theme would go on
 * resolving.
 */
async function forgetThemeFiles(
  slide: { classroom_id?: string | null },
  paths: string[]
): Promise<void> {
  if (!slide.classroom_id) return;
  await ClassmojiService.contentAssets.removeContentAssets(slide.classroom_id, paths);
}

/**
 * What an author reads when a deck save is too large — the deck's sentence, not
 * the file one, because the author is saving a deck and has picked no file. No
 * full stop: the save-failure toast puts one after it.
 */
const DECK_TOO_LARGE_MESSAGE = `This deck is larger than the ${REPO_REST_MAX_LABEL} your course repository accepts`;

/**
 * The same, for a save over the deck's own cap (`DOCUMENT_SAVE_MAX_BYTES`):
 * its HTML, its ops, or the request carrying them. No full stop, as above.
 */
const DECK_SAVE_TOO_LARGE_MESSAGE = `This deck is larger than the ${DOCUMENT_SAVE_MAX_LABEL} a deck can hold`;

/**
 * The most the deck editor's action reads of a request body.
 *
 * Two shapes arrive here. The image upload is multipart and carries one file,
 * so its cap is the repository's per-file ceiling plus the multipart envelope.
 * Every other intent — the deck save above all — is a url-encoded form whose
 * largest field is the deck's HTML or its ops, at most
 * `DOCUMENT_SAVE_MAX_BYTES`, and percent-encoding can inflate markup up to
 * about three times (every `<`, `>`, `"` and space), so that shape gets three
 * times the save cap plus slack for the other fields. The action refuses any
 * other intent sent as multipart, so the file's cap is the upload's alone.
 */
function deckActionBodyLimit(request: Request): number {
  return isMultipart(request)
    ? uploadBodyLimit(REPO_REST_MAX_BYTES)
    : 3 * DOCUMENT_SAVE_MAX_BYTES + MULTIPART_OVERHEAD_BYTES;
}

/**
 * Whether the request's media type is multipart (the image upload's shape),
 * read the way `readLimitedFormData` reads it.
 */
function isMultipart(request: Request): boolean {
  return formMediaType(request.headers.get('content-type')) === MULTIPART_FORM;
}

export const action = async ({
  request,
  params,
}: {
  request: Request;
  params: Record<string, string | undefined>;
}) => {
  const { slideId } = params;
  if (!slideId) return { error: 'Missing slideId' };

  // An intent that failed for a reason the editor cannot fix (its generic
  // failure answer below), reported beside its log line. `intent` is one of
  // the names this action handles, never the posted value.
  const reportActionFailure = (error: unknown, intent: string, level?: 'warning') =>
    reportError(error, {
      surface: 'slides.deck_action',
      ...(level ? { level } : {}),
      tags: { intent, slide_id: slideId },
    });

  // Fetch slide to get classroom/git org info
  const slide = await getPrisma().slide.findUnique({
    where: { id: slideId },
    include: {
      classroom: {
        include: {
          git_organization: true,
        },
      },
    },
  });

  if (!slide) {
    return { error: 'Slide not found' };
  }

  // Authorization: require edit permission (owner/teacher/assistant with team_edit)
  const { userId: actorId, membership } = await assertSlideAccess({
    request,
    slideId,
    slide,
    accessType: 'edit',
  });

  // The body is read only now, after the gate above, and through a byte-counting
  // reader: a caller who may not edit this deck never gets to make the process
  // hold a byte of what they sent. See `deckActionBodyLimit` for the cap.
  let formData: FormData;
  try {
    formData = await readLimitedFormData(request, deckActionBodyLimit(request));
  } catch (error: unknown) {
    if (error instanceof UploadTooLargeError) {
      // The image upload is the only multipart intent, and its client settles
      // its pending promise on `intent: 'upload-image'` — which the unread body
      // can no longer tell us, so it is named here.
      if (isMultipart(request)) {
        return data(
          { intent: 'upload-image' as const, error: repoFileTooLargeMessage() },
          { status: 413 }
        );
      }
      // Everything else here is a deck save. `tooLarge` — deliberately NOT
      // `code`, which the client answers with a whole-deck re-submit every time
      // — lets a changes-only save fall back to ONE whole-deck save (its ops can
      // outweigh the document they describe); a whole-deck save that is still
      // too large shows the sentence.
      return data({ error: DECK_SAVE_TOO_LARGE_MESSAGE, tooLarge: true }, { status: 413 });
    }
    throw error;
  }
  const intent = formData.get('intent');

  // The image upload is the one multipart intent, and the only one whose body
  // may be file-sized. Any other intent sent that way is refused before any
  // other field is read.
  if (isMultipart(request) && intent !== 'upload-image') {
    return data({ error: 'Invalid action' }, { status: 400 });
  }

  // This action is the DECK EDITOR's action, whole and entire: themes,
  // snippets, deck images, the deck read, the preview branch — and the
  // visibility toggle that lives in the deck toolbar beside them. Every one of
  // those either writes into a folder that now holds a PDF, or fails three
  // calls deep in GitHub for a link whose classroom has no content repo at all.
  //
  // Nothing in this app posts here for a non-deck slide: the toolbar that
  // submits these only renders on a deck, and a file or a link is a redirect
  // long before the viewer is built. Visibility for those kinds is set from the
  // webapp's own slides list, against its own action and its own gate. So this
  // is a server-side backstop against a hand-made POST rather than a path a
  // person can reach — which is exactly why it is a flat refusal and not a
  // per-intent list that would have to be kept in step with one.
  if (!isDeckSlide(slide)) {
    return data({ error: deckOnlyMessage(slide.kind, 'edit here') }, { status: 409 });
  }

  // Every intent but the reads writes: in a LOCKED or UNPUBLISHED classroom
  // only the owner may. Tagged with the intent, which the editor's handlers
  // (the image dialog's pending upload among them) key on.
  if (!(typeof intent === 'string' && DECK_READ_INTENTS.has(intent))) {
    await recordMutationRefusal(
      request,
      {
        userId: actorId,
        classroom: { id: slide.classroom_id, status: slide.classroom.status },
        role: membership?.role,
      },
      'slides:deck'
    );
    const refusal = classroomWriteRefusal(slide.classroom.status, membership?.role, {
      ...(typeof intent === 'string' ? { intent } : {}),
    });
    if (refusal) return refusal;
  }

  // Live editing: the deck lives on the collab server and only the git worker
  // writes deck.json. The ONE predicate the loader used to open it live.
  const liveEnv = liveEditingEnv(slide.classroom);
  const liveActor = async () => ({
    userId: actorId ?? 'unknown',
    name: actorId ? await readEditorName(actorId) : 'Teacher',
  });

  /**
   * One audit row per change an intent below makes itself (SLIDES, this deck),
   * written after it; a failed write is reported (`audit_miss`), never thrown.
   * `edit` access always resolves a user and a role. The changes a shared
   * service makes (a merge into main, a discarded branch) are recorded by the
   * service, for the actor it is given.
   */
  const audit = async (
    action: 'CREATE' | 'UPDATE' | 'DELETE',
    tool: `slides:${string}`,
    detail: Record<string, unknown> = {}
  ) => {
    if (!actorId || !membership?.role) return;
    await recordAudit(request, {
      user_id: actorId,
      classroom_id: slide.classroom_id,
      role: membership.role,
      resource_type: 'SLIDES',
      resource_id: slideId,
      action,
      data: { tool, ...detail },
    });
  };
  /** A theme or snippet file as a row names it (its sanitized file name, bounded). */
  const themeFile = (path: string) => auditLabel(path, 200);

  if (intent === 'collab-save-version') {
    if (!liveEnv) return data({ error: 'This deck is not edited live.' }, { status: 409 });
    try {
      const rawNote = formData.get('message');
      const note =
        typeof rawNote === 'string' ? rawNote.trim().slice(0, VERSION_NOTE_MAX) : undefined;
      const rawId = formData.get('requestId');
      const requestId =
        typeof rawId === 'string' && DECK_CHECKPOINT_REQUEST_ID.test(rawId) ? rawId : undefined;
      const reply = await requestDeckCheckpoint(
        liveEnv,
        slideId,
        await liveActor(),
        note || undefined,
        requestId
      );
      // A version asked for while nothing was unsaved changed nothing. The
      // commit itself is recorded by the checkpoint run; this row records the
      // request (the note by its length only).
      if (!reply?.alreadySaved) {
        await audit('UPDATE', 'slides:deck.save_version', {
          ...(typeof reply?.version === 'number' ? { version: reply.version } : {}),
          ...(note ? { note_length: note.length } : {}),
        });
      }
      return {
        intent: 'collab-save-version' as const,
        success: true,
        // Nothing was unpushed: no run, no broadcast — "Already saved." now.
        ...(reply?.alreadySaved ? { alreadySaved: true as const } : {}),
      };
    } catch (error: unknown) {
      console.error('[slides] Save version failed:', error);
      // A 4xx from the collab server is answered as that 4xx: not reported.
      const refused =
        error instanceof CollabRequestError && error.status >= 400 && error.status < 500;
      if (!refused) reportActionFailure(error, 'collab-save-version');
      return data(
        { intent: 'collab-save-version' as const, error: "Couldn't save a version. Try again." },
        { status: error instanceof CollabRequestError && error.status ? error.status : 502 }
      );
    }
  }

  // Get git organization for GitHub API and content URLs
  const gitOrganization = slide.classroom?.git_organization;
  if (!gitOrganization?.login) {
    return { error: 'Git organization not configured for this classroom' };
  }

  // Used for content URLs and fallback orgLogin param
  const gitOrgLogin = gitOrganization.login;
  // Content repo is STORED and user-editable — never re-derived from the namespace.
  const repo = slide.classroom.content_repo;
  const filePath = `${slide.content_path}/index.html`;

  // A theme or snippet intent names one file of the classroom's
  // `.slidesthemes/` folder by its file name (see ~/utils/deckFiles); any
  // other id or theme type refuses the request before anything is written.
  const refuseThemeFile = (intent: string) =>
    data({ intent, error: 'That is not a theme or snippet file name.' }, { status: 400 });

  // Live editing: images in the deck's folder that the LIVE deck no longer
  // uses (asked after Done; git saves find them in their own response). The
  // same list and the same delete-images intent as a git save's prompt.
  if (intent === 'collab-orphaned-images') {
    if (!liveEnv) return data({ error: 'This deck is not edited live.' }, { status: 409 });
    try {
      const snapshot = await fetchLiveDeck(liveEnv, slideId);
      // Unused by the live deck AND by what git still serves until the next
      // checkpoint (students, the presenter): an image just removed live is
      // offered once git has caught up, never while git still shows it.
      const inGit = await ContentService.getContent({
        orgLogin: gitOrgLogin,
        repo,
        path: filePath,
        skipCache: true,
      }).catch(() => null);
      const htmlContent =
        generateDeckHtml(snapshot.content, { title: slide.title, includeNotes: true }) +
        '\n' +
        (inGit?.content ?? '');
      const orphanedImages = (
        await ContentService.findOrphanedImages({
          orgLogin: gitOrgLogin,
          repo,
          imagesFolder: `${slide.content_path}/images`,
          htmlContent,
        })
      ).map(image => ({ ...image, url: contentProxyUrl(gitOrgLogin, repo, image.path) }));
      return { intent: 'collab-orphaned-images' as const, orphanedImages };
    } catch (err: unknown) {
      // Never in the way of editing: no prompt this time.
      console.error('Failed to detect orphaned images (live):', err);
      reportActionFailure(err, 'collab-orphaned-images', 'warning');
      return { intent: 'collab-orphaned-images' as const, orphanedImages: [] };
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // LAZY-LOAD HANDLERS: Load themes/snippets on-demand to reduce API calls
  // ─────────────────────────────────────────────────────────────────────────

  // List all available themes (CSS themes + shared themes)
  if (intent === 'list-themes') {
    try {
      const themeFiles = await ContentService.listFolder({
        orgLogin: gitOrgLogin,
        repo,
        path: '.slidesthemes',
      });

      // Parse CSS theme filenames: {name}-{light|dark}.css
      const themePattern = /^(.+)-(light|dark)\.css$/;
      const cssFiles = themeFiles.filter(f => f.type === 'file' && themePattern.test(f.name));

      const customThemes = cssFiles.map(f => {
        const match = f.name.match(themePattern);
        const themeName = match?.[1] ?? 'custom';
        const themeType = match?.[2] ?? 'light';
        return {
          id: `custom:${f.name}`,
          name: themeName.charAt(0).toUpperCase() + themeName.slice(1),
          type: themeType,
          cssPath: `.slidesthemes/${f.name}`,
          cssUrl: `/content/${gitOrgLogin}/${repo}/.slidesthemes/${f.name}`,
        };
      });

      // Detect folder-based shared themes (from slides.com imports)
      const themeFolders = themeFiles.filter(f => f.type === 'dir');
      const sharedThemePromises = themeFolders.map(async folder => {
        try {
          const manifestResult = await ContentService.getContent({
            orgLogin: gitOrgLogin,
            repo,
            path: `.slidesthemes/${folder.name}/theme.json`,
          });
          if (!manifestResult?.content) return null;

          const manifest = JSON.parse(manifestResult.content);
          const baseUrl = `/content/${gitOrgLogin}/${repo}/.slidesthemes/${folder.name}`;

          // Check if custom-theme.css exists (uses cached response)
          let customThemeUrl: string | null = null;
          const customThemeResult = await ContentService.getContent({
            orgLogin: gitOrgLogin,
            repo,
            path: `.slidesthemes/${folder.name}/custom-theme.css`,
          });
          if (customThemeResult) {
            customThemeUrl = `${baseUrl}/custom-theme.css`;
          }

          return {
            id: `shared:${folder.name}`,
            name: folder.name
              .split('-')
              .map(w => w.charAt(0).toUpperCase() + w.slice(1))
              .join(' '),
            bodyClasses: manifest.bodyClasses || '',
            libCssUrl: `${baseUrl}/lib/offline-v2.css`,
            customThemeUrl,
          };
        } catch {
          return null;
        }
      });

      const sharedThemes = (await Promise.all(sharedThemePromises)).filter(Boolean);

      return {
        intent: 'list-themes',
        customThemes,
        sharedThemes,
      };
    } catch (error: unknown) {
      console.error('Failed to list themes:', error);
      reportActionFailure(error, 'list-themes');
      return { intent: 'list-themes', customThemes: [], sharedThemes: [] };
    }
  }

  // Get content for CSS themes (for theme editor)
  if (intent === 'get-theme-content') {
    try {
      const themeFiles = await ContentService.listFolder({
        orgLogin: gitOrgLogin,
        repo,
        path: '.slidesthemes',
      });

      const themePattern = /^(.+)-(light|dark)\.css$/;
      const cssFiles = themeFiles.filter(f => f.type === 'file' && themePattern.test(f.name));

      const themePromises = cssFiles.map(async f => {
        try {
          const result = await ContentService.getContent({
            orgLogin: gitOrgLogin,
            repo,
            path: `.slidesthemes/${f.name}`,
          });
          const match = f.name.match(themePattern);
          const themeName = match?.[1] ?? 'custom';
          const themeType = match?.[2] ?? 'light';
          return {
            id: f.name,
            name: themeName.charAt(0).toUpperCase() + themeName.slice(1).replace(/-/g, ' '),
            type: themeType,
            content: result?.content || '',
          };
        } catch {
          return null;
        }
      });

      const cssThemes = (await Promise.all(themePromises)).filter(Boolean);

      return {
        intent: 'get-theme-content',
        cssThemes,
      };
    } catch (error: unknown) {
      console.error('Failed to get theme content:', error);
      reportActionFailure(error, 'get-theme-content');
      return { intent: 'get-theme-content', cssThemes: [] };
    }
  }

  // List all snippets
  if (intent === 'list-snippets') {
    try {
      const snippetFiles = await ContentService.listFolder({
        orgLogin: gitOrgLogin,
        repo,
        path: '.slidesthemes/snippets',
      });

      const htmlFiles = snippetFiles.filter(f => f.type === 'file' && f.name.endsWith('.html'));

      const snippetPromises = htmlFiles.map(async f => {
        try {
          const result = await ContentService.getContent({
            orgLogin: gitOrgLogin,
            repo,
            path: `.slidesthemes/snippets/${f.name}`,
          });
          const name = f.name.replace(/\.html$/, '');
          return {
            id: f.name,
            name: name.charAt(0).toUpperCase() + name.slice(1).replace(/-/g, ' '),
            content: result?.content || '',
          };
        } catch {
          return null;
        }
      });

      const snippets = (await Promise.all(snippetPromises)).filter(Boolean);

      return {
        intent: 'list-snippets',
        snippets,
      };
    } catch (error: unknown) {
      console.error('Failed to list snippets:', error);
      reportActionFailure(error, 'list-snippets');
      return { intent: 'list-snippets', snippets: [] };
    }
  }

  // ─────────────────────────────────────────────────────────────────────────

  // Read the deck straight from the GitHub API for the EDITOR.
  //
  // Not a CDN-lag workaround any more — where the delivery layer answers (the
  // classroom's flag on, the signing env set, and a map row for the path) the
  // loader reads the deck text by sha through the Worker and is not behind; on
  // the fallback paths it still reaches the contents API and then the lagging
  // CDN. Either way that is not what this is for now. It exists for the two
  // things the loader's view-mode read deliberately cannot give the editor: a
  // conflict token (the sha of the file about to be written, read skipCache so
  // a per-process cache cannot hand back a token that would silently revert a
  // concurrent write), and a document whose image refs are still the stored
  // `/content/...` ones — a signed URL that round-tripped through the editor
  // would be committed into deck.json.
  if (intent === 'fetch-latest') {
    // The edit tier, as the editor's own loader read uses: only an editor
    // reaches this action.
    const editorDeliveryCtx = deckDeliveryContext(
      slide,
      gitOrgLogin,
      repo,
      deckAccessFor('viewer', { canEdit: true }, slide)
    );
    try {
      // Phase 4c: deck.json-first, mirroring the edit-mode loader. skipCache:
      // this read refreshes the editor's conflict token — it must not serve
      // the per-process 60s cache.
      let legacySha: string | null = null;
      let deckLoadFailed = false;
      try {
        const loaded = await loadDeck(slide, { skipCache: true });
        if (loaded.sha_source === 'deck') {
          // Same generator + theme-URL resolution as the save path — the
          // returned document is identical to the saved index.html artifact.
          // Theme only. This document goes straight into the editor and comes
          // back on save; a signed image URL in it would be committed.
          const themeUrls = await resolveDeliveryThemeUrls(
            loaded.deck,
            gitOrgLogin,
            repo,
            editorDeliveryCtx
          );
          return {
            intent: 'fetch-latest',
            // Media references are the exception: signed, because they have no
            // proxy to load through. See `resolveDeckMedia`.
            content: await resolveDeckMedia(
              generateDeckHtml(loaded.deck, {
                title: slide.title,
                themeUrls,
                includeNotes: true,
              }),
              editorDeliveryCtx
            ),
            content_sha: loaded.sha,
            sha_source: 'deck' as const,
          };
        }
        // Legacy deck: keep loadDeck's index.html sha as the token and serve
        // the raw file below (never generate from a legacy parse on read).
        legacySha = loaded.sha;
      } catch (deckError: unknown) {
        // Parse failures fall back to the raw file; transient API failures
        // surface as errors (same as the pre-4c behavior).
        if (!(deckError instanceof DeckParseError)) throw deckError;
        deckLoadFailed = true;
        console.warn(
          '[fetch-latest] Deck parse failed, serving raw index.html:',
          deckError.message
        );
      }

      // Legacy path: raw index.html exactly as before.
      const result = await ContentService.getContent({
        gitOrganization,
        repo,
        path: filePath,
        skipCache: true,
      });

      if (!result) {
        return { error: 'Content not found' };
      }

      let contentSha = legacySha ?? result.sha;
      let shaSource: DeckShaSource = 'legacy_html';
      if (deckLoadFailed) {
        // 4b token logic for the parse-failure path: a malformed deck.json
        // still exists and its sha must be the conflict token (overwriting it
        // on the next save is the recovery path).
        try {
          const deckMeta = await ContentService.getMeta({
            gitOrganization,
            repo,
            path: `${slide.content_path}/deck.json`,
            skipCache: true,
          });
          if (deckMeta) {
            contentSha = deckMeta.sha;
            shaSource = 'deck';
          }
        } catch (metaError: unknown) {
          // Keep the legacy token; a stale token surfaces as a save-time 409.
          const message = metaError instanceof Error ? metaError.message : String(metaError);
          console.warn(
            '[fetch-latest] deck.json meta check failed, keeping legacy token:',
            message
          );
        }
      }

      return {
        intent: 'fetch-latest',
        content: await resolveDeckMedia(result.content, editorDeliveryCtx),
        content_sha: contentSha,
        sha_source: shaSource,
      };
    } catch (error: unknown) {
      console.error('Failed to fetch latest content:', error);
      reportActionFailure(error, 'fetch-latest');
      // Tag the intent so the client can distinguish a fetch-latest failure
      // from a save error and clear its loading state (S8).
      return {
        intent: 'fetch-latest' as const,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // Upload an image to the slide's images folder
  //
  // EVERY answer from this intent carries `intent: 'upload-image'`, failures
  // included: the image dialog's pending promise settles only on a response
  // tagged with it, so an untagged error leaves the dialog spinning forever.
  if (intent === 'upload-image') {
    try {
      const file = formData.get('file');
      if (!file || !(file instanceof File)) {
        return { intent: 'upload-image' as const, error: 'No file provided' };
      }

      // The storage router first: a file it sends to media (a Pro video, or one
      // over the repository's cap on a classroom with media) is refused with
      // `USE_MEDIA` before anything is committed.
      await ClassmojiService.media.assertRepoTarget(slide.classroom, {
        name: file.name,
        size: file.size,
      });

      // Convert File to Buffer for ContentService
      const arrayBuffer = await file.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);

      // Upload to images folder alongside the slide content. Same type policy
      // as a page asset: any file where the delivery layer serves the
      // classroom, images and PDFs elsewhere.
      const result = await ContentService.upload({
        orgLogin: gitOrgLogin,
        repo,
        file: buffer,
        filename: file.name,
        folder: `${slide.content_path}/images`,
        message: `Upload image for slides: ${slide.title}`,
        fileTypes: ClassmojiService.contentDelivery.uploadFileTypes(slide.classroom),
      });

      // Record the row now rather than waiting for the push webhook: a deck
      // saved right after the upload stores this repo path, and a render that
      // misses the asset map signs a dangling URL. Never throws.
      if (slide.classroom_id) {
        await ClassmojiService.contentAssets.recordContentAsset(slide.classroom_id, {
          path: result.path,
          sha: result.sha,
          size: buffer.length,
        });
      }
      // As MCP `page_asset_upload` records a committed file.
      await audit('UPDATE', 'slides:deck.image_upload', {
        path: result.path,
        sha: result.sha,
        size: buffer.length,
      });

      // Return content proxy URL instead of raw.githubusercontent.com
      // Content proxy handles MIME types correctly and has CDN+API fallback
      return {
        intent: 'upload-image',
        success: true,
        url: contentProxyUrl(gitOrgLogin, repo, result.path),
        path: result.path,
      };
    } catch (error: unknown) {
      // 409 `USE_MEDIA`: the file belongs in media (the editor's capability was
      // stale). The editor sends it there once, to media's multipart upload,
      // and places it by reference. Tagged like every other answer from this
      // intent.
      if (ClassmojiService.media.isMediaRoutingError(error)) {
        return data(
          { intent: 'upload-image' as const, error: error.code, message: error.message },
          { status: 409 }
        );
      }
      // A refusal keeps the service's sentence and its own status: 413 for a
      // file over the repository's cap (ours, or GitHub's), 415 for a type or
      // extension this classroom does not take, 400 for a bad name. Only a
      // real failure is logged and answers 500.
      const refused = uploadRefusalStatus(error) ?? (isCommitTooLargeRefusal(error) ? 413 : null);
      if (!refused) {
        console.error('Failed to upload image:', error);
        reportActionFailure(error, 'upload-image');
      }
      return data(
        {
          intent: 'upload-image' as const,
          error: error instanceof Error ? error.message : String(error),
        },
        { status: refused ?? 500 }
      );
    }
  }

  // Save a snippet to .slidesthemes/snippets/
  if (intent === 'save-snippet') {
    try {
      const name = formData.get('name');
      const content = formData.get('content');

      if (!name || !content) {
        return { error: 'Name and content are required' };
      }

      // Sanitize filename: lowercase, replace spaces with hyphens, remove special chars
      const filename =
        String(name)
          .toLowerCase()
          .replace(/\s+/g, '-')
          .replace(/[^a-z0-9-]/g, '') + '.html';

      const written = await ContentService.put({
        orgLogin: gitOrgLogin,
        repo,
        path: `.slidesthemes/snippets/${filename}`,
        content: String(content),
        message: `Add snippet: ${name}`,
      });
      await recordThemeFile(slide, `.slidesthemes/snippets/${filename}`, written.sha, content);
      await audit('CREATE', 'slides:snippet.save', {
        file: themeFile(`.slidesthemes/snippets/${filename}`),
      });
      refreshClassroomCards(slide, filename);

      return {
        intent: 'save-snippet',
        success: true,
        snippet: {
          id: filename,
          name: String(name),
          content: String(content),
        },
      };
    } catch (error: unknown) {
      console.error('Failed to save snippet:', error);
      reportActionFailure(error, 'save-snippet');
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  // Update an existing snippet
  if (intent === 'update-snippet') {
    try {
      const id = formData.get('id'); // Original filename
      const name = formData.get('name');
      const content = formData.get('content');

      if (!id || !name || !content) {
        return { error: 'ID, name, and content are required' };
      }
      if (!isSnippetFileId(id)) return refuseThemeFile('update-snippet');

      // Generate new filename from name
      const newFilename =
        String(name)
          .toLowerCase()
          .replace(/\s+/g, '-')
          .replace(/[^a-z0-9-]/g, '') + '.html';

      const oldPath = `.slidesthemes/snippets/${id}`;
      const newPath = `.slidesthemes/snippets/${newFilename}`;

      // If filename changed, delete old file first
      if (id !== newFilename) {
        try {
          await ContentService.delete({
            orgLogin: gitOrgLogin,
            repo,
            path: oldPath,
            message: `Rename snippet: ${id} → ${newFilename}`,
          });
        } catch (err: unknown) {
          // Old file might not exist, continue anyway
          console.log(err);
        }
      }

      // Save the updated content
      const written = await ContentService.put({
        orgLogin: gitOrgLogin,
        repo,
        path: newPath,
        content: String(content),
        message: `Update snippet: ${name}`,
      });
      await recordThemeFile(slide, newPath, written.sha, content);
      if (id !== newFilename) await forgetThemeFiles(slide, [oldPath]);
      await audit('UPDATE', 'slides:snippet.update', {
        file: themeFile(newPath),
        ...(id !== newFilename ? { previous_file: themeFile(oldPath) } : {}),
      });
      refreshClassroomCards(slide, newFilename);

      return {
        intent: 'update-snippet',
        success: true,
        oldId: String(id),
        snippet: {
          id: newFilename,
          name: String(name),
          content: String(content),
        },
      };
    } catch (error: unknown) {
      console.error('Failed to update snippet:', error);
      reportActionFailure(error, 'update-snippet');
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  // Delete a snippet
  if (intent === 'delete-snippet') {
    try {
      const id = formData.get('id');

      if (!id) {
        return { error: 'Snippet ID is required' };
      }
      if (!isSnippetFileId(id)) return refuseThemeFile('delete-snippet');

      await ContentService.delete({
        orgLogin: gitOrgLogin,
        repo,
        path: `.slidesthemes/snippets/${id}`,
        message: `Delete snippet: ${id}`,
      });
      await forgetThemeFiles(slide, [`.slidesthemes/snippets/${id}`]);
      await audit('DELETE', 'slides:snippet.delete', {
        file: themeFile(`.slidesthemes/snippets/${id}`),
      });

      return {
        intent: 'delete-snippet',
        success: true,
        deletedId: String(id),
      };
    } catch (error: unknown) {
      console.error('Failed to delete snippet:', error);
      reportActionFailure(error, 'delete-snippet');
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  // Save a new CSS theme to .slidesthemes/
  if (intent === 'save-theme') {
    try {
      const name = formData.get('name');
      const type = formData.get('type'); // 'light' or 'dark'
      const content = formData.get('content');

      if (!name || !type || !content) {
        return { error: 'Name, type, and content are required' };
      }
      if (!isThemeType(type)) return refuseThemeFile('save-theme');

      // Sanitize filename: lowercase, replace spaces with hyphens, remove special chars
      const baseName = String(name)
        .toLowerCase()
        .replace(/\s+/g, '-')
        .replace(/[^a-z0-9-]/g, '');
      const filename = `${baseName}-${type}.css`;

      const written = await ContentService.put({
        orgLogin: gitOrgLogin,
        repo,
        path: `.slidesthemes/${filename}`,
        content: String(content),
        message: `Add custom CSS theme: ${name} (${type})`,
      });
      await recordThemeFile(slide, `.slidesthemes/${filename}`, written.sha, content);
      await audit('CREATE', 'slides:theme.save', { file: themeFile(`.slidesthemes/${filename}`) });
      refreshClassroomCards(slide, filename);

      return {
        intent: 'save-theme',
        success: true,
        theme: {
          id: filename,
          name: String(name),
          type: String(type),
          content: String(content),
        },
      };
    } catch (error: unknown) {
      console.error('Failed to save theme:', error);
      reportActionFailure(error, 'save-theme');
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  // Update an existing CSS theme
  if (intent === 'update-theme') {
    try {
      const id = formData.get('id'); // Original filename
      const name = formData.get('name');
      const type = formData.get('type');
      const content = formData.get('content');

      if (!id || !name || !type || !content) {
        return { error: 'ID, name, type, and content are required' };
      }
      if (!isThemeFileId(id) || !isThemeType(type)) return refuseThemeFile('update-theme');

      // Generate new filename from name
      const baseName = String(name)
        .toLowerCase()
        .replace(/\s+/g, '-')
        .replace(/[^a-z0-9-]/g, '');
      const newFilename = `${baseName}-${type}.css`;

      const oldPath = `.slidesthemes/${id}`;
      const newPath = `.slidesthemes/${newFilename}`;

      // If filename changed, delete old file first
      if (id !== newFilename) {
        try {
          await ContentService.delete({
            orgLogin: gitOrgLogin,
            repo,
            path: oldPath,
            message: `Rename CSS theme: ${id} → ${newFilename}`,
          });
        } catch (err: unknown) {
          // Old file might not exist, continue anyway
          console.log(err);
        }
      }

      // Save the updated content
      const written = await ContentService.put({
        orgLogin: gitOrgLogin,
        repo,
        path: newPath,
        content: String(content),
        message: `Update CSS theme: ${name} (${type})`,
      });
      await recordThemeFile(slide, newPath, written.sha, content);
      if (id !== newFilename) await forgetThemeFiles(slide, [oldPath]);
      await audit('UPDATE', 'slides:theme.update', {
        file: themeFile(newPath),
        ...(id !== newFilename ? { previous_file: themeFile(oldPath) } : {}),
      });
      refreshClassroomCards(slide, newFilename);

      return {
        intent: 'update-theme',
        success: true,
        oldId: String(id),
        theme: {
          id: newFilename,
          name: String(name),
          type: String(type),
          content: String(content),
        },
      };
    } catch (error: unknown) {
      console.error('Failed to update theme:', error);
      reportActionFailure(error, 'update-theme');
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  // Delete a CSS theme
  if (intent === 'delete-theme') {
    try {
      const id = formData.get('id');

      if (!id) {
        return { error: 'Theme ID is required' };
      }
      if (!isThemeFileId(id)) return refuseThemeFile('delete-theme');

      await ContentService.delete({
        orgLogin: gitOrgLogin,
        repo,
        path: `.slidesthemes/${id}`,
        message: `Delete CSS theme: ${id}`,
      });
      await forgetThemeFiles(slide, [`.slidesthemes/${id}`]);
      await audit('DELETE', 'slides:theme.delete', { file: themeFile(`.slidesthemes/${id}`) });

      return {
        intent: 'delete-theme',
        success: true,
        deletedId: String(id),
      };
    } catch (error: unknown) {
      console.error('Failed to delete theme:', error);
      reportActionFailure(error, 'delete-theme');
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  // Delete orphaned images
  if (intent === 'delete-images') {
    try {
      const pathsJson = formData.get('paths');
      const sent =
        typeof pathsJson === 'string' ? parseJsonWithin(pathsJson, ID_LIST_MAX_BYTES) : null;

      if (!Array.isArray(sent) || sent.length === 0) {
        return { error: 'No images to delete' };
      }

      // Only files directly in this deck's own image folder; one path that is
      // anything else refuses the whole request, and nothing is deleted.
      const paths = deckImagePathsOrNull(sent, slide.content_path);
      if (!paths) {
        return data(
          {
            intent: 'delete-images' as const,
            error: "Only images in this deck's image folder can be deleted here.",
          },
          { status: 400 }
        );
      }

      const result = await ContentService.deleteMultiple({
        orgLogin: gitOrgLogin,
        repo,
        paths,
        message: `Clean up unused images from slides: ${slide.title}`,
      });

      // Only the ones that actually went. `deleteMultiple` reports per-path
      // errors and keeps going, so forgetting the whole list would drop rows
      // for images still in the repo — which is a dangling URL, the failure
      // this map exists to prevent.
      const failed = new Set(result.errors.map(entry => entry.split(':')[0]));
      await forgetThemeFiles(
        slide,
        (paths as string[]).filter(path => !failed.has(path))
      );
      // Counts only, as the delete reports them; none when nothing was deleted.
      if (result.deleted > 0) {
        await audit('DELETE', 'slides:deck.images_delete', {
          deleted: result.deleted,
          ...(result.errors.length > 0 ? { failed: result.errors.length } : {}),
        });
      }

      return {
        intent: 'delete-images',
        success: true,
        deleted: result.deleted,
        errors: result.errors,
      };
    } catch (error: unknown) {
      console.error('Failed to delete images:', error);
      reportActionFailure(error, 'delete-images');
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  // Update slide visibility settings (is_draft, is_public, show_speaker_notes, allow_team_edit)
  if (intent === 'update-visibility') {
    try {
      const updateData: Record<string, boolean> = {};

      // Parse visibility setting
      const visibility = formData.get('visibility');
      if (visibility) {
        if (visibility === 'draft') {
          updateData.is_draft = true;
          updateData.is_public = false;
        } else if (visibility === 'private') {
          updateData.is_draft = false;
          updateData.is_public = false;
        } else if (visibility === 'public') {
          updateData.is_draft = false;
          updateData.is_public = true;
        }
      }

      // Parse boolean flags
      const showSpeakerNotes = formData.get('show_speaker_notes');
      if (showSpeakerNotes !== null) {
        updateData.show_speaker_notes = showSpeakerNotes === 'true';
      }

      const allowTeamEdit = formData.get('allow_team_edit');
      if (allowTeamEdit !== null) {
        updateData.allow_team_edit = allowTeamEdit === 'true';
      }

      if (Object.keys(updateData).length === 0) {
        return { error: 'No visibility settings to update' };
      }

      await getPrisma().slide.update({
        where: { id: slideId },
        data: updateData,
      });
      // The fields that changed, with their new values (as the webapp's
      // slides list records its toggles); none when nothing changed.
      const changed = Object.entries(updateData).filter(
        ([field, value]) => slide[field as keyof typeof slide] !== value
      );
      if (changed.length > 0) {
        await audit('UPDATE', 'slides:slide.visibility', {
          fields: changed.map(([field]) => field),
          ...Object.fromEntries(changed),
        });
      }

      return {
        intent: 'update-visibility',
        success: true,
        ...updateData,
      };
    } catch (error: unknown) {
      console.error('Failed to update visibility:', error);
      reportActionFailure(error, 'update-visibility');
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  // ── Preview lifecycle (plan §3b) ───────────────────────────────────────────
  // Staff-gated by the shared assertSlideAccess edit check above (same gate as
  // every edit intent). Accept merges the preview branch into main and
  // regenerates the index.html artifact from the merged deck.json; discard
  // deletes the branch without touching main.

  if (intent === 'preview-accept' && liveEnv) {
    // Live deck: the collab server merges the preview into the live document
    // (people editing other slides keep their work); the branch goes after.
    let liveResolutions: MergeResolution[] | null = null;
    const rawLiveResolutions = formData.get('resolutions');
    if (typeof rawLiveResolutions === 'string' && rawLiveResolutions) {
      try {
        const parsed = parseJsonWithin(rawLiveResolutions, ID_LIST_MAX_BYTES);
        if (!Array.isArray(parsed) || parsed.length === 0) throw new Error('empty');
        liveResolutions = parsed;
      } catch {
        return data(
          { error: 'Malformed resolutions payload — expected [{id, choose}]' },
          { status: 400 }
        );
      }
    }
    // As MCP `deck_preview_accept` records a live merge.
    const liveMergeRow = (merge: LiveDeckMerge, extra: Record<string, unknown> = {}) =>
      audit('UPDATE', 'slides:deck.preview_accept', {
        outcome: 'merged',
        committed_to: 'live',
        semantic: true,
        ...(merge.version !== undefined ? { new_version: merge.version } : {}),
        ...(merge.resolutions.length > 0 ? auditResolutions(merge.resolutions) : {}),
        ...extra,
      });
    // Set once the live deck has the merge: a failure after it (deleting the
    // branch) still owes the merge's row.
    let liveMerge: LiveDeckMerge | null = null;
    try {
      const status = await getDeckPreviewStatus(slide);
      if (!status.exists) return { error: 'No pending preview to accept' };
      const result = await acceptDeckPreviewLive({
        env: liveEnv,
        slide,
        actor: await liveActor(),
        resolutions: liveResolutions,
        onMerged: merge => {
          liveMerge = merge;
        },
      });
      if (!result.ok && 'conflicts' in result) {
        // The existing chooser renders these and re-submits with resolutions.
        const { units, orderConflict } = splitDeckConflicts(result.conflicts);
        return data(
          { conflict: true, units, orderConflict, unitPreviews: null, autoMerged: 0 },
          { status: 409 }
        );
      }
      if (!result.ok) return data({ error: result.error }, { status: result.status });
      liveMerge = null;
      await liveMergeRow(result);
      return redirect(`/${slideId}?notice=preview-accepted`);
    } catch (error: unknown) {
      // Merged into the live deck, then its branch could not be deleted.
      const merged = liveMerge as LiveDeckMerge | null;
      if (merged) await liveMergeRow(merged, { preview_kept: true });
      console.error('Failed to accept preview into the live deck:', error);
      reportActionFailure(error, 'preview-accept');
      return data({ error: "Couldn't merge the preview. Try again." }, { status: 502 });
    }
  }

  if (intent === 'preview-accept') {
    // Chooser resolutions (Phase 7): when present, this accept is a conflict
    // resolution pass — one {id, choose: 'ours'|'theirs'} per currently
    // conflicted unit; the resolved merge is committed to main. Element-shape
    // validation (non-empty string id, choose ∈ ours|theirs) lives in the
    // service's indexResolutions, so malformed choices throw
    // PreviewResolutionError (→ 400 below) instead of defaulting to a side.
    let resolutions: MergeResolution[] | null = null;
    const rawResolutions = formData.get('resolutions');
    if (typeof rawResolutions === 'string' && rawResolutions) {
      try {
        const parsed = parseJsonWithin(rawResolutions, ID_LIST_MAX_BYTES);
        if (!Array.isArray(parsed) || parsed.length === 0) {
          throw new Error('resolutions must be a non-empty array');
        }
        resolutions = parsed;
      } catch {
        return data(
          { error: 'Malformed resolutions payload — expected [{id, choose}]' },
          { status: 400 }
        );
      }
    }
    // Sha pins (F3): the chooser posts back the shas it rendered its conflict
    // report from, so the resolve fails cleanly (CONTENT_CONFLICT) if the
    // deck moved after the report was reviewed.
    const rawOursSha = formData.get('ours_sha');
    const expectedOursSha = typeof rawOursSha === 'string' && rawOursSha ? rawOursSha : undefined;
    const rawTheirsSha = formData.get('theirs_sha');
    const expectedTheirsSha =
      typeof rawTheirsSha === 'string' && rawTheirsSha ? rawTheirsSha : undefined;

    try {
      const status = await getDeckPreviewStatus(slide);
      if (!status.exists) {
        return { error: 'No pending preview to accept' };
      }
      const resolveThemeUrls = (deck: DeckJson) => resolveReadThemeUrls(deck, gitOrgLogin, repo);
      // The service records a merge for this editor; a conflict merged
      // nothing and writes no row.
      const actor = await auditActor(
        request,
        { userId: actorId as string, membership },
        'slides:deck.preview_accept'
      );
      const result = resolutions
        ? await resolveDeckPreviewConflicts(slide, {
            resolutions,
            resolveThemeUrls,
            ...(expectedOursSha ? { expectedOursSha } : {}),
            ...(expectedTheirsSha ? { expectedTheirsSha } : {}),
            actor,
          })
        : await acceptDeckPreview(slide, { resolveThemeUrls, actor });
      if (result.merged) {
        // Surface the semantic layer's auto-merged count in the success toast.
        const autoMerged = ('auto_merged' in result && result.auto_merged) || 0;
        const autoParam = autoMerged > 0 ? `&auto_merged=${autoMerged}` : '';
        return redirect(`/${slideId}?notice=preview-accepted${autoParam}`);
      }
      // Merge conflict — nothing merged, branch kept. Surface the per-unit
      // report (plus the auto-merged count and the shas the report was built
      // from — the chooser posts them back with its resolutions) so the
      // chooser can render it.
      return data(
        {
          conflict: true,
          units: result.units,
          orderConflict: result.order_conflict ?? null,
          unitPreviews: result.unit_previews ?? null,
          autoMerged: result.auto_merged,
          oursSha: result.ours_sha,
          theirsSha: result.theirs_sha,
        },
        { status: 409 }
      );
    } catch (error: unknown) {
      if (error instanceof PreviewResolutionError) {
        // Stale report pin: the content moved since the reviewed conflict
        // report — same 409 semantics as a mid-merge CAS loss (re-run accept).
        if (error.code === 'CONTENT_CONFLICT') {
          return data({ error: error.message, code: error.code }, { status: 409 });
        }
        // Bad/stale resolutions (missing ids, unknown ids, duplicates,
        // malformed elements, no preview, main deck deleted) — a clear 400
        // naming the offending ids; the client re-runs accept for a fresh
        // report.
        return data({ error: error.message, code: error.code, ids: error.ids }, { status: 400 });
      }
      // Mid-merge CAS loss: main moved while committing the resolved merge
      // (the service already retried once). Nothing was written.
      if (error instanceof DeckConflictError) {
        return data(
          { error: 'The live deck changed while merging — try accepting again.' },
          { status: 409 }
        );
      }
      console.error('Failed to accept preview:', error);
      reportActionFailure(error, 'preview-accept');
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  if (intent === 'preview-discard') {
    try {
      // The service records the deleted branch; one already gone writes none.
      await discardDeckPreview(slide, {
        actor: await auditActor(
          request,
          { userId: actorId as string, membership },
          'slides:deck.preview_discard'
        ),
      });
      if (liveEnv) await notifyPreviewChanged(liveEnv, slideId);
      return redirect(`/${slideId}?notice=preview-discarded`);
    } catch (error: unknown) {
      console.error('Failed to discard preview:', error);
      reportActionFailure(error, 'preview-discard');
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  // ── Save paths ─────────────────────────────────────────────────────────────
  // A live deck is never saved from here: only the git worker writes its
  // deck.json. Every intent a live deck uses has returned above, so anything
  // else (a stale editor tab's save, an unknown intent) stops here.
  if (liveEnv) {
    return data(
      { error: 'This deck is edited live now. Reload the page to keep editing.', live: true },
      { status: 400 }
    );
  }

  // Conflict token echoed back by the client (loader / fetch-latest / prior save).
  const expectedSha = (formData.get('content_sha') as string | null) || undefined;
  const shaSource: DeckShaSource = formData.get('sha_source') === 'deck' ? 'deck' : 'legacy_html';

  // Phase 7.5: a save-conflict chooser re-submit carries the SAME posted
  // payload (ops or content) plus one {id, choose} per conflict and the
  // report's ours_sha pin.
  let saveResolutions: MergeResolution[] | null = null;
  const rawSaveResolutions = formData.get('resolutions');
  if (typeof rawSaveResolutions === 'string' && rawSaveResolutions) {
    try {
      const parsed = parseJsonWithin(rawSaveResolutions, ID_LIST_MAX_BYTES);
      if (!Array.isArray(parsed) || parsed.length === 0) {
        throw new Error('resolutions must be a non-empty array');
      }
      saveResolutions = parsed;
    } catch {
      return data(
        { error: 'Malformed resolutions payload — expected [{id, choose}]' },
        { status: 400 }
      );
    }
  }
  const rawSaveOursSha = formData.get('ours_sha');
  const saveOursSha =
    typeof rawSaveOursSha === 'string' && rawSaveOursSha ? rawSaveOursSha : undefined;

  // The save response's document goes straight back into the editor (a merge
  // remounts it, view mode shows it until the loader catches up), so its
  // `media://` references are signed exactly as the editor's own read signs
  // them — they have no proxy to load through. The edit tier: only an editor
  // reaches this action. `html_sha` is always the raw document's identity.
  const saveDeliveryCtx = deckDeliveryContext(
    slide,
    gitOrgLogin,
    repo,
    deckAccessFor('viewer', { canEdit: true }, slide)
  );

  type SaveContext = {
    against: string | undefined;
    picks: MergeResolution[] | null;
    concurrent: number;
  };

  /**
   * The row of a save that made a commit (as MCP `deck_apply` records a git
   * apply; the deck by field name), written as soon as the commit is known:
   * the token it was made against when it is a git sha, the picks a merge
   * applied (well-formed ones, bounded), and the main-side changes it folded in.
   */
  const recordSave = (
    committed: { sha: string; commit: string },
    { against, picks, concurrent }: SaveContext,
    stepFailed?: 'record_commit'
  ) => {
    unrecordedSave = null;
    const applied = (picks ?? []).filter(
      (pick): pick is MergeResolution =>
        typeof pick?.id === 'string' && (pick.choose === 'ours' || pick.choose === 'theirs')
    );
    return audit('UPDATE', 'slides:deck.save', {
      fields: ['content'],
      ...(against && GIT_SHA.test(against) ? { expected_sha: against } : {}),
      new_sha: committed.sha,
      commit_sha: committed.commit,
      committed_to: 'main',
      ...(concurrent > 0 ? { concurrent } : {}),
      ...(applied.length > 0 ? auditResolutions(applied) : {}),
      ...(stepFailed ? { step_failed: stepFailed } : {}),
    });
  };

  /**
   * The commit a save made, as `saveDeck`'s `onCommitted` reports it, until
   * its row is written: a save whose tail throws after the commit (recording
   * it) still writes its one row, from the action's catch.
   */
  let unrecordedSave: ({ sha: string; commit: string } & SaveContext) | null = null;
  const noteCommit =
    (context: Omit<SaveContext, 'concurrent'> & { concurrent?: number }) =>
    (committed: { sha: string; commit: string; concurrent?: number }) => {
      unrecordedSave = {
        sha: committed.sha,
        commit: committed.commit,
        against: context.against,
        picks: context.picks,
        concurrent: committed.concurrent ?? context.concurrent ?? 0,
      };
    };
  /** The row of a commit whose save threw after it; never thrown. */
  const recordUnfinishedSave = async () => {
    const pending = unrecordedSave;
    if (!pending) return;
    try {
      await recordSave(pending, pending, 'record_commit');
    } catch {
      // Never in the way of the save's own answer.
    }
  };

  // Conflict report → 409 the chooser renders (the client re-submits the
  // same payload + resolutions + the report's ours_sha). Shared by both save
  // shapes.
  const mergeReport = (report: {
    units: unknown;
    order_conflict?: unknown;
    auto_merged: number;
    ours_sha: string;
  }) =>
    data(
      {
        conflict: true,
        units: report.units,
        orderConflict: report.order_conflict ?? null,
        autoMerged: report.auto_merged,
        oursSha: report.ours_sha,
      },
      { status: 409 }
    );

  // ── Ops-shaped save (diff-at-save editor) ──────────────────────────────────
  // The client diffed its DOM against its base snapshot and posted granular
  // ops + the base token instead of the whole document. The server replays
  // them onto the base (theirs = applyDeckOps(base, ops)) and runs the SAME
  // 3-way merge → commit / chooser / resolutions flow as the whole-doc path.
  // Any OPS_BASE_MISMATCH answer makes the client fall back to a whole-doc
  // save ONCE — that path is always available and always correct.
  const rawOps = formData.get('ops');
  if (typeof rawOps === 'string' && rawOps) {
    const opsFallback = (message: string) =>
      data({ error: message, code: 'OPS_BASE_MISMATCH' }, { status: 409 });

    const rawBaseSha = formData.get('base_sha');
    const baseSha = typeof rawBaseSha === 'string' && rawBaseSha ? rawBaseSha : undefined;
    if (!baseSha || shaSource !== 'deck') {
      return opsFallback('Ops saves need a deck-sourced base token — use a full-document save.');
    }

    // Counted before they are parsed: ops over the save cap, malformed ops and
    // a check that throws all take the whole-doc fallback.
    let ops;
    try {
      ops = deckOpsPayloadSchema.parse(parseJsonWithin(rawOps, DOCUMENT_SAVE_MAX_BYTES));
    } catch (error: unknown) {
      // One line per refusal: where, and the error's class.
      console.warn(
        '[slides] deck save: ops refused:',
        error instanceof Error ? error.name : typeof error
      );
      return opsFallback('Malformed ops payload — use a full-document save.');
    }

    try {
      const fault = await deckSaveExerciseFault(
        exercisesOfOps(ops),
        async () => (await loadDeck(slide, { skipCache: true })).deck.slides
      );
      if (fault) return data({ error: fault }, { status: 422 });
      const result = await saveDeckFromOps({
        slide,
        ops,
        baseSha,
        ...(saveResolutions ? { resolutions: saveResolutions } : {}),
        ...(saveOursSha ? { expectedOursSha: saveOursSha } : {}),
        // No message override: the service marks the commit '(merged)' only
        // when this save actually folds a concurrent change or applies a
        // chooser resolution — a plain ops save stays 'Update slides: <title>'.
        // Theme URLs must be resolved from the MERGED deck (a concurrent
        // theme change on main may win the per-field meta merge).
        resolveThemeUrls: mergedDeck => resolveReadThemeUrls(mergedDeck, gitOrgLogin, repo),
        onCommitted: noteCommit({ against: baseSha, picks: saveResolutions }),
      });
      if (!result.merged) return mergeReport(result);
      await recordSave(result, {
        against: baseSha,
        picks: saveResolutions,
        concurrent: result.concurrent,
      });

      let orphanedImages: Array<{ path: string; name: string; url: string }> = [];
      try {
        orphanedImages = (
          await ContentService.findOrphanedImages({
            orgLogin: gitOrgLogin,
            repo,
            imagesFolder: `${slide.content_path}/images`,
            htmlContent: result.html,
          })
        ).map(image => ({ ...image, url: contentProxyUrl(gitOrgLogin, repo, image.path) }));
      } catch (err: unknown) {
        console.error('Failed to detect orphaned images:', err);
        reportActionFailure(err, 'save', 'warning');
      }

      // adoption_required gates the live-editor remount on a FULL comparison
      // (committed deck vs base+ops — main-side reorders / cross-stack moves /
      // deck-meta changes fold in with concurrent 0, AND server-minted insert
      // ids the id-less DOM never carried), NOT the unit-content counter.
      // merged_with_concurrent stays purely the toast count.
      return {
        success: true,
        sha: result.sha,
        sha_source: 'deck' as const,
        savedContent: await resolveDeckMedia(result.html, saveDeliveryCtx),
        // The committed index.html's IDENTITY. `sha` above is deck.json's, and
        // the viewer's read is of index.html — comparing those two would never
        // match. Hashed from the bytes just committed, which is the same object
        // git stored, so no extra API call buys it.
        html_sha: gitBlobSha(result.html),
        orphanedImages,
        adoption_required: result.adoption_required,
        ...(result.concurrent > 0 ? { merged_with_concurrent: result.concurrent } : {}),
      };
    } catch (error: unknown) {
      await recordUnfinishedSave();
      if (error instanceof DeckOpsBaseMismatchError) {
        return opsFallback(error.message);
      }
      if (error instanceof PreviewResolutionError) {
        if (error.code === 'CONTENT_CONFLICT') {
          return data({ error: error.message, code: error.code }, { status: 409 });
        }
        return data({ error: error.message, code: error.code, ids: error.ids }, { status: 400 });
      }
      if (
        error instanceof DeckConflictError ||
        (error instanceof Error && error.name === 'DeckConflictError')
      ) {
        return data(
          {
            conflict: true,
            message:
              'This deck changed since you opened it — reload to get the latest version before saving.',
          },
          { status: 409 }
        );
      }
      // GitHub refused the commit as too large. No `tooLarge` flag: a
      // whole-deck retry would carry the same deck and be refused again.
      if (isCommitTooLargeRefusal(error)) {
        return data({ error: DECK_TOO_LARGE_MESSAGE }, { status: 413 });
      }
      console.error('Failed to save slide (ops):', error);
      reportActionFailure(error, 'save');
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  // ── Whole-document save (Phase 4b dual-write; also the ops fallback) ──────
  const htmlContent = formData.get('content') as string;
  // The deck is counted before it is parsed. No `tooLarge`: a whole-deck save
  // is the fallback, and a retry would carry the same deck.
  if (typeof htmlContent === 'string' && textOverBytes(htmlContent, DOCUMENT_SAVE_MAX_BYTES)) {
    return data({ error: DECK_SAVE_TOO_LARGE_MESSAGE }, { status: 413 });
  }

  try {
    // Parse the editor's posted `<div class="slides">` wrapper into
    // theme/codeTheme + structured slides (mints/keeps data-cm-ids).
    const { theme: postedTheme, codeTheme, slides, warnings } = parseSlidesFragment(htmlContent);
    for (const warning of warnings) {
      console.warn(`[save] ${warning}`);
    }

    // Load the current deck server-side to carry the fields the thin editor
    // wrapper doesn't round-trip: config, customCss, extraCss, dark themes.
    // (deck.json when present, else a one-time parse of legacy index.html.)
    let currentDeck: DeckJson | null = null;
    // Whether ANY committed content exists (deck.json or index.html) — a
    // DeckParseError still means a file is there, only 'not found' means none.
    let contentExists = true;
    try {
      const loaded = await loadDeck(slide, { skipCache: true });
      currentDeck = loaded.deck;
    } catch (loadError: unknown) {
      const loadMessage = loadError instanceof Error ? loadError.message : String(loadError);
      if (
        loadError instanceof DeckParseError ||
        loadMessage.startsWith('Slide content not found')
      ) {
        // Unparseable legacy deck (or nothing committed yet): proceed with no
        // carried fields — exactly what the legacy template-regenerating save
        // did on every write.
        contentExists = !loadMessage.startsWith('Slide content not found');
        console.warn('[save] No current deck to merge from:', loadMessage);
      } else {
        // Transient API failure: fail the save rather than silently dropping
        // the deck's customCss/config on a lossy merge.
        throw loadError;
      }
    }

    // Token-less saves against an existing deck are refused: the editor
    // always round-trips content_sha, so its absence means this client lost
    // its conflict token — writing anyway would clobber the committed deck
    // without any concurrency protection. First writes (nothing committed
    // yet — create/import flows) legitimately carry no token.
    if (!expectedSha && contentExists) {
      return data(
        {
          error:
            'This save is missing its conflict token (content_sha) but the deck already has ' +
            'committed content — reload the editor and try again.',
        },
        { status: 400 }
      );
    }
    const fault = await deckSaveExerciseFault(
      exercisesOfSlides(slides),
      async () => currentDeck?.slides ?? []
    );
    if (fault) return data({ error: fault }, { status: 422 });

    // Resolve shared-theme URLs (stays in the action — the engine never calls
    // services; URLs are caller-resolved, plan §2).
    let theme = postedTheme;
    let themeUrls: DeckThemeUrls | undefined;
    if (theme.startsWith('shared:')) {
      const sharedThemeName = theme.replace('shared:', '');
      try {
        const urls = await getThemeUrls(gitOrgLogin, repo, sharedThemeName);
        themeUrls = {
          libCssUrl: urls.libCssUrl,
          customThemeUrl: urls.customThemeUrl,
          bodyClasses: urls.bodyClasses,
        };
      } catch (err: unknown) {
        console.error(`Failed to get shared theme URLs for ${sharedThemeName}:`, err);
        // The deck is then saved with the default theme in place of the one
        // the author chose: reported (never with the theme's name).
        reportActionFailure(err, 'save.shared_theme');
        // Fall back to default theme if shared theme lookup fails
        theme = 'white';
      }
    }

    // Merge rules (plan §5.1, review-hardened) live in buildEditorDeck: an
    // explicit theme change clears the paired dark theme (same for codeTheme)
    // and drops starter-recognized customCss; everything else carries over.
    const deck: DeckJson = slideService.buildEditorDeck({ theme, codeTheme, slides, currentDeck });

    // Semantic save-merge eligibility (Phase 7.5): a stale token whose sha
    // came from deck.json is a trustworthy 3-way base. Legacy-html tokens are
    // NOT (deterministic legacy ids can't be trusted across states) — those
    // fall back to the plain 409 reload flow, as do base-fetch failures.
    const canMergeSave = Boolean(expectedSha) && shaSource === 'deck';
    const runMergeSave = () =>
      saveDeckWithMerge({
        slide,
        theirs: deck,
        baseSha: expectedSha as string,
        ...(saveResolutions ? { resolutions: saveResolutions } : {}),
        ...(saveOursSha ? { expectedOursSha: saveOursSha } : {}),
        // No message override on the merge path: the service marks the commit
        // '(merged)' (with a resolution summary) so a semantic-merge / chooser
        // commit is distinguishable from a plain save in the git record.
        // Theme URLs must be resolved from the MERGED deck (a concurrent
        // theme change on main may win the per-field meta merge).
        resolveThemeUrls: mergedDeck => resolveReadThemeUrls(mergedDeck, gitOrgLogin, repo),
        onCommitted: noteCommit({ against: expectedSha, picks: saveResolutions }),
      });
    let saved: { sha: string; commit: string; html: string };
    let mergedWithConcurrent = 0;
    // The chooser's picks, when a merge applied them.
    let appliedPicks: MergeResolution[] | null = null;
    // true when the merge path committed: savedContent is then the MERGED
    // document (not the posted one) and the client must adopt it.
    let mergedSave = false;

    if (saveResolutions && canMergeSave) {
      // Resolution pass: the token is known-stale — go straight to the 3-way.
      const mergeResult = await runMergeSave();
      if (!mergeResult.merged) return mergeReport(mergeResult);
      saved = mergeResult;
      mergedWithConcurrent = mergeResult.concurrent;
      mergedSave = true;
      appliedPicks = saveResolutions;
    } else {
      try {
        // Single choke point: conflict check (§3 2×2 table) → generateDeckHtml
        // → one atomic commit (deck.json + index.html) → updated_at bump.
        saved = await saveDeck({
          slide,
          deck,
          expectedSha,
          shaSource,
          message: `Update slides: ${slide.title}`,
          themeUrls,
          onCommitted: noteCommit({ against: expectedSha, picks: null, concurrent: 0 }),
        });
      } catch (error: unknown) {
        if (!(error instanceof DeckConflictError) || !canMergeSave) throw error;
        // Stale token → the semantic 3-way merge instead of a blank refusal.
        const mergeResult = await runMergeSave();
        if (!mergeResult.merged) return mergeReport(mergeResult);
        saved = mergeResult;
        mergedWithConcurrent = mergeResult.concurrent;
        mergedSave = true;
        appliedPicks = saveResolutions;
      }
    }
    await recordSave(saved, {
      against: expectedSha,
      picks: appliedPicks,
      concurrent: mergedWithConcurrent,
    });

    // Check for orphaned images after save
    let orphanedImages: Array<{ path: string; name: string; url: string }> = [];
    try {
      orphanedImages = (
        await ContentService.findOrphanedImages({
          orgLogin: gitOrgLogin,
          repo,
          imagesFolder: `${slide.content_path}/images`,
          htmlContent: saved.html,
        })
      ).map(image => ({ ...image, url: contentProxyUrl(gitOrgLogin, repo, image.path) }));
    } catch (err: unknown) {
      // Don't fail the save if orphan detection fails
      console.error('Failed to detect orphaned images:', err);
      reportActionFailure(err, 'save', 'warning');
    }

    // Return the full HTML: it is the editor's next-session document and the
    // baseline the next save diffs against. Its repo references stay unsigned
    // (the editor loads them through the proxy); its `media://` references are
    // signed, as the editor's own read signs them, and the client compares
    // media by reference (`canonicalMediaUrls`), so a fresh signature is not an
    // edit. View mode no longer renders it once the loader's revalidation lands
    // — that read is by sha through the Worker, so it is not behind this one.
    // sha is the DECK sha (+ sha_source 'deck') — deck.json now exists, so the
    // client's conflict token must point at it for the next save.
    // merged_with_concurrent (present iff the merge path committed) → the
    // savedContent is the MERGED document: the client adopts it and toasts
    // the concurrent count.
    return {
      success: true,
      sha: saved.sha,
      sha_source: 'deck' as const,
      savedContent: await resolveDeckMedia(saved.html, saveDeliveryCtx),
      // index.html's identity — see the ops path above for why it is not `sha`.
      html_sha: gitBlobSha(saved.html),
      orphanedImages,
      ...(mergedSave ? { merged_with_concurrent: mergedWithConcurrent } : {}),
    };
  } catch (error: unknown) {
    await recordUnfinishedSave();
    if (error instanceof PreviewResolutionError) {
      // Stale resolution pin (main moved after the reviewed report) → 409;
      // bad/stale resolutions → 400 naming the ids. Either way the client
      // re-runs the plain save for a fresh report.
      if (error.code === 'CONTENT_CONFLICT') {
        return data({ error: error.message, code: error.code }, { status: 409 });
      }
      return data({ error: error.message, code: error.code, ids: error.ids }, { status: 400 });
    }
    if (
      error instanceof DeckConflictError ||
      (error instanceof Error && error.name === 'DeckConflictError')
    ) {
      // Surfaced by the fetcher as data with a 409 status — the client shows
      // the "deck changed, reload" prompt instead of a generic save error.
      // Reached only when the semantic merge is unavailable (legacy token,
      // unreadable base, main deck gone) or lost its CAS retry.
      return data(
        {
          conflict: true,
          message:
            'This deck changed since you opened it — reload to get the latest version before saving.',
        },
        { status: 409 }
      );
    }
    if (isCommitTooLargeRefusal(error)) {
      return data({ error: DECK_TOO_LARGE_MESSAGE }, { status: 413 });
    }
    console.error('Failed to save slide:', error);
    reportActionFailure(error, 'save');
    return { error: error instanceof Error ? error.message : String(error) };
  }
};

/** A git object id (sha-1 or sha-256): what a row records of a client-sent token. */
const GIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** How long Edit waits for the live deck before offering to try again. */
const LIVE_CONNECT_TIMEOUT_MS = 10_000;
/** How long Done waits for unwritten live edits before asking. */
const DONE_WAIT_MS = 5_000;
/** View mode after Done re-renders remote edits at most this often. */
const VIEW_REFRESH_MS = 2_000;
/** Edit is refused while the deck is framed by a page of another site. */
const FRAMED_EDIT_MESSAGE = 'Open this deck in its own tab to edit it';
/** How long Present and Save version wait for local live edits to reach the server. */
const PRESENT_LOCAL_WAIT_MS = 3_000;
/**
 * Present goes ahead after this with no answer from the save at all: past the
 * local wait (3 s) plus the present action's own budget
 * (PRESENT_SAVE_TIMEOUT_MS, 20 s) plus a margin for the request itself.
 */
const PRESENT_GIVE_UP_MS = 30_000;

export default function SlideViewer() {
  const toast = useToast();
  const {
    slide,
    uploadCapability,
    mediaDeliveryHost,
    editorFrames,
    contentOrigin,
    deckFolder,
    slideContent,
    deckSha,
    contentError,
    snippets: initialSnippets,
    cssThemes: initialCssThemes,
    customThemes: initialCustomThemes,
    sharedThemes: initialSharedThemes,
    webappUrl,
    launchAccount,
    autoEdit,
    returnUrl,
    launchItem,
    inReader,
    frameResize,
    canEdit,
    canPresent,
    canViewSpeakerNotes,
    userRole: _userRole,
    content_sha: loaderContentSha,
    sha_source: loaderShaSource,
    preview,
    notice,
    noticeAutoMerged,
    collab,
    liveCheckpoint,
    previewChangedIds,
    askMojiEnabled,
    askMojiOrigin,
    classroomSlug,
    codeExercises,
  } = useLoaderData<typeof loader>();
  // Live editing: the deck is edited on the collab server, slide by slide.
  // The git save machinery below stays exactly as it was for every other
  // classroom; in live mode it is never reached.
  const collabMode = isCollabMode(collab);
  // Preview mode is strictly read-only — editing chrome is suppressed while
  // rendering the pending preview branch (plan §3b).
  const previewActive = Boolean(preview?.active);
  const effectiveCanEdit = canEdit && !previewActive;
  const [snippets, setSnippets] = useState<Array<{ id: string; name: string; content: string }>>(
    initialSnippets || []
  );
  const [cssThemes, setCssThemes] = useState<
    Array<{ id: string; name: string; type: string; content: string }>
  >(initialCssThemes || []);
  // Themes are now lazy-loaded when entering edit mode
  const [customThemes, setCustomThemes] = useState(initialCustomThemes || []);
  const [sharedThemes, setSharedThemes] = useState(initialSharedThemes || []);
  const [themesLoaded, setThemesLoaded] = useState(false);
  const { user: _user } = useUser();

  const [isEditing, setIsEditing] = useState(false);
  const [hasChanges, setHasChanges] = useState(false);
  const [isLoadingLatest, setIsLoadingLatest] = useState(false);
  // Save-in-flight hold (fixes the stale-view flash): a Save / auto-save keeps
  // edit mode locked behind a read-only scrim + a 'Saving…' strip until the
  // response confirms, instead of exiting to view optimistically — which
  // flashed the PRE-save content for the 1-3s round-trip, then swapped in the
  // committed content. `savingInFlight` drives that UI; `saveInFlightRef` gates
  // the fetcher effect (a ref, so it stays out of the effect's dep array);
  // `exitAfterSaveRef` records whether success drops to view mode (handleSave →
  // true) or stays in edit (handleSaveContent → false). The exit intent
  // persists through a conflict chooser so resolving a Save-initiated conflict
  // still ends in view, an auto-save-initiated one still ends in edit.
  const [savingInFlight, setSavingInFlight] = useState(false);
  const saveInFlightRef = useRef(false);
  const exitAfterSaveRef = useRef(false);
  // Conflict token (Phase 4b): sha of the deck's source of truth + which file
  // it came from. Seeded by the loader, refreshed by fetch-latest and every
  // successful save; echoed back with each save submit.
  const [contentToken, setContentToken] = useState<{
    content_sha: string | null;
    sha_source: 'deck' | 'legacy_html';
  }>({ content_sha: loaderContentSha, sha_source: loaderShaSource });
  // Non-null when the last save 409'd (deck changed under this session).
  const [saveConflict, setSaveConflict] = useState<string | null>(null);
  // Html block files the author chose to delete: deleted once the save that
  // drops their blocks lands; dropped with the edit (discard, reload,
  // conflict). Live editing deletes at once and never queues.
  const pendingFileDeletesRef = useRef<PendingFileDeletes | null>(null);
  pendingFileDeletesRef.current ??= createPendingFileDeletes();
  const pendingFileDeletes = pendingFileDeletesRef.current;
  // Phase 7.5: non-null when a stale save's 3-way merge hit true collisions —
  // the per-unit report the save-variant conflict chooser renders.
  const [saveMergeReport, setSaveMergeReport] = useState<{
    units: ConflictUnit[];
    orderConflict: OrderConflict | null;
    autoMerged: number;
    oursSha: string | null;
  } | null>(null);
  // The exact content string the last save posted — preserved so a chooser
  // re-submit (or auto re-run) can carry the SAME document even though the
  // editor DOM was torn down when edit mode exited.
  const lastPostedContentRef = useRef<string | null>(null);
  // Diff-at-save baseline: the canonical section snapshot of the document the
  // editor is editing, paired with the deck sha it was read at. Captured at
  // edit entry (fetch-latest) and refreshed after every successful save
  // (merged-save adoption included — the adopted merged doc becomes the new
  // baseline). null → no ops path; saves post the whole document.
  const baselineRef = useRef<{ snapshot: DeckSnapshot; baseSha: string } | null>(null);
  // The ops JSON the last save posted (when it was an ops save) — a chooser
  // re-submit must carry the SAME ops so the server re-derives the SAME
  // conflict report the choices answer.
  const lastPostedOpsRef = useRef<{ ops: string; baseSha: string } | null>(null);
  /**
   * The document as the diff compares it: media by REFERENCE. Both sides of
   * every diff pass through this — the baseline (a server read, signed at read
   * time) and the DOM (signed whenever it was loaded) — so a media URL minted
   * at a different moment is not an edit, and an edited slide's ops carry the
   * `media://` reference rather than an expiring signature.
   */
  const mediaScope = useMemo(
    () => ({ host: mediaDeliveryHost, classroomId: slide.classroom_id }),
    [mediaDeliveryHost, slide.classroom_id]
  );
  /**
   * Parse a document for the diff with its frames in their stored spelling: a
   * frame of ours read back from the editor is written relative to the deck
   * folder, so the stored document (baseline) is compared in that spelling too.
   */
  const parseDoc = useCallback(
    (html: string) => {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      canonicalFrames(doc.body, editorFrames);
      return doc;
    },
    [editorFrames]
  );
  /** Capture/refresh the diff baseline from a server-rendered document. */
  const captureBaseline = useCallback(
    (content: unknown, sha: unknown, source: unknown): void => {
      if (
        typeof content === 'string' &&
        content &&
        typeof sha === 'string' &&
        sha &&
        source === 'deck' &&
        typeof DOMParser !== 'undefined'
      ) {
        const snapshot = extractDeckSnapshot(canonicalMediaUrls(content, mediaScope), parseDoc);
        baselineRef.current = snapshot ? { snapshot, baseSha: sha } : null;
      } else {
        baselineRef.current = null;
      }
    },
    [mediaScope, parseDoc]
  );
  // Bumped when a merged save lands while editing: the committed document is
  // the MERGE (not what the DOM holds), so a live editor must remount from
  // the merged savedContent — otherwise the next save, carrying the fresh
  // token over the stale DOM, would clobber the folded-in concurrent changes.
  const [editorEpoch, setEditorEpoch] = useState(0);
  const [autoEditTriggered, setAutoEditTriggered] = useState(false);
  // Track editable content separately from the loader's content
  const [editableContent, setEditableContent] = useState<string | null>(null);
  // VIEW mode renders the LOADER's copy of the deck, not the editor's.
  //
  // They are the same document with one difference that matters: the loader's
  // has been through `resolveDeckAssets`, so its images are signed
  // `content-*.classmoji.io` URLs, while the editor's is the stored document
  // with raw `/content/...` refs — which is exactly what must NOT be signed
  // (a signed URL that round-tripped through the editor would be committed
  // into deck.json, freezing one viewer's expiring signature into the deck).
  //
  // So view mode preferred `editableContent` only because the loader used to
  // be BEHIND after a save: it read the Pages CDN, which lags a push by
  // minutes. Usually it no longer is — but only when the classroom's delivery
  // flag is on, the signing env is set and the asset map has a row for the
  // path does the loader read by sha through the Worker; otherwise it still
  // falls back to the contents API and then that same lagging CDN. React
  // Router revalidates this route's loader automatically when the save
  // fetcher's action returns, and this flag says that refresh landed AND
  // named the object we committed. Until then view mode keeps showing the copy
  // we just saved rather than flashing the pre-save deck.
  const [viewFromLoader, setViewFromLoader] = useState(false);
  // Armed on a save's success, disarmed when its loader refresh settles.
  const awaitingSaveRefreshRef = useRef(false);
  // The blob sha of the index.html that save committed. The loader naming the
  // SAME object is the only proof its read caught up — see `settleSaveRefresh`
  // for why comparing the rendered documents cannot work.
  const savedShaRef = useRef<string | null>(null);
  // Orphaned images cleanup
  const [orphanedImages, setOrphanedImages] = useState<
    Array<{ path: string; name: string; url: string }>
  >([]);
  const [showOrphanedModal, setShowOrphanedModal] = useState(false);
  const [isDeletingImages, setIsDeletingImages] = useState(false);
  const [showOverview, setShowOverview] = useState(false);
  const [notesCollapsed, setNotesCollapsed] = useState(true);
  const [backUrl, setBackUrl] = useState(webappUrl);
  const fetcher = useFetcher();
  const themeFetcher = useFetcher(); // For lazy-loading themes
  const snippetFetcher = useFetcher(); // For lazy-loading snippets
  const revealRef = useRef<RevealSlidesHandle>(null);
  const [revealInstance, setRevealInstance] = useState<RevealApi | null>(null);
  // Ask Moji: the slide on screen, as one number (see askMojiProtocol.ts).
  const askMojiSlide = useRevealFlatIndex(revealInstance, askMojiEnabled);
  const [currentSlideTheme, setCurrentSlideTheme] = useState('white'); // For Sandpack auto-theme

  // ── Live editing state ──────────────────────────────────────────────────
  // The room opens the first time the person starts editing and stays open
  // (presence, and view mode then shows the live deck — kept current with
  // everyone's edits, see `collabViewContent`).
  const [collabActive, setCollabActive] = useState(false);
  const [wantsLiveEdit, setWantsLiveEdit] = useState(false);
  const [collabInitialContent, setCollabInitialContent] = useState<string | null>(null);
  const [collabViewContent, setCollabViewContent] = useState<string | null>(null);
  const [staleReloadAttempted, setStaleReloadAttempted] = useState(false);
  // The room never synced in time: offer to try again (never read-only for good).
  const [liveTimedOut, setLiveTimedOut] = useState(false);
  const versionFetcher = useFetcher<{
    intent?: string;
    success?: boolean;
    error?: string;
    alreadySaved?: boolean;
  }>();
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const collabNotify = useCallback((message: string) => toastRef.current.info(message), []);
  const {
    session: collabSession,
    bridge,
    state: collabState,
    bridgeState,
  } = useDeckCollab({
    collab: collabMode ? collab : null,
    active: collabActive,
    slideId: slide.id,
    mediaScope: { host: mediaDeliveryHost, classroomId: slide.classroom_id },
    frames: editorFrames,
    contentOrigin,
    notify: collabNotify,
  });
  const bridgeRef = useRef(bridge);
  bridgeRef.current = bridge;
  const sessionRef = useRef(collabSession);
  sessionRef.current = collabSession;
  const isEditingRef = useRef(false);
  // The bridge whose initialDocument() the live editor was rendered from: a
  // new room (a new bridge) while editing re-renders the editor from it.
  const editorBridgeRef = useRef<DeckBridge | null>(null);
  const [collabEditorGen, setCollabEditorGen] = useState(0);
  // Done while edits still wait to be written (a claim not yet confirmed,
  // offline): 'finishing' waits for them, 'ask' offers to leave anyway.
  const [doneState, setDoneState] = useState<'idle' | 'finishing' | 'ask'>('idle');
  // Something was edited this session (Done then looks for unused images).
  const liveEditedRef = useRef(false);
  const [orphanCheckDue, setOrphanCheckDue] = useState(false);
  const orphanFetcher = useFetcher<{
    intent?: string;
    orphanedImages?: Array<{ path: string; name: string; url: string }>;
  }>();
  const presentFetcher = useFetcher<{ outcome?: string }>();
  const [presentPending, setPresentPending] = useState(false);

  // Lazy-load themes when entering edit mode
  useEffect(() => {
    if (isEditing && !themesLoaded && themeFetcher.state === 'idle') {
      // Load themes and snippets when entering edit mode
      themeFetcher.submit({ intent: 'list-themes' }, { method: 'POST' });
      snippetFetcher.submit({ intent: 'list-snippets' }, { method: 'POST' });
    }
  }, [isEditing, themesLoaded]);

  // Update state when themes are loaded
  useEffect(() => {
    if (themeFetcher.data?.intent === 'list-themes') {
      setCustomThemes(themeFetcher.data.customThemes || []);
      setSharedThemes(themeFetcher.data.sharedThemes || []);
      setThemesLoaded(true);
    }
  }, [themeFetcher.data]);

  // Update state when snippets are loaded
  useEffect(() => {
    if (snippetFetcher.data?.intent === 'list-snippets') {
      setSnippets(snippetFetcher.data.snippets || []);
    }
  }, [snippetFetcher.data]);

  // Store returnUrl in sessionStorage and clean the URL on mount
  useEffect(() => {
    const url = new URL(window.location.href);
    let cleaned = false;
    // Check if we have a returnUrl from query params (the loader passes on
    // only a same-origin path; anything else arrives as null)
    if (isSafeReturnPath(returnUrl)) {
      sessionStorage.setItem('slidesReturnUrl', returnUrl);
    }
    // Clean the URL by removing the returnUrl param, kept or not
    if (url.searchParams.has('returnUrl')) {
      url.searchParams.delete('returnUrl');
      cleaned = true;
    }
    // `?mode=edit` is a ONE-SHOT instruction: it exists so the new-slide path
    // can land in the editor, and `autoEditTriggered` already makes sure it
    // fires once. Leaving it in the URL makes every later revalidation take
    // the loader's EDIT branch, whose document is deliberately unsigned — so
    // a post-save refresh would hand view mode raw `/content/...` refs and
    // call it fresh. The editor gets its own document from `fetch-latest`, so
    // dropping the param costs it nothing.
    if (url.searchParams.has('mode')) {
      url.searchParams.delete('mode');
      cleaned = true;
    }
    if (cleaned) {
      window.history.replaceState({}, '', url.toString());
    }
    // Set backUrl from sessionStorage (or fall back to webappUrl). Checked
    // again on the way out: the stored value may predate this rule.
    const storedUrl = sessionStorage.getItem('slidesReturnUrl');
    if (isSafeReturnPath(storedUrl)) {
      setBackUrl(storedUrl);
    }
  }, [returnUrl]);

  // A deck the reader's frame loaded, held while this deck shows (its slide
  // hash rewrites the address the loader read the mark from).
  const inReaderDeck = useDeckMark(slide.id, inReader);
  // Inside the webapp's page reader, the reader names this deck in place of
  // the page it opened from, by its live title as the header shows it.
  useDeckNav(slide.id, { title: slide.title, liveTitle: collabState.liveTitle }, webappUrl, {
    inReader: inReaderDeck,
  });
  // An LMS launch's own deck has nothing to go back to: decided by the loader
  // from the launch's address and held while this deck shows.
  const launchItemDeck = useDeckMark(slide.id, launchItem);
  // A Canvas launch's own deck fills Canvas's frame down to its window's foot.
  useDeckFrameFit(slide.id, frameResize);

  // RevealSlides reports its Reveal.js instance once initialize() resolves (and
  // null when it is torn down). The notes panel, toolbar and overview all
  // subscribe to this instance, in both edit and view mode.
  //
  // This used to read the instance off the ref 100ms after each render. On a
  // large deck in view mode Reveal is not ready by then, the read came back
  // null, and nothing ever read again — so the notes panel never saw a slide
  // and showed "No speaker notes" on every one.
  const handleRevealReady = useCallback((deck: RevealApi | null) => {
    setRevealInstance(deck);
    // Live editing: bind the bridge to the editor Reveal just built.
    const liveBridge = bridgeRef.current;
    if (!liveBridge) return;
    if (deck && isEditingRef.current) {
      // Only the bridge this editor's document came from (its baselines are
      // that document); a newer one re-renders the editor first.
      if (editorBridgeRef.current !== liveBridge) return;
      liveBridge.attach(deck, {
        setThemes: themes => revealRef.current?.setThemes(themes),
      });
    } else {
      liveBridge.detach();
    }
  }, []);
  // Sandpack auto-theme follows the theme RevealSlides extracts on each content
  // parse — including a theme-only change that does not rebuild Reveal.
  const handleThemeChange = useCallback(({ theme }: { theme: string; codeTheme: string }) => {
    setCurrentSlideTheme(theme);
  }, []);

  // While editing, the whole page is the editor (the deck, the toolbar and
  // navbar, the sidebar, the handles, and the popovers, modals and menus
  // portalled to <body>): no click burst anywhere until editing ends.
  useEffect(() => {
    if (!isEditing) return;
    document.body.setAttribute('data-no-burst', '');
    return () => document.body.removeAttribute('data-no-burst');
  }, [isEditing]);

  // Trigger Reveal.js layout recalculation when entering edit mode
  // This fixes centering issues caused by CSS changes (like min-height on columns)
  // Reveal.js needs to recalculate its transform-based scaling after DOM changes
  useEffect(() => {
    if (isEditing && revealInstance) {
      // Small delay to ensure CSS changes (contenteditable, min-height) have been applied
      const timer = setTimeout(() => {
        revealInstance.layout();
      }, 150);
      return () => clearTimeout(timer);
    }
  }, [isEditing, revealInstance]);

  // Warn user before closing tab/refreshing if there are unsaved changes
  // Note: Modern browsers ignore custom messages and show their own generic dialog
  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      // Warn on live unsaved edits, OR when a save 409 parked the ONLY copy of
      // the work in the chooser / conflict banner. handleSave now HOLDS edit
      // mode until the response confirms (hasChanges stays true through an
      // in-flight save — S6), so `isEditing && hasChanges` already covers the
      // saving and chooser-open states; the report/banner guards remain as
      // belt-and-suspenders in case hasChanges was cleared elsewhere.
      if ((isEditing && hasChanges) || saveMergeReport || saveConflict) {
        e.preventDefault();
        // Modern browsers ignore this, but it's required for the dialog to show
        e.returnValue = '';
      }
    };

    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isEditing, hasChanges, saveMergeReport, saveConflict]);

  // canEdit, canPresent, canViewSpeakerNotes now come from loader data (computed by assertSlideAccess)

  // Post-accept/discard success notice (round-tripped via redirect param)
  useEffect(() => {
    if (!notice) return;
    if (notice === 'preview-accepted') {
      toast.success(
        noticeAutoMerged
          ? `Preview merged —${noticeAutoMerged} change${noticeAutoMerged === 1 ? '' : 's'} merged automatically; changes are now live.`
          : 'Preview merged —changes are now live.'
      );
    } else if (notice === 'preview-discarded') {
      toast.success('Preview discarded.');
    }
    // Strip the params so a refresh doesn't re-toast
    const url = new URL(window.location.href);
    url.searchParams.delete('notice');
    url.searchParams.delete('auto_merged');
    window.history.replaceState({}, '', url);
  }, [notice, noticeAutoMerged]);

  // Auto-enter edit mode if ?mode=edit was in URL (for new slides where CDN hasn't caught up)
  // Only triggers once on mount, and only if user has permission to edit
  useEffect(() => {
    if (autoEdit && effectiveCanEdit && !autoEditTriggered && !isEditing) {
      setAutoEditTriggered(true);
      // Framed by another site: the deck is shown, the editor is not.
      if (refuseIfFramedCrossOrigin()) {
        toast.error(FRAMED_EDIT_MESSAGE);
        return;
      }
      if (collabMode) {
        setCollabActive(true);
        setWantsLiveEdit(true);
        return;
      }
      // Trigger the same flow as clicking "Edit" button - fetch latest from API
      setIsLoadingLatest(true);
      fetcher.submit({ intent: 'fetch-latest' }, { method: 'post' });
    }
  }, [autoEdit, effectiveCanEdit, autoEditTriggered, isEditing, fetcher, collabMode, toast]);

  const isSaving = fetcher.state === 'submitting' && !fetcher.formData?.get('intent');
  const isFetchingLatest =
    fetcher.state === 'submitting' && fetcher.formData?.get('intent') === 'fetch-latest';
  const saveSuccess = fetcher.data?.success;
  const saveError = fetcher.data?.error;

  // The intent of the submission in flight (null for a deck save, which sends
  // none). A body over the action's limit is refused before its intent is
  // read, so that answer names none; this says what it answers.
  const submittedIntentRef = useRef<string | null>(null);
  useEffect(() => {
    if (fetcher.state !== 'submitting') return;
    const intent = fetcher.formData?.get('intent');
    submittedIntentRef.current = typeof intent === 'string' ? intent : null;
  }, [fetcher.state, fetcher.formData]);

  // Handle fetcher responses
  useEffect(() => {
    if (fetcher.data?.tooLarge && !fetcher.data?.intent && submittedIntentRef.current) {
      // A theme, snippet or other intent over the limit, not a deck save: its
      // sentence, and none of the deck save's handling below.
      toast.error(`Couldn't save: ${fetcher.data.error}.`);
    } else if (fetcher.data?.intent === 'fetch-latest' && fetcher.data?.content) {
      // Got fresh content from GitHub API - enter edit mode with it
      setEditableContent(fetcher.data.content);
      // This read is skipCache and can be AHEAD of the loader (someone else
      // saved since this page loaded), so it becomes the freshest thing we
      // hold. Hand view mode back to it until the next save's refresh lands.
      awaitingSaveRefreshRef.current = false;
      savedShaRef.current = null;
      setViewFromLoader(false);
      // Refresh the conflict token (also the recovery path after a 409:
      // fresh content + fresh token, unsaved changes discarded)
      if (fetcher.data.content_sha) {
        setContentToken({
          content_sha: fetcher.data.content_sha,
          sha_source: fetcher.data.sha_source === 'deck' ? 'deck' : 'legacy_html',
        });
      }
      // Diff-at-save baseline: this document + sha is what save-time ops
      // will be diffed against (deck-sourced tokens only).
      captureBaseline(fetcher.data.content, fetcher.data.content_sha, fetcher.data.sha_source);
      setSaveConflict(null);
      setSaveMergeReport(null);
      // A fresh edit session: nothing an earlier one queued is deleted.
      pendingFileDeletes.clear();
      lastPostedOpsRef.current = null;
      setHasChanges(false);
      setIsEditing(true);
      setIsLoadingLatest(false);
    } else if (fetcher.data?.intent === 'fetch-latest' && fetcher.data?.error) {
      // Fetch-latest failed (e.g. a transient GitHub error). Clear the loading
      // flag so the Edit / Reload buttons re-enable, surface a retryable
      // message, and KEEP any open chooser / conflict banner (they hold the
      // only recovery path — do not strand the user, S8).
      setIsLoadingLatest(false);
      toast.error(`Couldn't load the latest version: ${fetcher.data.error}. Please try again.`);
    } else if (fetcher.data?.intent === 'delete-images') {
      // Images were deleted
      setIsDeletingImages(false);
      if (fetcher.data.success) {
        toast.success(
          `Deleted ${fetcher.data.deleted} unused image${fetcher.data.deleted !== 1 ? 's' : ''}`
        );
        setShowOrphanedModal(false);
        setOrphanedImages([]);
      } else if (fetcher.data.error) {
        toast.error(`Failed to delete images: ${fetcher.data.error}`);
      }
    } else if (fetcher.data?.intent === 'save-snippet') {
      // Snippet was saved
      if (fetcher.data.success && fetcher.data.snippet) {
        toast.success(`Snippet "${fetcher.data.snippet.name}" saved!`);
        // Add the new snippet to the list
        setSnippets((prev: Array<{ id: string; name: string; content: string }>) => [
          ...prev,
          fetcher.data.snippet,
        ]);
      } else if (fetcher.data.error) {
        toast.error(`Failed to save snippet: ${fetcher.data.error}`);
      }
    } else if (fetcher.data?.intent === 'update-snippet') {
      // Snippet was updated
      if (fetcher.data.success && fetcher.data.snippet) {
        toast.success(`Snippet "${fetcher.data.snippet.name}" updated!`);
        // Replace the old snippet with the updated one
        setSnippets((prev: Array<{ id: string; name: string; content: string }>) =>
          prev.map(s => (s.id === fetcher.data.oldId ? fetcher.data.snippet : s))
        );
      } else if (fetcher.data.error) {
        toast.error(`Failed to update snippet: ${fetcher.data.error}`);
      }
    } else if (fetcher.data?.intent === 'delete-snippet') {
      // Snippet was deleted
      if (fetcher.data.success) {
        toast.success('Snippet deleted');
        // Remove the snippet from the list
        setSnippets((prev: Array<{ id: string; name: string; content: string }>) =>
          prev.filter(s => s.id !== fetcher.data.deletedId)
        );
      } else if (fetcher.data.error) {
        toast.error(`Failed to delete snippet: ${fetcher.data.error}`);
      }
    } else if (fetcher.data?.intent === 'save-theme') {
      // CSS theme was saved
      if (fetcher.data.success && fetcher.data.theme) {
        toast.success(`CSS theme "${fetcher.data.theme.name}" saved!`);
        // Add the new theme to the list
        setCssThemes((prev: Array<{ id: string; name: string; type: string; content: string }>) => [
          ...prev,
          fetcher.data.theme,
        ]);
      } else if (fetcher.data.error) {
        toast.error(`Failed to save theme: ${fetcher.data.error}`);
      }
    } else if (fetcher.data?.intent === 'update-theme') {
      // CSS theme was updated
      if (fetcher.data.success && fetcher.data.theme) {
        toast.success(`CSS theme "${fetcher.data.theme.name}" updated!`);
        // Replace the old theme with the updated one
        setCssThemes((prev: Array<{ id: string; name: string; type: string; content: string }>) =>
          prev.map(t => (t.id === fetcher.data.oldId ? fetcher.data.theme : t))
        );
      } else if (fetcher.data.error) {
        toast.error(`Failed to update theme: ${fetcher.data.error}`);
      }
    } else if (fetcher.data?.intent === 'delete-theme') {
      // CSS theme was deleted
      if (fetcher.data.success) {
        toast.success('CSS theme deleted');
        // Remove the theme from the list
        setCssThemes((prev: Array<{ id: string; name: string; type: string; content: string }>) =>
          prev.filter(t => t.id !== fetcher.data.deletedId)
        );
      } else if (fetcher.data.error) {
        toast.error(`Failed to delete theme: ${fetcher.data.error}`);
      }
    } else if (fetcher.data?.conflict && fetcher.data?.units) {
      // Save-merge collision report (Phase 7.5): true same-unit conflicts the
      // semantic merge could not decide — mount the save-variant chooser.
      // Everything else already auto-merged server-side (nothing committed).
      setSaveMergeReport({
        units: fetcher.data.units,
        orderConflict: fetcher.data.orderConflict ?? null,
        autoMerged: fetcher.data.autoMerged ?? 0,
        oursSha: fetcher.data.oursSha ?? null,
      });
      setSaveConflict(null);
      pendingFileDeletes.clear();
      // Stay in the edit context (no view switch). The chooser owns the
      // read-only scrim now, so drop the saving-hold scrim/strip. Keep
      // exitAfterSaveRef intact — resolving the conflict honors the original
      // Save-vs-auto-save exit intent.
      saveInFlightRef.current = false;
      setSavingInFlight(false);
    } else if (fetcher.data?.conflict) {
      // Save 409'd with no mergeable report (legacy token, unreadable base,
      // or a double CAS loss). Show the reload prompt.
      setSaveConflict(
        fetcher.data.message ||
          'This deck changed since you opened it — reload to get the latest version before saving.'
      );
      setSaveMergeReport(null);
      pendingFileDeletes.clear();
      // Stay in edit mode with the reload banner (no view switch); drop the
      // saving-hold scrim/strip. The exit intent is moot — reloading discards
      // this session's edits — so reset it.
      saveInFlightRef.current = false;
      exitAfterSaveRef.current = false;
      setSavingInFlight(false);
    } else if (fetcher.data?.tooLarge && lastPostedOpsRef.current && lastPostedContentRef.current) {
      // A changes-only save was over the body cap — its ops can outweigh the
      // document they describe. Re-run it ONCE as a whole-deck save: clearing
      // the posted ops is what bounds this, since a whole-deck save that is
      // still too large arrives here with no ops posted and falls through to
      // the error toast below.
      lastPostedOpsRef.current = null;
      saveInFlightRef.current = true;
      setSavingInFlight(true);
      const payload: Record<string, string> = { content: lastPostedContentRef.current };
      if (contentToken.content_sha) {
        payload.content_sha = contentToken.content_sha;
        payload.sha_source = contentToken.sha_source;
      }
      fetcher.submit(payload, { method: 'post' });
    } else if (fetcher.data?.code && lastPostedContentRef.current) {
      // A chooser re-submit was refused (stale ours_sha pin, conflict set
      // changed) OR an ops save answered OPS_BASE_MISMATCH. Re-run the plain
      // WHOLE-DOCUMENT save with the SAME posted content — it either lands
      // (possibly merged) or produces a FRESH report. Bounded: a plain
      // whole-doc save never answers with `code`, so this runs at most once
      // per save/Apply click.
      setSaveMergeReport(null);
      lastPostedOpsRef.current = null;
      // Keep the saving-hold armed across the auto-retry (an ops→whole-doc
      // fallback stays armed; a refused-chooser re-submit re-arms it) so the
      // scrim/strip stays continuous until this fresh save resolves.
      saveInFlightRef.current = true;
      setSavingInFlight(true);
      const payload: Record<string, string> = { content: lastPostedContentRef.current };
      if (contentToken.content_sha) {
        payload.content_sha = contentToken.content_sha;
        payload.sha_source = contentToken.sha_source;
      }
      fetcher.submit(payload, { method: 'post' });
    } else if (fetcher.data?.savedContent) {
      // After save, update our local content to match what was saved. This is
      // the EDITOR's copy: it seeds the next edit session and is what the next
      // save diffs against. Its repo references are unsigned; its media ones
      // are signed like the editor's own read, so a remount (or view mode,
      // until the loader lands) plays them — and the diff compares media by
      // reference (`mediaScope`), so the fresh signature is not an edit.
      setEditableContent(fetcher.data.savedContent);
      // View mode wants the loader's signed copy instead — but not yet. The
      // action has only just returned; the loader revalidation React Router
      // fires off the back of it is still in flight, so `slideContent` still
      // holds the PRE-save deck. Showing it now would flash the old slides.
      // Fall back to what we just saved until the loader comes back naming the
      // index.html this save committed (below).
      savedShaRef.current = fetcher.data.html_sha ?? null;
      awaitingSaveRefreshRef.current = true;
      setViewFromLoader(false);
      // The save materialized deck.json — future saves must key on ITS sha
      if (fetcher.data.sha) {
        setContentToken({
          content_sha: fetcher.data.sha,
          sha_source: fetcher.data.sha_source === 'deck' ? 'deck' : 'legacy_html',
        });
      }
      // The committed document becomes the next diff-at-save baseline
      // (merged-save adoption included).
      captureBaseline(fetcher.data.savedContent, fetcher.data.sha, fetcher.data.sha_source);
      // Files of html blocks this save dropped (and the author chose to delete).
      for (const src of pendingFileDeletes.settle(
        fetcher.data.savedContent,
        document.querySelector('.reveal .slides')
      )) {
        deleteHtmlBlockFile(slide.id, { src }).catch((err: unknown) => {
          toast.error(
            `Couldn't delete ${src}: ${err instanceof Error ? err.message : 'the request failed'}`
          );
        });
      }
      lastPostedOpsRef.current = null;
      setSaveConflict(null);
      setSaveMergeReport(null);
      // Remount the live editor whenever the committed savedContent must
      // REPLACE what the DOM holds — otherwise the next save diffs a stale DOM
      // against the fresh baseline and reverts the folded-in change (or churns
      // a server-minted insert id). The ops path signals this with
      // adoption_required (a FULL compare: concurrent reorders/cross-stack
      // moves/deck-meta folds AND minted insert ids the id-less DOM never had);
      // the whole-doc merge path still signals it with merged_with_concurrent.
      // The toast is purely the concurrent count.
      if (
        fetcher.data.adoption_required === true ||
        typeof fetcher.data.merged_with_concurrent === 'number'
      ) {
        setEditorEpoch(epoch => epoch + 1);
      }
      if (typeof fetcher.data.merged_with_concurrent === 'number') {
        const n = fetcher.data.merged_with_concurrent;
        if (n > 0) {
          toast.success(`Saved — merged with ${n} concurrent change${n === 1 ? '' : 's'}`);
        }
      }
      // Check if there are orphaned images to clean up
      if (fetcher.data.orphanedImages?.length > 0) {
        setOrphanedImages(fetcher.data.orphanedImages);
        setShowOrphanedModal(true);
      }
      // The committed content is now applied (editableContent + adoption
      // remount above). ONLY now clear the unsaved flags and, for a Save-&-exit
      // (handleSave), drop to view mode — its first render shows the committed
      // document (merged concurrent changes included), so there's no stale-view
      // flash. Auto-saves (handleSaveContent) set exitAfterSave=false and stay
      // in edit. Clearing the saving-hold last removes the scrim/strip in the
      // same transition.
      setHasChanges(false);
      if (exitAfterSaveRef.current) {
        setIsEditing(false);
      }
      exitAfterSaveRef.current = false;
      saveInFlightRef.current = false;
      setSavingInFlight(false);
    } else if (saveInFlightRef.current && fetcher.data?.error) {
      // Plain save failure (non-conflict): drop the saving-hold scrim/strip but
      // STAY in edit mode so the user can retry from the intact editor. Keep
      // hasChanges true (honest — S6: still unsaved) and surface a retryable
      // toast. Gated on the ref so an unrelated error (e.g. a failed image
      // upload, which never arms the hold) can't trip this branch.
      saveInFlightRef.current = false;
      exitAfterSaveRef.current = false;
      setSavingInFlight(false);
      toast.error(
        `Couldn't save: ${fetcher.data.error}. Your changes are still here — please try again.`
      );
    }
  }, [fetcher.data]);

  // Settle the post-save loader refresh armed above.
  //
  // React Router revalidates this route's loader off the back of the save
  // fetcher's action, so there is nothing to trigger here — only something to
  // WAIT for, and the wait has to be told apart from a loader that never came
  // back with anything new. New `slideContent` is that signal: it is the
  // committed deck, resolved through the delivery layer, and view mode can
  // switch to it. Anything else — a no-op save, or a route that later opts out
  // of revalidation — settles on the copy we saved locally, which is what this
  // shipped with before, so the failure mode here is "no worse than before".
  //
  // Deliberately NOT gated on `isEditing`: this only ever moves what VIEW mode
  // renders. `editableContent` — the editor's document, its diff baseline and
  // its conflict token — is never touched from here, so an edit session in
  // progress (an auto-save keeps one open) cannot be clobbered by a refresh.
  useEffect(() => {
    if (!awaitingSaveRefreshRef.current) return;
    const outcome = settleSaveRefresh({
      loaderSha: deckSha,
      savedSha: savedShaRef.current,
      fetcherIdle: fetcher.state === 'idle',
    });
    if (!outcome.settled) return;
    awaitingSaveRefreshRef.current = false;
    if (!outcome.viewFromLoader) {
      // The loader settled on something other than what we committed: a read
      // that has not caught up, or one that cannot name what it fetched. Stay
      // on the saved copy — correct content, legacy image URLs — and say so,
      // because this is the branch that would otherwise be invisible.
      console.debug(
        '[slides] Post-save loader refresh did not name the committed deck; ' +
          `keeping the locally saved copy (loader=${deckSha ?? 'null'}, saved=${
            savedShaRef.current ?? 'null'
          })`
      );
    }
    savedShaRef.current = null;
    if (outcome.viewFromLoader) setViewFromLoader(true);
  }, [fetcher.state, deckSha]);

  // Handle image upload - returns a promise that resolves with the image URL.
  //
  // Routed first: a file the storage router sends to media (a Pro video, or
  // anything over the repository's cap on a classroom with media) goes straight
  // there from the browser and is placed by its playable URL; a refusal is the
  // router's own sentence. Everything else takes the deck's repository upload.
  // The capability can be stale, so the server's answer wins, ONCE
  // (`placeDeckAsset`): the repository answering `USE_MEDIA` sends the file to
  // media, and media turning away a file the repository can take (not Pro any
  // more, media unavailable, `USE_REPO`) sends it to the repository. A full
  // media quota is refused with the server's sentence and never falls back.
  // `first` lets a caller that already knows skip the router.
  const handleImageUpload = useCallback(
    async (file: File, first?: 'repo' | 'media'): Promise<string> =>
      placeDeckAsset(
        file,
        uploadCapability,
        {
          toMedia: async mediaFile => {
            try {
              const { ref } = await uploadMultipart({
                file: mediaFile,
                classroomId: slide.classroom_id,
                options: editorMediaOptions(mediaFile),
                endpoints: { base: '/api/media' },
              });
              return await playableMediaUrl(slide.id, ref);
            } catch (error: unknown) {
              const outcome = afterMediaFailure(
                error as UploadFailure,
                mediaFile,
                uploadCapability
              );
              if (outcome.kind === 'repo') throw new UploadReroute('repo');
              throw new Error(outcome.message ?? 'Upload cancelled.');
            }
          },
          toRepo: repoFile =>
            new Promise<string>((resolve, reject) => {
              const formData = new FormData();
              formData.append('intent', 'upload-image');
              formData.append('file', repoFile);

              fetcher.submit(formData, {
                method: 'post',
                encType: 'multipart/form-data',
              });

              // Settled by the effect below when the response arrives.
              window.__imageUploadResolve = resolve;
              window.__imageUploadReject = reject;
            }),
        },
        first
      ),
    [fetcher, uploadCapability, slide.classroom_id, slide.id]
  );

  // Handle image upload response
  useEffect(() => {
    if (fetcher.data?.intent === 'upload-image') {
      if (fetcher.data.success && fetcher.data.url) {
        window.__imageUploadResolve?.(fetcher.data.url);
      } else if (fetcher.data.error === 'USE_MEDIA') {
        // The file belongs in media: `placeDeckAsset` sends it there, once.
        window.__imageUploadReject?.(new UploadReroute('media'));
      } else if (fetcher.data.error) {
        // The server's sentence, never its code.
        window.__imageUploadReject?.(new Error(deckUploadErrorMessage(fetcher.data)));
      }
      // Clean up
      delete window.__imageUploadResolve;
      delete window.__imageUploadReject;
    }
  }, [fetcher.data]);

  // Handle content changes from the editor
  // Also triggers Reveal.js layout recalculation to maintain vertical centering
  const handleContentChange = useCallback(() => {
    // Live editing: the bridge writes the change into the live deck; nothing
    // is "unsaved".
    if (bridgeRef.current && isEditingRef.current) {
      liveEditedRef.current = true;
      bridgeRef.current.notifyLocalChange();
    } else {
      setHasChanges(true);
    }

    // Recalculate Reveal.js layout to update vertical centering
    // Use requestAnimationFrame to batch multiple rapid changes
    // Query the instance fresh from the ref to avoid stale closure issues
    const instance = revealRef.current?.getRevealInstance?.();
    if (instance) {
      requestAnimationFrame(() => {
        instance.layout();
      });
    }
  }, []);

  // Enter edit mode - first fetch latest content from GitHub API
  const handleStartEditing = useCallback(() => {
    // Framed by another site: the deck is shown, the editor is not.
    if (refuseIfFramedCrossOrigin()) {
      toast.error(FRAMED_EDIT_MESSAGE);
      return;
    }
    if (collabMode) {
      setLiveTimedOut(false);
      setCollabActive(true);
      setWantsLiveEdit(true);
      return;
    }
    setIsLoadingLatest(true);
    fetcher.submit({ intent: 'fetch-latest' }, { method: 'post' });
  }, [fetcher, collabMode, toast]);

  // Live editing: once the room has synced, render the editor from the live
  // deck (media resolved first, so videos play on the first render).
  useEffect(() => {
    if (!wantsLiveEdit || !bridge || !collabState.hasSynced || isEditing) return;
    let cancelled = false;
    void bridge.prepare().then(() => {
      if (cancelled) return;
      editorBridgeRef.current = bridge;
      setCollabInitialContent(bridge.initialDocument());
      liveEditedRef.current = false;
      isEditingRef.current = true;
      setIsEditing(true);
      setWantsLiveEdit(false);
      setDoneState('idle');
    });
    return () => {
      cancelled = true;
    };
  }, [wantsLiveEdit, bridge, collabState.hasSynced, isEditing]);

  // Live editing: the room changed while editing (a new epoch) — a new
  // session and bridge. Render the editor again from the new live deck, so
  // the new bridge attaches to a document its baselines describe.
  useEffect(() => {
    if (!collabMode || !isEditing || !bridge || !collabState.hasSynced) return;
    if (editorBridgeRef.current === bridge) return;
    let cancelled = false;
    void bridge.prepare().then(() => {
      if (cancelled) return;
      editorBridgeRef.current = bridge;
      setCollabInitialContent(bridge.initialDocument());
      setCollabEditorGen(gen => gen + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [collabMode, isEditing, bridge, collabState.hasSynced]);

  // A room that connects late clears the "couldn't connect" banner.
  useEffect(() => {
    if (collabState.hasSynced) setLiveTimedOut(false);
  }, [collabState.hasSynced]);

  // Live editing: a room that does not sync in time is reported, not waited on.
  useEffect(() => {
    if (!wantsLiveEdit || collabState.hasSynced) return;
    const timer = setTimeout(() => {
      setWantsLiveEdit(false);
      setLiveTimedOut(true);
    }, LIVE_CONNECT_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [wantsLiveEdit, collabState.hasSynced]);

  // Live editing: a refused room. A stale one reloads once; otherwise editing
  // stops and the banner says why.
  useEffect(() => {
    const reason = collabState.rejected;
    if (!reason) return;
    if (rejectionNotice(reason).action === 'reload' && collab) {
      // Only when nothing typed here is still on its way; else the banner asks.
      const unsent =
        !mayAutoReloadStale(collabState.unsyncedChanges) ||
        Boolean(bridgeRef.current?.hasPendingLocal());
      if (!unsent && claimStaleReload(window.sessionStorage, collab.room)) {
        window.location.reload();
        return;
      }
      setStaleReloadAttempted(true);
    }
    if (isEditingRef.current) {
      isEditingRef.current = false;
      setIsEditing(false);
    }
    setWantsLiveEdit(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per refusal
  }, [collabState.rejected, collab]);

  // A preview appeared, changed or went away (an agent, or another editor):
  // refresh the loader so the pending-preview banner is current. No polling.
  const revalidator = useRevalidator();
  useEffect(() => {
    if (collabState.previewSeq > 0) revalidator.revalidate();
    // Once per message.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collabState.previewSeq]);

  // The deck was closed under us (live editing switched off, deck deleted).
  useEffect(() => {
    if (collabState.reloadRequired) window.location.reload();
  }, [collabState.reloadRequired]);

  // Live editing: leaving while edits are still on their way loses them.
  const liveRiskRef = useRef<() => boolean>(() => false);
  liveRiskRef.current = () =>
    collabMode &&
    !collabState.rejected &&
    liveLeaveRisk({
      editing: isEditingRef.current,
      unsyncedChanges: collabState.unsyncedChanges,
      status: collabState.status,
      localPending: Boolean(bridgeRef.current?.hasPendingLocal()),
    });
  useEffect(() => {
    if (!collabMode) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!liveRiskRef.current()) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [collabMode]);
  // In-app leaves: the guard is mounted only while something could be lost
  // (see LiveLeaveGuard — a mounted blocker meets every Reveal hash change).
  // Edits not yet written into the doc are not state; they are at most one
  // serialize debounce (300 ms) behind `unsyncedChanges`, and the guard
  // re-reads the full risk when a navigation is attempted.
  const leaveAtRisk =
    collabMode &&
    !collabState.rejected &&
    liveLeaveRisk({
      editing: isEditing,
      unsyncedChanges: collabState.unsyncedChanges,
      status: collabState.status,
      localPending: false,
    });
  const [leaveGuardBusy, setLeaveGuardBusy] = useState(false);
  const isLeaveRisky = useCallback(() => liveRiskRef.current(), []);

  // "Version saved." only once the checkpoint run that consumed THIS request
  // answers it (its id is in the broadcast's requestIds), or at once when
  // nothing was unpushed. The button says "Saving version…" until then; after
  // SAVE_VERSION_WAIT_MS with no answer, the person is told to try again.
  const versionRequestRef = useRef<string | null>(null);
  const [versionPending, setVersionPending] = useState(false);
  const settleVersion = useCallback((answer: 'saved' | 'already-saved' | 'error' | 'timeout') => {
    versionRequestRef.current = null;
    setVersionPending(false);
    if (answer === 'error') toastRef.current.error("Couldn't save this version to GitHub.");
    else if (answer === 'timeout') toastRef.current.error('Version not confirmed. Try again.');
    else toastRef.current.success(answer === 'already-saved' ? 'Already saved.' : 'Version saved.');
  }, []);
  useEffect(() => {
    const data = versionFetcher.data;
    if (!data || data.intent !== 'collab-save-version' || !versionRequestRef.current) return;
    if (data.error) {
      versionRequestRef.current = null;
      setVersionPending(false);
      toastRef.current.error(data.error);
    } else if (data.alreadySaved) {
      settleVersion('already-saved');
    }
  }, [versionFetcher.data, settleVersion]);
  useEffect(() => {
    const checkpoint = collabState.lastCheckpoint;
    if (!checkpoint) return;
    const answer = saveVersionAnswer(checkpoint, versionRequestRef.current);
    if (answer) settleVersion(answer);
    // Once per checkpoint message (a repeat for a settled id is a no-op).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collabState.lastCheckpoint?.seq]);
  useEffect(() => {
    if (!versionPending) return;
    const timer = setTimeout(() => {
      if (versionRequestRef.current) settleVersion('timeout');
    }, SAVE_VERSION_WAIT_MS);
    return () => clearTimeout(timer);
  }, [versionPending, settleVersion]);

  const handleSaveVersion = useCallback(
    (message: string) => {
      // Registered before sending: the answer may arrive before the reply.
      const requestId = newSaveVersionRequestId();
      versionRequestRef.current = requestId;
      setVersionPending(true);
      // The version holds what was just typed: sent first, then asked for.
      whenLocalEditsSent(bridgeRef.current, sessionRef.current, PRESENT_LOCAL_WAIT_MS, () => {
        if (versionRequestRef.current !== requestId) return;
        versionFetcher.submit(
          { intent: 'collab-save-version', requestId, ...(message ? { message } : {}) },
          { method: 'post' }
        );
      });
    },
    [versionFetcher]
  );

  // Live editing: a slide someone else holds is read-only from the first frame.
  const handleSectionEditable = useCallback(
    (section: Element) => bridgeRef.current?.isEditableSection(section) ?? true,
    []
  );

  const editLiveSlide = useCallback<EditLiveSlide>(
    async (slideId, edit) => bridgeRef.current?.editSlide(slideId, edit) ?? NOT_SAVED_MESSAGE,
    []
  );

  const handleTakeOver = useCallback((slideId: string) => {
    bridgeRef.current?.takeOver(slideId);
  }, []);

  // Build the save request from the current editor content. Diff-at-save:
  // when a baseline snapshot matches the conflict token, the DOM is diffed
  // against it and the delta posts as granular OPS + the base token —
  // untouched slides never ride in the request. Any anomaly (no baseline,
  // theme change, structure the op vocabulary can't express, zero delta)
  // falls back to the existing whole-document save unchanged. The posted
  // content string is ALWAYS preserved for the chooser / the server's
  // OPS_BASE_MISMATCH whole-doc fallback re-submit.
  const buildSavePayload = useCallback(
    (content: string): Record<string, string> => {
      lastPostedContentRef.current = content;
      lastPostedOpsRef.current = null;

      const baseline = baselineRef.current;
      if (
        baseline &&
        contentToken.sha_source === 'deck' &&
        contentToken.content_sha === baseline.baseSha &&
        typeof DOMParser !== 'undefined'
      ) {
        const currSnapshot = extractDeckSnapshot(canonicalMediaUrls(content, mediaScope), parseDoc);
        const ops = currSnapshot ? diffDeckSnapshots(baseline.snapshot, currSnapshot) : null;
        if (ops && ops.length > 0) {
          const opsJson = JSON.stringify(ops);
          lastPostedOpsRef.current = { ops: opsJson, baseSha: baseline.baseSha };
          return {
            ops: opsJson,
            base_sha: baseline.baseSha,
            content_sha: contentToken.content_sha,
            sha_source: 'deck',
          };
        }
      }

      // Whole-document save (7.5 path — also covers ops-ineligible states).
      const payload: Record<string, string> = { content };
      if (contentToken.content_sha) {
        payload.content_sha = contentToken.content_sha;
        payload.sha_source = contentToken.sha_source;
      }
      return payload;
    },
    [contentToken, mediaScope, parseDoc]
  );

  // Save the current slide content and, once the committed content is ready,
  // exit edit mode. We do NOT exit optimistically: doing so flashed the
  // pre-save content in view mode for the save round-trip. Instead arm the
  // saving-hold (read-only scrim + 'Saving…' strip), keep hasChanges honest
  // (S6: beforeunload stays armed until the response), and let the fetcher
  // effect apply the committed document THEN drop to view in one transition.
  const handleSave = useCallback(() => {
    const content = revealRef.current?.getCurrentContent();
    if (!content) return;

    exitAfterSaveRef.current = true;
    saveInFlightRef.current = true;
    setSavingInFlight(true);
    fetcher.submit(buildSavePayload(content), { method: 'post' });
  }, [fetcher, buildSavePayload]);

  // Save content without exiting edit mode (used for auto-save after destructive
  // operations — uploads / orphan cleanup). Same saving-hold, but success stays
  // in edit (exitAfterSave=false).
  const handleSaveContent = useCallback(() => {
    // Live editing: there is no save; the change is already in the live deck.
    if (bridgeRef.current && isEditingRef.current) {
      bridgeRef.current.notifyLocalChange();
      return;
    }
    const content = revealRef.current?.getCurrentContent();
    if (!content) return;

    exitAfterSaveRef.current = false;
    saveInFlightRef.current = true;
    setSavingInFlight(true);
    fetcher.submit(buildSavePayload(content), { method: 'post' });
  }, [fetcher, buildSavePayload]);

  // Recover from a save conflict: re-fetch the latest content + token
  // (the existing fetch-latest flow), discarding this session's unsaved changes
  const handleReloadLatest = useCallback(() => {
    // Keep the chooser / conflict banner (and the posted ops) mounted until the
    // reload actually SUCCEEDS — a failed fetch-latest must not clear the only
    // recovery UI and leave the user stranded (S8). The fetch-latest success
    // branch clears saveConflict/saveMergeReport/lastPostedOpsRef; a failure
    // just re-enables the buttons.
    setIsLoadingLatest(true);
    fetcher.submit({ intent: 'fetch-latest' }, { method: 'post' });
  }, [fetcher]);

  // Apply the save-merge chooser's decisions (Phase 7.5): re-submit the SAME
  // posted payload with one {id, choose} per conflict and the report's
  // ours_sha pin. An ops save re-submits the SAME ops (the report was derived
  // from them — recomputing could change the conflict set under the reviewed
  // choices). Whole-doc saves keep the pre-ops behavior: if the user is still
  // in edit mode (auto-save conflicts), the live DOM is fresher than the
  // preserved post — use it; the server re-validates the conflict set either
  // way.
  const handleApplySaveResolutions = useCallback(
    (resolutions: Array<{ id: string; choose: 'ours' | 'theirs' }>) => {
      if (!saveMergeReport) return;

      const shared: Record<string, string> = {
        resolutions: JSON.stringify(resolutions),
        ...(saveMergeReport.oursSha ? { ours_sha: saveMergeReport.oursSha } : {}),
      };

      const postedOps = lastPostedOpsRef.current;
      if (postedOps) {
        fetcher.submit(
          {
            ops: postedOps.ops,
            base_sha: postedOps.baseSha,
            content_sha: postedOps.baseSha,
            sha_source: 'deck',
            ...shared,
          },
          { method: 'post' }
        );
        return;
      }

      const content =
        (isEditing ? revealRef.current?.getCurrentContent() : null) || lastPostedContentRef.current;
      if (!content) return;
      lastPostedContentRef.current = content;
      const payload: Record<string, string> = { content, ...shared };
      if (contentToken.content_sha) {
        payload.content_sha = contentToken.content_sha;
        payload.sha_source = contentToken.sha_source;
      }
      fetcher.submit(payload, { method: 'post' });
    },
    [fetcher, contentToken, isEditing, saveMergeReport]
  );

  // Live editing: leave the editor. Everything written is in the live deck;
  // view mode shows it (and keeps showing everyone's edits).
  const finishLiveDone = useCallback(() => {
    const liveBridge = bridgeRef.current;
    if (liveBridge && isEditingRef.current) {
      liveBridge.flushLocal();
      // A room that has not synced yet (a new one, mid-switch) has no deck to
      // show: view mode falls back to the loader's copy.
      const synced = Boolean(sessionRef.current?.getState().hasSynced);
      setCollabViewContent(synced ? liveBridge.currentDocument() : null);
    }
    if (liveEditedRef.current) setOrphanCheckDue(true);
    liveEditedRef.current = false;
    setDoneState('idle');
    isEditingRef.current = false;
    setIsEditing(false);
    setHasChanges(false);
  }, []);

  // Exit editing mode (discards unsaved changes)
  const handleDoneEditing = useCallback(() => {
    if (bridgeRef.current && isEditingRef.current) {
      // Live editing: edits not written yet (a claim the server has not
      // confirmed, offline) live only in this editor. Done waits for them
      // instead of dropping them; see the effect below.
      bridgeRef.current.flushLocal();
      if (bridgeRef.current.hasPendingLocal()) {
        setDoneState('finishing');
        return;
      }
      finishLiveDone();
      return;
    }
    isEditingRef.current = false;
    setIsEditing(false);
    setHasChanges(false);
    // The edit is discarded: so are the file deletes it asked for.
    pendingFileDeletes.clear();
    // Keep editableContent for next edit session (it's the latest we know of)
  }, [finishLiveDone, pendingFileDeletes]);

  // Done is waiting: finish as soon as the edits are written; after a few
  // seconds, ask (stay, or leave and lose them). Still finishes on its own
  // if they get written while the question is open.
  useEffect(() => {
    if (doneState === 'idle') return;
    const startedAt = Date.now();
    const timer = setInterval(() => {
      const liveBridge = bridgeRef.current;
      if (!liveBridge || !isEditingRef.current) {
        setDoneState('idle');
        return;
      }
      liveBridge.flushLocal();
      if (!liveBridge.hasPendingLocal()) {
        finishLiveDone();
        return;
      }
      if (doneState === 'finishing' && Date.now() - startedAt > DONE_WAIT_MS) setDoneState('ask');
    }, 250);
    return () => clearInterval(timer);
  }, [doneState, finishLiveDone]);

  // After Done: images the live deck no longer uses (once this person's
  // edits have reached the server, so the check reads them).
  useEffect(() => {
    if (!orphanCheckDue || !collabMode || collabState.unsyncedChanges > 0) return;
    if (orphanFetcher.state !== 'idle') return;
    setOrphanCheckDue(false);
    orphanFetcher.submit({ intent: 'collab-orphaned-images' }, { method: 'post' });
  }, [orphanCheckDue, collabMode, collabState.unsyncedChanges, orphanFetcher]);
  useEffect(() => {
    const found = orphanFetcher.data;
    if (found?.intent !== 'collab-orphaned-images' || !found.orphanedImages?.length) return;
    setOrphanedImages(found.orphanedImages);
    setShowOrphanedModal(true);
  }, [orphanFetcher.data]);

  // View mode after Done, room still open: keep it current with everyone's
  // edits (re-rendered at most every VIEW_REFRESH_MS; Reveal's hash keeps the
  // slide). Only when the deck actually changed.
  useEffect(() => {
    if (!collabMode || isEditing || !bridge || !collabSession || collabViewContent === null) return;
    if (!collabState.hasSynced) return;
    const doc = collabSession.doc;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const refresh = () => {
      timer = null;
      const next = bridge.currentDocument();
      setCollabViewContent(current => (current === next ? current : next));
    };
    const onUpdate = () => {
      if (!timer) timer = setTimeout(refresh, VIEW_REFRESH_MS);
    };
    doc.on('update', onUpdate);
    refresh(); // anything that landed between Done and now
    return () => {
      doc.off('update', onUpdate);
      if (timer) clearTimeout(timer);
    };
    // collabViewContent only gates (null → not after a Done); not a trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    collabMode,
    isEditing,
    bridge,
    collabSession,
    collabState.hasSynced,
    collabViewContent === null,
  ]);

  // Save before presenting (live): local edits out first, then the server
  // checkpoints the deck and the button waits for it (bounded), then present.
  const handlePresentClick = useCallback(
    (event: React.MouseEvent<HTMLAnchorElement>) => {
      if (!collabMode) return; // git decks: the plain link
      // A new tab (⌘/Ctrl/middle click) keeps the plain link: the presenter's
      // own load saves first (bounded) on the server.
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
      event.preventDefault();
      if (presentPending) return;
      setPresentPending(true);
      whenLocalEditsSent(bridgeRef.current, sessionRef.current, PRESENT_LOCAL_WAIT_MS, () =>
        presentFetcher.submit({}, { method: 'post', action: `/${slide.id}/present` })
      );
    },
    [collabMode, presentPending, presentFetcher, slide.id]
  );
  // The answer is in as soon as there is data (the revalidation of this page
  // that follows is not waited for).
  useEffect(() => {
    if (!presentPending || !presentFetcher.data) return;
    // Not saved in time: the presenter shows what git has, with a notice.
    window.location.href = presentUrlAfterSave(slide.id, presentFetcher.data.outcome);
  }, [presentPending, presentFetcher.data, slide.id]);
  // Never stuck saving: no answer at all (a failed request) presents anyway;
  // coming back to this page (back button) starts fresh.
  useEffect(() => {
    if (!presentPending) return;
    const timer = setTimeout(() => {
      window.location.href = presentUrlAfterSave(slide.id, undefined);
    }, PRESENT_GIVE_UP_MS);
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) setPresentPending(false);
    };
    window.addEventListener('pageshow', onPageShow);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [presentPending, slide.id]);

  // Delete selected orphaned images
  const handleDeleteOrphanedImages = useCallback(
    (paths: string[]) => {
      setIsDeletingImages(true);
      fetcher.submit(
        {
          intent: 'delete-images',
          paths: JSON.stringify(paths),
        },
        { method: 'post' }
      );
    },
    [fetcher]
  );

  // Close orphaned images modal without deleting
  const handleCloseOrphanedModal = useCallback(() => {
    setShowOrphanedModal(false);
    setOrphanedImages([]);
  }, []);

  // Open slide overview
  const handleOpenOverview = useCallback(() => {
    // Live editing: the overview shows every slide, so bring them all up to date.
    bridgeRef.current?.renderDeferred();
    setShowOverview(true);
  }, []);

  // Close slide overview
  const handleCloseOverview = useCallback(() => {
    setShowOverview(false);
  }, []);

  // Navigate to a specific slide (from overview)
  const handleNavigateToSlide = useCallback((h: number, v: number) => {
    const instance = revealRef.current?.getRevealInstance?.();
    if (instance) {
      instance.slide(h, v);
    }
  }, []);

  // Determine which content to show
  // - When editing: editableContent, the editor's own unsigned round-trip copy
  // - When viewing: the loader's copy once a save's revalidation has landed
  //   (see `viewFromLoader`) — same document, but with its images resolved
  //   through the delivery layer. Before that, and on a page that has not
  //   saved anything, the pre-existing order stands.
  const displayContent =
    collabMode && isEditing
      ? collabInitialContent
      : collabMode && collabViewContent
        ? collabViewContent
        : displayDeckContent({
            isEditing,
            viewFromLoader,
            editableContent,
            loaderContent: slideContent,
          });

  // Live editing: notes are the slide's Y.Text, co-edited character by character.
  const collabNotes = useMemo<CollabNotesBinding | null>(
    () =>
      bridge && collabMode
        ? {
            textFor: id => bridge.notesText(id),
            onEmptied: id => bridge.clearNotesFlag(id),
            origin: BRIDGE_ORIGIN,
            ensureId: el => bridge.ensureSlideId(el),
            history: (id, kind) => bridge.notesHistory(id, kind),
          }
        : null,
    [bridge, collabMode]
  );

  const peers = collabState.peers;
  const currentLiveSlide = bridgeState.currentSlideId;
  const liveOverlayLock = currentLiveSlide ? (bridgeState.locks[currentLiveSlide] ?? null) : null;
  const peersOnSlide = currentLiveSlide
    ? peers.filter(peer => !peer.self && peer.slideId === currentLiveSlide)
    : [];
  // Slides an agent just changed (the latest batch per slide), while they show.
  const agentTouchBySlide = useMemo(() => {
    const out = new Map<string, SlideAgentTouch>();
    for (const touch of collabState.agentTouches) {
      out.set(touch.id, { name: touch.name, color: touch.color, batch: touch.batch });
    }
    return out;
  }, [collabState.agentTouches]);
  const liveAgentTouch = currentLiveSlide
    ? (agentTouchBySlide.get(currentLiveSlide) ?? null)
    : null;
  const collabBadges = useCallback(
    (id: string | null) => {
      if (!id) return null;
      const lock = bridgeState.locks[id];
      const here = peers.filter(peer => !peer.self && peer.slideId === id);
      const agentTouch = agentTouchBySlide.get(id) ?? null;
      if (!lock && here.length === 0 && !agentTouch) return null;
      return {
        lock: lock
          ? { name: lock.holder.name, color: lock.holder.color, mine: lock.state === 'mine' }
          : null,
        peers: here.map(peer => ({
          key: peer.key,
          name: peer.name,
          color: peer.color,
          agent: peer.agent,
          ...(peer.agentTag ? { agentTag: peer.agentTag } : {}),
        })),
        agentTouch,
      };
    },
    [bridgeState.locks, peers, agentTouchBySlide]
  );
  const syncStatus = deriveSyncStatus(collabState);

  // Live editing: the navbar carries more (presence, status, Save version)
  // and its toolbar can wrap, so measure it — and the pending-preview banner
  // pinned under it in edit mode — and let the slide area, the properties
  // panel and the banner sit below the real heights instead of a fixed 56 px.
  const pendingBannerShown = Boolean(
    collabMode && isEditing && preview && !preview.active && preview.exists
  );
  useEffect(() => {
    if (!collabMode || typeof ResizeObserver === 'undefined') return;
    const rootStyle = document.documentElement.style;
    const nav = document.querySelector('.slides-navbar');
    const banner = pendingBannerShown
      ? document.querySelector('[data-testid="pending-preview-banner"]')
      : null;
    const measure = () => {
      if (nav) rootStyle.setProperty('--slides-nav-h', `${nav.getBoundingClientRect().height}px`);
      rootStyle.setProperty(
        '--slides-banner-h',
        banner ? `${banner.getBoundingClientRect().height}px` : '0px'
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    if (nav) observer.observe(nav);
    if (banner) observer.observe(banner);
    return () => {
      observer.disconnect();
      rootStyle.removeProperty('--slides-nav-h');
      rootStyle.removeProperty('--slides-banner-h');
    };
  }, [collabMode, pendingBannerShown]);

  // A live preview: outline the slides the pending preview changes.
  useEffect(() => {
    if (!revealInstance || !preview?.active || !previewChangedIds?.length) return;
    const slidesEl = revealInstance.getSlidesElement();
    if (!slidesEl) return;
    for (const id of previewChangedIds) {
      slidesEl
        .querySelector(`section[data-cm-id="${CSS.escape(id)}"]`)
        ?.classList.add(PREVIEW_CHANGED_CLASS);
    }
  }, [revealInstance, preview?.active, previewChangedIds]);

  // Save a new snippet
  const handleSaveSnippet = useCallback(
    (name: string, content: string) => {
      fetcher.submit({ intent: 'save-snippet', name, content }, { method: 'post' });
    },
    [fetcher]
  );

  // Update an existing snippet
  const handleUpdateSnippet = useCallback(
    (id: string, name: string, content: string) => {
      fetcher.submit({ intent: 'update-snippet', id, name, content }, { method: 'post' });
    },
    [fetcher]
  );

  // Delete a snippet
  const handleDeleteSnippet = useCallback(
    (id: string) => {
      fetcher.submit({ intent: 'delete-snippet', id }, { method: 'post' });
    },
    [fetcher]
  );

  // Save a new CSS theme
  const handleSaveTheme = useCallback(
    (name: string, type: string, content: string) => {
      fetcher.submit({ intent: 'save-theme', name, type, content }, { method: 'post' });
    },
    [fetcher]
  );

  // Update an existing CSS theme
  const handleUpdateTheme = useCallback(
    (id: string, name: string, type: string, content: string) => {
      fetcher.submit({ intent: 'update-theme', id, name, type, content }, { method: 'post' });
    },
    [fetcher]
  );

  // Delete a CSS theme
  const handleDeleteTheme = useCallback(
    (id: string) => {
      fetcher.submit({ intent: 'delete-theme', id }, { method: 'post' });
    },
    [fetcher]
  );

  return (
    <ElementSelectionProvider
      editorRef={revealRef}
      isEditing={isEditing}
      onContentChange={handleContentChange}
      onSaveContent={handleSaveContent}
      snippets={snippets}
      onSaveSnippet={handleSaveSnippet}
      onUpdateSnippet={handleUpdateSnippet}
      onDeleteSnippet={handleDeleteSnippet}
      cssThemes={cssThemes}
      onSaveTheme={handleSaveTheme}
      onUpdateTheme={handleUpdateTheme}
      onDeleteTheme={handleDeleteTheme}
      customThemes={customThemes}
      sharedThemes={sharedThemes}
      uploadCapability={uploadCapability}
      classroomId={slide.classroom_id}
      slideId={slide.id}
      onUploadAsset={handleImageUpload}
      frames={editorFrames}
      contentOrigin={contentOrigin}
      deckFolder={deckFolder}
      pendingFileDeletes={collabMode ? null : pendingFileDeletes}
      codeExercises={codeExercises}
      editLiveSlide={collabMode ? editLiveSlide : null}
    >
      <div className="min-h-screen bg-gray-50 dark:bg-gray-900">
        {/* Navbar - uses grid layout to center toolbar when editing */}
        <nav className={`slides-navbar ${isEditing ? 'slides-navbar-editing' : ''}`}>
          {/* Left section: back button + title */}
          <div className="flex items-center gap-3 min-w-0">
            {!launchItemDeck && (
              <a
                href={backUrl}
                // Inside the webapp's page reader the reader shows its page
                // again; the link would load the webapp inside its own frame.
                onClick={deckBackClick(webappUrl, { href: backUrl, inReader: inReaderDeck })}
                className="text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200 shrink-0"
              >
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  className="h-5 w-5"
                  viewBox="0 0 20 20"
                  fill="currentColor"
                >
                  <path
                    fillRule="evenodd"
                    d="M9.707 16.707a1 1 0 01-1.414 0l-6-6a1 1 0 010-1.414l6-6a1 1 0 011.414 1.414L5.414 9H17a1 1 0 110 2H5.414l4.293 4.293a1 1 0 010 1.414z"
                    clipRule="evenodd"
                  />
                </svg>
              </a>
            )}
            <h1 className="text-lg font-semibold text-gray-900 dark:text-white truncate">
              {collabState.liveTitle ?? slide.title}
            </h1>
          </div>

          {/* Center section: toolbar (only when editing) */}
          {isEditing && (
            <div className="flex items-center justify-center">
              <SlideToolbar
                revealInstance={revealInstance}
                onContentChange={handleContentChange}
                onImageUpload={handleImageUpload}
                onOpenOverview={handleOpenOverview}
                currentSlideHolder={
                  collabMode && liveOverlayLock && liveOverlayLock.state !== 'mine'
                    ? liveOverlayLock.holder.name
                    : null
                }
              />
            </div>
          )}

          {/* Right section: status + actions */}
          <div className="flex items-center gap-2 justify-end">
            <LaunchAccountLine account={launchAccount} />
            {/* Live editing: who is here, sync status, Save version */}
            {collabMode && collabActive && (
              <CollabHeaderControls
                peers={peers}
                syncStatus={syncStatus}
                onSaveVersion={
                  collabState.hasSynced && !collabState.rejected ? handleSaveVersion : null
                }
                savingVersion={versionFetcher.state !== 'idle' || versionPending}
                checkpoint={collabState.lastCheckpoint ?? liveCheckpoint}
                // Changed since: what this session saw, else what the loader knew.
                editsSince={
                  collabState.editedSinceCheckpoint ||
                  (!collabState.lastCheckpoint && Boolean(liveCheckpoint?.editsSince))
                }
              />
            )}
            {collabMode && isEditing && (
              <button
                type="button"
                onClick={handleDoneEditing}
                disabled={doneState !== 'idle'}
                className="px-3 py-1.5 text-sm bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 rounded-md hover:bg-gray-200 dark:hover:bg-gray-600 disabled:opacity-60"
              >
                {doneState === 'idle' ? 'Done' : 'Finishing…'}
              </button>
            )}
            {/* Status badges */}
            {!collabMode && isEditing && (
              <Pill hue="honey">
                {savingInFlight ? 'Saving…' : hasChanges ? 'Unsaved' : 'Editing'}
              </Pill>
            )}
            {saveSuccess && !hasChanges && !isEditing && <Pill hue="mint">Saved</Pill>}
            {saveError && (
              <Pill hue="rose" title={saveError}>
                Error
              </Pill>
            )}

            {/* Action buttons */}
            {canEdit &&
              isEditing &&
              !collabMode &&
              (hasChanges ? (
                <Popconfirm
                  title="Discard changes?"
                  description="You have unsaved changes. Discard them?"
                  onConfirm={handleDoneEditing}
                  okText="Discard"
                  cancelText="Keep editing"
                  okButtonProps={{ danger: true, className: 'btn btn-sm btn-danger' }}
                  cancelButtonProps={{ className: 'btn btn-sm' }}
                >
                  <Tooltip title="Cancel editing">
                    <button className="p-2 text-gray-700 dark:text-gray-200 bg-gray-100 dark:bg-gray-700 rounded-md hover:bg-gray-200 dark:hover:bg-gray-600">
                      <svg
                        className="w-5 h-5"
                        fill="none"
                        stroke="currentColor"
                        viewBox="0 0 24 24"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={2}
                          d="M6 18L18 6M6 6l12 12"
                        />
                      </svg>
                    </button>
                  </Tooltip>
                </Popconfirm>
              ) : (
                <Tooltip title="Cancel editing">
                  <button
                    onClick={handleDoneEditing}
                    className="p-2 text-gray-700 dark:text-gray-200 bg-gray-100 dark:bg-gray-700 rounded-md hover:bg-gray-200 dark:hover:bg-gray-600"
                  >
                    <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M6 18L18 6M6 6l12 12"
                      />
                    </svg>
                  </button>
                </Tooltip>
              ))}
            {canEdit && isEditing && !collabMode && (
              <Tooltip title={isSaving ? 'Saving...' : 'Save changes'}>
                <button
                  onClick={handleSave}
                  disabled={isSaving}
                  className="save-button p-2 rounded-md disabled:opacity-50"
                >
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M5 13l4 4L19 7"
                    />
                  </svg>
                </button>
              </Tooltip>
            )}
            {effectiveCanEdit && !isEditing && !(collabMode && collabState.rejected) && (
              <button
                onClick={handleStartEditing}
                disabled={isLoadingLatest || isFetchingLatest || wantsLiveEdit}
                className="px-3 py-1.5 text-sm bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 rounded-md hover:bg-gray-200 dark:hover:bg-gray-600"
              >
                {isLoadingLatest || isFetchingLatest || wantsLiveEdit ? 'Loading...' : 'Edit'}
              </button>
            )}
            {/* Ask Moji: in the navbar, which stays mounted across edit/view
                (RevealSlides remounts; this must not). Its container is
                portalled to <body>. */}
            {askMojiEnabled && askMojiOrigin && classroomSlug && (
              <AskMojiHost
                webappOrigin={askMojiOrigin}
                classroomSlug={classroomSlug}
                viewing={deckViewing(slide.id, askMojiSlide)}
                title={slide.title}
              />
            )}
            {/* Present button - only shown if user can present (staff only) */}
            {canPresent && (
              <Tooltip title={presentPending ? 'Saving the latest edits…' : 'Present slideshow'}>
                <a
                  href={`/${slide.id}/present`}
                  onClick={handlePresentClick}
                  aria-busy={presentPending || undefined}
                  aria-disabled={presentPending || undefined}
                  className={`p-2 bg-black text-white rounded-md hover:bg-gray-800 flex items-center justify-center ${presentPending ? 'opacity-70 cursor-progress' : ''}`}
                >
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M9.75 17L9 20l-1 1h8l-1-1-.75-3M3 13h18M5 17h14a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z"
                    />
                  </svg>
                </a>
              </Tooltip>
            )}
          </div>
        </nav>

        {/* Live editing: the room was refused */}
        {collabMode && (collabState.rejected || liveTimedOut) && (
          <CollabRejectedBanner
            reason={collabState.rejected ?? 'unavailable'}
            reloadAttempted={staleReloadAttempted}
          />
        )}

        {/* Live editing: Done while edits still wait to be written */}
        {doneState === 'ask' && (
          <LiveLeaveDialog onStay={() => setDoneState('idle')} onLeave={finishLiveDone} />
        )}

        {/* Live editing: in-app navigation while edits are still syncing */}
        {(leaveAtRisk || leaveGuardBusy) && (
          <LiveLeaveGuard isRisky={isLeaveRisky} onBusyChange={setLeaveGuardBusy} />
        )}

        {/* Preview-branch chrome (staff only — `preview` is null otherwise) */}
        {preview?.active && (
          <PreviewBar
            preview={previewChangedIds ? { ...preview, diffUrl: null } : preview}
            changedSlides={previewChangedIds?.length ?? null}
          />
        )}
        {preview?.missing && <NoPreviewNotice />}
        {/* Live decks keep it in edit mode too: an agent's pending preview is
            news while you edit, not only when you stop. */}
        {preview && !preview.active && preview.exists && (!isEditing || collabMode) && (
          <PendingPreviewBanner preview={preview} />
        )}

        {/* Saving-hold (fixes the stale-view flash): while a Save / auto-save
            commits, freeze the editor behind the SAME read-only scrim the
            chooser uses (prevents mid-save edits racing the posted snapshot)
            and show a 'Saving…' strip. Holding edit mode here — instead of
            exiting to view optimistically — is what keeps the pre-save content
            from flashing: the fetcher effect applies the committed document,
            then drops to view in one transition. Hidden once the chooser /
            reload banner takes over (they own the scrim then). Scrim below the
            strip (z-1050 < z-1100), both above the navbar (z-50). */}
        {savingInFlight && !saveMergeReport && !saveConflict && (
          <>
            <div
              className="fixed inset-0 z-[1050] bg-black/5 dark:bg-black/20 cursor-progress"
              aria-hidden="true"
              data-testid="saving-editing-block"
            />
            <div className="fixed top-14 left-0 right-0 z-[1100] shadow-lg">
              <MergeProgress label="Saving your changes…" />
            </div>
          </>
        )}

        {/* Read-only scrim while the save-merge chooser is open (S5). An
            auto-save (handleSaveContent) keeps edit mode, so without this the
            user could keep typing into the live editor while resolving — and
            Apply re-submits the ORIGINAL posted ops, then adoption remounts the
            editor from the committed document, silently discarding those edits.
            Preserving post-conflict edits across the innerHTML rebuild is not
            reliably feasible, so we take the honest fix: BLOCK editing while the
            chooser is open. The scrim sits below the chooser (z-1100) and above
            the editor; the already-posted work is safe in the ops/content refs. */}
        {saveMergeReport && !saveConflict && (
          <div
            className="fixed inset-0 z-[1050] bg-black/5 dark:bg-black/20 cursor-not-allowed"
            aria-hidden="true"
            data-testid="save-merge-editing-block"
          />
        )}

        {/* Save-merge chooser (Phase 7.5): a stale save hit true collisions —
            pick a side per slide, then re-submit the same content with the
            choices. The posted document is preserved in lastPostedContentRef
            until the resolution completes. */}
        {saveMergeReport && !saveConflict && (
          <div className="fixed top-14 left-0 right-0 z-[1100] shadow-lg">
            <ConflictPanel
              variant="save"
              units={saveMergeReport.units}
              orderConflict={saveMergeReport.orderConflict}
              autoMerged={saveMergeReport.autoMerged}
              oursSha={saveMergeReport.oursSha}
              busy={fetcher.state !== 'idle'}
              onApply={handleApplySaveResolutions}
              onDiscard={handleReloadLatest}
            />
          </div>
        )}

        {/* Save-conflict banner (Phase 4b): the deck changed under this session */}
        {saveConflict && (
          <div className="fixed top-16 left-1/2 -translate-x-1/2 z-[1100] w-[calc(100%-2rem)] max-w-xl">
            <div
              role="alert"
              className="flex items-start gap-3 rounded-lg border border-amber-300 dark:border-amber-600 bg-amber-50 dark:bg-amber-950 px-4 py-3 shadow-lg"
            >
              <div className="flex-1 text-sm text-amber-900 dark:text-amber-100">
                <div className="font-semibold">Deck changed since you opened it</div>
                <div className="mt-0.5">
                  Someone else saved a newer version. Reload to get the latest — your unsaved
                  changes here will be discarded.
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  onClick={handleReloadLatest}
                  disabled={isLoadingLatest || isFetchingLatest}
                  className="px-3 py-1.5 text-sm font-medium rounded-md bg-amber-600 text-white hover:bg-amber-700 dark:bg-amber-500 dark:text-amber-950 dark:hover:bg-amber-400 disabled:opacity-50"
                >
                  {isLoadingLatest || isFetchingLatest ? 'Reloading...' : 'Reload latest'}
                </button>
                <button
                  onClick={() => setSaveConflict(null)}
                  aria-label="Dismiss"
                  className="p-1 text-amber-700 hover:text-amber-900 dark:text-amber-300 dark:hover:text-amber-100"
                >
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M6 18L18 6M6 6l12 12"
                    />
                  </svg>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Main content area with optional properties sidebar */}
        <div className={`reveal-container ${isEditing ? 'reveal-container-with-sidebar' : ''}`}>
          {/* Flex layout for slide + notes panel */}
          <div className="reveal-editor-layout">
            {/* Slide preview area */}
            <div className="reveal-slide-area">
              {/* Key changes when entering/exiting edit mode to force full remount
                  This ensures Reveal.js reinitializes with the correct content source */}
              <RevealSlides
                ref={revealRef}
                key={
                  collabMode && isEditing
                    ? `collab-editing-${collabEditorGen}`
                    : isEditing
                      ? `editing-${editorEpoch}`
                      : 'viewing'
                }
                initialContent={displayContent}
                frames={editorFrames}
                contentOrigin={contentOrigin}
                initialError={contentError}
                canEdit={effectiveCanEdit}
                isEditing={isEditing}
                onContentChange={handleContentChange}
                onRevealReady={handleRevealReady}
                sectionEditable={collabMode && isEditing ? handleSectionEditable : undefined}
                onThemeChange={handleThemeChange}
                customThemes={customThemes}
                sharedThemes={sharedThemes}
              />
              {/* Live editing: what screen readers hear for read-only slides */}
              {collabMode && isEditing && <LockDescriptions locks={bridgeState.locks} />}
              {/* Live editing: GitHub also changed the slide being edited */}
              {collabMode &&
                isEditing &&
                currentLiveSlide &&
                bridgeState.conflicts[currentLiveSlide] && (
                  <SlideConflictNotice
                    notice={bridgeState.conflicts[currentLiveSlide]}
                    theme={bridgeState.theme}
                    onDismiss={() => bridgeRef.current?.dismissConflict(currentLiveSlide)}
                  />
                )}
              {/* Live editing: lock badge and who else is on this slide */}
              {collabMode && isEditing && (
                <SlideCollabOverlay
                  lock={liveOverlayLock}
                  peersHere={peersOnSlide}
                  agentTouch={liveAgentTouch}
                  onTakeOver={handleTakeOver}
                />
              )}
              {/* Live editing: everyone's pointer over this slide (a layer, not the deck) */}
              {collabMode && isEditing && (
                <LivePointers
                  session={collabSession}
                  reveal={revealInstance}
                  slideId={currentLiveSlide}
                  hidden={showOverview}
                />
              )}
              {/* Mount Sandpack components into .sandpack-embed elements */}
              <SandpackRenderer
                containerSelector=".reveal .slides"
                slideTheme={currentSlideTheme}
                onContentChange={isEditing ? handleContentChange : undefined}
                isEditing={isEditing}
              />
              {/* Code exercises: run in the viewer; in the editor, their dialog runs them. */}
              <CodeExerciseMounts
                deckId={slide.id}
                runner={isEditing ? null : codeExercises}
                slideTheme={currentSlideTheme}
              />
            </div>

            {/* Speaker notes panel - only shown if user has permission */}
            {/* Staff always have access; viewers (students/public) only if show_speaker_notes=true */}
            {canViewSpeakerNotes && (
              <SlideNotesPanel
                revealInstance={revealInstance}
                isCollapsed={notesCollapsed}
                onToggle={() => setNotesCollapsed(!notesCollapsed)}
                onContentChange={isEditing ? handleContentChange : undefined}
                readOnly={!isEditing}
                collabNotes={collabMode && isEditing ? collabNotes : null}
              />
            )}
          </div>
        </div>

        {/* Properties sidebar (only when editing) */}
        {isEditing && (
          <div className="properties-sidebar">
            <PropertiesPanel />
          </div>
        )}

        {/* Image resize handles (only when editing) */}
        {isEditing && <ImageResizeHandles />}

        {/* Block resize/move handles (only when editing) */}
        {isEditing && <BlockHandles />}

        {/* Orphaned Images Cleanup Modal */}
        <OrphanedImagesModal
          open={showOrphanedModal}
          images={orphanedImages}
          onClose={handleCloseOrphanedModal}
          onDelete={handleDeleteOrphanedImages}
          isDeleting={isDeletingImages}
        />

        {/* Slide Overview */}
        {showOverview && (
          <SlideOverview
            revealInstance={revealInstance}
            onClose={handleCloseOverview}
            onContentChange={handleContentChange}
            onNavigate={handleNavigateToSlide}
            collabBadges={collabMode && isEditing ? collabBadges : undefined}
            refreshKey={collabMode ? bridgeState.revision : undefined}
          />
        )}
      </div>
    </ElementSelectionProvider>
  );
}
