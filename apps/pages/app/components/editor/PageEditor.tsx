import React, {
  useCallback,
  useEffect,
  useMemo,
  useImperativeHandle,
  useRef,
  useState,
  forwardRef,
} from 'react';
import {
  useCreateBlockNote,
  SuggestionMenuController,
  getDefaultReactSlashMenuItems,
  FormattingToolbarController,
  SideMenu,
  FilePanelController,
  DragHandleButton,
  DragHandleMenu,
  RemoveBlockItem,
  BlockColorsItem,
} from '@blocknote/react';
import { BlockNoteView } from '@blocknote/mantine';
import { syntaxHighlighter } from '@blocknote/code-block';
import { filterSuggestionItems } from '@blocknote/core/extensions';
import { en as defaultLocale } from '@blocknote/core/locales';
import {
  multiColumnDropCursor,
  getMultiColumnSlashMenuItems,
  locales as multiColumnLocales,
} from '@blocknote/xl-multi-column';
import { toast } from 'react-toastify';
import { withCollaboration } from '@blocknote/core/yjs';
import type * as Y from 'yjs';
import type { Awareness } from 'y-protocols/awareness';
import { FRAGMENT } from '@classmoji/page-schema/constants';
import type { CollabUser } from '@classmoji/collab';
import { canRun } from '@classmoji/ui-components/code-exercise';
import { useReaderSurface } from '~/components/reader/readerSurface.ts';
import { drawableBlocks } from '~/utils/drawableBlocks.ts';
import type { CodeExerciseEditorAccess } from './codeExerciseSave.ts';
import { kindOfFilename, type UploadCapability } from '@classmoji/services/media/router';

import {
  customSlashMenuItems,
  type PageBlockEditor,
  type PageBlockInsertions,
} from './blocks/index.tsx';
import { editingSchema } from './blocks/editingSchema.ts';
import { arrangeSlashMenuItems } from './slashMenuOrder.ts';
import { AGENT_CURSOR_LABEL_CSS, renderLiveCursor } from './collab/liveCursor.ts';
import { reviveUndoManager, yUndoManagerOf } from './collab/yUndo.ts';
import { ReplaceUrlItem, RemoveProfileImageItem } from './ReplaceUrlItem.tsx';
import {
  CheckableBadgeYield,
  CheckableSectionItem,
  PersonalCheckListItem,
} from './CheckableSectionItem.tsx';
import { DoneChips } from './DoneChips.tsx';
import { StepSectionItem } from './StepSectionItem.tsx';
import { useEditorStepStyles } from '~/hooks/useStepStyles.ts';
import { AddBlockButton } from './AddBlockButton.tsx';
import { AlignedSideMenuController } from './AlignedSideMenuController.tsx';
import { SectionStatsContext } from '~/hooks/useSectionStats.ts';
import { pageCommentsExtension } from '~/components/comments/commentsPlugin.ts';
import { CommentsHost } from '~/components/comments/CommentsHost.tsx';
import type { CommentsBridge } from '~/components/comments/commentsBridge.ts';
import type { SectionStats } from '~/hooks/useReaderSections.tsx';
import { AssetSrcSetContext, NO_SRC_SETS, type AssetSrcSets } from '~/hooks/useAssetSrcSets.ts';
import {
  AssetDisplayUrlContext,
  IDENTITY_DISPLAY_URL,
  type DisplayUrlLookup,
} from '~/hooks/useAssetDisplayUrl.ts';
import { MediaFilePanel } from './media/MediaFilePanel.tsx';
import { usePageMedia } from './media/PageMedia.tsx';
import { fetchMediaDisplayUrl } from './media/mediaDisplayUrl.ts';
import { sendToMedia } from './media/mediaUpload.ts';
import {
  UploadRefused,
  UploadReroute,
  actionFailureMessage,
  placeUpload,
  unfinishedUploadReset,
  type ActionFailure,
  type UploadPorts,
} from './media/uploadRouting.ts';
import { TermRenderContext, type TermRenderValue } from '~/components/lexicon/termRender.ts';
import type { EditorLexicon } from '~/components/lexicon/types.ts';
import {
  LexiconEditorContext,
  useLexiconEditorState,
} from '~/components/lexicon/editor/lexiconEditorContext.ts';
import { PageFormattingToolbar } from '~/components/lexicon/editor/PageFormattingToolbar.tsx';
import { LexiconEditorLayer } from '~/components/lexicon/editor/LexiconEditorLayer.tsx';
import { termPasteExtension } from '~/components/lexicon/editor/termPaste.ts';
import {
  useStaleTermRecovery,
  type RecoverUnknownTerms,
} from '~/components/lexicon/editor/staleTerms.tsx';

