import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { TextSelection } from 'prosemirror-state';
import { toast } from 'react-toastify';

import { ConfirmDialog } from '~/components/forms/ConfirmDialog.tsx';
import type { LexiconCard } from '../types.ts';
import { DefinePanel, floatLeft } from './DefinePanel.tsx';
import { useLexiconEditor } from './lexiconEditorContext.ts';
import {
  applyTermMarks,
  findMentions,
  isDefineShortcut,
  otherMentionCount,
  removeTermMark,
  selectionForDefine,
  termAtSelection,
  termNames,
  termRangeStill,
  type LexiconHostEditor,
  type TermRange,
} from './termMarks.ts';

/**
 * The editor's lexicon controls around the document: the menu on a marked
 * term under the cursor ("Edit definition", "Remove mark"), the Define panel,
 * and the offer, after any mark the panel makes, to mark the term's other
 * mentions on the page.
 */
export function LexiconEditorLayer({
  editor,
  container,
}: {
  editor: LexiconHostEditor;
  container: HTMLElement | null;
}) {
  const lexicon = useLexiconEditor();
  const [offer, setOffer] = useState<{ card: LexiconCard; count: number } | null>(null);
  const canDefine = lexicon?.canDefine === true;
  const open = lexicon?.open;

  // The keyboard way in (`DEFINE_SHORTCUT`): Define for selected text; on a
  // marked term with nothing selected, the term is selected first, so the
  // panel offers "Edit definition" and "Remove mark".
  useEffect(() => {
    if (!canDefine || !open || !container) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isDefineShortcut(event) || !editor.isEditable) return;
      const dom = editor.prosemirrorView?.dom;
      if (!dom || !(event.target instanceof Node) || !dom.contains(event.target)) return;
      const state = editor.prosemirrorState;
      if (!selectionForDefine(state)) {
        const term = state.selection.empty ? termAtSelection(state) : null;
        if (!term) return;
        editor.transact(tr => {
          tr.setSelection(TextSelection.create(tr.doc, term.from, term.to));
        });
        if (!selectionForDefine(editor.prosemirrorState)) return;
      }
      event.preventDefault();
      event.stopPropagation();
      open({ kind: 'define' });
    };
    container.addEventListener('keydown', onKeyDown);
    return () => container.removeEventListener('keydown', onKeyDown);
  }, [editor, container, canDefine, open]);

  const onMarked = useCallback(
    (card: LexiconCard, marked: { from: number; to: number }) => {
      const count = otherMentionCount(editor.prosemirrorState, termNames(card), marked);
      if (count > 0) setOffer({ card, count });
    },
    [editor]
  );

  const markMentions = () => {
    if (!offer) return;
    // Found again now: the document may have moved since the offer.
    const ranges = findMentions(editor.prosemirrorState, termNames(offer.card));
    const count = applyTermMarks(editor, ranges, offer.card.id);
    setOffer(null);
    if (count > 0)
      toast.success(
        `Marked ${count} more mention${count === 1 ? '' : 's'} of “${offer.card.term}”.`
      );
    editor.focus();
  };

  if (!lexicon?.canDefine) return null;
  return (
    <>
      <TermMenu editor={editor} container={container} />
      <DefinePanel editor={editor} container={container} onMarked={onMarked} />
      <ConfirmDialog
        open={offer !== null}
        title="Mark the other mentions?"
        body={
          offer
            ? [
                `“${offer.card.term}” appears ${offer.count} more time${offer.count === 1 ? '' : 's'} on this page without a mark.`,
                'Mark each one as this term? Code and text already marked are left alone.',
              ]
            : []
        }
        confirmLabel={offer ? `Mark ${offer.count}` : 'Mark'}
        cancelLabel="Not now"
        onConfirm={markMentions}
        onCancel={() => {
          setOffer(null);
          editor.focus();
        }}
      />
    </>
  );
}

