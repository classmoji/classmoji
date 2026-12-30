import type { KeyboardEvent, SyntheticEvent } from 'react';

const stop = (event: SyntheticEvent) => event.stopPropagation();

/**
 * Handlers that keep typing and clicks in an exercise from the page editor or
 * the deck around it, which would take a keystroke or a paste for their own.
 * React stops the native event too, at the root or portal the exercise is in,
 * which is inside the editor's element and below the document.
 */
export const keepEvents = {
  onKeyDown: stop,
  onKeyUp: stop,
  onKeyPress: stop,
  onBeforeInput: stop,
  onInput: stop,
  onPaste: stop,
  onCopy: stop,
  onCut: stop,
  onMouseDown: stop,
  onDoubleClick: stop,
  onDragStart: stop,
  onDrop: stop,
};

/** The arrows, and what a clicker sends. */
const TURNS_SLIDE = /^(Arrow(Up|Down|Left|Right)|Page(Up|Down))$/;
const TYPED_IN = 'input, textarea, select, .cm-editor, [contenteditable="true"]';

/**
 * The same for an exercise on a slide, except that a key that turns slides
 * goes on to the deck from a button: after Run the button still has the
 * focus. (A control that uses such a key itself has stopped it by then.)
 */
export const keepDeckEvents = {
  ...keepEvents,
  onKeyDown(event: KeyboardEvent) {
    const { altKey, ctrlKey, metaKey, shiftKey } = event;
    const turns = TURNS_SLIDE.test(event.key) && !(altKey || ctrlKey || metaKey || shiftKey);
    if (!turns || (event.target as Element).closest(TYPED_IN)) event.stopPropagation();
  },
};
