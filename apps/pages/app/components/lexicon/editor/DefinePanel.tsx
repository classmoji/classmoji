import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ShowSelectionExtension } from '@blocknote/core/extensions';
import { TextSelection } from 'prosemirror-state';

import { LEXICON_LIMITS } from '@classmoji/utils';

import { BookIcon } from '../TermCard.tsx';
import {
  createLexiconTerm,
  LexiconRequestError,
  updateLexiconTerm,
  type TermUpdateInput,
} from '../lexiconApi.ts';
import type { LexiconCard, LexiconCards, LexiconModuleOption } from '../types.ts';
import {
  useLexiconEditor,
  type DefineRequest,
  type LexiconEditorValue,
} from './lexiconEditorContext.ts';
import { TermForm, type TermFormValues } from './TermForm.tsx';
import {
  applyTermMark,
  otherMentionCount,
  rangeStill,
  removeTermMark,
  selectionForDefine,
  termAtSelection,
  termNames,
  termRangeStill,
  type LexiconHostEditor,
  type TermRange,
  type TextRange,
} from './termMarks.ts';

const SELECTION_CHANGED = 'The selected text changed. Select it again and press Define.';
const SAVE_FAILED = 'Couldn’t save the term. Try again.';
const PANEL_GAP = 8;

/**
 * The left offset, inside `box` (the positioned container), for a float of
 * `width` that starts at the viewport x `anchor`: kept inside the container
 * and inside the page's first screen width, whichever is narrower (a phone).
 * Measured in page coordinates, so a page already scrolled sideways (BlockNote's
 * toolbar is wider than a phone) does not push the float further out.
 */
export function floatLeft(anchor: number, box: DOMRect, width: number): number {
  const screen = document.documentElement.clientWidth;
  const boxLeft = box.left + window.scrollX;
  const min = Math.max(0, PANEL_GAP - boxLeft);
  const max = Math.min(box.width, screen - boxLeft - PANEL_GAP) - width;
  return Math.round(Math.max(min, Math.min(anchor - box.left, max)));
}
const SHOW_SELECTION_KEY = 'lexiconDefine';

/** Where the panel works: the text to mark, and the term already on it. */
interface Target {
  range: TextRange;
  active: TermRange | null;
}