/**
 * A marked term under the cursor gets a small menu below it: the term's name,
 * "Edit definition" and "Remove mark". Shown only while the editor has focus
 * (or the menu does) and nothing is selected (a selection gets the toolbar's
 * Define). A toolbar: one Tab stop, Left and Right (Home, End) move along it.
 */
function TermMenu({
  editor,
  container,
}: {
  editor: LexiconHostEditor;
  container: HTMLElement | null;
}) {
  const lexicon = useLexiconEditor();
  const [term, setTerm] = useState<TermRange | null>(null);
  const [focusIndex, setFocusIndex] = useState(0);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const requestOpen = lexicon?.request !== null;

  useEffect(() => {
    const update = () => {
      try {
        const state = editor.prosemirrorState;
        const next =
          editor.isEditable && editor.isFocused() && state.selection.empty
            ? termAtSelection(state)
            : null;
        setTerm(prev =>
          prev && next && prev.id === next.id && prev.from === next.from && prev.to === next.to
            ? prev
            : next
        );
      } catch {
        setTerm(null);
      }
    };
    update();
    const offSelection = editor.onSelectionChange(update);
    const offChange = editor.onChange(update);
    const view = editor.prosemirrorView;
    const dom = view?.dom;
    // Blur when focus leaves for somewhere other than this menu.
    const onBlur = (event: FocusEvent) => {
      if (event.relatedTarget instanceof Node && menuRef.current?.contains(event.relatedTarget))
        return;
      setTerm(null);
    };
    dom?.addEventListener('focusin', update);
    dom?.addEventListener('focusout', onBlur);
    return () => {
      offSelection?.();
      offChange?.();
      dom?.removeEventListener('focusin', update);
      dom?.removeEventListener('focusout', onBlur);
    };
  }, [editor]);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    const view = editor.prosemirrorView;
    if (!menu || !term || !container || !view) return;
    try {
      const start = view.coordsAtPos(term.from);
      const box = container.getBoundingClientRect();
      menu.style.left = `${floatLeft(start.left, box, menu.offsetWidth)}px`;
      menu.style.top = `${Math.round(start.bottom - box.top + 6)}px`;
    } catch {
      // The position left the document; the next selection change hides it.
    }
  });

  if (!lexicon || !term || requestOpen) return null;
  const card = lexicon.terms[term.id];
  const remove = () => {
    const range = termRangeStill(editor.prosemirrorState, term);
    if (range) removeTermMark(editor, range);
    setTerm(null);
  };
  const buttonCount = card ? 2 : 1;
  const current = Math.min(focusIndex, buttonCount - 1);

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const moves: Record<string, number> = {
      ArrowRight: (current + 1) % buttonCount,
      ArrowLeft: (current - 1 + buttonCount) % buttonCount,
      Home: 0,
      End: buttonCount - 1,
    };
    const next = moves[event.key];
    if (next === undefined) return;
    event.preventDefault();
    setFocusIndex(next);
    menuRef.current?.querySelectorAll<HTMLButtonElement>('button')[next]?.focus();
  };

  return (
    <div
      ref={menuRef}
      className="lx-term-menu"
      role="toolbar"
      aria-label="Term"
      tabIndex={-1}
      // Keep the editor's focus and cursor: the buttons act on them.
      onMouseDown={event => event.preventDefault()}
      onKeyDown={onKeyDown}
    >
      <span className="lx-term-menu-name">{card ? card.term : 'Unknown term'}</span>
      {card ? (
        <button
          type="button"
          className="lx-term-menu-button"
          tabIndex={current === 0 ? 0 : -1}
          onFocus={() => setFocusIndex(0)}
          onClick={() =>
            lexicon.open({ kind: 'edit', termId: term.id, from: term.from, to: term.to })
          }
        >
          Edit definition
        </button>
      ) : null}
      <button
        type="button"
        className="lx-term-menu-button"
        tabIndex={current === buttonCount - 1 ? 0 : -1}
        onFocus={() => setFocusIndex(buttonCount - 1)}
        onClick={remove}
      >
        Remove mark
      </button>
    </div>
  );
}
