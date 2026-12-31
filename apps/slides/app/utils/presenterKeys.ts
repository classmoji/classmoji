/**
 * Whether a key pressed on `target` belongs to what has the focus, so it is
 * not one of the presenter's shortcuts (S, Q, Escape): someone is typing, or
 * using a code exercise, where Escape closes a menu and letters are code.
 *
 * The Sandpack code editor (CodeMirror) is a contenteditable div, not an
 * input, so contenteditable counts too: the same rule as Reveal.js's own
 * keyboard handler.
 */
export function isKeyOfContent(target: EventTarget | null): boolean {
  const element = target as Partial<HTMLElement> | null;
  return Boolean(
    element?.isContentEditable ||
    element?.closest?.('input, textarea, select, [contenteditable="true"], .code-exercise')
  );
}
