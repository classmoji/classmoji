/**
 * The live deck editor's bridge between the Reveal editor's DOM and the deck
 * Y.Doc — slide-level, on top of the existing contenteditable editor.
 *
 * Every existing editing path (typing, the toolbar, the properties panel,
 * the overview's drag and drop, Sandpack's file sync) keeps mutating the DOM
 * exactly as it does in the git editor. The bridge watches the DOM
 * (MutationObserver + the editor's own onContentChange) and, debounced, works
 * out what the person changed against a per-slide BASELINE (what was last
 * rendered / written), then:
 *
 *  - structure (add, delete, move, stacks)   → straight into the doc, no lock;
 *    a delete of a slide someone else holds is refused and the slide put back;
 *  - attributes and visibility               → straight into the doc, per key;
 *  - a slide's html                          → only by the slide's lock holder:
 *    the first edit (or focus) claims the lock, the html is written once the
 *    claim is confirmed, and a slide someone else holds is read-only (an edit
 *    that slips in anyway, e.g. from the toolbar, is put back);
 *  - theme / code theme                      → straight into the doc.
 *
 * Remote changes are rendered back into the DOM: structure by moving section
 * elements (the slide with the caret never moves if it can stay), html only
 * for slides this person does not hold, attributes always (Reveal's runtime
 * paint is kept). Local edits are flushed into the doc before any remote
 * render, so a remote change never overwrites unsent work.
 *
 * Baselines compare like with like — DOM serialization with DOM
 * serialization, doc html with doc html — because browser `innerHTML` and the
 * server's cheerio output differ for the same markup.
 */
import * as Y from 'yjs';
import {
  LOCK_RELEASE_IDLE_MS,
  LockActivity,
  acquireLock,
  allLocks,
  applyLocalStructure,
  deckConflicts,
  deckMeta,
  deckSlideList,
  dismissSlideConflict,
  readSlideConflicts,
  type SlideConflictNotice,
  deckSlides,
  getLock,
  isConfirmedFor,
  lockState,
  mintUniqueSlideId,
  planLocalStructure,
  planReorder,
  readDeckThemes,
  readSlideAttrs,
  readSlideHtml,
  releaseLock,
  renderSlideSection,
  sectionAttrString,
  setDeckThemes,
  structureOfEntries,
  structuresEqual,
  touchLock,
  writeAttrs,
  yDocToDeck,
  type DeckSlideEntry,
  type DeckStructure,
  type LockState,
  type NewSlideFields,
  type SlideLock,
} from '@classmoji/collab';

import type { DeckSlide } from '@classmoji/services/slides';

import { canonicalMediaUrls } from '../mediaRefs.ts';
import { showAgain, slideTo, stepShown, type FragmentStep } from '../revealSync.ts';
import { displaySectionAttrs, type EditorFrames } from '../editorFrames.ts';
import {
  LOCKED_BY_ATTR,
  applySectionAttrs,
  arrangeChildren,
  caretTextOffset,
  placeCaretAtTextOffset,
  prepareEditorSection,
  safeInnerHtml,
  scanDeckDom,
  type EditorDisplay,
  type SerializedSection,
  sectionChildren,
  sectionFromMarkup,
  sectionOf,
  serializeSection,
} from './bridgeDom.ts';
import {
  SERIALIZE_DEBOUNCE_MS,
  decideLocalEdit,
  editingLabel,
  heartbeatDue,
  historyKey,
  lockView,
  shouldRelease,
  shouldRenderRemoteHtml,
  type SlideLockView,
} from './bridgeLogic.ts';

/**
 * Lock transitions on the console at debug level (hidden by default): which
 * slide, what happened, and where the change came from.
 */
function debugLock(what: string, slideId: string, tr: Y.Transaction | null, action: string) {
  const origin = tr?.origin;
  const from =
    origin == null
      ? 'local'
      : typeof origin === 'string'
        ? origin
        : ((origin as { constructor?: { name?: string } }).constructor?.name ?? 'remote');
  console.debug(
    `[collab] ${what} (slide ${slideId}, from ${from}${tr?.local ? '' : ', remote'}) → ${action}`
  );
}

/** Origin of every transaction the bridge writes (observers skip their own). */
export const BRIDGE_ORIGIN = 'deck-editor';
/**
 * Origin of the bridge's slide edits that go on this person's undo stack
 * (html, attributes, visibility). A transaction's origin, not a flag: a
 * write made inside an observer is committed after the call returns.
 */
export const BRIDGE_EDIT_ORIGIN = 'deck-editor-edit';

const MEDIA_REF_RE = /media:\/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

export interface BridgeSession {
  readonly doc: Y.Doc;
  readonly user: { id: string; name: string; color: string };
  /** Every local update has reached the server. */
  /** Connected, and synced with the server since the last (re)connect. */
  readonly ready: boolean;
  onReady(listener: (ready: boolean) => void): () => void;
  connectedClients(): Set<number>;
  setCurrentSlide(slideId: string | null): void;
}

export interface BridgeUiState {
  /** Locks by slide id (mine included). */
  locks: Record<string, SlideLockView>;
  heldSlideId: string | null;
  currentSlideId: string | null;
  /** Bumped whenever a remote change was rendered into the editor. */
  revision: number;
  /** Slides where an outside push differed and this person's version was kept. */
  conflicts: Record<string, SlideConflictNotice>;
  /** The deck's theme (for showing a slide outside the editor). */
  theme: string;
}

export interface DeckBridgeOptions {
  session: BridgeSession;
  mediaScope: { host: string | null | undefined; classroomId: string | null | undefined };
  /** Playable URLs for `media://` refs (missing ones stay as refs). */
  resolveMedia(refs: string[]): Promise<Map<string, string>>;
  /** This deck's frames, shown through the editor frame route (null: shown as stored). */
  frames?: EditorFrames | null;
  /** The content service origin (legacy html blocks are shown through its preview frame). */
  contentOrigin?: string | null;
  notify(message: string): void;
  onState(state: BridgeUiState): void;
  clock?: () => number;
}

/** The part of RevealSlides' handle the bridge needs. */
export interface BridgeEditorHandle {
  setThemes(themes: { theme?: string; codeTheme?: string }): void;
}

interface Baseline {
  /** The doc html last rendered or written (undefined: container). */
  yHtml: string | undefined;
  /** The section's DOM serialization right after that. */
  domHtml: string | undefined;
  yAttrs: string;
  domAttrs: string;
  hidden: boolean;
}

interface Held {
  slideId: string;
  claimedAt: number;
  confirmed: boolean;
  lastEditAt: number;
  lastBeatAt: number;
  blurredAt: number | null;
}

const json = (value: unknown) => JSON.stringify(value);

/** A baseline's attribute JSON back as a record. */
function parseAttrs(value: string): Record<string, string> {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** Keys whose value differs between two attribute sets (added, changed or removed). */
export function changedAttrKeys(
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>
): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter(key => before[key] !== after[key]);
}

type HistoryKind = 'undo' | 'redo';
/** Slides an undo step touched: id → whether it changed the slide's html. */
type HistorySlides = Map<string, boolean>;
const HISTORY_SLIDES = 'slides';
/** An undo waiting on its slide's claim runs only if confirmed within this. */
const PENDING_HISTORY_MS = 5000;

/** How long `editSlide` waits for the slide to be ours. */
const EDIT_SLIDE_WAIT_MS = 5000;
export const SLIDE_GONE_MESSAGE = 'This slide is no longer in the deck.';
export const NOT_SAVED_MESSAGE = 'This could not be saved. Check your connection and try again.';

export class DeckBridge {
  private readonly session: BridgeSession;
  private readonly doc: Y.Doc;
  private readonly opts: DeckBridgeOptions;
  private readonly clock: () => number;
  private readonly activity: LockActivity;

  private reveal: RevealApi | null = null;
  private handle: BridgeEditorHandle | null = null;
  private root: HTMLElement | null = null;
  private slidesEl: HTMLElement | null = null;
  private observer: MutationObserver | null = null;

  private baseline = new Map<string, Baseline>();
  private baselineStructure: DeckStructure | null = null;
  private dirtyAll = true;
  private dirtyStructure = false;
  private dirtyTheme = false;
  private dirtySlides = new Set<string>();
  /** Slides with an html edit waiting on our lock claim. */
  private pendingEdits = new Set<string>();
  private held: Held | null = null;
  private lastNotified = new Map<string, number>();

  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private renderQueued = false;
  private ticker: ReturnType<typeof setInterval> | null = null;
  private lastState = '';
  private revision = 0;
  private mediaUrls = new Map<string, string>();
  private mediaPending = new Set<string>();
  private readonly cleanups: Array<() => void> = [];
  private destroyed = false;
  private flushing = false;
  /** Slides with remote html not rendered yet because they are off screen. */
  private deferred = new Set<string>();
  /** Defer off-screen remote renders (false in tests that inspect the DOM). */
  deferOffscreen = true;
  private flushAgain = false;
  /** A media render skipped because the slide was being worked on: retried on tick. */
  private mediaRetry = false;
  /** The deck themes last rendered or written (a root attribute that differs is a local change). */
  private baseThemes: { theme: string; codeTheme: string } | null = null;

