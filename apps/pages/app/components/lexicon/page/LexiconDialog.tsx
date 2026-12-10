import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

import { useDialogKeys } from '~/components/ui/useDialogKeys.ts';

export interface LexiconDialogProps {
  /** Accessible name (the visible heading is the content's own). */
  label: string;
  /** Esc and the scrim close it; ignored while `busy`. */
  onClose: () => void;
  busy?: boolean;
  children: ReactNode;
}

/**
 * The Lexicon page's term dialog (never a native one): a scrim and a centred
 * box, a bottom sheet on a phone. Focus moves in on open (to the content's
 * own first field, or the box) and back to what had it on close; Escape
 * closes it and Tab stays inside wherever focus is (`useDialogKeys`, as the
 * app's other dialogs). Inside the webapp's auto-height frame the box sits in
 * the part of the page the host shows (`cm-dialog-layer`, tailwind.css).
 */
export function LexiconDialog({ label, onClose, busy = false, children }: LexiconDialogProps) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const close = useCallback(() => {
    if (!busyRef.current) closeRef.current();
  }, []);

  useDialogKeys(boxRef, close);

  // What had focus as it opened, read while it first renders: by the time its
  // effects run the content's own field may have taken focus already.
  const [previous] = useState(() =>
    typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null
  );

  useEffect(() => {
    const box = boxRef.current;
    if (box && !box.contains(document.activeElement)) {
      const first = box.querySelector<HTMLElement>(
        '[autofocus], textarea, input, select, button:not([disabled])'
      );
      (first ?? box).focus();
    }
    return () => {
      if (previous?.isConnected) previous.focus();
    };
  }, [previous]);

  return (
    <div className="lxp-layer cm-dialog-layer">
      <div className="lxp-scrim" aria-hidden="true" onClick={close} />
      <div
        ref={boxRef}
        className="lxp-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={label}
        tabIndex={-1}
      >
        {children}
      </div>
    </div>
  );
}
