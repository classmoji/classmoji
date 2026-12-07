import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { IconCheck } from '@tabler/icons-react';
import { savedExplainer, type SaveHost } from '~/utils/collab.ts';
import { Tooltip } from '~/components/ui/Tooltip.tsx';

/** The longest note a version may carry (it becomes part of the commit message). */
export const VERSION_NOTE_MAX = 200;

/**
 * "Save version" with an optional note: the button opens a small popover
 * with one text field; Enter (or Save) asks for the version, Escape closes.
 *
 * The same control as the slides app's (`apps/slides/app/components/collab/
 * SaveVersionPopover.tsx`), in this app's dark palette. Cmd/Ctrl+S saves a
 * version without a note and never opens it.
 */
export default function SaveVersionPopover({
  onSave,
  saving,
  disabled = false,
  compact = false,
  openDirection,
  saved = false,
  saveHost = 'Github',
}: {
  onSave: (message: string) => void;
  saving: boolean;
  disabled?: boolean;
  /** The floating indicator of an embedded editor: a smaller button. */
  compact?: boolean;
  /**
   * Which way the popover opens. Defaults to up when `compact` (the
   * bottom-anchored floating pill this was built for), down otherwise. The
   * embedded editor's TOP-anchored floating toolbar is compact-sized but
   * still needs 'down' explicitly, or the panel would open off the top of
   * the screen.
   */
  openDirection?: 'up' | 'down';
  /**
   * The embedded floating toolbar has no room for a separate "saved to
   * GitHub" indicator (unlike the full header's own): once the page is
   * saved with no edits since, this button's label doubles as it. False
   * (the default) whenever there are edits since the last save, or none is
   * known yet, so the button keeps saying "Save version".
   */
  saved?: boolean;
  /** Where versions save: the git host, or null in a git-less classroom (the tooltip). */
  saveHost?: SaveHost;
}) {
  const direction = openDirection ?? (compact ? 'up' : 'down');
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
    const onPointer = (event: MouseEvent) => {
      const target = event.target as Node;
      if (panelRef.current?.contains(target) || buttonRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    onSave(note.trim());
    setNote('');
    setOpen(false);
    buttonRef.current?.focus();
  };

  // Compact + saved (no edits since): not a button to click, just the same plain-text look as
  // the "Synced" status beside it — no fill, no ring. The moment an edit lands (`saved` turns
  // false) it animates back into the normal pill, now clickable again. A plain `<span>`, not a
  // disabled `<button>`: a native `disabled` element suppresses hover/focus entirely in most
  // browsers, which would silently swallow this tooltip along with the pointer cursor.
  const flat = compact && saved;

  return (
    <div className="relative">
      {flat ? (
        <Tooltip label={savedExplainer(saveHost)} align="end">
          <span className="flex cursor-default items-center gap-1 rounded-md px-1 py-0.5 text-sm font-medium text-green-600 dark:text-green-400">
            <IconCheck size={14} aria-hidden /> Saved
          </span>
        </Tooltip>
      ) : (
        <button
          ref={buttonRef}
          type="button"
          onClick={() => setOpen(value => !value)}
          disabled={disabled || saving}
          aria-expanded={open}
          aria-controls={panelId}
          className={`font-medium rounded-md ${compact ? 'text-xs' : 'text-sm'} ring-1 transition-[background-color,box-shadow,color,padding] duration-200 cursor-pointer disabled:cursor-not-allowed px-2.5 py-1 text-gray-700 hover:bg-gray-100 disabled:opacity-60 dark:text-gray-200 dark:hover:bg-neutral-800 ${
            compact
              ? 'bg-white/95 shadow-md ring-stone-200 backdrop-blur dark:bg-neutral-900/95 dark:ring-neutral-700'
              : 'ring-gray-300 dark:ring-neutral-600'
          }`}
        >
          {saving ? (
            'Saving version…'
          ) : saved ? (
            <span className="flex items-center gap-1">
              <IconCheck size={14} aria-hidden /> Saved
            </span>
          ) : (
            'Save version'
          )}
        </button>
      )}
      {open && (
        <>
          {/* The arrow: a diamond centered under the BUTTON (this wrapper's
              own width, since only the button — not the much wider panel —
              contributes to it), not under the panel. It overlaps the
              panel's near edge by a few px rather than sitting exactly on
              it: right on the seam, the diamond's left/right corners (its
              ring crossing the panel's straight border at the same point)
              would read as a stray flat mark instead of a clean point —
              pushing the center a little past the edge tucks those corners
              under the panel, so only a smooth, unbroken upper point shows. */}
          <div
            aria-hidden
            className={`absolute left-1/2 z-[1150] h-3 w-3 -translate-x-1/2 rotate-45 bg-white ring-1 ring-gray-200 dark:bg-neutral-900 dark:ring-neutral-700 ${direction === 'up' ? 'bottom-[calc(100%+4px)]' : 'top-[calc(100%+4px)]'}`}
          />
          <div
            ref={panelRef}
            id={panelId}
            className={`absolute right-0 z-[1150] w-72 rounded-lg bg-white p-3 shadow-lg ring-1 ring-gray-200 dark:bg-neutral-900 dark:ring-neutral-700 ${direction === 'up' ? 'bottom-full mb-2' : 'top-full mt-2'}`}
          >
            <form onSubmit={submit}>
              <label
                htmlFor={`${panelId}-note`}
                className="block text-xs font-medium text-gray-600 dark:text-gray-300"
              >
                Note (optional)
              </label>
              <input
                ref={inputRef}
                id={`${panelId}-note`}
                type="text"
                value={note}
                maxLength={VERSION_NOTE_MAX}
                onChange={event => setNote(event.target.value)}
                placeholder="What changed?"
                className="mt-1 w-full rounded-md border border-gray-300 bg-white px-2 py-1 text-sm text-gray-900 placeholder:text-gray-400 focus:outline-none focus:ring-2 focus:ring-blue-500 dark:border-neutral-600 dark:bg-neutral-950 dark:text-gray-100 dark:placeholder:text-gray-500"
              />
              <div className="mt-2 flex justify-end">
                <button
                  type="submit"
                  className="px-3 py-1 text-sm font-medium rounded-md bg-gray-900 text-white hover:bg-gray-700 dark:bg-gray-100 dark:text-gray-900 dark:hover:bg-gray-300 cursor-pointer"
                >
                  Save
                </button>
              </div>
            </form>
          </div>
        </>
      )}
    </div>
  );
}