import '~/styles/page-sections.css';
import '~/styles/lexicon.css';

/** A repository upload refused with nothing more specific to say. */
const UPLOAD_FAILED = 'The upload could not finish. Try again.';

// Custom drag handle menu — extends default with block-specific actions
const CustomDragHandleMenu = () => (
  <DragHandleMenu>
    <RemoveBlockItem>Delete</RemoveBlockItem>
    <BlockColorsItem>Colors</BlockColorsItem>
    <ReplaceUrlItem>Replace URL</ReplaceUrlItem>
    <RemoveProfileImageItem>Remove Image</RemoveProfileImageItem>
    <CheckableSectionItem />
    <StepSectionItem />
    <PersonalCheckListItem />
  </DragHandleMenu>
);

/**
 * The side menu: our + button and the drag handle with the menu above. A
 * component of its own, handed to the controller by reference: one written
 * inline in the editor's render is a new type on every render, so React
 * rebuilt the + button, the handle and an open menu each time. In a live
 * classroom the editor re-renders on every awareness change, including the
 * one a click on the handle causes as it takes focus from the text, so the
 * first click was lost and a collaborator's caret move closed the menu.
 */
const PageSideMenu = () => (
  <SideMenu>
    {/* Ours: the click is the button's, not only the icon's. */}
    <AddBlockButton />
    <DragHandleButton dragHandleMenu={CustomDragHandleMenu} />
  </SideMenu>
);

/** What the page route can ask of a mounted editor. */
export interface PageEditorHandle {
  getContent: () => unknown;
  getMarkdown?: () => string;
  /**
   * After a save refused for a term mark: find the words this save marks,
   * against the save baseline given (failing those, every word), with a term
   * no longer in the class's lexicon and ask whether to unmark them
   * (`useStaleTermRecovery`). `removed` means save again.
   */
  recoverUnknownTerms?: RecoverUnknownTerms;
  /** Where the code exercise dialog saves; null while the page is not editable. */
  codeExercises: () => CodeExerciseEditorAccess | null;
}

/**
 * The live document an editor binds to, in a classroom that edits pages live.
 * Made once per room by `useCollabSession` and handed in already synced.
 */
export interface PageEditorCollab {
  doc: Y.Doc;
  provider: { awareness: Awareness | null };
  user: CollabUser;
}

/**
 * PageEditor — the main BlockNote-powered page editor.
 *
 * Wraps BlockNote with:
 * - Custom schema (all custom blocks including pageLink)
 * - File upload through the storage router: the course repository via
 *   /api/upload, or media via the multipart routes on /api/media
 * - Custom slash menu items
 * - Dark mode support
 *
 * Exposes `getContent()` via ref for the parent to trigger saves.
 */
