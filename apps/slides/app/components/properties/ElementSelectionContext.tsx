import {
  createContext,
  useContext,
  useState,
  useCallback,
  useEffect,
  useRef,
  type ReactNode,
} from 'react';
import { useToast } from '~/hooks';
import type { EditLiveSlide } from '~/utils/codeExerciseSave';
import { lockHolderOf } from '~/utils/collab/bridgeDom';
import { editingLabel } from '~/utils/collab/bridgeLogic';
import type { UploadCapability } from '~/utils/mediaUpload';
import type { EditorFrames } from '~/utils/editorFrames';
import BlockSourceModal, { type BlockSourceOptions } from '../blocks/BlockSourceModal';
import { useHtmlBlockFilePrompt } from '../blocks/HtmlBlockFilePrompt';
import type { PendingFileDeletes } from '../blocks/pendingFileDeletes';
import { canRun, type CodeExerciseRunner } from '@classmoji/ui-components/code-exercise';
import CodeExerciseBlockDialog from '../blocks/CodeExerciseBlockDialog';
import { useBlockRemovalWatch } from '../blocks/useBlockRemovalWatch';
import { reHighlightCode } from './utils/codeBlockUtils';
import { isAskMojiTarget } from '../askMoji/askMojiProtocol';

/**
 * ElementSelectionContext - Tracks the currently selected element in the slide editor
 *
 * The context detects clicks within the editor and determines what type of element
 * was clicked (code block, text, image, etc.) to show the appropriate properties panel.
 *
 * Also tracks the "active column" - which column DIV should receive new content
 * when using toolbar buttons in a multi-column layout.
 *
 * When selection changes FROM a code block TO something else, we automatically
 * re-apply syntax highlighting to the code block.
 */

/** Element types recognized by the property editor system */
export type SlideElementType =
  | 'code'
  | 'text'
  | 'image'
  | 'iframe'
  | 'slide'
  | 'column'
  | 'block'
  | 'sandpack'
  | null;

/** Result of element type detection */
interface DetectedElement {
  type: SlideElementType;
  element: HTMLElement | null;
  blockElement?: HTMLElement | null;
}

/** Snippet data stored in the database */
export interface SlideSnippet {
  id: string;
  name: string;
  content: string;
}

/** CSS theme data stored in the database */
export interface SlideCssTheme {
  id: string;
  name: string;
  type: string;
  content: string;
}

/** Custom theme with CSS URL */
export interface SlideCustomTheme {
  id: string;
  name: string;
  cssUrl?: string;
}

/** Shared theme from slides.com imports */
export interface SlideSharedTheme {
  id: string;
  name: string;
}

/** Theme state returned by getThemes */
interface ThemeState {
  theme: string;
  codeTheme: string;
}

/** Editor ref shape (from RevealSlides component) */
interface EditorRef {
  current: {
    getRevealInstance?: () => {
      left: () => void;
      right: () => void;
      up: () => void;
      down: () => void;
    } | null;
    getThemes?: () => ThemeState;
    setThemes?: (themes: Partial<ThemeState>) => void;
  } | null;
}