  /**
   * Undo of this person's own slide edits (html, attributes, visibility):
   * only what the bridge wrote as BRIDGE_EDIT_ORIGIN, never anyone
   * else's change (Yjs never restores a value someone else has replaced
   * since). Structure, locks and notes are not on this stack.
   */
  private readonly undoManager: Y.UndoManager;
  /** An undo/redo waiting for our claim on its slide to be confirmed. */
  private pendingHistory: { kind: 'undo' | 'redo'; slideId: string; at: number } | null = null;
  /** Per notes text: its own undo (the notes panel's ⌘Z). */
  private readonly notesUndo = new Map<Y.Text, Y.UndoManager>();

  constructor(opts: DeckBridgeOptions) {
    this.opts = opts;
    this.session = opts.session;
    this.doc = opts.session.doc;
    this.clock = opts.clock ?? Date.now;
    this.activity = new LockActivity(this.doc, this.clock);

    const onDocChange = (_events: unknown, tr: Y.Transaction) => {
      if (tr.origin === BRIDGE_ORIGIN || tr.origin === BRIDGE_EDIT_ORIGIN) return;
      this.queueRender();
    };
    const slides = deckSlides(this.doc);
    const meta = deckMeta(this.doc);
    slides.observeDeep(onDocChange);
    meta.observe(onDocChange as never);
    this.cleanups.push(() => slides.unobserveDeep(onDocChange));
    this.cleanups.push(() => meta.unobserve(onDocChange as never));

    this.undoManager = new Y.UndoManager(slides, {
      trackedOrigins: new Set([BRIDGE_EDIT_ORIGIN]),
      captureTimeout: 500,
    });
    const tagItem = (event: {
      stackItem: { meta: Map<unknown, unknown> };
      changedParentTypes: Map<Y.AbstractType<unknown>, Array<Y.YEvent<Y.AbstractType<unknown>>>>;
    }) => this.tagHistoryItem(event.stackItem, event.changedParentTypes);
    this.undoManager.on('stack-item-added', tagItem as never);
    this.undoManager.on('stack-item-updated', tagItem as never);
    this.cleanups.push(() => this.undoManager.destroy());
    this.cleanups.push(() => {
      for (const um of this.notesUndo.values()) um.destroy();
      this.notesUndo.clear();
    });

    const conflictsMap = deckConflicts(this.doc);
    const onConflicts = () => this.emit();
    conflictsMap.observe(onConflicts);
    this.cleanups.push(() => conflictsMap.unobserve(onConflicts));

    const locks = this.doc.getMap('locks');
    const onLocks = (_event: unknown, tr: Y.Transaction) => this.onLocksChanged(tr);
    locks.observe(onLocks as never);
    this.cleanups.push(() => locks.unobserve(onLocks as never));

    this.cleanups.push(
      this.session.onReady(ready => {
        if (!ready) {
          // Offline: whatever the server decides meanwhile, html waits until
          // we are back and the lock (still) names us.
          if (this.held) this.held.confirmed = false;
          this.emit();
          return;
        }
        this.onLocksChanged(null);
      })
    );
  }

  // ─── Lifecycle ───────────────────────────────────────────────────────────

  /**
   * Resolve the deck's media refs so the first render plays them. Bounded:
   * a slow lookup leaves the refs, and they are swapped in when they arrive.
   */
  async prepare(timeoutMs = 3000): Promise<void> {
    const refs = new Set<string>();
    for (const entry of deckSlideList(this.doc)) {
      const text = [readSlideHtml(entry.map) ?? '', ...Object.values(readSlideAttrs(entry.map))];
      for (const ref of text.join(' ').match(MEDIA_REF_RE) ?? []) {
        refs.add(ref.toLowerCase());
      }
    }
    if (refs.size === 0) return;
    await Promise.race([
      this.loadMedia([...refs]),
      new Promise(resolve => setTimeout(resolve, timeoutMs)),
    ]);
  }

  /**
   * The document the editor starts from: the live deck rendered as the
   * editor's input (no notes — they live in the notes panel), and the
   * baseline each slide is compared against.
   */
  initialDocument(): string {
    const deck = yDocToDeck(this.doc);
    this.baseline.clear();
    const stored = new Map<string, DeckSlide>();
    for (const slide of deck.slides) {
      stored.set(slide.id, slide);
      for (const child of slide.children ?? []) stored.set(child.id, child);
    }
    const sections = this.displaySlides(deck.slides)
      .map(slide =>
        renderSlideSection(slide, {
          includeNotes: false,
          mapHtml: (html, s) => {
            this.baseline.set(s.id, {
              yHtml: html,
              domHtml: undefined,
              yAttrs: json(stored.get(s.id)?.attrs ?? {}),
              domAttrs: '',
              hidden: Boolean(s.hidden),
            });
            return this.mapMedia(html);
          },
        })
      )
      .join('\n');
    for (const slide of deck.slides) {
      if (slide.children !== undefined) {
        this.baseline.set(slide.id, {
          yHtml: undefined,
          domHtml: undefined,
          yAttrs: json(slide.attrs ?? {}),
          domAttrs: '',
          hidden: Boolean(slide.hidden),
        });
      }
    }
    // Held to the slide markup lists where it is shown (RevealSlides), once.
    return this.documentShell(deck.theme, deck.codeTheme, sections);
  }

  /** The live deck as a static document (view mode after editing). */
  currentDocument(): string {
    const deck = yDocToDeck(this.doc);
    const sections = this.displaySlides(deck.slides)
      .map(slide => renderSlideSection(slide, { mapHtml: html => this.mapMedia(html) }))
      .join('\n');
    return this.documentShell(deck.theme, deck.codeTheme, sections);
  }

  /** Slides as displayed: `media://` refs in section attributes made playable. */
  private displaySlides(slides: DeckSlide[]): DeckSlide[] {
    return slides.map(slide => ({
      ...slide,
      ...(slide.attrs ? { attrs: this.mapAttrs(slide.attrs) } : {}),
      ...(slide.children ? { children: this.displaySlides(slide.children) } : {}),
    }));
  }

