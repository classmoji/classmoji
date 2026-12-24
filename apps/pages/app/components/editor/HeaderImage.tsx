import { Pill } from '~/components/ui/Pill.tsx';
import React, { useState, useRef, useCallback, useEffect } from 'react';
import { useFetcher } from 'react-router';
import type { UploadCapability } from '@classmoji/services/media/router';
import useHeaderImageDrag from '~/hooks/useHeaderImageDrag.ts';
import { usePageMedia } from './media/PageMedia.tsx';
import { useCoverUpload, type LiveCoverTarget } from './media/useCoverUpload.ts';
import { bridgeTarget, buildCoverMessage } from '~/routes/$classroomSlug/embedBridge.ts';

/**
 * Header/banner image with Notion-style drag-to-reposition.
 *
 * Handles: no image (add cover button), display, upload, reposition, remove.
 * All mutations go through the route action via useFetcher.
 */
interface HeaderImageProps {
  imageUrl: string | null;
  position: number;
  editMode: boolean;
  pageId: string;
  /** Where a new cover goes (`storageTargetFor`); null routes it to the repository. */
  uploadCapability?: UploadCapability | null;
  /**
   * Live editing: every change is a write to the live document's cover
   * (`target.setCover`), and `storedUrl` is the reference it stores —
   * `imageUrl` is only the URL it is displayed with.
   */
  live?: { storedUrl: string | null; target: LiveCoverTarget } | null;
  /** A rendered preview marks the cover it changes (never a diff). */
  highlighted?: boolean;
  /**
   * The webapp's editor window draws the cover itself, behind its own chrome.
   * This then shows only the controls; the image comes back here just while it
   * is being repositioned, and its position is sent out as it moves.
   */
  hosted?: { classroomSlug: string; parentOrigin: string } | null;
  /** Absent reads as 'inset' — see `PageCoverStyle`. */
  coverStyle?: 'glass' | 'inset';
  /**
   * Offered only where the choice matters (embedded in the windowed host):
   * toggles between the host's full-bleed glass cover and the traditional
   * inset cover rendered inline.
   */
  onChangeCoverStyle?: (style: 'glass' | 'inset') => void;
  /**
   * True while the comments panel is open (or opening): the toolbar's
   * Comments button sits right over this cover, and the instant it's
   * clicked `EmbeddedFloatingToolbar` unmounts it (it returns null once
   * `panelOpen`) — the cursor, still at that same screen position, now
   * hit-tests onto the cover underneath it, which browsers treat as a real
   * hover change (re-evaluated after any layout change, not just mouse
   * movement) and fire a genuine `mouseenter` here. The page then also
   * slides left under the (still stationary) cursor as `comments.css`
   * pads `<body>` for the panel, which can trigger more of the same. No
   * debounce on the leave side can hide an entry that shouldn't have
   * happened in the first place, so this suppresses the menu outright
   * for as long as the panel is open — a small price (no hover-to-edit
   * while reading or writing comments) for never flashing.
   */
  suppressHoverMenu?: boolean;
}