function targetFor(editor: LexiconHostEditor, request: DefineRequest): Target | null {
  const state = editor.prosemirrorState;
  if (request.kind === 'edit') {
    const active = termRangeStill(state, {
      id: request.termId,
      from: request.from,
      to: request.to,
    });
    if (!active) return null;
    return { range: { ...active, text: state.doc.textBetween(active.from, active.to) }, active };
  }
  const range = selectionForDefine(state);
  if (!range) return null;
  const term = termAtSelection(state);
  // A term counts when the selection lies within it.
  const active = term && term.from <= range.from && range.to <= term.to ? term : null;
  return { range, active };
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** How well `card` matches `query` (lower is better), or -1. */
function matchRank(card: LexiconCard, query: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 3;
  const all = termNames(card).map(name => name.toLowerCase());
  if (all.includes(q)) return 0;
  if (all.some(name => name.startsWith(q))) return 1;
  if (all.some(name => name.includes(q))) return 2;
  return -1;
}

type Item =
  | { key: string; kind: 'mark'; card: LexiconCard }
  | { key: string; kind: 'alias'; card: LexiconCard }
  | { key: string; kind: 'new'; term: string };

export function searchItems(terms: LexiconCards, query: string, selected: string): Item[] {
  const ranked = Object.values(terms)
    .map(card => ({ card, rank: matchRank(card, query) }))
    .filter(entry => entry.rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.card.term.localeCompare(b.card.term))
    .slice(0, 6)
    .map(entry => entry.card);
  const items: Item[] = ranked.map(card => ({ key: `mark-${card.id}`, kind: 'mark', card }));
  const top = ranked[0];
  // No alias offer for words that already name a term (this one or another).
  const named = Object.values(terms).some(card =>
    termNames(card).some(name => same(name, selected))
  );
  if (
    top &&
    query.trim() &&
    !named &&
    top.aliases.length < LEXICON_LIMITS.maxAliases &&
    selected.length <= LEXICON_LIMITS.aliasMaxChars
  ) {
    items.unshift({ key: `alias-${top.id}`, kind: 'alias', card: top });
  }
  const name = (query.trim() || selected).slice(0, LEXICON_LIMITS.termMaxChars);
  if (name && !Object.values(terms).some(card => same(card.term, name))) {
    items.push({ key: 'new', kind: 'new', term: name });
  }
  return items;
}

/** The names an item's mentions are counted by: what the term will be called once picked. */
function itemNames(item: Item, selected: string): string[] {
  if (item.kind === 'new') return [item.term];
  if (item.kind === 'alias') return [...termNames(item.card), selected];
  return termNames(item.card);
}

/**
 * The module a card's term has, among the class's modules: null for none,
 * undefined when it is not among them (the form then keeps it as it is).
 */
export function moduleIdFor(
  card: LexiconCard,
  modules: readonly LexiconModuleOption[]
): string | null | undefined {
  if (!card.moduleId) return null;
  return modules.some(module => module.id === card.moduleId) ? card.moduleId : undefined;
}

function snippet(text: string, max = 90): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

export interface DefinePanelProps {
  editor: LexiconHostEditor;
  /** The editor's wrapper (`position: relative`): the panel is placed in it. */
  container: HTMLElement | null;
  /** A term was marked here (picked, made, or given another name): offer its other mentions. */
  onMarked: (card: LexiconCard, marked: { from: number; to: number }) => void;
}

/**
 * The Define panel: opened by the toolbar's Define (for the selected text) or
 * by the term menu's "Edit definition" (for a marked term).
 *
 * - Search the class's terms; pick one to mark the selection.
 * - "Add as another name for X": the selected words become one of X's other
 *   names, and are marked as X.
 * - "New term": an inline form (the term prefilled with the selection, its
 *   other names, its module, a definition, an optional example); saving
 *   marks the selection.
 * - On a marked term: "Edit definition" and "Remove mark".
 *
 * Each way of marking ends in the same offer to mark the term's other
 * mentions, and the search's hint counts them the same way
 * (`otherMentionCount`). Marks are applied to the selection as it is when the
 * work is done (a live peer may have moved it), and only if it is still the
 * same text. Esc in the form does what Cancel does; Esc in the search, a
 * press outside or focus leaving the panel closes it.
 */
export function DefinePanel({ editor, container, onMarked }: DefinePanelProps) {
  const lexicon = useLexiconEditor();
  const request = lexicon?.request ?? null;
  // A new request is a new panel (fresh state).
  const seq = useRef(0);
  const last = useRef<DefineRequest | null>(null);
  if (request && request !== last.current) seq.current += 1;
  last.current = request;
  if (!lexicon || !request) return null;
  return (
    <OpenPanel
      key={seq.current}
      lexicon={lexicon}
      editor={editor}
      container={container}
      request={request}
      onMarked={onMarked}
    />
  );
}

type View = 'search' | 'new' | 'edit';

function OpenPanel({
  lexicon,
  editor,
  container,
  request,
  onMarked,
}: DefinePanelProps & { lexicon: LexiconEditorValue; request: DefineRequest }) {
  const [target] = useState(() => targetFor(editor, request));
  const [view, setView] = useState<View>(request.kind === 'edit' ? 'edit' : 'search');
  const [query, setQuery] = useState(() => target?.range.text ?? '');
  const [activeIndex, setActiveIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [formTerm, setFormTerm] = useState('');
  const panelRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  // A save that ends after the panel closed only records the term.
  const alive = useRef(true);
  const ids = useId();
  const { close, refresh, upsert, terms, modules, pageId, apiBase } = lexicon;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const done = useCallback(
    (cursorAt?: number) => {
      close();
      try {
        if (typeof cursorAt === 'number') {
          editor.transact(tr => {
            tr.setSelection(TextSelection.create(tr.doc, Math.min(cursorAt, tr.doc.content.size)));
          });
        }
        editor.focus();
      } catch {
        // The editor went away with the page.
      }
    },
    [close, editor]
  );

  // Nothing to work on (the selection went, or the term is gone).
  useEffect(() => {
    if (!target) close();
  }, [target, close]);

  // The class's terms may have changed since the page loaded (a colleague's,
  // an MCP client's): read them once as the panel opens; the search filters
  // what is here.
  useEffect(() => {
    void refresh();
  }, [refresh]);

  // The selection stays drawn while focus is in the panel.
  useEffect(() => {
    const show = editor.getExtension(ShowSelectionExtension);
    show?.showSelection(true, SHOW_SELECTION_KEY);
    return () => show?.showSelection(false, SHOW_SELECTION_KEY);
  }, [editor]);

  useEffect(() => {
    if (view === 'search') inputRef.current?.focus();
  }, [view]);

  // Under the text it works on, inside the editor's wrapper.
  useLayoutEffect(() => {
    const panel = panelRef.current;
    const pmView = editor.prosemirrorView;
    if (!panel || !container || !target || !pmView) return;
    try {
      const start = pmView.coordsAtPos(target.range.from);
      const end = pmView.coordsAtPos(target.range.to);
      const box = container.getBoundingClientRect();
      const left = floatLeft(start.left, box, panel.offsetWidth);
      const top = Math.max(start.bottom, end.bottom) - box.top + PANEL_GAP;
      panel.style.left = `${Math.round(left)}px`;
      panel.style.top = `${Math.round(top)}px`;
    } catch {
      // A position no longer in the document: the panel keeps its place.
    }
  });

  // A press outside the panel closes it.
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const panel = panelRef.current;
      if (panel && event.target instanceof Node && !panel.contains(event.target)) close();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [close]);

  const items = useMemo(
    () => (target ? searchItems(terms, query, target.range.text) : []),
    [terms, query, target]
  );
  const clampedIndex = Math.min(activeIndex, Math.max(0, items.length - 1));
  const activeItem = items[clampedIndex] ?? null;

  // The other mentions the highlighted item would offer to mark.
  const hint = useMemo(() => {
    if (!target || !activeItem) return null;
    const count = otherMentionCount(
      editor.prosemirrorState,
      itemNames(activeItem, target.range.text),
      target.range
    );
    if (count === 0) return null;
    const name = activeItem.kind === 'new' ? activeItem.term : activeItem.card.term;
    return { count, name };
  }, [editor, target, activeItem]);

  const activeCard = target?.active ? (terms[target.active.id] ?? null) : null;
  // The card as the edit form opened on it: the form's starting values, and
  // what a save compares against (a refresh may bring a colleague's newer
  // text meanwhile; only what this person changed is sent).
  const liveEditCard = request.kind === 'edit' ? (terms[request.termId] ?? null) : activeCard;
  const [editSnapshot, setEditSnapshot] = useState<LexiconCard | null>(null);
  useEffect(() => {
    if (view === 'edit' && !editSnapshot && liveEditCard) setEditSnapshot(liveEditCard);
  }, [view, editSnapshot, liveEditCard]);
  const editCard = editSnapshot ?? liveEditCard;

  if (!target) return null;

  /** Mark the selection (as it is now) as `card`; null when it changed. */
  const markNow = (card: LexiconCard): { from: number; to: number } | null => {
    const range = rangeStill(editor.prosemirrorState, target.range);
    if (!range) return null;
    applyTermMark(editor, range, card.id);
    return range;
  };

  /** Mark the selection as `card` and close, with the offer; false when the selection changed. */
  const markAndClose = (card: LexiconCard): boolean => {
    const marked = markNow(card);
    if (!marked) return false;
    done(marked.to);
    onMarked(card, marked);
    return true;
  };

  const fail = (reason: unknown) => {
    setBusy(false);
    setSavingKey(null);
    setError(reason instanceof LexiconRequestError ? reason.message : SAVE_FAILED);
  };

  const pick = (item: Item) => {
    setError(null);
    setNotice(null);
    if (item.kind === 'mark') {
      if (!markAndClose(item.card)) setError(SELECTION_CHANGED);
      return;
    }
    if (item.kind === 'new') {
      setFormTerm(item.term);
      setView('new');
      return;
    }
    // Another name for an existing term, then the mark.
    const card = item.card;
    setBusy(true);
    setSavingKey(item.key);
    updateLexiconTerm(apiBase, pageId, card.id, {
      aliases: [...card.aliases, target.range.text],
    }).then(saved => {
      upsert(saved);
      if (!alive.current) return;
      setBusy(false);
      setSavingKey(null);
      if (!markAndClose(saved)) {
        setNotice(
          `Saved “${target.range.text}” as another name for ${saved.term}. Select the word again to mark it.`
        );
      }
    }, fail);
  };

  const createTerm = (values: TermFormValues) => {
    setBusy(true);
    setError(null);
    createLexiconTerm(apiBase, pageId, {
      term: values.term.trim(),
      definition: values.definition.trim(),
      aliases: values.aliases,
      example: values.example.trim() ? values.example : null,
      ...(values.moduleId ? { module_id: values.moduleId } : {}),
    }).then(saved => {
      upsert(saved);
      if (!alive.current) return;
      setBusy(false);
      if (!markAndClose(saved)) {
        // Saved, but the text is not there to mark: back to the search,
        // the new term listed.
        setView('search');
        setQuery(saved.term);
        setActiveIndex(0);
        setNotice(`Saved “${saved.term}”. Select the word again to mark it.`);
      }
    }, fail);
  };

  const editTerm = (card: LexiconCard, values: TermFormValues) => {
    const change: TermUpdateInput = {};
    if (values.term.trim() !== card.term) change.term = values.term.trim();
    if (values.definition.trim() !== card.definition) change.definition = values.definition.trim();
    const example = values.example.trim() ? values.example : null;
    if (example !== card.example) change.example = example;
    if (values.aliases.join('\n') !== card.aliases.join('\n')) change.aliases = values.aliases;
    if (values.moduleId !== undefined) change.module_id = values.moduleId;
    if (Object.keys(change).length === 0) {
      done();
      return;
    }
    setBusy(true);
    setError(null);
    updateLexiconTerm(apiBase, pageId, card.id, change).then(saved => {
      upsert(saved);
      if (alive.current) done();
    }, fail);
  };

  const removeMark = () => {
    if (!target.active) return;
    const range = termRangeStill(editor.prosemirrorState, target.active);
    if (!range) {
      setError('That term is no longer marked here.');
      return;
    }
    removeTermMark(editor, range);
    done(range.to);
  };

  /** Cancel in the form: back to the search, or closed when the panel opened on the form. */
  const cancelForm = () => {
    setError(null);
    if (view === 'edit' && request.kind === 'edit') {
      done();
      return;
    }
    setEditSnapshot(null);
    setView('search');
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (view === 'search') done();
      else if (!busy) cancelForm();
      return;
    }
    if (view !== 'search' || items.length === 0) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex((clampedIndex + 1) % items.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((clampedIndex - 1 + items.length) % items.length);
    } else if (event.key === 'Enter' && event.target === inputRef.current) {
      event.preventDefault();
      if (!busy && activeItem) pick(activeItem);
    }
  };

  // Focus moving to something outside the panel closes it. A null target
  // (the window lost focus, or the focused control left with a view change)
  // keeps it.
  const onBlur = (event: React.FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget;
    if (next instanceof Node && !event.currentTarget.contains(next)) close();
  };

  const listId = `${ids}-list`;
  const optionId = (index: number) => `${ids}-option-${index}`;

  return (
    <div
      ref={panelRef}
      className="lx-pop"
      role="dialog"
      aria-label={view === 'search' ? `Define “${target.range.text}”` : 'Term'}
      onKeyDown={onKeyDown}
      onBlur={onBlur}
    >
      {view === 'new' ? (
        <TermForm
          title="New term"
          initial={{ term: formTerm, aliases: [], definition: '', example: '', moduleId: null }}
          modules={modules}
          submitLabel="Save term"
          busy={busy}
          error={error}
          onSubmit={createTerm}
          onCancel={cancelForm}
        />
      ) : view === 'edit' ? (
        editCard ? (
          <TermForm
            title={`Edit “${editCard.term}”`}
            initial={{
              term: editCard.term,
              aliases: editCard.aliases,
              definition: editCard.definition,
              example: editCard.example ?? '',
              moduleId: moduleIdFor(editCard, modules),
            }}
            modules={modules}
            keptModule={editCard.moduleTitle}
            submitLabel="Save"
            busy={busy}
            error={error}
            onSubmit={values => editTerm(editCard, values)}
            onCancel={cancelForm}
          />
        ) : (
          <p className="lx-pop-note">This term is not in the class’s lexicon any more.</p>
        )
      ) : (
        <>
          {target.active ? (
            <div className="lx-pop-marked">
              <div className="lx-pop-marked-text">
                <span className="lx-pop-group">Marked as</span>
                <b>{activeCard ? activeCard.term : 'a term not in this class’s lexicon'}</b>
                {activeCard ? <small>{snippet(activeCard.definition)}</small> : null}
              </div>
              <div className="lx-pop-actions">
                {activeCard ? (
                  <button
                    type="button"
                    className="lx-btn lx-btn-ghost"
                    onClick={() => {
                      setError(null);
                      setNotice(null);
                      setEditSnapshot(activeCard);
                      setView('edit');
                    }}
                  >
                    Edit definition
                  </button>
                ) : null}
                <button type="button" className="lx-btn lx-btn-ghost" onClick={removeMark}>
                  Remove mark
                </button>
              </div>
            </div>
          ) : null}
          <div className="lx-pop-search">
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              aria-hidden="true"
            >
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.5-3.5" />
            </svg>
            <input
              ref={inputRef}
              value={query}
              onChange={event => {
                setQuery(event.target.value);
                setActiveIndex(0);
              }}
              placeholder="Search the class’s terms"
              aria-label="Search the class’s terms"
              role="combobox"
              aria-expanded="true"
              aria-controls={listId}
              aria-activedescendant={items.length > 0 ? optionId(clampedIndex) : undefined}
              aria-autocomplete="list"
              autoComplete="off"
              spellCheck={false}
            />
          </div>
          <div
            id={listId}
            role="listbox"
            aria-label="Terms"
            aria-busy={busy || undefined}
            className="lx-pop-list"
          >
            {items.length === 0 ? (
              <p className="lx-pop-note">No terms match.</p>
            ) : (
              items.map((item, index) => (
                <div
                  key={item.key}
                  id={optionId(index)}
                  role="option"
                  tabIndex={-1}
                  aria-selected={index === clampedIndex}
                  aria-disabled={busy || undefined}
                  className={`lx-pop-item${index === clampedIndex ? ' is-active' : ''}${
                    savingKey === item.key ? ' is-saving' : ''
                  }`}
                  onPointerDown={event => event.preventDefault()}
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => {
                    if (!busy) pick(item);
                  }}
                >
                  {item.kind === 'new' ? (
                    <svg
                      width="15"
                      height="15"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      aria-hidden="true"
                    >
                      <path d="M12 5v14M5 12h14" />
                    </svg>
                  ) : (
                    <BookIcon size={15} />
                  )}
                  <div>
                    {item.kind === 'mark' ? (
                      <>
                        <b>{item.card.term}</b>
                        <small>{snippet(item.card.definition)}</small>
                      </>
                    ) : item.kind === 'alias' ? (
                      <>
                        <b>
                          Add “{target.range.text}” as another name for {item.card.term}
                        </b>
                        <small>
                          {savingKey === item.key ? 'Saving…' : snippet(item.card.definition)}
                        </small>
                      </>
                    ) : (
                      <>
                        <b>New term “{item.term}”</b>
                        <small>Write a definition for the whole class</small>
                      </>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
          {error ? (
            <p className="lx-form-error lx-pop-error" role="alert">
              {error}
            </p>
          ) : null}
          {notice ? (
            <p className="lx-pop-notice" role="status">
              {notice}
            </p>
          ) : null}
          {hint ? (
            <div className="lx-pop-hint">
              You can then mark {hint.count} other mention{hint.count === 1 ? '' : 's'} of “
              {hint.name}” on this page.
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
