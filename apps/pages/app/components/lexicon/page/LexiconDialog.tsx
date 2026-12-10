import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';

export interface LexiconDialogProps {
  /** Accessible name (the visible heading is the content's own). */
  label: string;
  /** Esc and the scrim close it; ignored while `busy`. */
  onClose: () => void;
  busy?: boolean;
  /** `alertdialog` for a confirmation. */
  role?: 'dialog' | 'alertdialog';
  children: ReactNode;
}

/**
 * The Lexicon page's in-app dialog (never a native one): a scrim and a
 * centred box. Focus moves in on open (to the content's own first field, or
 * the box) and back to what had it on close; Tab stays inside. Inside the
 * webapp's auto-height frame the box sits in the part of the page the host
 * shows (`--embed-viewport-top`, lexicon-page.css).
 */
export function LexiconDialog({
  label,
  onClose,
  busy = false,
  role = 'dialog',
  children,
}: LexiconDialogProps) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const busyRef = useRef(busy);
  busyRef.current = busy;

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const box = boxRef.current;
    if (box && !box.contains(document.activeElement)) {
      const first = box.querySelector<HTMLElement>(
        '[autofocus], textarea, input, select, button:not([disabled])'
      );
      (first ?? box).focus();
    }
    return () => previous?.focus?.();
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (!busyRef.current) closeRef.current();
      return;
    }
    if (event.key !== 'Tab') return;
    const box = boxRef.current;
    if (!box) return;
    const focusable = [
      ...box.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      ),
    ];
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  return (
    <div className="lxp-layer" onKeyDown={onKeyDown}>
      <div
        className="lxp-scrim"
        aria-hidden="true"
        onClick={() => {
          if (!busyRef.current) closeRef.current();
        }}
      />
      <div
        ref={boxRef}
        className="lxp-dialog"
        role={role}
        aria-modal="true"
        aria-label={label}
        tabIndex={-1}
      >
        {children}
      </div>
    </div>
  );
}