const HeaderImage = ({
  imageUrl,
  position,
  editMode,
  pageId: _pageId,
  uploadCapability = null,
  live = null,
  highlighted = false,
  hosted = null,
  coverStyle = 'inset',
  onChangeCoverStyle,
  suppressHoverMenu = false,
}: HeaderImageProps) => {
  const [isHovering, setIsHovering] = useState(false);
  const [isRepositioning, setIsRepositioning] = useState(false);
  const [localPosition, setLocalPosition] = useState(position);
  const hoverHideTimer = useRef<number | null>(null);
  const cancelHoverHide = useCallback(() => {
    if (hoverHideTimer.current) window.clearTimeout(hoverHideTimer.current);
    hoverHideTimer.current = null;
  }, []);
  useEffect(() => cancelHoverHide, [cancelHoverHide]);

  const containerRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const fetcher = useFetcher();
  const media = usePageMedia();
  // Uploads through the storage router, and owns this fetcher's failure toast
  // (the 409 "page changed — try again" from the cover CAS write included).
  const cover = useCoverUpload(fetcher, uploadCapability, live?.target ?? null);
  const positionBeforeReposition = useRef(position);

  // Sync localPosition when prop changes (e.g. after save + revalidation)
  // but not while actively repositioning
  const lastPropPosition = useRef(position);
  if (position !== lastPropPosition.current && !isRepositioning) {
    lastPropPosition.current = position;
    setLocalPosition(position);
  }

  const { handleMouseDown, handleTouchStart } = useHeaderImageDrag({
    position: localPosition,
    onPositionChange: setLocalPosition,
    enabled: isRepositioning,
    containerRef,
  });

  // While repositioning, the host's copy follows the drag.
  useEffect(() => {
    if (!hosted || !isRepositioning || typeof window === 'undefined') return;
    if (window.parent === window) return;
    const target = bridgeTarget(hosted.parentOrigin);
    if (!target) return;
    window.parent.postMessage(
      buildCoverMessage({
        classroomSlug: hosted.classroomSlug,
        pageId: _pageId,
        url: imageUrl,
        position: localPosition,
      }),
      target
    );
  }, [hosted, isRepositioning, localPosition, imageUrl, _pageId]);

  const handleFileSelect = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      // Reset input so same file can be re-selected
      if (fileInputRef.current) fileInputRef.current.value = '';
      if (file) cover.upload(file);
    },
    [cover]
  );

  const handleStartReposition = useCallback(() => {
    positionBeforeReposition.current = localPosition;
    setIsRepositioning(true);
  }, [localPosition]);

  const handleSavePosition = useCallback(() => {
    setIsRepositioning(false);
    if (live) {
      if (live.storedUrl) {
        live.target.setCover({ url: live.storedUrl, position: localPosition, style: coverStyle });
      }
      return;
    }
    fetcher.submit(
      { intent: 'set-header-image', url: imageUrl, position: localPosition, style: coverStyle },
      { method: 'POST', encType: 'application/json' }
    );
  }, [fetcher, imageUrl, localPosition, live, coverStyle]);

  const handleCancelReposition = useCallback(() => {
    setLocalPosition(positionBeforeReposition.current);
    setIsRepositioning(false);
    // The host's copy followed the drag: put it back.
    const target = hosted ? bridgeTarget(hosted.parentOrigin) : null;
    if (hosted && target && window.parent !== window) {
      window.parent.postMessage(
        buildCoverMessage({
          classroomSlug: hosted.classroomSlug,
          pageId: _pageId,
          url: imageUrl,
          position: positionBeforeReposition.current,
        }),
        target
      );
    }
  }, [hosted, imageUrl, _pageId]);

  const handleRemove = useCallback(() => {
    if (live) {
      live.target.setCover(null);
      return;
    }
    fetcher.submit(
      { intent: 'set-header-image', url: null, position: 50 },
      { method: 'POST', encType: 'application/json' }
    );
  }, [fetcher, live]);

  const handleAddCover = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const handleChangeCover = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  // An image the classroom already stores in media, as the cover. The stored
  // cover is the `media://` reference; the loader signs it like any other.
  const handleChooseFromMedia = useCallback(async () => {
    const item = await media.choose('IMAGE');
    if (!item) return;
    if (live) {
      // `choose` has already fetched the display URL for the reference.
      live.target.setCover({ url: item.ref, position: 50, style: coverStyle });
      return;
    }
    fetcher.submit(
      { intent: 'set-header-image', url: item.ref, position: 50, style: coverStyle },
      { method: 'POST', encType: 'application/json' }
    );
  }, [fetcher, media, live, coverStyle]);

  // Hidden file input (shared by add + change)
  const fileInput = (
    <input
      ref={fileInputRef}
      type="file"
      accept="image/*"
      onChange={handleFileSelect}
      className="hidden"
    />
  );

  // --- No image ---
  if (!imageUrl) {
    if (!editMode) return null;

    const uploading = fetcher.state !== 'idle' || cover.uploading;

    // Edit mode: "Add cover" button with upload spinner (editor chrome: no
    // click burst)
    return (
      <div className="w-full flex justify-center py-1.5" data-no-burst="">
        {fileInput}
        {uploading ? (
          <div className="flex items-center gap-2 px-3 py-1 text-sm text-gray-500 dark:text-gray-400">
            <div className="w-4 h-4 border-2 border-gray-400 border-t-transparent rounded-full animate-spin" />
            <span>Uploading...</span>
          </div>
        ) : (
          <button
            type="button"
            onClick={handleAddCover}
            className="
              px-3 py-1 text-sm text-gray-500 dark:text-gray-400
              hover:bg-gray-100 dark:hover:bg-gray-800
              rounded-md transition-colors
            "
          >
            Add cover
          </button>
        )}
      </div>
    );
  }

  // --- Has image ---
  const isBusy = fetcher.state !== 'idle' || cover.uploading;

  // The host draws the image: keep the controls, as a quiet row. (A reader sees
  // nothing here.) Repositioning falls through to the image below.
  if (hosted && !isRepositioning) {
    if (!editMode) return null;
    return (
      <div
        className="hosted-cover-row flex w-full items-center justify-center gap-1 py-1.5 text-sm"
        data-no-burst=""
      >
        {fileInput}
        {isBusy ? (
          <div className="flex items-center gap-2 px-3 py-1">
            <div className="w-4 h-4 border-2 border-gray-400 border-t-transparent rounded-full animate-spin" />
            <span>Uploading...</span>
          </div>
        ) : (
          <>
            <button type="button" onClick={handleChangeCover} className="hosted-cover-btn">
              Change cover
            </button>
            {media.canUseMedia && (
              <button type="button" onClick={handleChooseFromMedia} className="hosted-cover-btn">
                Choose from media
              </button>
            )}
            <button type="button" onClick={handleStartReposition} className="hosted-cover-btn">
              Reposition
            </button>
            {onChangeCoverStyle && (
              <button
                type="button"
                onClick={() => onChangeCoverStyle(coverStyle === 'inset' ? 'glass' : 'inset')}
                className="hosted-cover-btn"
              >
                {coverStyle === 'inset' ? 'Glass' : 'Inset'}
              </button>
            )}
            <button type="button" onClick={handleRemove} className="hosted-cover-btn">
              Remove
            </button>
          </>
        )}
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className="page-header-image relative w-full overflow-hidden"
      // Its edit controls are editor chrome: no click burst.
      data-no-burst={editMode ? '' : undefined}
      style={{
        backgroundImage: `url(${imageUrl})`,
        backgroundPosition: `center ${localPosition}%`,
      }}
      onMouseEnter={() => {
        if (isRepositioning || suppressHoverMenu) return;
        cancelHoverHide();
        setIsHovering(true);
      }}
      onMouseLeave={() => {
        if (isRepositioning) return;
        // Debounced, not immediate: clicking a control that sits over this
        // cover (the comments toggle, inside its band) slides something else
        // — the comments panel — over this same spot a moment later. The
        // browser then hands hover to that now-topmost element and fires a
        // real `mouseleave` here, even though the pointer never moved; an
        // immediate hide reads as the menu flashing off right on the click.
        // A short delay lets a hand-off like that settle unnoticed, while a
        // genuine mouse-away still hides it almost as fast.
        cancelHoverHide();
        hoverHideTimer.current = window.setTimeout(() => setIsHovering(false), 160);
      }}
      onMouseDown={isRepositioning ? handleMouseDown : undefined}
      onTouchStart={isRepositioning ? handleTouchStart : undefined}
    >
      {fileInput}

      {highlighted && (
        <div
          data-testid="preview-cover-changed"
          className="pointer-events-none absolute inset-0 z-10 shadow-[inset_0_0_0_3px_rgb(245,158,11)] dark:shadow-[inset_0_0_0_3px_rgb(251,191,36)]"
        >
          {/* On a solid ground: a dark-mode pill is see-through, and this sits on a picture. */}
          <span className="absolute left-3 top-3 inline-flex rounded-full bg-white dark:bg-gray-800">
            <Pill hue="amber">Cover changed</Pill>
          </span>
        </div>
      )}

      {/* Uploading spinner overlay */}
      {isBusy && (
        <div className="absolute inset-0 bg-black/40 flex items-center justify-center z-20">
          <div className="w-8 h-8 border-3 border-white border-t-transparent rounded-full animate-spin" />
        </div>
      )}

      {/* Repositioning mode overlay */}
      {editMode && isRepositioning && !isBusy && (
        <div
          className="absolute inset-0 bg-black/30 flex flex-col items-center justify-center z-10"
          style={{ cursor: 'ns-resize' }}
        >
          <span className="text-white text-sm font-medium mb-3 select-none pointer-events-none">
            Drag image to reposition
          </span>
          <div className="flex gap-2 pointer-events-auto">
            <button type="button" onClick={handleSavePosition} className="header-image-btn">
              Save position
            </button>
            <button type="button" onClick={handleCancelReposition} className="header-image-btn">
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Hover controls (edit mode, not repositioning). Gated on
          `suppressHoverMenu` directly, not just on the entry handler above:
          a real hover from before the panel opened could already have
          `isHovering` true, and this is the one check that can never race a
          browser-internal hover re-evaluation. */}
      {editMode && isHovering && !isRepositioning && !isBusy && !suppressHoverMenu && (
        <div className="absolute inset-0 bg-black/10 flex items-center justify-center gap-2 z-10">
          <button type="button" onClick={handleChangeCover} className="header-image-btn">
            Change cover
          </button>
          {media.canUseMedia && (
            <button type="button" onClick={handleChooseFromMedia} className="header-image-btn">
              Choose from media
            </button>
          )}
          <button type="button" onClick={handleStartReposition} className="header-image-btn">
            Reposition
          </button>
          {onChangeCoverStyle && (
            <button
              type="button"
              onClick={() => onChangeCoverStyle(coverStyle === 'inset' ? 'glass' : 'inset')}
              className="header-image-btn"
            >
              {coverStyle === 'inset' ? 'Glass' : 'Inset'}
            </button>
          )}
          <button type="button" onClick={handleRemove} className="header-image-btn">
            Remove
          </button>
        </div>
      )}
    </div>
  );
};

export default HeaderImage;
