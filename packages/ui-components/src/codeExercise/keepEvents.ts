import type { SyntheticEvent } from 'react';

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