interface PageEditorProps {
  initialContent: unknown;
  pageId: string;
  darkMode: boolean;
  /**
   * Stored reference → signed display URL. Blocks keep the reference; BlockNote
   * is handed the signed URL through `resolveFileUrl` at paint time only.
   */
  resolveFileUrl?: (url: string) => Promise<string>;
  /**
   * Responsive candidates, keyed by the STORED reference. Handed to the image
   * and profile blocks through context rather than through the editor, because
   * `resolveFileUrl` returns one string and has no room for a second value.
   */
  srcSets?: AssetSrcSets;
  /**
   * The same map as `resolveFileUrl`, read synchronously. Custom blocks call it
   * during render so the signed URL is in `src` on the FIRST commit — an
   * effect-time swap paints the bare stored path, and the browser fetches it.
   */
  displayUrl?: DisplayUrlLookup;
  /** Called after an upload with the ref that was stored and the URL to show it with. */
  onAssetUploaded?: (ref: string, displayUrl: string | null) => void;
  onChange?: (document: unknown) => void;
  /**
   * Fired once after mount with the editor's NORMALIZED document
   * (`editor.document`). The parent uses this as its diff-at-save baseline so
   * both diff sides share BlockNote's normalization (no phantom updates).
   */
  onReady?: (document: unknown) => void;
  /** When false, the editor is read-only (e.g. while a save-merge chooser is open). */
  editable?: boolean;
  /**
   * Where this classroom's uploads can go (`storageTargetFor`). Null when the
   * loader could not work it out: uploads then go to the repository within its
   * cap, and the server still redirects a file that belongs in media.
   */
  uploadCapability?: UploadCapability | null;
  /**
   * Live editing: bind to this document instead of `initialContent`. The
   * blocks live in the doc's `FRAGMENT`, peers' cursors come through the
   * provider's awareness, and undo/redo is Yjs's, per user. Must not change
   * for a mounted editor — the parent keys the editor on the room.
   */
  collab?: PageEditorCollab | null;
  /**
   * Counts for the locked sections' and checkable headings' chips
   * (`sectionStats` from the loader, OWNER/TEACHER only). Null: no chips.
   */
  sectionStats?: SectionStats | null;
  /**
   * Page comments (`usePageCommentsController` in the route): highlights and
   * bubbles as decorations (never in the document), the selection and block
   * buttons. None: no comment UI.
   */
  comments?: CommentsBridge | null;
  /**
   * The embed's scroll bridge, for `CommentsHost`'s click-to-focus when the
   * host (not this document) owns scrolling — see the matching props on
   * `BlockNoteViewer`/`CommentsHost`. Omitted outside an auto-height embed:
   * a click there still scrolls, just within this document's own viewport.
   */
  classroomSlug?: string;
  embedParentOrigin?: string | null;
  viewportTracking?: boolean;
  /**
   * The class's lexicon (`lexicon` from the loader, staff editors only): its
   * terms draw underlined, and with `canDefine` the toolbar gets Define and a
   * marked term its menu. None: terms draw as plain text and nothing defines.
   */
  lexicon?: EditorLexicon | null;
}

