import { useEffect, type RefObject } from 'react';

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Whether `target` is a combobox showing its list: an Escape there is the
 * combobox's (it closes the list), not the dialog's.
 */
function listOpenOn(target: EventTarget | null): boolean {
  return target instanceof Element && target.matches('[role="combobox"][aria-expanded="true"]');
}

/**
 * Escape closes the dialog and Tab stays inside its panel, wherever focus is
 * on the page: the pages app's hand-rolled dialog idiom (`ConfirmDialog`, the
 * Lexicon page's term dialog, the media dialogs). Listens on the window in the
 * capture phase, so the key is the dialog's before anything under it sees it:
 * the Escape goes no further (nothing under the dialog acts on it, and in the
 * webapp's frame it never closes the host's drawer, `forwardPageEscape`). An
 * Escape on a combobox showing its list is left to the combobox, which closes
 * the list; the next Escape closes the dialog.
 */
export function useDialogKeys(panelRef: RefObject<HTMLElement | null>, onClose: () => void) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (listOpenOn(event.target)) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key !== 'Tab') return;
      const panel = panelRef.current;
      if (!panel) return;
      const focusable = panel.querySelectorAll<HTMLElement>(FOCUSABLE);
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !panel.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !panel.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [panelRef, onClose]);
}