  /** Section attributes for display (`media://` → playable URL, a background frame the editor's way). */
  private mapAttrs(attrs: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(attrs)) {
      out[name] = value.includes('media://') ? this.mapMedia(value) : value;
    }
    return displaySectionAttrs(out, this.opts.frames ?? null);
  }

  /** What slide markup needs to be shown in this editor. */
  private get display(): EditorDisplay {
    return { frames: this.opts.frames ?? null, contentOrigin: this.opts.contentOrigin ?? null };
  }

  /** A section as the deck stores it (frames back to their stored references). */
  private serialize(el: HTMLElement): SerializedSection {
    return serializeSection(el, this.opts.frames ?? null);
  }

  /** Section attributes as stored (a signed media URL of ours → its ref). */
  private canonAttrs(attrs: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(attrs)) {
      out[name] = canonicalMediaUrls(value, this.opts.mediaScope);
    }
    return out;
  }

  private documentShell(theme: string, codeTheme: string, sections: string): string {
    const attr = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
    return (
      '<!DOCTYPE html><html><body>' +
      `<div class="reveal" data-theme="${attr(theme)}" data-code-theme="${attr(codeTheme)}">` +
      `<div class="slides">\n${sections}\n</div></div></body></html>`
    );
  }

  /** Bind to the editor once Reveal is ready in edit mode. */
  attach(reveal: RevealApi, handle: BridgeEditorHandle): void {
    this.detach();
    const slidesEl = reveal.getSlidesElement() as HTMLElement | null;
    const root = (reveal.getRevealElement?.() as HTMLElement | null) ?? slidesEl?.parentElement;
    if (!slidesEl || !root) return;
    this.reveal = reveal;
    this.handle = handle;
    this.slidesEl = slidesEl;
    this.root = root;

    // Baseline: the DOM as RevealSlides rendered initialDocument().
    const scan = scanDeckDom(slidesEl, taken => this.mintId(taken));
    for (const [id, el] of scan.elements) {
      const base = this.baseline.get(id);
      const ser = this.serialize(el);
      if (base) {
        base.domHtml = ser.html;
        base.domAttrs = json(ser.attrs);
      }
    }
    this.baselineStructure = scan.structure;
    this.dirtyAll = false;
    this.baseThemes = readDeckThemes(this.doc);
    // A new editing session starts a new history.
    this.undoManager.clear();
    this.pendingHistory = null;

    this.observer = new MutationObserver(records => this.onMutations(records));
    this.observer.observe(root, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });

    const onFocus = () => this.onActivity('focus');
    const onBlur = () => {
      if (this.held) this.held.blurredAt = this.clock();
    };
    const onKey = () => this.onActivity('edit');
    root.addEventListener('focusin', onFocus);
    root.addEventListener('focusout', onBlur);
    root.addEventListener('keydown', onKey);
    root.addEventListener('input', onKey);
    const onSlideChanged = () => this.onSlideChanged();
    reveal.on('slidechanged', onSlideChanged);
    // Leaving the page: write what is on screen, then let the slide go.
    const onPageHide = () => {
      this.flushLocal();
      this.releaseAll();
    };
    window.addEventListener('pagehide', onPageHide);
    // ⌘Z / ⇧⌘Z (and the Edit menu) in a slide: this person's own slide edits.
    const onHistoryKey = (event: KeyboardEvent) => {
      const kind = historyKey(event);
      if (!kind || !this.isSlideEditingTarget(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      this.history(kind);
    };
    const onBeforeInput = (event: Event) => {
      const type = (event as InputEvent).inputType;
      if (type !== 'historyUndo' && type !== 'historyRedo') return;
      if (!this.isSlideEditingTarget(event.target)) return;
      event.preventDefault();
      this.history(type === 'historyUndo' ? 'undo' : 'redo');
    };
    root.addEventListener('keydown', onHistoryKey, true);
    root.addEventListener('beforeinput', onBeforeInput, true);

    this.detachers = [
      () => root.removeEventListener('focusin', onFocus),
      () => root.removeEventListener('focusout', onBlur),
      () => root.removeEventListener('keydown', onKey),
      () => root.removeEventListener('input', onKey),
      () => reveal.off('slidechanged', onSlideChanged),
      () => window.removeEventListener('pagehide', onPageHide),
      () => root.removeEventListener('keydown', onHistoryKey, true),
      () => root.removeEventListener('beforeinput', onBeforeInput, true),
    ];

    this.ticker = setInterval(() => this.tick(), 1000);
    // Catch up with anything that changed while Reveal was initializing.
    this.render();
    this.onSlideChanged();
  }

  private detachers: Array<() => void> = [];

  /** Leave the editor (Done): flush, release, stop watching the DOM. */
  detach(): void {
    if (!this.slidesEl) return;
    this.flushLocal();
    this.releaseAll();
    this.observer?.disconnect();
    this.observer = null;
    for (const fn of this.detachers) fn();
    this.detachers = [];
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
    this.reveal = null;
    this.handle = null;
    this.slidesEl = null;
    this.root = null;
    this.session.setCurrentSlide(null);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.detach();
    this.destroyed = true;
    for (const fn of this.cleanups) fn();
    this.activity.destroy();
  }

  // ─── Inputs from the editor ──────────────────────────────────────────────

  /** The editor's onContentChange: something changed, sync soon. */
  notifyLocalChange = (): void => {
    if (!this.slidesEl) return;
    this.scheduleFlush();
  };

  /** Take over a slide whose holder is idle or gone. */
  takeOver(slideId: string): boolean {
    const result = acquireLock(
      this.doc,
      slideId,
      this.holder(),
      {
        ...this.lockContext(slideId),
        takeover: true,
        // Your own lock from a gone tab: no waiting.
        ...(this.isOwnGoneLock(getLock(this.doc, slideId))
          ? { idleMs: Number.POSITIVE_INFINITY }
          : {}),
      },
      BRIDGE_ORIGIN
    );
    if (!result.ok) return false;
    this.releaseOthers(slideId);
    // Show what the last holder left before this person types into it.
    this.catchUp(slideId);
    this.held = this.newHeld(slideId);
    this.applyLockChrome();
    this.emit();
    return true;
  }

  /**
   * One edit of a slide made from outside it, as a dialog's Save is: takes the
   * slide, brings it to what the live deck holds (even under an open block
   * editor, which holds that back), runs `edit` on it and writes. Resolves
   * with null once `edit` has run and what it did is in the live deck, or with
   * a sentence saying why not; `edit` has not run then.
   */
  async editSlide(
    slideId: string,
    edit: (section: HTMLElement) => void,
    timeoutMs = EDIT_SLIDE_WAIT_MS
  ): Promise<string | null> {
    // Edits already made here go first.
    if (this.slidesEl) this.flushLocal();
    const until = Date.now() + timeoutMs;
    for (;;) {
      if (this.destroyed || !this.slidesEl) return NOT_SAVED_MESSAGE;
      const el = this.sectionEl(slideId);
      if (!el || !deckSlides(this.doc).has(slideId)) return SLIDE_GONE_MESSAGE;
      if (this.lockedByOther(slideId)) {
        return `${editingLabel(this.otherHolder(slideId)?.name ?? '')} this slide.`;
      }
      if (this.held?.slideId !== slideId) {
        // Write the slide being left before its lock goes.
        if (this.held) this.flushLocal();
        if (this.isOwnGoneLock(getLock(this.doc, slideId))) this.takeOver(slideId);
        else this.claim(slideId);
      }
      this.checkClaim();
      if (this.held?.slideId === slideId && this.held.confirmed) {
        this.catchUp(slideId);
        edit(el);
        this.dirtySlides.add(slideId);
        this.flushLocal();
        return null;
      }
      if (Date.now() >= until) return NOT_SAVED_MESSAGE;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }

  /** The notes text of a slide (character-level co-editing in the panel). */
  notesText(slideId: string | null): Y.Text | null {
    if (!slideId) return null;
    const map = deckSlides(this.doc).get(slideId);
    const notes = map instanceof Y.Map ? map.get('notes') : null;
    if (!(notes instanceof Y.Text)) return null;
    // Its undo starts recording as soon as the panel shows it.
    if (!this.notesUndo.has(notes) && !this.destroyed) {
      this.notesUndo.set(
        notes,
        new Y.UndoManager(notes, { trackedOrigins: new Set([BRIDGE_ORIGIN]) })
      );
    }
    return notes;
  }

  /** Undo / redo this person's own notes edits on a slide (others' typing stays). */
  notesHistory(slideId: string | null, kind: 'undo' | 'redo'): boolean {
    const text = this.notesText(slideId);
    const um = text ? this.notesUndo.get(text) : undefined;
    if (!um) return false;
    const item = kind === 'undo' ? um.undo() : um.redo();
    if (item && slideId && text && text.length === 0) this.clearNotesFlag(slideId);
    return item !== null;
  }

  /**
   * The id of a section the editor just added (stamped now, and the slide
   * written into the deck), so its notes can be typed before the debounce.
   */
  ensureSlideId(section: Element | null): string | null {
    if (!section || !this.slidesEl || !this.slidesEl.contains(section)) {
      return section?.getAttribute('data-cm-id') ?? null;
    }
    if (
      !section.getAttribute('data-cm-id') ||
      !deckSlides(this.doc).has(section.getAttribute('data-cm-id') as string)
    ) {
      this.dirtyStructure = true;
      this.flushLocal();
    }
    const id = section.getAttribute('data-cm-id');
    return id && deckSlides(this.doc).has(id) ? id : null;
  }

  /** Empty notes are no notes (no empty aside on the slide). */
  clearNotesFlag(slideId: string): void {
    const map = deckSlides(this.doc).get(slideId);
    if (map instanceof Y.Map && map.has('hasNotes')) {
      this.doc.transact(() => map.delete('hasNotes'), BRIDGE_ORIGIN);
    }
  }

  /** Conflict notices addressed to this person. */
  private myConflicts(): Record<string, SlideConflictNotice> {
    const out: Record<string, SlideConflictNotice> = {};
    for (const [slideId, notice] of readSlideConflicts(this.doc)) {
      if (notice.holderUserId === this.session.user.id) out[slideId] = notice;
    }
    return out;
  }

  /** Dismiss the notice for a slide (it was read). */
  dismissConflict(slideId: string): void {
    dismissSlideConflict(this.doc, slideId, BRIDGE_ORIGIN);
    this.emit();
  }

  /** Whether the editor may make a section editable (not while someone else holds it). */
  isEditableSection(section: Element): boolean {
    const id = section.getAttribute('data-cm-id');
    if (!id || sectionChildren(section).length > 0) return true;
    return !this.lockedByOther(id);
  }

  /** Edits made here that have not been written into the doc yet. */
  hasPendingLocal(): boolean {
    if (!this.slidesEl) return false;
    // Undelivered DOM changes count: absorb them (this schedules the flush).
    if (this.observer) this.onMutations(this.observer.takeRecords());
    return (
      this.flushTimer !== null ||
      this.dirtyStructure ||
      this.dirtyTheme ||
      this.dirtySlides.size > 0 ||
      this.pendingEdits.size > 0
    );
  }

  currentSlideId(): string | null {
    const slide = this.reveal?.getCurrentSlide?.() as HTMLElement | undefined;
    return slide?.getAttribute('data-cm-id') ?? null;
  }

  // ─── DOM → doc ───────────────────────────────────────────────────────────

  private onMutations(records: MutationRecord[]): void {
    const slidesEl = this.slidesEl;
    const root = this.root;
    if (!slidesEl || !root) return;
    let touched = false;
    // Sections put in (the overview rebuilds stacks from editable copies) or
    // made editable: someone else's slide must be read-only at once, not
    // after the next flush.
    let sectionsAdded = false;
    for (const record of records) {
      const target = record.target as Node;
      if (target === root) {
        if (
          record.type === 'attributes' &&
          (record.attributeName === 'data-theme' || record.attributeName === 'data-code-theme')
        ) {
          this.dirtyTheme = true;
          touched = true;
        }
        continue;
      }
      if (!slidesEl.contains(target)) continue;
      touched = true;
      if (record.type === 'childList') {
        const sectionsMoved = [...record.addedNodes, ...record.removedNodes].some(
          node => node.nodeType === 1 && (node as Element).tagName.toLowerCase() === 'section'
        );
        if (sectionsMoved || target === slidesEl) this.dirtyStructure = true;
        if (sectionsMoved) sectionsAdded = true;
      } else if (
        record.type === 'attributes' &&
        record.attributeName === 'contenteditable' &&
        (target as Element).tagName?.toLowerCase() === 'section'
      ) {
        sectionsAdded = true;
      }
      const el = (target.nodeType === 1 ? target : target.parentElement) as Element | null;
      const section = el?.closest('section');
      const id = section?.getAttribute('data-cm-id');
      if (id) this.dirtySlides.add(id);
      else if (section) this.dirtyStructure = true;
    }
    if (sectionsAdded) this.applyLockChrome();
    if (touched) this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushLocal();
    }, SERIALIZE_DEBOUNCE_MS);
  }

  /** Write the person's changes into the doc (see the module comment). */
  flushLocal(): void {
    if (this.flushing) {
      // Re-entered (a confirmed claim asks for a flush mid-flush): run again after.
      this.flushAgain = true;
      return;
    }
    this.flushing = true;
    try {
      this.flushOnce();
    } finally {
      this.flushing = false;
    }
    if (this.flushAgain) {
      this.flushAgain = false;
      this.flushLocal();
    }
  }

  private flushOnce(): void {
    const slidesEl = this.slidesEl;
    if (!slidesEl || this.destroyed) return;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.observer) this.onMutations(this.observer.takeRecords());
    // One flush, one undo step.
    this.undoManager.stopCapturing();

    const scan = scanDeckDom(slidesEl, taken => this.mintId(taken));
    const created = new Set<string>();
    let restore = false;

    const baseStructure = this.baselineStructure;
    if (
      baseStructure &&
      (this.dirtyStructure || scan.minted.length > 0) &&
      !structuresEqual(baseStructure, scan.structure)
    ) {
      const plan = planLocalStructure(baseStructure, scan.structure);
      for (const place of plan.places) if (place.create) created.add(place.id);
      const { refused } = applyLocalStructure(this.doc, plan, {
        origin: BRIDGE_ORIGIN,
        canDelete: id => !this.lockedByOther(id),
        newSlide: (id, container) => this.newSlideFields(scan.elements.get(id), container),
      });
      for (const id of created) {
        const el = scan.elements.get(id);
        if (el) this.rebaseFromDom(id, el);
      }
      if (refused.length > 0) {
        const holder = refused.map(id => this.otherHolder(id)).find(Boolean);
        this.opts.notify(
          `${holder ? editingLabel(holder.name) : 'Someone is editing'} that slide, so it stays.`
        );
        restore = true;
      }
      this.baselineStructure = scan.structure;
    }
    this.dirtyStructure = false;

    const dirty = this.dirtyAll
      ? [...scan.elements.keys()]
      : [...this.dirtySlides, ...this.pendingEdits];
    // The held slide first: its edit is written before a claim elsewhere releases it.
    const heldId = this.held?.slideId;
    const ids = heldId && dirty.includes(heldId) ? [heldId, ...dirty] : dirty;
    this.dirtyAll = false;
    this.dirtySlides.clear();
    const stillPending = new Set<string>();

    for (const id of new Set(ids)) {
      if (created.has(id)) continue;
      const el = scan.elements.get(id);
      const map = deckSlides(this.doc).get(id);
      if (!el || !(map instanceof Y.Map)) continue;
      const base = this.baseline.get(id);
      if (!base) {
        this.rebaseFromDom(id, el);
        continue;
      }
      const ser = this.serialize(el);

      if (ser.asideNotes != null) this.adoptAsideNotes(id, el, map, ser.asideNotes);

      const domAttrs = json(ser.attrs);
      if (domAttrs !== base.domAttrs || ser.hidden !== base.hidden) {
        // Only what this person changed, key by key: a key someone else set
        // meanwhile (not rendered here yet) is neither reverted nor deleted.
        const changed = changedAttrKeys(parseAttrs(base.domAttrs), ser.attrs);
        const hiddenChanged = ser.hidden !== base.hidden;
        this.doc.transact(() => {
          if (changed.length > 0) {
            let attrs = map.get('attrs');
            if (!(attrs instanceof Y.Map)) {
              attrs = new Y.Map<unknown>();
              map.set('attrs', attrs);
            }
            const next = { ...readSlideAttrs(map) };
            const canon = this.canonAttrs(ser.attrs);
            for (const key of changed) {
              if (key in canon) next[key] = canon[key];
              else delete next[key];
            }
            writeAttrs(map, attrs as Y.Map<unknown>, next);
          }
          if (hiddenChanged && map.get('hidden') !== ser.hidden) map.set('hidden', ser.hidden);
        }, BRIDGE_EDIT_ORIGIN);
        base.domAttrs = domAttrs;
        // The DOM side: a remote-only key still differs from the doc, so the
        // next render puts it on the section.
        base.yAttrs = json(this.canonAttrs(ser.attrs));
        base.hidden = ser.hidden;
      }

      if (ser.html === undefined || ser.html === base.domHtml) continue;
      if (this.isOwnGoneLock(getLock(this.doc, id))) this.takeOver(id);
      switch (
        decideLocalEdit(this.lockStateOf(id), this.held?.slideId === id && this.held.confirmed)
      ) {
        case 'write': {
          // Never write over html this person has not seen: if the doc moved
          // since this slide was last rendered or written (another holder's
          // last edit, put back by the server, …), show it instead.
          if (readSlideHtml(map) !== base.yHtml) {
            this.catchUp(id);
            break;
          }
          const yHtml = canonicalMediaUrls(ser.html, this.opts.mediaScope);
          if (map.get('html') !== yHtml) {
            this.doc.transact(() => map.set('html', yHtml), BRIDGE_EDIT_ORIGIN);
          }
          base.domHtml = ser.html;
          base.yHtml = yHtml;
          this.markEdit(id);
          break;
        }
        case 'claim':
          this.claim(id);
          stillPending.add(id);
          break;
        case 'wait':
          stillPending.add(id);
          break;
        case 'revert':
          this.revertSlide(id, el, map);
          break;
      }
    }
    this.pendingEdits = stillPending;

    if (this.dirtyTheme && this.root) {
      this.dirtyTheme = false;
      // Only the theme this person switched: the other may have changed
      // remotely and not be on screen yet.
      const base = this.baseThemes ?? readDeckThemes(this.doc);
      const theme = this.root.getAttribute('data-theme') ?? undefined;
      const codeTheme = this.root.getAttribute('data-code-theme') ?? undefined;
      const next: { theme?: string; codeTheme?: string } = {};
      if (theme !== undefined && theme !== base.theme) next.theme = theme;
      if (codeTheme !== undefined && codeTheme !== base.codeTheme) next.codeTheme = codeTheme;
      if (next.theme !== undefined || next.codeTheme !== undefined) {
        setDeckThemes(this.doc, next, BRIDGE_ORIGIN);
        this.baseThemes = { ...base, ...next } as { theme: string; codeTheme: string };
      }
    }

    // Structural edits elsewhere (the overview rebuilds the stack from clones,
    // all editable) must not leave someone else's slide editable.
    this.applyLockChrome();
    if (restore) this.queueRender();
  }

  private newSlideFields(el: HTMLElement | undefined, container: boolean): NewSlideFields {
    if (!el) return container ? {} : { html: '' };
    const ser = this.serialize(el);
    const fields: NewSlideFields = { attrs: this.canonAttrs(ser.attrs), hidden: ser.hidden };
    if (!container) fields.html = canonicalMediaUrls(ser.html ?? '', this.opts.mediaScope);
    if (ser.asideNotes) fields.notes = ser.asideNotes;
    return fields;
  }

  /** Notes typed (or pasted) into the slide itself move to the notes field. */
  private adoptAsideNotes(id: string, el: HTMLElement, map: Y.Map<unknown>, notes: string) {
    const text = map.get('notes');
    this.doc.transact(() => {
      if (text instanceof Y.Text && text.length === 0) text.insert(0, notes);
    }, BRIDGE_ORIGIN);
    this.mutateDom(() => {
      for (const aside of Array.from(el.querySelectorAll('aside.notes'))) {
        if (aside.closest('section') === el) aside.remove();
      }
    });
    void id;
  }

  private rebaseFromDom(id: string, el: HTMLElement): void {
    const map = deckSlides(this.doc).get(id);
    const ser = this.serialize(el);
    this.baseline.set(id, {
      yHtml: map instanceof Y.Map ? readSlideHtml(map) : ser.html,
      domHtml: ser.html,
      yAttrs: json(map instanceof Y.Map ? readSlideAttrs(map) : ser.attrs),
      domAttrs: json(ser.attrs),
      hidden: ser.hidden,
    });
  }

  private revertSlide(id: string, el: HTMLElement, map: Y.Map<unknown>): void {
    this.renderHtml(id, el, readSlideHtml(map));
    this.applyLockChrome();
    const holder = this.otherHolder(id);
    const now = this.clock();
    // Only ever about a person who actually holds it, by name.
    if (holder && now - (this.lastNotified.get(id) ?? 0) > 5000) {
      this.lastNotified.set(id, now);
      this.opts.notify(`${editingLabel(holder.name)} this slide.`);
    }
  }

  // ─── doc → DOM ───────────────────────────────────────────────────────────

  private queueRender(): void {
    if (this.renderQueued || !this.slidesEl) {
      this.emit();
      return;
    }
    this.renderQueued = true;
    const run = () => {
      this.renderQueued = false;
      this.render();
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
    else setTimeout(run, 0);
  }

  /** Bring the DOM to the doc (see the module comment). */
  render(): void {
    const slidesEl = this.slidesEl;
    if (!slidesEl || this.destroyed) return;
    // Local first: absorb DOM changes not yet delivered, write them, then render.
    if (this.observer) this.onMutations(this.observer.takeRecords());
    if (this.flushTimer || this.dirtySlides.size > 0 || this.dirtyStructure || this.dirtyTheme) {
      this.flushLocal();
    }

    const entries = deckSlideList(this.doc);
    const target = structureOfEntries(entries);
    let structural = false;
    const currentId = this.currentSlideId();
    const bookmark = this.saveSelection();

    this.mutateDom(() => {
      const scan = scanDeckDom(slidesEl, taken => this.mintId(taken));
      const elements = scan.elements;
      const created = new Set<string>();
      if (!structuresEqual(scan.structure, target)) {
        structural = true;
        const byId = new Map(entries.map(e => [e.id, e]));
        for (const entry of entries) {
          if (elements.has(entry.id)) continue;
          elements.set(entry.id, this.createSection(entry));
          created.add(entry.id);
        }
        const pinned = this.caretSlideId();
        const rootOf = (id: string | null) => (id ? (byId.get(id)?.parent ?? id) : null);
        this.arrange(
          slidesEl,
          scan.structure.scopes.get(null) ?? [],
          target.scopes.get(null) ?? [],
          elements,
          rootOf(pinned)
        );
        for (const [scope, ids] of target.scopes) {
          if (scope === null) continue;
          const parentEl = elements.get(scope);
          if (!parentEl) continue;
          const current = sectionChildren(parentEl)
            .map(el => el.getAttribute('data-cm-id') ?? '')
            .filter(Boolean);
          this.arrange(parentEl, current, ids, elements, pinned);
        }
        for (const [id, el] of elements) {
          if (!byId.has(id)) {
            el.remove();
            this.baseline.delete(id);
          }
        }
      }

      for (const entry of entries) {
        const el = elements.get(entry.id);
        if (!el) continue;
        if (created.has(entry.id)) {
          this.rebaseFromDom(entry.id, el);
          continue;
        }
        const base = this.baseline.get(entry.id);
        if (!base) {
          this.rebaseFromDom(entry.id, el);
          continue;
        }
        const yHtml = readSlideHtml(entry.map);
        if (
          !entry.container &&
          shouldRenderRemoteHtml({
            yHtml,
            renderedYHtml: base.yHtml,
            heldByMe: this.held?.slideId === entry.id,
            claiming: this.pendingEdits.has(entry.id),
          })
        ) {
          // Off-screen slides wait until they are shown: re-rendering a slide
          // nobody is looking at restarts its Sandpack and iframes for nothing.
          // Nor is html rendered into a free slide someone here is working on
          // (the caret, an open block editor): it waits until they are done.
          // A slide someone ELSE holds is read-only here, so their edits show
          // at once — a caret resting in it never holds them back.
          const now =
            (entry.id === this.currentSlideId() || !this.deferOffscreen) &&
            (this.lockedByOther(entry.id) || !this.busyIn(entry.id, el));
          if (now) {
            this.renderHtml(entry.id, el, yHtml);
            this.deferred.delete(entry.id);
          } else {
            this.deferred.add(entry.id);
          }
        }
        const yAttrs = readSlideAttrs(entry.map);
        const hidden = entry.map.get('hidden') === true;
        if (json(yAttrs) !== base.yAttrs || hidden !== base.hidden) {
          applySectionAttrs(el, this.mapAttrs(yAttrs), hidden);
          this.revision++;
          base.yAttrs = json(yAttrs);
          base.domAttrs = json(this.serialize(el).attrs);
          base.hidden = hidden;
        }
      }
    });
    this.applyLockChrome();

    const themes = readDeckThemes(this.doc);
    if (
      this.root &&
      (this.root.getAttribute('data-theme') !== themes.theme ||
        this.root.getAttribute('data-code-theme') !== themes.codeTheme)
    ) {
      this.handle?.setThemes(themes);
    }
    this.baseThemes = themes;

    this.baselineStructure = target;
    if (structural) this.revision++;
    if (structural && this.reveal) {
      const reveal = this.reveal;
      // Read before the sync, which shows every fragment of the slide on
      // screen when a slide before it went (revealSync.ts).
      const step = stepShown(reveal);
      // Reveal's sync reformats embeds (YouTube/Vimeo api params): its paint,
      // not an edit — the DOM baselines take it in.
      this.mutateDom(() => reveal.sync());
      this.rebaseDomSerializations();
      // The slide on screen went with the change: settle Reveal on the one it
      // shows now (revealSync.ts), or reveal.js 6 leaves that slide inert.
      if (!this.goTo(currentId, step)) showAgain(reveal, null);
      reveal.layout();
    }
    // Someone typing must not notice: Reveal's slide() blurs the active
    // element, and moving siblings can disturb the selection. Put both back
    // in the same tick, so no keystroke lands on <body>.
    this.restoreSelection(bookmark);
    this.emit();
  }

  private arrange(
    parent: HTMLElement,
    current: string[],
    target: string[],
    elements: Map<string, HTMLElement>,
    pinned: string | null
  ): void {
    const { move } = planReorder(current, target, pinned);
    const ordered = target.map(id => elements.get(id)).filter(Boolean) as HTMLElement[];
    const moveEls = new Set([...move].map(id => elements.get(id)).filter(Boolean) as HTMLElement[]);
    arrangeChildren(parent, ordered, moveEls);
  }

  private createSection(entry: DeckSlideEntry): HTMLElement {
    const doc = (this.slidesEl as HTMLElement).ownerDocument;
    const slide = {
      id: entry.id,
      hidden: entry.map.get('hidden') === true,
      attrs: this.mapAttrs(readSlideAttrs(entry.map)),
      ...(entry.container ? {} : { html: readSlideHtml(entry.map) ?? '' }),
    };
    const markup = entry.container
      ? `<section${sectionAttrString(slide)}></section>`
      : renderSlideSection(slide, { includeNotes: false, mapHtml: html => this.mapMedia(html) });
    const el = sectionFromMarkup(doc, markup, this.display);
    prepareEditorSection(el, !this.lockedByOther(entry.id));
    return el;
  }

  private renderHtml(id: string, el: HTMLElement, yHtml: string | undefined): void {
    this.revision++;
    // The caret stays at the same place in the text (it would land at the start).
    const caret = caretTextOffset(el);
    this.mutateDom(() => {
      el.replaceChildren(safeInnerHtml(el.ownerDocument, this.mapMedia(yHtml ?? ''), this.display));
      prepareEditorSection(el, !this.lockedByOther(id));
      if (caret !== null) placeCaretAtTextOffset(el, caret);
    });
    const base = this.baseline.get(id);
    const ser = this.serialize(el);
    if (base) {
      base.yHtml = yHtml;
      base.domHtml = ser.html;
    } else {
      this.rebaseFromDom(id, el);
    }
  }

  /** Run DOM writes without reading them back as local edits. */
  private mutateDom(fn: () => void): void {
    try {
      fn();
    } finally {
      this.observer?.takeRecords();
    }
  }

  /** Re-read the DOM side of every baseline (after Reveal repainted the DOM). */
  private rebaseDomSerializations(): void {
    if (!this.slidesEl) return;
    for (const el of Array.from(this.slidesEl.querySelectorAll('section[data-cm-id]'))) {
      const id = el.getAttribute('data-cm-id') as string;
      const base = this.baseline.get(id);
      if (!base || this.held?.slideId === id || this.pendingEdits.has(id)) continue;
      const ser = this.serialize(el as HTMLElement);
      base.domHtml = ser.html;
      base.domAttrs = json(ser.attrs);
    }
  }

  /** Where the person's focus and selection are, when inside the slides. */
  private saveSelection(): {
    active: HTMLElement;
    range: [Node, number, Node, number] | null;
  } | null {
    const slidesEl = this.slidesEl;
    if (!slidesEl || typeof document === 'undefined') return null;
    const active = document.activeElement as HTMLElement | null;
    if (!active || !slidesEl.contains(active)) return null;
    const selection = window.getSelection();
    const range: [Node, number, Node, number] | null =
      selection &&
      selection.anchorNode &&
      selection.focusNode &&
      slidesEl.contains(selection.anchorNode)
        ? [selection.anchorNode, selection.anchorOffset, selection.focusNode, selection.focusOffset]
        : null;
    return { active, range };
  }

  private restoreSelection(bookmark: ReturnType<DeckBridge['saveSelection']>): void {
    if (!bookmark || !bookmark.active.isConnected) return;
    if (document.activeElement !== bookmark.active) bookmark.active.focus({ preventScroll: true });
    const range = bookmark.range;
    if (!range || !range[0].isConnected || !range[2].isConnected) return;
    const selection = window.getSelection();
    if (!selection) return;
    if (
      selection.anchorNode === range[0] &&
      selection.anchorOffset === range[1] &&
      selection.focusNode === range[2] &&
      selection.focusOffset === range[3]
    ) {
      return;
    }
    try {
      selection.setBaseAndExtent(range[0], range[1], range[2], range[3]);
    } catch {
      // Offsets past a node that changed: leave the caret where focus put it.
    }
  }

  /**
   * Keep Reveal on the same slide after a structure change. Its cached index
   * goes stale when slides are inserted or moved before the current one, so
   * compare that slide's real position with the cache (a horizontal slide's
   * `v` is undefined from getIndices(el), 0 in the cache) and re-point Reveal
   * when they differ — slide number, progress, hash and arrows follow. Its
   * slide() blurs the editor; the caller restores focus and the caret.
   * False when that slide is no longer in the deck.
   */
  /** Show the slide `slideId`; on `step`'s fragment step when it is that slide (revealSync.ts). */
  private goTo(slideId: string | null, step?: FragmentStep | null): boolean {
    if (!slideId || !this.reveal || !this.slidesEl) return false;
    const el = this.slidesEl.querySelector<HTMLElement>(
      `section[data-cm-id="${CSS.escape(slideId)}"]`
    );
    if (!el) return false;
    const indices = this.reveal.getIndices(el);
    const now = this.reveal.getIndices();
    if (indices.h !== now.h || (indices.v ?? 0) !== (now.v ?? 0)) {
      slideTo(this.reveal, el, indices.h, indices.v ?? 0, step);
    }
    return true;
  }

  private caretSlideId(): string | null {
    if (!this.slidesEl) return null;
    const selection = typeof window !== 'undefined' ? window.getSelection() : null;
    const node = selection?.anchorNode ?? null;
    const section = node ? sectionOf(node, this.slidesEl) : null;
    return section?.getAttribute('data-cm-id') ?? null;
  }

  // ─── Media ───────────────────────────────────────────────────────────────

  private mapMedia(html: string): string {
    const missing: string[] = [];
    const out = html.replace(MEDIA_REF_RE, ref => {
      const url = this.mediaUrls.get(ref.toLowerCase());
      if (!url) missing.push(ref.toLowerCase());
      return url ?? ref;
    });
    if (missing.length > 0) void this.loadMedia(missing).then(() => this.queueMediaRender());
    return out;
  }

  private async loadMedia(refs: string[]): Promise<void> {
    const todo = refs.filter(ref => !this.mediaUrls.has(ref) && !this.mediaPending.has(ref));
    if (todo.length === 0) return;
    for (const ref of todo) this.mediaPending.add(ref);
    try {
      const urls = await this.opts.resolveMedia(todo);
      for (const [ref, url] of urls) if (url && url !== ref) this.mediaUrls.set(ref, url);
    } catch {
      // Refs stay; a save stores refs anyway.
    }
  }

  private queueMediaRender(): void {
    // Re-render slides showing a ref that now has a URL (never one being edited).
    if (!this.slidesEl) return;
    const scan = scanDeckDom(this.slidesEl, taken => this.mintId(taken));
    for (const entry of deckSlideList(this.doc)) {
      const el0 = scan.elements.get(entry.id);
      // Section attributes (a background video) with a ref that now has a URL.
      const yAttrs = readSlideAttrs(entry.map);
      if (el0 && Object.values(yAttrs).some(v => v.includes('media://'))) {
        const base = this.baseline.get(entry.id);
        // Not over an attribute edit that is not written yet (retried later).
        if (
          this.dirtySlides.has(entry.id) ||
          (base && json(this.serialize(el0).attrs) !== base.domAttrs)
        ) {
          this.mediaRetry = true;
        } else {
          this.mutateDom(() =>
            applySectionAttrs(el0, this.mapAttrs(yAttrs), entry.map.get('hidden') === true)
          );
          if (base) base.domAttrs = json(this.serialize(el0).attrs);
        }
      }
      const html = readSlideHtml(entry.map);
      if (!html || entry.container || this.held?.slideId === entry.id) continue;
      const el = scan.elements.get(entry.id);
      if (!el || !el.innerHTML.match(MEDIA_REF_RE)) continue;
      if (![...html.matchAll(MEDIA_REF_RE)].some(m => this.mediaUrls.has(m[0].toLowerCase()))) {
        continue;
      }
      // Never over work in progress here: an edit not written yet (or
      // waiting on a claim), or someone working in the slide. Retried later.
      const base = this.baseline.get(entry.id);
      if (
        this.pendingEdits.has(entry.id) ||
        this.dirtySlides.has(entry.id) ||
        (!this.lockedByOther(entry.id) && this.busyIn(entry.id, el)) ||
        (base && this.serialize(el).html !== base.domHtml)
      ) {
        this.mediaRetry = true;
        continue;
      }
      this.renderHtml(entry.id, el, html);
      this.deferred.delete(entry.id);
    }
  }

  // ─── Locks ───────────────────────────────────────────────────────────────

  private holder() {
    return { ...this.session.user, userId: this.session.user.id, clientId: this.doc.clientID };
  }

  private lockContext(slideId: string) {
    const now = this.clock();
    const connected = this.session.connectedClients();
    const holder = getLock(this.doc, slideId)?.clientId;
    return {
      now,
      connected,
      idleMs: this.activity.idleMs(slideId),
      goneMs: holder === undefined ? undefined : this.goneFor(holder, connected, now),
    };
  }

  /** When this editor first saw each lock holder absent (cleared when they return). */
  private absentSince = new Map<number, number>();

  /** How long a holder has been absent, as seen from here (0 while connected). */
  private goneFor(clientId: number, connected: ReadonlySet<number>, now: number): number {
    // While this editor itself is not in sync, nobody's presence is known.
    if (connected.has(clientId) || !this.session.ready) {
      this.absentSince.delete(clientId);
      return 0;
    }
    const since = this.absentSince.get(clientId) ?? now;
    this.absentSince.set(clientId, since);
    return now - since;
  }

  private lockStateOf(slideId: string): LockState {
    const lock = getLock(this.doc, slideId);
    if (this.isOwnGoneLock(lock)) return 'stale';
    return lockState(lock, this.doc.clientID, this.lockContext(slideId));
  }

  /**
   * A lock this same person left in a tab that is gone (a reload, a crash):
   * theirs to pick up at once — no grace period against themselves.
   */
  private isOwnGoneLock(lock: SlideLock | null): boolean {
    return (
      !!lock &&
      lock.clientId !== this.doc.clientID &&
      lock.userId === this.session.user.id &&
      this.session.ready &&
      !this.session.connectedClients().has(lock.clientId)
    );
  }

  private lockedByOther(slideId: string): boolean {
    // Your own lock from a tab that is gone stays editable: focusing the
    // slide picks it up.
    if (this.isOwnGoneLock(getLock(this.doc, slideId))) return false;
    const state = this.lockStateOf(slideId);
    return state === 'held' || state === 'stale';
  }

  private otherHolder(slideId: string): SlideLock | null {
    const lock = getLock(this.doc, slideId);
    return lock && lock.clientId !== this.doc.clientID ? lock : null;
  }

  private newHeld(slideId: string): Held {
    // A waiting undo is for the slide it claimed, and only that one.
    if (this.pendingHistory && this.pendingHistory.slideId !== slideId) this.pendingHistory = null;
    const now = this.clock();
    return {
      slideId,
      claimedAt: now,
      confirmed: false,
      lastEditAt: now,
      lastBeatAt: now,
      blurredAt: null,
    };
  }

  /** Claim a free slide (focus or first edit). One slide at a time. */
  private claim(slideId: string): void {
    if (this.held?.slideId === slideId) return;
    const result = acquireLock(
      this.doc,
      slideId,
      this.holder(),
      this.lockContext(slideId),
      BRIDGE_ORIGIN
    );
    if (!result.ok) return;
    this.releaseOthers(slideId);
    // Show what the last holder left before this person types into it.
    this.catchUp(slideId);
    this.held = this.newHeld(slideId);
    this.applyLockChrome();
    this.checkClaim();
    this.emit();
  }

  /**
   * Render the doc's html into a slide when it moved since this editor last
   * rendered or wrote it (remote html that waited behind the caret, or that
   * arrived with the release). Anything typed here on top of the old version
   * is replaced — said once, by notice.
   */
  private catchUp(slideId: string): boolean {
    const el = this.sectionEl(slideId);
    const map = deckSlides(this.doc).get(slideId);
    const base = this.baseline.get(slideId);
    if (!el || !(map instanceof Y.Map) || !base || sectionChildren(el).length > 0) return false;
    const yHtml = readSlideHtml(map);
    if (yHtml === base.yHtml) return false;
    if (this.observer) this.onMutations(this.observer.takeRecords());
    const unsent = this.serialize(el).html !== base.domHtml;
    this.renderHtml(slideId, el, yHtml);
    this.deferred.delete(slideId);
    this.dirtySlides.delete(slideId);
    this.pendingEdits.delete(slideId);
    if (unsent) this.opts.notify('This slide just changed. It now shows the latest version.');
    return true;
  }

  private sectionEl(slideId: string): HTMLElement | null {
    return (this.slidesEl?.querySelector(`section[data-cm-id="${CSS.escape(slideId)}"]`) ??
      null) as HTMLElement | null;
  }

  private releaseOthers(keep: string): void {
    if (this.held && this.held.slideId !== keep) {
      // Forget it first: the release below is observed synchronously and must
      // not read as our lock being taken.
      const slideId = this.held.slideId;
      this.held = null;
      releaseLock(this.doc, slideId, this.doc.clientID, BRIDGE_ORIGIN);
    }
    // Stray locks of ours (another tab of this page shares no clientID, so
    // these are from this doc only — e.g. a claim that lost and came back).
    for (const [slideId, lock] of allLocks(this.doc)) {
      if (slideId !== keep && lock.clientId === this.doc.clientID) {
        releaseLock(this.doc, slideId, this.doc.clientID, BRIDGE_ORIGIN);
      }
    }
  }

  /** Our claim is confirmed once the server has it and the lock still names us. */
  /**
   * Our claim is confirmed only when the SERVER's arbiter has stamped our own
   * lock (a round trip — not merely the ack of our write) and we are in sync.
   */
  private checkClaim(): void {
    const held = this.held;
    if (!held || held.confirmed) return;
    if (!this.session.ready) return;
    if (!isConfirmedFor(getLock(this.doc, held.slideId), this.doc.clientID)) return;
    held.confirmed = true;
    if (this.pendingEdits.size > 0) this.flushLocal();
    const waiting = this.pendingHistory;
    if (waiting && waiting.slideId === held.slideId) {
      this.pendingHistory = null;
      // Only while it still means what was asked: no typing since, and soon.
      if (this.pendingEdits.size > 0 || this.clock() - waiting.at > PENDING_HISTORY_MS) return;
      // Outside the observer this may run in: a write made inside one is
      // committed after it returns, past the undo manager's undo/redo marker.
      queueMicrotask(() => this.history(waiting.kind));
    }
  }

  private onLocksChanged(tr: Y.Transaction | null): void {
    const held = this.held;
    // Our own lock writes (claims, releases, heartbeats) are never a loss;
    // only judge against the server's state (not mid-reconnect).
    if (held && tr?.origin !== BRIDGE_ORIGIN && this.session.ready) {
      const lock = getLock(this.doc, held.slideId);
      if (!lock) {
        // Gone, and nobody else holds it (the server cleared it, e.g. while we
        // were away). Nothing was taken from anyone: keep what is on screen,
        // and if the person is still on this slide, quietly hold it again —
        // any edit waits for the new claim to be confirmed, then is written.
        this.held = null;
        const now = this.clock();
        const stillHere =
          this.caretSlideId() === held.slideId ||
          now - held.lastEditAt < LOCK_RELEASE_IDLE_MS ||
          this.pendingEdits.has(held.slideId) ||
          this.dirtySlides.has(held.slideId);
        debugLock(
          'lock vanished; nobody holds it',
          held.slideId,
          tr,
          stillHere ? 'reclaim' : 'drop'
        );
        if (stillHere) {
          this.claim(held.slideId);
          const again = this.held as Held | null;
          if (again?.slideId === held.slideId) again.lastEditAt = held.lastEditAt;
          this.pendingEdits.add(held.slideId);
          this.scheduleFlush();
        }
      } else if (lock.clientId !== this.doc.clientID) {
        // Taken by someone else: a claim that came first, or a takeover after
        // we idled or dropped. The doc's html wins; this slide shows as theirs.
        debugLock(`lock taken by ${lock.name}`, held.slideId, tr, 'revert');
        this.held = null;
        if (this.pendingHistory?.slideId === held.slideId) this.pendingHistory = null;
        const el = this.slidesEl?.querySelector(
          `section[data-cm-id="${CSS.escape(held.slideId)}"]`
        ) as HTMLElement | null;
        const map = deckSlides(this.doc).get(held.slideId);
        this.pendingEdits.delete(held.slideId);
        if (el && map instanceof Y.Map) this.revertSlide(held.slideId, el, map);
      } else {
        this.checkClaim();
      }
    } else if (held) {
      this.checkClaim();
    }
    if (tr?.origin !== BRIDGE_ORIGIN) this.healOwnLocks();
    this.applyLockChrome();
    this.emit();
  }

  /**
   * A lock that names this editor but is not the one it holds: a release
   * that crossed the server's stamp or disconnect mark in flight (a map
   * delete only removes the entries the client had seen, so the server's
   * newer one survives it). Taken back when the person is still on that
   * slide (the caret, or an edit waiting), let go again otherwise — never
   * left to block everyone until it times out.
   */
  private healOwnLocks(): void {
    if (!this.session.ready || this.destroyed) return;
    const mine = this.doc.clientID;
    for (const [slideId, lock] of allLocks(this.doc)) {
      if (lock.clientId !== mine || this.held?.slideId === slideId) continue;
      const wanted =
        !this.held &&
        !!this.slidesEl &&
        (this.caretSlideId() === slideId ||
          this.pendingEdits.has(slideId) ||
          this.dirtySlides.has(slideId));
      if (wanted) {
        debugLock('own lock not held here', slideId, null, 'adopt');
        this.held = this.newHeld(slideId);
        this.checkClaim();
        if (this.pendingEdits.has(slideId) || this.dirtySlides.has(slideId)) this.scheduleFlush();
      } else {
        debugLock('own lock not held here', slideId, null, 'release');
        releaseLock(this.doc, slideId, mine, BRIDGE_ORIGIN);
      }
    }
  }

  /** Slides someone else holds are read-only; ours carry a quiet marker. */
  private applyLockChrome(): void {
    const slidesEl = this.slidesEl;
    if (!slidesEl) return;
    this.mutateDom(() => {
      for (const el of Array.from(slidesEl.querySelectorAll('section[data-cm-id]'))) {
        const section = el as HTMLElement;
        if (sectionChildren(section).length > 0) continue;
        const id = section.getAttribute('data-cm-id') as string;
        const other = this.lockedByOther(id);
        const mine = this.held?.slideId === id;
        const editable = other ? 'false' : 'true';
        if (section.getAttribute('contenteditable') !== editable) {
          section.setAttribute('contenteditable', editable);
        }
        section.classList.toggle('cm-locked', other);
        section.classList.toggle('cm-held', mine);
        if (other) {
          section.setAttribute('aria-readonly', 'true');
          section.setAttribute('aria-describedby', `cm-lock-desc-${id}`);
          const name = getLock(this.doc, id)?.name?.trim() || 'Someone';
          if (section.getAttribute(LOCKED_BY_ATTR) !== name) {
            section.setAttribute(LOCKED_BY_ATTR, name);
          }
        } else {
          if (section.hasAttribute('aria-readonly')) {
            section.removeAttribute('aria-readonly');
            section.removeAttribute('aria-describedby');
          }
          if (section.hasAttribute(LOCKED_BY_ATTR)) section.removeAttribute(LOCKED_BY_ATTR);
        }
      }
    });
  }

  private onActivity(kind: 'focus' | 'edit'): void {
    if (!this.slidesEl) return;
    const id = this.caretSlideId();
    if (!id) return;
    if (this.held?.slideId === id) {
      this.held.blurredAt = null;
      if (kind === 'edit') this.markEdit(id);
      return;
    }
    if (this.lockStateOf(id) === 'free') {
      // Write the slide being left before its lock goes.
      if (this.held) this.flushLocal();
      this.claim(id);
    } else if (this.isOwnGoneLock(getLock(this.doc, id))) {
      if (this.held) this.flushLocal();
      this.takeOver(id);
    }
  }

  private markEdit(slideId: string): void {
    const held = this.held;
    if (!held || held.slideId !== slideId) return;
    const now = this.clock();
    held.lastEditAt = now;
    // No heartbeats while offline: the server's grace mark must not be raced.
    if (this.session.ready && heartbeatDue(held.lastBeatAt, now)) {
      held.lastBeatAt = now;
      touchLock(this.doc, slideId, this.doc.clientID, now, BRIDGE_ORIGIN);
    }
  }

  /** Someone here is working in this slide: the caret, or an open block editor. */
  private busyIn(slideId: string, el: HTMLElement): boolean {
    return this.caretSlideId() === slideId || el.querySelector('.editing, .editing-code') !== null;
  }

  private tick(): void {
    // Remote html that waited on the shown slide while someone worked in it.
    const shown = this.currentSlideId();
    if (shown && this.deferred.has(shown)) this.renderDeferred([shown]);
    const held = this.held;
    if (held) {
      // Still working on it: the caret is in it, or it is the slide on screen
      // (the properties panel and block handles edit the shown slide without
      // a caret in it), and the window has focus.
      const onIt = this.caretSlideId() === held.slideId || this.currentSlideId() === held.slideId;
      const focused = onIt && document.hasFocus();
      if (
        shouldRelease({
          now: this.clock(),
          lastEditAt: held.lastEditAt,
          focused,
          blurredAt: held.blurredAt,
        })
      ) {
        this.flushLocal();
        if (this.held === held) {
          this.held = null;
          if (this.pendingHistory?.slideId === held.slideId) this.pendingHistory = null;
          releaseLock(this.doc, held.slideId, this.doc.clientID, BRIDGE_ORIGIN);
          this.applyLockChrome();
        }
      } else {
        this.checkClaim();
      }
    }
    this.healOwnLocks();
    if (this.pendingEdits.size > 0) this.flushLocal();
    if (this.mediaRetry) {
      this.mediaRetry = false;
      this.queueMediaRender();
    }
    this.emit();
  }

  private releaseAll(): void {
    this.pendingHistory = null;
    if (this.held) {
      const slideId = this.held.slideId;
      this.held = null;
      releaseLock(this.doc, slideId, this.doc.clientID, BRIDGE_ORIGIN);
    }
    this.releaseOthers('');
  }

  private mintId(taken: Set<string>): string {
    const slides = deckSlides(this.doc);
    return mintUniqueSlideId({ has: id => taken.has(id) || slides.has(id) });
  }

  // ─── Undo ────────────────────────────────────────────────────────────────

  /** Remember which slides (and whether their html) an undo step touched. */
  private tagHistoryItem(
    item: { meta: Map<unknown, unknown> },
    changed: Map<Y.AbstractType<unknown>, Array<Y.YEvent<Y.AbstractType<unknown>>>>
  ): void {
    const slides: HistorySlides =
      (item.meta.get(HISTORY_SLIDES) as HistorySlides | undefined) ?? new Map();
    for (const [type, events] of changed) {
      const id = this.slideIdOfType(type);
      if (!id) continue;
      const html = events.some(
        event =>
          event.target === deckSlides(this.doc).get(id) &&
          (event as Y.YMapEvent<unknown>).keysChanged?.has('html')
      );
      slides.set(id, (slides.get(id) ?? false) || html);
    }
    item.meta.set(HISTORY_SLIDES, slides);
  }

  /** The slide a shared type belongs to (the slide map, or anything inside it). */
  private slideIdOfType(type: Y.AbstractType<unknown>): string | null {
    const slides = deckSlides(this.doc) as unknown as Y.AbstractType<unknown>;
    let current: Y.AbstractType<unknown> | null = type;
    while (current && current._item) {
      const parent = current._item.parent as Y.AbstractType<unknown> | null;
      if (parent === slides) {
        const key = current._item.parentSub;
        return typeof key === 'string' ? key : null;
      }
      current = parent;
    }
    return null;
  }

  /** A keystroke target where ⌘Z means the slide (not a code editor or a field in it). */
  private isSlideEditingTarget(target: EventTarget | null): boolean {
    const el = target as Element | null;
    if (!el || typeof el.closest !== 'function' || !this.slidesEl?.contains(el)) return false;
    const fields =
      'input, textarea, select, .cm-editor, .sp-wrapper, .sandpack-embed, .mojishell-embed';
    if (el.closest(fields)) return false;
    return sectionOf(el, this.slidesEl) !== null;
  }

  /** Whether there is a step to undo / redo. */
  canHistory(kind: HistoryKind): boolean {
    return (kind === 'undo' ? this.undoManager.undoStack : this.undoManager.redoStack).length > 0;
  }

  /**
   * Undo (or redo) this person's last own slide edit. Never on a slide
   * someone else holds (that step is dropped, with a notice); a free slide is
   * claimed first and the step runs once the claim is confirmed.
   */
  history(kind: HistoryKind): boolean {
    if (!this.slidesEl || this.destroyed) return false;
    this.flushLocal();
    const um = this.undoManager;
    const prop = kind === 'undo' ? 'undoStack' : 'redoStack';
    while (um[prop].length > 0) {
      const stack = um[prop];
      const top = stack[stack.length - 1];
      const slides: HistorySlides =
        (top.meta.get(HISTORY_SLIDES) as HistorySlides | undefined) ?? new Map();
      const blocked = [...slides.keys()].find(id => this.lockedByOther(id));
      if (blocked) {
        stack.pop();
        const holder = this.otherHolder(blocked);
        this.opts.notify(
          `${holder ? editingLabel(holder.name) : 'Someone is editing'} that slide, so that change stays.`
        );
        return false;
      }
      const htmlSlide: string | null = [...slides].find(([, html]) => html)?.[0] ?? null;
      if (htmlSlide) {
        // Typing there still waits on a claim: let it land first.
        if (this.pendingEdits.has(htmlSlide)) return false;
        const current = this.held as Held | null;
        if (!(current?.slideId === htmlSlide && current.confirmed)) {
          if (current?.slideId !== htmlSlide) {
            if (this.isOwnGoneLock(getLock(this.doc, htmlSlide))) this.takeOver(htmlSlide);
            else if (this.lockStateOf(htmlSlide) === 'free') this.claim(htmlSlide);
          }
          const held = this.held as Held | null;
          if (!held || held.slideId !== htmlSlide) return false;
          if (!held.confirmed) {
            this.pendingHistory = { kind, slideId: htmlSlide, at: this.clock() };
            return true;
          }
        }
      }
      // This one step alone: Yjs would fall through to the next on a no-op,
      // past the lock checks above.
      const rest = stack.slice(0, -1);
      um[prop] = [top];
      let done: unknown = null;
      try {
        done = kind === 'undo' ? um.undo() : um.redo();
      } finally {
        um[prop] = [...rest, ...um[prop]];
      }
      if (!done) continue; // replaced by someone since: nothing to undo there
      this.showHistory(slides);
      return true;
    }
    return false;
  }

  /** Put an undone / redone step on screen (held slides included). */
  private showHistory(slides: HistorySlides): void {
    for (const id of slides.keys()) {
      const el = this.sectionEl(id);
      const map = deckSlides(this.doc).get(id);
      const base = this.baseline.get(id);
      if (!el || !(map instanceof Y.Map) || !base) continue;
      const yHtml = readSlideHtml(map);
      if (sectionChildren(el).length === 0 && yHtml !== base.yHtml) this.renderHtml(id, el, yHtml);
      this.deferred.delete(id);
      this.markEdit(id);
    }
    this.render(); // attributes and visibility
    // Show the slide the step changed.
    const shown = [...slides].find(([, html]) => html)?.[0] ?? [...slides.keys()][0];
    if (shown && shown !== this.currentSlideId()) {
      const bookmark = this.saveSelection();
      this.goTo(shown);
      this.restoreSelection(bookmark);
    }
  }

  // ─── UI state ────────────────────────────────────────────────────────────

  private onSlideChanged(): void {
    const id = this.currentSlideId();
    if (id && this.deferred.has(id)) this.renderDeferred([id]);
    this.session.setCurrentSlide(id);
    this.emit();
  }

  /**
   * Render remote html that waited because its slide was off screen — the
   * given slides, or all of them (the overview shows every slide).
   */
  renderDeferred(ids: Iterable<string> = [...this.deferred]): void {
    const slidesEl = this.slidesEl;
    if (!slidesEl) return;
    for (const id of [...ids]) {
      this.deferred.delete(id);
      const map = deckSlides(this.doc).get(id);
      const el = slidesEl.querySelector(
        `section[data-cm-id="${CSS.escape(id)}"]`
      ) as HTMLElement | null;
      const base = this.baseline.get(id);
      if (!el || !(map instanceof Y.Map) || !base) continue;
      const yHtml = readSlideHtml(map);
      if (yHtml === base.yHtml || this.held?.slideId === id || this.pendingEdits.has(id)) continue;
      if (!this.lockedByOther(id) && this.busyIn(id, el)) {
        this.deferred.add(id); // still being worked on here: later
        continue;
      }
      this.renderHtml(id, el, yHtml);
    }
    this.emit();
  }

  private emit(): void {
    if (this.destroyed) return;
    const locks: Record<string, SlideLockView> = {};
    for (const [slideId, lock] of allLocks(this.doc)) {
      // Your own lock from a gone tab is not shown: focusing the slide picks it up.
      if (this.isOwnGoneLock(lock)) continue;
      const state = lockState(lock, this.doc.clientID, this.lockContext(slideId));
      locks[slideId] = lockView(slideId, lock, state);
    }
    const state: BridgeUiState = {
      locks,
      heldSlideId: this.held?.slideId ?? null,
      currentSlideId: this.currentSlideId(),
      revision: this.revision,
      conflicts: this.myConflicts(),
      theme: readDeckThemes(this.doc).theme,
    };
    const key = json(state);
    if (key === this.lastState) return;
    this.lastState = key;
    this.opts.onState(state);
  }
}