/** Props for the ElementSelectionProvider */
interface ElementSelectionProviderProps {
  children: ReactNode;
  editorRef: EditorRef;
  isEditing: boolean;
  onContentChange?: () => void;
  onSaveContent?: () => void;
  snippets?: SlideSnippet[];
  onSaveSnippet?: (name: string, html: string) => void;
  onUpdateSnippet?: (id: string, name: string, html: string) => void;
  onDeleteSnippet?: (id: string) => void;
  cssThemes?: SlideCssTheme[];
  onSaveTheme?: (name: string, type: string, css: string) => void;
  onUpdateTheme?: (id: string, name: string, type: string, css: string) => void;
  onDeleteTheme?: (id: string) => void;
  customThemes?: SlideCustomTheme[];
  sharedThemes?: SlideSharedTheme[];
  /** What this classroom's uploads can do. Null for a reader, who uploads nothing. */
  uploadCapability?: UploadCapability | null;
  /** The deck's classroom — where a media upload is stored. */
  classroomId?: string | null;
  /** The deck — what a media reference is resolved for. */
  slideId?: string | null;
  /** Commit a file into the deck's folder in the course repository → its URL. */
  onUploadAsset?: (file: File, first?: 'repo' | 'media') => Promise<string>;
  /** The deck's editor frame context (null: frames shown as stored, html blocks keep inline code). */
  frames?: EditorFrames | null;
  /** The content service origin (previews of html block code). */
  contentOrigin?: string | null;
  /** The deck folder (`slides/<seg>`), for html block file paths. */
  deckFolder?: string | null;
  /**
   * The git editor's queue of html block files to delete once a save lands;
   * null (live editing) deletes a file when the author asks.
   */
  pendingFileDeletes?: PendingFileDeletes | null;
  /** Where the deck's code exercises run; null and none can be added or edited. */
  codeExercises?: CodeExerciseRunner | null;
  /** Writes one slide of a live deck; null outside live editing. */
  editLiveSlide?: EditLiveSlide | null;
}

/** Value provided by the ElementSelectionContext */
export interface ElementSelectionContextValue {
  selectedElement: HTMLElement | null;
  elementType: SlideElementType;
  blockElement: HTMLElement | null;
  activeColumn: HTMLElement | null;
  setActiveColumn: (column: HTMLElement | null) => void;
  selectElement: (element: HTMLElement) => void;
  clearSelection: () => void;
  onContentChange?: () => void;
  onSaveContent?: () => void;
  getThemes: () => ThemeState;
  setTheme: (type: string, value: string) => void;
  snippets: SlideSnippet[];
  onSaveSnippet?: (name: string, html: string) => void;
  onUpdateSnippet?: (id: string, name: string, html: string) => void;
  onDeleteSnippet?: (id: string) => void;
  cssThemes: SlideCssTheme[];
  onSaveTheme?: (name: string, type: string, css: string) => void;
  onUpdateTheme?: (id: string, name: string, type: string, css: string) => void;
  onDeleteTheme?: (id: string) => void;
  customThemes: SlideCustomTheme[];
  sharedThemes: SlideSharedTheme[];
  /**
   * What this classroom's uploads can do — where a video or a large file goes
   * (`storageTargetFor`). Presentation only: every upload route re-derives it
   * from the file it receives.
   *
   * Null when the provider was not given one, which offers no upload at all
   * rather than one the server will refuse.
   */
  uploadCapability: UploadCapability | null;
  classroomId: string | null;
  slideId: string | null;
  onUploadAsset?: (file: File, first?: 'repo' | 'media') => Promise<string>;
  /** Open the source editor for an svg or html block. */
  openBlockSource: (block: HTMLElement, options?: BlockSourceOptions) => void;
  /** Open the dialog for a code exercise block; null where exercises are not offered. */
  editCodeExercise: ((block: HTMLElement) => void) | null;
  /** The deck's editor frame context (null: frames shown as stored, html blocks keep inline code). */
  frames: EditorFrames | null;
  contentOrigin: string | null;
  deckFolder: string | null;
  /**
   * Call after taking blocks, slides or stacks out of the deck: an html block
   * whose own code file no other block names any more asks whether to delete
   * the file too.
   */
  afterBlocksRemoved: (removed: Iterable<Element>) => void;
}

const ElementSelectionContext = createContext<ElementSelectionContextValue | null>(null);

/**
 * Find the column DIV that contains an element (if any)
 * Returns the column DIV or null if not in a column
 */
function findContainingColumn(element: HTMLElement): HTMLElement | null {
  let current: HTMLElement | null = element;
  while (current) {
    // Check if this is a column div (direct child of section with layout class)
    if (current.tagName === 'DIV' && current.parentElement?.tagName === 'SECTION') {
      const section = current.parentElement;
      if (section.className?.includes('slide-layout-')) {
        return current;
      }
    }
    current = current.parentElement;
  }
  return null;
}