const PageEditor = forwardRef(function PageEditor(
  {
    initialContent,
    pageId,
    darkMode,
    onChange,
    onReady,
    editable = true,
    resolveFileUrl,
    srcSets,
    displayUrl,
    onAssetUploaded,
    uploadCapability = null,
    collab = null,
    sectionStats = null,
    comments = null,
    classroomSlug,
    embedParentOrigin = null,
    viewportTracking = false,
    lexicon = null,
  }: PageEditorProps,
  ref: React.Ref<PageEditorHandle>
) {
  const media = usePageMedia();
  const classroomId = media.classroomId;
  // Read at upload time for the same reason as the capability below.
  const mediaRef = useRef(media);
  mediaRef.current = media;
  // Read at upload time, not captured: BlockNote holds the `uploadFile` it was
  // created with for the editor's whole life, and every loader revalidation
  // (each save) hands down a fresher capability — the quota left, a classroom
  // that has since gone Pro.
  const capabilityRef = useRef(uploadCapability);
  capabilityRef.current = uploadCapability;
  // `uploadFile` is handed to BlockNote once, at creation, so it reads the
  // editor through a ref rather than closing over a value that does not exist
  // yet.
  const editorRef = useRef<PageBlockEditor | null>(null);

  // Upload handler — BlockNote's `uploadFile`, and the video block's Upload
  // button. The storage router decides where the file goes (`placeUpload`):
  //
  //   - repo  → POST /api/upload?pageId=…, which answers with the repo path;
  //   - media → a multipart upload straight to storage over /api/media, which
  //             answers with `media://{id}`.
  //
  // A video headed for media first asks the uploader for its three options
  // (Upload / Cancel); a cancel sends nothing and says nothing.
  //
  // Either way what goes INTO the block is the reference that keeps following
  // the file — a repo path or `media://{id}` — and never a signed URL: that
  // only ever goes into the display map, so a save can never commit it.
  //
  // A refusal is TOASTED before it is thrown: BlockNote's upload tab catches
  // the error and shows its own generic "Upload failed", so the sentence that
  // says why (the size cap, a type the classroom does not accept, a full
  // quota) would otherwise never reach the person.
  const uploadFile = useCallback(
    async (file: File, blockId?: string) => {
      const ports: UploadPorts = {
        // The page travels in the query string so the server can authorize
        // before it reads the body.
        async toRepo(repoFile) {
          const formData = new FormData();
          formData.append('file', repoFile);
          const response = await fetch(`/api/upload?pageId=${encodeURIComponent(pageId)}`, {
            method: 'POST',
            body: formData,
          });
          if (!response.ok) {
            const body = (await response.json().catch(() => null)) as ActionFailure | null;
            // The capability was stale: this file belongs in media.
            if (response.status === 409 && body?.error === 'USE_MEDIA') {
              throw new UploadReroute('media');
            }
            // The route's sentence (`message` when it sent a code with it,
            // e.g. a locked classroom), never the bare code.
            throw new UploadRefused(actionFailureMessage(body) ?? UPLOAD_FAILED);
          }
          const result = await response.json();
          return { ref: result.url, displayUrl: result.displayUrl ?? null };
        },

        async toMedia(mediaFile, options) {
          // Progress, destination and room left are the toast's; the
          // failures come back as the routing errors `placeUpload` follows.
          const { ref } = await sendToMedia({
            file: mediaFile,
            classroomId,
            options,
            capability: capabilityRef.current,
          });
          return { ref, displayUrl: await fetchMediaDisplayUrl(pageId, ref) };
        },

        // A video bound for media is set up by the uploader, in the same
        // three-option dialog every other surface shows, before it is sent.
        askVideoOptions: videoFile => mediaRef.current.askVideoOptions(videoFile),
      };

      let placed;
      try {
        placed = await placeUpload(file, capabilityRef.current, ports);
      } catch (error) {
        // A block BlockNote inserted for a dropped or pasted file already
        // carries the file's name; it goes back to a plain empty block.
        const editor = editorRef.current;
        const reset = blockId ? unfinishedUploadReset(editor?.getBlock(blockId)) : null;
        if (editor && blockId && reset) {
          try {
            editor.updateBlock(blockId, reset as Parameters<PageBlockEditor['updateBlock']>[1]);
          } catch {
            // The block was deleted while the upload ran; nothing to reset.
          }
        }
        if (error instanceof UploadRefused) toast.error(error.message);
        throw error;
      }

      // The display URL goes into the map BEFORE the block gets the reference,
      // so the render that first sees the reference already has its URL.
      onAssetUploaded?.(placed.ref, placed.displayUrl);

      // A video dropped on the page, or uploaded through a generic file
      // block, becomes a video block: BlockNote makes a `file` block for any
      // type no block in the schema claims, and a lecture shown as a filename
      // is not what anyone dropping one meant.
      if (blockId && kindOfFilename(file.name) === 'VIDEO') {
        const block = editorRef.current?.getBlock(blockId);
        if (block?.type === 'file') {
          return { type: 'video', props: { url: placed.ref } };
        }
      }
      return placed.ref;
    },
    [pageId, onAssetUploaded, classroomId]
  );
  // Stored blocks as the editing schema can build them (drawableBlocks),
  // once per content. The editor's save baseline is the document it opens
  // with, so this alone marks nothing unsaved.
  const typedInitialContent = useMemo(
    () =>
      Array.isArray(initialContent) && initialContent.length > 0
        ? (drawableBlocks(initialContent) as PageBlockInsertions)
        : undefined,
    [initialContent]
  );

  // Paste and drop keep a term mark only for the class's loaded terms or an
  // id this editor's document has held (termPaste.ts). The loaded ids are
  // read at each paste: the editor is made once, the terms change after.
  const knownTermIds = useRef<ReadonlySet<string>>(new Set((lexicon?.terms ?? []).map(t => t.id)));
  const termPaste = useMemo(
    () => termPasteExtension(id => typeof id === 'string' && knownTermIds.current.has(id)),
    []
  );

  // The options both modes share.
  const baseOptions = {
    // The shared schema with BlockNote's React file and audio blocks, whose
    // "Loading..." ends when a refused upload does (see editingSchema.ts).
    schema: editingSchema,
    uploadFile,
    // The one place a stored reference becomes a signed URL. BlockNote calls
    // it per file block at render; the document it saves back is untouched.
    ...(resolveFileUrl ? { resolveFileUrl } : {}),
    dropCursor: multiColumnDropCursor,
    dictionary: { ...defaultLocale, multi_column: multiColumnLocales.en },
    // Shiki highlighting for code blocks (github-light/github-dark). Up to
    // BlockNote 0.46 it came with the code block's options; 0.55 makes it an
    // editor extension. Page comments draw decorations only (nothing without
    // threads, and never a change to the document).
    extensions: [syntaxHighlighter, pageCommentsExtension(), termPaste],
    // BlockNote 0.55's behaviour, kept: the side menu also shows for a block
    // while the pointer is up to 250px left or right of the editor (0.56 cut
    // that to the editor itself), and Mod+A selects the whole document at once
    // (0.56 selects the current block first).
    sideMenu: { hoverMargin: 250 },
    selectAllBehavior: 'document' as const,
  };

  // Create the BlockNote editor with multi-column drop cursor + dictionary.
  //
  // Live: the document is the room's — never `initialContent` (the provider
  // has already synced it into `collab.doc`). `withCollaboration` swaps
  // ProseMirror's history for Yjs's undo manager, so undo only undoes this
  // user's edits. Rebuilt only for a new document: anything else (a new
  // `onChange` identity) would bind a second editor to the same fragment.
  const editor = useCreateBlockNote(
    collab
      ? withCollaboration({
          ...baseOptions,
          collaboration: {
            provider: collab.provider as { awareness?: Awareness },
            fragment: collab.doc.getXmlFragment(FRAGMENT),
            user: { id: collab.user.id, name: collab.user.name, color: collab.user.color },
            // A person's name tag shows while they move or type; an agent's
            // stays for as long as it is present (liveCursor.ts).
            showCursorLabels: 'activity',
            renderCursor: user => renderLiveCursor(user),
          },
        })
      : { ...baseOptions, initialContent: typedInitialContent },
    collab ? [collab.doc] : [onChange]
  );

  editorRef.current = editor;

  // The lexicon: which term ids resolve (their marks draw underlined), and
  // the Define controls' state.
  const lexiconEditor = useLexiconEditorState(lexicon, pageId);
  const staleTerms = useStaleTermRecovery(editor, lexiconEditor.refresh);

  // Expose getContent() to parent via ref
  useImperativeHandle(
    ref,
    () => ({
      getContent: () => editor.document,
      // Plain text a person can paste anywhere (lossy by design).
      getMarkdown: () => editor.blocksToMarkdownLossy(editor.document),
      recoverUnknownTerms: staleTerms.recover,
      codeExercises: () =>
        editable
          ? {
              getBlock: id => editor.getBlock(id),
              updateBlock: (id, update) => editor.updateBlock(id, update),
            }
          : null,
    }),
    [editor, staleTerms.recover, editable]
  );

  // Baseline capture (P2): hand the parent this editor's normalized document
  // once, right after mount. Runs again for a remounted instance (the parent
  // remounts via `key` on merged adoption), so the baseline tracks the
  // adopted document. `editor` is stable; onReady reads refs only.
  useEffect(() => {
    onReady?.(editor.document);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- fire once per editor instance
  }, [editor]);

  // Live: undo keeps recording after BlockNote remounts the view (StrictMode,
  // a change of `editable`, a plugin reconfigure), which destroys
  // y-prosemirror's UndoManager. Revived now (this effect runs after the
  // child's mount ref) and after every later mount.
  const live = Boolean(collab);
  useEffect(() => {
    if (!live) return;
    const revive = () => {
      reviveUndoManager(yUndoManagerOf(editor.prosemirrorState as never));
    };
    revive();
    return editor.onMount(revive);
  }, [editor, live]);

  const [container, setContainer] = useState<HTMLDivElement | null>(null);

  // The circles and lines of any step headings, read off the live document.
  const stepCss = useEditorStepStyles(editor as never);

  useEffect(() => {
    knownTermIds.current = new Set(Object.keys(lexiconEditor.terms));
  }, [lexiconEditor.terms]);
  const termRender = useMemo<TermRenderValue>(
    () => ({ mode: 'editor', terms: lexiconEditor.terms }),
    [lexiconEditor.terms]
  );

  const sectionStatsValue = useMemo(
    () => ({ pageId, stats: sectionStats }),
    [pageId, sectionStats]
  );

  // A code exercise is offered only where it would run.
  const offerExercises = canRun(useReaderSurface().codeExercises?.runner ?? null);

  // Slash menu: default + multi-column + custom blocks
  const getAllSlashMenuItems = useMemo(() => {
    return (editor: PageBlockEditor) => {
      const items = [...getDefaultReactSlashMenuItems(editor)];
      try {
        items.push(...getMultiColumnSlashMenuItems(editor));
      } catch (e) {
        console.error('[PageEditor] getMultiColumnSlashMenuItems failed:', e);
      }

      // Remove default blocks that we're replacing with custom versions
      const blocksToRemove = ['Divider', 'Video'];
      const filteredItems = items.filter(item => !blocksToRemove.includes(item.title));

      // Override default block groups for better organization
      filteredItems.forEach(item => {
        // Move Code Block from "Advanced" to "Code"
        if (item.title === 'Code Block' || item.title === 'Code') {
          item.group = 'Code';
        }
        // Move regular headings to "Headings" group (H1-H6, but not Toggle Headings)
        if (item.title?.includes('Heading') && !item.title?.includes('Toggle')) {
          item.group = 'Headings';
        }
        // Move all lists to "Lists" group (but not Toggle List)
        if (item.title?.includes('List') && !item.title?.includes('Toggle')) {
          item.group = 'Lists';
        }
      });

      // Add custom blocks
      const customItems = customSlashMenuItems.filter(item => offerExercises || !item.codeExercise);
      const allItems: Array<(typeof filteredItems)[number] & { placeAfter?: string }> = [
        ...filteredItems,
        ...customItems.map(item => ({
          title: item.title,
          subtext: item.subtext,
          aliases: item.aliases,
          group: item.group,
          placeAfter: item.placeAfter,
          // A custom item's own key, so another can be listed after it.
          key: item.key,
          icon: item.icon,
          onItemClick: () => item.onItemClick(editor),
        })),
      ];

      // Groups kept together in a fixed order; the checkable headings right
      // after their plain counterparts.
      return arrangeSlashMenuItems(allItems);
    };
  }, [offerExercises]);

  return (
    // `position: relative` makes this wrapper the containing block of
    // BlockNote's floating UI (side menu, drag-handle menu, slash menu,
    // toolbars), which portals into the editor's container and is positioned
    // absolutely. Without it their containing block is the page itself, so the
    // scrolling content column is not one of their clipping ancestors and
    // floating-ui measures room against the whole window: the drag-handle menu
    // opened to the left of the handle, under the fixed sidebar. With it the
    // column bounds them, and a menu with no room on one side flips to the
    // other (the drag-handle menu opens to the right).
    // `data-no-burst`: an editing surface, so neither its blocks nor that
    // floating UI (portalled in here) give the click burst.
    <div
      className="page-editor"
      style={{ position: 'relative' }}
      ref={setContainer}
      data-no-burst=""
    >
      {comments ? (
        <CommentsHost
          editor={editor}
          bridge={comments}
          container={container}
          classroomSlug={classroomSlug}
          embedParentOrigin={embedParentOrigin}
          viewportTracking={viewportTracking}
        />
      ) : null}
      {stepCss ? <style data-testid="step-styles">{stepCss}</style> : null}
      <style>{`
        /* Editing chrome only. How a block looks (its size, line height,
           callout card, divider rule) lives in blocknote-overrides.css, which
           the read-only viewer and the class site load too, so the editor
           shows what students see. Block rules kept here reached the editor
           alone: it once drew text at 1.6 to the readers' 1.5, and only it
           had the callout card and a visible divider. */
        /* A live caret beside a block with no text (an image, a divider):
           it marks the block's top-left corner instead of adding a line
           under it. */
        .page-editor .bn-block:has(> .bn-collaboration-cursor__base) {
          position: relative;
        }
        .page-editor .bn-block > .bn-collaboration-cursor__base {
          position: absolute;
          top: 0;
          left: 0;
        }
        ${AGENT_CURSOR_LABEL_CSS}
      `}</style>
      {/* Above the view, not inside it: BlockNote portals every block render
          into this tree (its own file blocks read their dictionary the same
          way), so a provider here is what the image and profile blocks see. */}
      <LexiconEditorContext.Provider value={lexiconEditor}>
      <TermRenderContext.Provider value={termRender}>
      <AssetSrcSetContext.Provider value={srcSets ?? NO_SRC_SETS}>
        <AssetDisplayUrlContext.Provider value={displayUrl ?? IDENTITY_DISPLAY_URL}>
          <SectionStatsContext.Provider value={sectionStatsValue}>
            <BlockNoteView
              editor={editor}
              editable={editable}
              theme={darkMode ? 'dark' : 'light'}
              slashMenu={false}
              formattingToolbar={false}
              sideMenu={false}
              filePanel={false}
              onChange={() => onChange?.(editor.document)}
            >
              {/* By reference (see PageSideMenu): never a component written inline. */}
              <AlignedSideMenuController sideMenu={PageSideMenu} />
              {/* The toolbar (BlockNote's, plus the lexicon's Define), by reference: a component written inline here
                  (`formattingToolbar={() => <FormattingToolbar />}`) is a new type on
                  every render of this editor, and in a live classroom the editor
                  re-renders as the click on a toolbar control blurs it, so React
                  rebuilt the toolbar between pointer down and up and it closed. */}
              <FormattingToolbarController formattingToolbar={PageFormattingToolbar} />
              {/* BlockNote's file panel plus a Media tab for file and audio blocks. */}
              <FilePanelController filePanel={MediaFilePanel} />
              <SuggestionMenuController
                triggerCharacter="/"
                getItems={async query => filterSuggestionItems(getAllSlashMenuItems(editor), query)}
              />
              <CheckableBadgeYield />
              <DoneChips editor={editor} />
            </BlockNoteView>
            {editable ? <LexiconEditorLayer editor={editor} container={container} /> : null}
            {staleTerms.dialog}
          </SectionStatsContext.Provider>
        </AssetDisplayUrlContext.Provider>
      </AssetSrcSetContext.Provider>
      </TermRenderContext.Provider>
      </LexiconEditorContext.Provider>
    </div>
  );
});

export default PageEditor;
