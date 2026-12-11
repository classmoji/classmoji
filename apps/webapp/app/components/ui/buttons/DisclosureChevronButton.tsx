import type { MouseEvent } from 'react';
import { IconChevronDown, IconChevronRight } from '@tabler/icons-react';

interface DisclosureChevronButtonProps {
  expanded: boolean;
  /** Takes the click event so a caller nested in a clickable row can
   * stopPropagation() before toggling. */
  onClick: (e: MouseEvent<HTMLButtonElement>) => void;
  /** Full aria-label, e.g. "Expand Lab 1" or just "Expand". */
  label: string;
  size?: number;
}

/** A row/group's expand-collapse toggle: collapsed points right, expanded
 * points down. Not a dropdown trigger (GradesReleasedControl's own chevron
 * opens a menu, a different control) — this one toggles a group of rows
 * open or closed in place. */
const DisclosureChevronButton = ({
  expanded,
  onClick,
  label,
  size = 14,
}: DisclosureChevronButtonProps) => (
  <button
    type="button"
    onClick={onClick}
    aria-expanded={expanded}
    aria-label={label}
    className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-ink-3 hover:bg-panel-hover hover:text-ink-1"
  >
    {expanded ? <IconChevronDown size={size} /> : <IconChevronRight size={size} />}
  </button>
);

export default DisclosureChevronButton;