/**
 * Update the visual active state on column divs
 *
 * When setting a new active column: clears only current slide's columns (prevents stale state)
 * When clearing (null): clears ALL columns globally (for clean exit from edit mode)
 */
function updateColumnActiveState(activeColumn: HTMLElement | null) {
  if (activeColumn) {
    // Setting a new active column - scope cleanup to current slide only
    // This prevents stale data-column-active attributes on other slides
    const currentSlide =
      document.querySelector('section.stack.present section.present[contenteditable="true"]') ||
      document.querySelector('section.present[contenteditable="true"]:not(.stack)');

    if (currentSlide) {
      currentSlide.querySelectorAll('[data-column-active]').forEach(col => {
        col.removeAttribute('data-column-active');
      });
    }
    activeColumn.setAttribute('data-column-active', 'true');
  } else {
    // Clearing all active states (e.g., exiting edit mode) - do global cleanup
    document.querySelectorAll('[data-column-active]').forEach(col => {
      col.removeAttribute('data-column-active');
    });
  }
}

/**
 * Detect the element type by walking up the DOM tree
 * Returns { type, element } or { type: null, element: null }
 */
function detectElementType(element: HTMLElement, editorContainer: Element | null): DetectedElement {
  let current: HTMLElement | null = element;
  let sectionElement: HTMLElement | null = null;

  // FIRST PASS: Check if we're inside an sl-block or sandpack-embed
  // These should be selected as a whole, not their inner content
  let checkEl: HTMLElement | null = element;
  while (checkEl && checkEl !== editorContainer && checkEl !== document.body) {
    if (checkEl.classList?.contains('sl-block')) {
      // Check block type for specialized handling. svg and html blocks are
      // plain blocks here (BlockProperties branches on data-block-type).
      const blockType = checkEl.dataset?.blockType;
      if (blockType === 'sandpack') {
        // Return the sandpack-embed element inside for properties editing
        const sandpackEmbed = checkEl.querySelector('.sandpack-embed') as HTMLElement | null;
        return { type: 'sandpack', element: sandpackEmbed || checkEl, blockElement: checkEl };
      }
      return { type: 'block', element: checkEl };
    }
    checkEl = checkEl.parentElement;
  }

  // SECOND PASS: Normal element type detection (for non-block elements)
  while (current && current !== editorContainer && current !== document.body) {
    // Code blocks: <pre> containing <code>
    if (current.tagName === 'PRE' && current.querySelector('code')) {
      return { type: 'code', element: current };
    }

    // Images
    if (current.tagName === 'IMG') {
      return { type: 'image', element: current };
    }

    // Iframes (direct or inside wrapper)
    if (current.tagName === 'IFRAME') {
      return { type: 'iframe', element: current };
    }

    // Iframe wrapper - select the iframe inside
    if (current.classList?.contains('iframe-wrapper')) {
      const iframe = current.querySelector('iframe');
      if (iframe) {
        return { type: 'iframe', element: iframe };
      }
    }

    // Text elements: headings, paragraphs, list items
    if (['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'P', 'LI'].includes(current.tagName)) {
      return { type: 'text', element: current };
    }

    // Column divs: direct children of section used for grid layouts
    // Only detect divs that are direct children of a section (not nested divs)
    if (current.tagName === 'DIV' && current.parentElement?.tagName === 'SECTION') {
      return { type: 'column', element: current };
    }

    // Track if we're inside a section (slide)
    // Skip stack sections - they're containers for vertical slides, not content slides
    if (current.tagName === 'SECTION' && !current.classList.contains('stack')) {
      sectionElement = current;
    }

    current = current.parentElement;
  }

  // If no specific element was found but we clicked inside a slide section,
  // return the section for slide-level properties
  if (sectionElement) {
    return { type: 'slide', element: sectionElement };
  }

  return { type: null, element: null };
}

export function ElementSelectionProvider({
  children,
  editorRef,
  isEditing,
  onContentChange,
  onSaveContent,
  snippets = [],
  onSaveSnippet,
  onUpdateSnippet,
  onDeleteSnippet,
  cssThemes = [],
  onSaveTheme,
  onUpdateTheme,
  onDeleteTheme,
  customThemes = [],
  sharedThemes = [],
  uploadCapability = null,
  classroomId = null,
  slideId = null,
  onUploadAsset,
  frames = null,
  contentOrigin = null,
  deckFolder = null,
  pendingFileDeletes = null,
  codeExercises = null,
  editLiveSlide = null,
}: ElementSelectionProviderProps) {
  const [selectedElement, setSelectedElement] = useState<HTMLElement | null>(null);
  const [elementType, setElementType] = useState<SlideElementType>(null);
  const [blockElement, setBlockElement] = useState<HTMLElement | null>(null); // For sl-block wrapper when element is inside a block
  const [activeColumn, setActiveColumn] = useState<HTMLElement | null>(null);
  // The svg/html block whose source is open (kept apart from the selection,
  // which Escape or a click may clear while the editor is open).
  const [sourceBlock, setSourceBlock] = useState<HTMLElement | null>(null);
  const [sourceOptions, setSourceOptions] = useState<BlockSourceOptions>({});
  const { afterBlocksRemoved, prompt: fileDeletePrompt } = useHtmlBlockFilePrompt(
    slideId,
    pendingFileDeletes
  );
  // Cut, delete or typing over a selection that held an html block; frames
  // pasted onto a slide shown the editor's way.
  useBlockRemovalWatch(isEditing, afterBlocksRemoved, frames);
  const previousSelectionRef = useRef<{ element: HTMLElement | null; type: SlideElementType }>({
    element: null,
    type: null,
  });

  // Re-highlight code block when selection changes away from it
  const handleSelectionChange = useCallback(
    (
      newElement: HTMLElement | null,
      newType: SlideElementType,
      newBlockElement: HTMLElement | null = null
    ) => {
      const prev = previousSelectionRef.current;

      // Skip if selecting the same element - prevents unnecessary re-renders
      // which can cause flickering and cursor issues in code blocks
      if (prev.element === newElement && prev.type === newType) {
        return;
      }

      // If we're leaving a code block, re-highlight it
      if (prev.type === 'code' && prev.element && prev.element !== newElement) {
        const codeEl = (prev.element as HTMLElement)?.querySelector('code');
        if (codeEl) {
          reHighlightCode(codeEl);
        }
      }

      // Update state
      setSelectedElement(newElement);
      setElementType(newType);
      setBlockElement(newBlockElement);

      // Store for next comparison
      previousSelectionRef.current = { element: newElement, type: newType };
    },
    []
  );

  // Handle clicks within the editor to detect element selection
  const handleEditorClick = useCallback(
    (event: MouseEvent) => {
      if (!isEditing) return;
      const target = event.target as HTMLElement;

      // Ignore clicks on the properties panel itself
      if (target.closest('[data-properties-panel]')) return;

      // Find the slides container as the boundary
      const slidesContainer = document.querySelector('.reveal .slides');
      const {
        type,
        element,
        blockElement: detectedBlockElement,
      } = detectElementType(target, slidesContainer);

      // Also detect if click is inside a column (for active column tracking)
      const clickedColumn = findContainingColumn(target);
      if (clickedColumn !== activeColumn) {
        setActiveColumn(clickedColumn);
        updateColumnActiveState(clickedColumn);
      }

      handleSelectionChange(element, type, detectedBlockElement ?? null);
    },
    [isEditing, handleSelectionChange, activeColumn]
  );

  // Clear selection when exiting edit mode
  useEffect(() => {
    if (!isEditing) {
      setSelectedElement(null);
      setElementType(null);
      setBlockElement(null);
      setActiveColumn(null);
      updateColumnActiveState(null);
    }
  }, [isEditing]);

  // Handle keyboard shortcuts in edit mode:
  // - Delete/Backspace: Remove selected element
  // - Escape: Clear selection
  // - Arrow keys: Navigate slides when nothing is selected
  const handleKeyDown = useCallback(
    (event: KeyboardEvent) => {
      if (!isEditing) return;

      // Keys on the Ask Moji launcher or panel are theirs: never delete the
      // selected element or turn the slide from there.
      if (isAskMojiTarget(event.target)) return;

      // Keys typed in a dialog's editor (a block's source) are the editor's.
      const keyTarget = event.target as HTMLElement | null;
      if (keyTarget?.closest?.('.ant-modal, .cm-editor')) return;
      const focused = document.activeElement as HTMLElement | null;
      if (focused?.isContentEditable && !focused.closest('.reveal .slides')) return;

      // ==========================================
      // DELETE/BACKSPACE - Remove selected element
      // ==========================================
      if ((event.key === 'Delete' || event.key === 'Backspace') && selectedElement) {
        const activeEl = /** @type {HTMLElement | null} */ document.activeElement;

        // Don't delete if focus is in an INPUT or TEXTAREA (form fields)
        if (activeEl?.tagName === 'INPUT' || activeEl?.tagName === 'TEXTAREA') {
          return;
        }

        // For text elements (H1, P, LI, etc.), let the browser handle Delete normally
        // so users can edit text content
        if (elementType === 'text') return;

        // If focus is inside the selected element, user is editing - don't delete the element
        // This handles: clicking on title to edit, double-clicking blocks to edit content, etc.
        if (selectedElement.contains(activeEl)) {
          return;
        }

        // ALSO: If activeEl is a contentEditable that contains the selected element,
        // and the caret is inside the selected element, don't delete.
        // In contentEditable, clicking on text makes the contentEditable root the activeElement,
        // but the caret may be inside our selected element.
        if ((activeEl as HTMLElement)?.isContentEditable && activeEl?.contains(selectedElement)) {
          // Check if the browser's text selection/caret is inside the selected element
          const selection = window.getSelection();
          if (selection && selection.anchorNode) {
            // anchorNode is the text node or element where the caret is
            if (selectedElement.contains(selection.anchorNode)) {
              return;
            }
          }
        }

        // Don't delete the slide itself or columns (too destructive)
        if (elementType === 'slide' || elementType === 'column') return;

        // Prevent the browser from deleting text elsewhere
        event.preventDefault();
        event.stopPropagation();

        // Remove the element from DOM
        selectedElement.remove();

        // Clear selection
        handleSelectionChange(null, null);

        // Notify of content change (triggers save)
        onContentChange?.();
        afterBlocksRemoved([selectedElement]);
        return;
      }

      // ==========================================
      // ESCAPE - Clear selection
      // ==========================================
      if (event.key === 'Escape' && selectedElement) {
        handleSelectionChange(null, null);
        return;
      }

      // ==========================================
      // ARROW KEYS - Navigate slides
      // ==========================================
      // Only handle arrow keys from here
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;

      // Don't navigate if an element is selected (user might be editing text)
      // Allow navigation only when nothing is selected (properties panel is empty)
      if (selectedElement) return;

      // Don't intercept if focus is in an input, textarea, or contenteditable
      const activeEl = /** @type {HTMLElement | null} */ document.activeElement;
      if (activeEl) {
        const tagName = activeEl.tagName;
        if (tagName === 'INPUT' || tagName === 'TEXTAREA') return;
        if ((activeEl as HTMLElement)?.isContentEditable) return;
      }

      // Get the Reveal instance and navigate
      const revealInstance = editorRef?.current?.getRevealInstance?.();
      if (!revealInstance) return;

      event.preventDefault();

      switch (event.key) {
        case 'ArrowLeft':
          revealInstance.left();
          break;
        case 'ArrowRight':
          revealInstance.right();
          break;
        case 'ArrowUp':
          revealInstance.up();
          break;
        case 'ArrowDown':
          revealInstance.down();
          break;
      }
    },
    [
      isEditing,
      selectedElement,
      elementType,
      handleSelectionChange,
      onContentChange,
      editorRef,
      afterBlocksRemoved,
    ]
  );

  // Handle clicks outside the slides area to clear selection
  const handleDocumentClick = useCallback(
    (event: MouseEvent) => {
      if (!isEditing) return;

      // Ignore clicks on the properties panel
      if ((event.target as HTMLElement).closest('[data-properties-panel]')) return;

      // Ignore clicks on the Ask Moji launcher and panel
      if (isAskMojiTarget(event.target)) return;

      // Ignore clicks on the toolbar/navbar
      if ((event.target as HTMLElement).closest('nav')) return;

      // Ignore clicks on Ant Design dropdowns/popups (rendered in portals at body level)
      if ((event.target as HTMLElement).closest('.ant-select-dropdown')) return;
      if ((event.target as HTMLElement).closest('.ant-dropdown')) return;
      if ((event.target as HTMLElement).closest('.ant-popover')) return;
      if ((event.target as HTMLElement).closest('.ant-modal')) return;
      if ((event.target as HTMLElement).closest('.code-exercise-dialog')) return;

      // Ignore clicks on block resize overlay (trash button, resize handles, etc.)
      if ((event.target as HTMLElement).closest('.block-resize-overlay')) return;
      if ((event.target as HTMLElement).closest('.image-resize-overlay')) return;

      // Check if click is inside the slides area
      const slidesContainer = document.querySelector('.reveal .slides');
      if (slidesContainer && slidesContainer.contains(event.target as Node)) {
        // Click is inside slides - let handleEditorClick handle it
        return;
      }

      // Click is outside slides area - clear selection
      handleSelectionChange(null, null);
    },
    [isEditing, handleSelectionChange]
  );

  // Set up click listener on the editor
  // Note: editorRef is a component ref, so we query for the actual reveal container
  // We use a small delay to ensure Reveal.js has mounted
  useEffect(() => {
    if (!isEditing) return;

    let editorContainer: Element | null = null;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    let handleInput: (() => void) | null = null;

    const setupListener = () => {
      // Find the reveal slides container in the DOM
      editorContainer = document.querySelector('.reveal .slides');
      if (!editorContainer) {
        // Retry after a short delay if not found yet
        timeoutId = setTimeout(setupListener, 100);
        return;
      }

      editorContainer.addEventListener('click', handleEditorClick as EventListener);

      // Listen for input events (typing) to trigger layout recalculation
      handleInput = () => {
        onContentChange?.(); // Triggers Reveal.js layout recalculation
      };
      editorContainer.addEventListener('input', handleInput);

      // Also listen on document for clicks outside the slides area
      document.addEventListener('click', handleDocumentClick as EventListener);

      // Listen for keyboard navigation (arrow keys when nothing selected)
      document.addEventListener('keydown', handleKeyDown);
    };

    // Start looking for the container
    setupListener();

    return () => {
      if (timeoutId) clearTimeout(timeoutId);
      if (editorContainer) {
        editorContainer.removeEventListener('click', handleEditorClick as EventListener);
        if (handleInput) {
          editorContainer.removeEventListener('input', handleInput);
        }
      }
      document.removeEventListener('click', handleDocumentClick as EventListener);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isEditing, handleEditorClick, handleDocumentClick, handleKeyDown, onContentChange]);

  const clearSelection = useCallback(() => {
    // Re-highlight if we're clearing from a code block
    handleSelectionChange(null, null);
  }, [handleSelectionChange]);

  const selectElement = useCallback(
    (element: HTMLElement) => {
      // Use the actual DOM container for boundary detection
      const slidesContainer = document.querySelector('.reveal .slides');
      const { type, blockElement: detectedBlockElement } = detectElementType(
        element,
        slidesContainer
      );
      // Use handleSelectionChange to properly update all state including previousSelectionRef
      handleSelectionChange(element, type, detectedBlockElement);
    },
    [handleSelectionChange]
  );

  // Set active column programmatically (e.g., when adding content to a specific column)
  const setActiveColumnElement = useCallback((column: HTMLElement | null) => {
    setActiveColumn(column);
    updateColumnActiveState(column);
  }, []);

  // Get and set themes via editor ref
  // These are presentation-level settings stored on the .reveal container
  // Simplified to single theme (no light/dark mode split)
  const getThemes = useCallback(() => {
    const themes = editorRef?.current?.getThemes?.();
    return {
      theme: themes?.theme || 'white',
      codeTheme: themes?.codeTheme || 'github',
    };
  }, [editorRef]);

  const setTheme = useCallback(
    (type: string, value: string) => {
      editorRef?.current?.setThemes?.({ [type]: value });
    },
    [editorRef]
  );

  const openBlockSource = useCallback((block: HTMLElement, options: BlockSourceOptions = {}) => {
    setSourceOptions(options);
    setSourceBlock(block);
  }, []);
  const closeBlockSource = useCallback(() => setSourceBlock(null), []);
  // Applied: the change is the deck's; a block that has just gone on its
  // slide (a new one) is selected.
  const blockSourceApplied = useCallback(() => {
    onContentChange?.();
    if (sourceOptions.insertInto && sourceBlock?.isConnected) selectElement(sourceBlock);
  }, [onContentChange, sourceOptions, sourceBlock, selectElement]);

  // The code exercise whose dialog is open. Whether this build can run them is
  // known only in the browser, so a server renders the editor without them.
  const [exerciseBlock, setExerciseBlock] = useState<HTMLElement | null>(null);
  const [exercisesOffered, setExercisesOffered] = useState(false);
  useEffect(() => setExercisesOffered(canRun(codeExercises)), [codeExercises]);
  const closeCodeExercise = useCallback(() => setExerciseBlock(null), []);
  const toast = useToast();
  const editCodeExercise = useCallback(
    (block: HTMLElement) => {
      const holder = lockHolderOf(block.closest('section'));
      if (holder) toast.info(`${editingLabel(holder)} this slide`);
      else setExerciseBlock(block);
    },
    [toast]
  );

  // Leaving edit mode closes the source editor without applying. An exercise's
  // dialog stays: it says so at Save, with the author's work still in it.
  useEffect(() => {
    if (isEditing) return;
    setSourceBlock(null);
  }, [isEditing]);

  const value = {
    selectedElement,
    elementType,
    blockElement, // For sl-block wrapper when element is inside a block (e.g., sandpack)
    activeColumn,
    setActiveColumn: setActiveColumnElement,
    selectElement,
    clearSelection,
    onContentChange,
    onSaveContent, // Auto-save without exiting edit mode
    // Theme management (presentation-level settings)
    getThemes,
    setTheme,
    // Snippets
    snippets,
    onSaveSnippet,
    onUpdateSnippet,
    onDeleteSnippet,
    // CSS Themes (for editing)
    cssThemes,
    onSaveTheme,
    onUpdateTheme,
    onDeleteTheme,
    // Custom themes (for theme picker - includes cssUrl)
    customThemes,
    // Shared themes (folder-based themes from slides.com imports)
    sharedThemes,
    // Uploads — where a video or a large file goes, and the two ends it can go to
    uploadCapability,
    classroomId,
    slideId,
    onUploadAsset,
    openBlockSource,
    editCodeExercise: exercisesOffered ? editCodeExercise : null,
    frames,
    contentOrigin,
    deckFolder,
    afterBlocksRemoved,
  };

  return (
    <ElementSelectionContext.Provider value={value}>
      {children}
      <BlockSourceModal
        block={sourceBlock}
        options={sourceOptions}
        slideId={slideId}
        frames={frames}
        contentOrigin={contentOrigin}
        onClose={closeBlockSource}
        onApplied={blockSourceApplied}
      />
      {exerciseBlock && codeExercises && (
        <CodeExerciseBlockDialog
          block={exerciseBlock}
          runner={codeExercises}
          editing={isEditing}
          editLiveSlide={editLiveSlide}
          onChange={onContentChange}
          onClose={closeCodeExercise}
        />
      )}
      {fileDeletePrompt}
    </ElementSelectionContext.Provider>
  );
}

export function useElementSelection(): ElementSelectionContextValue {
  const context = useContext(ElementSelectionContext);
  if (!context) {
    throw new Error('useElementSelection must be used within ElementSelectionProvider');
  }
  return context;
}

export default ElementSelectionContext;
