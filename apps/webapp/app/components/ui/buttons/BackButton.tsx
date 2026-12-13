import { IconChevronLeft } from '@tabler/icons-react';

interface BackButtonProps {
  onClick: () => void;
  label: string;
  size?: number;
  /** Override the default hover color, for a breadcrumb whose sibling Link
   * hasn't migrated off its own literal color yet - so this extraction
   * doesn't silently recolor half of an otherwise-consistent (if ad hoc)
   * breadcrumb. Defaults to the ink-token convention most call sites use. */
  className?: string;
}

/** The breadcrumb-chevron "back to X" trigger that precedes a Link naming the
 * destination - not a full button, just the icon, so it needs its own
 * accessible name. */
const BackButton = ({
  onClick,
  label,
  size = 18,
  className = 'hover:text-ink-1',
}: BackButtonProps) => (
  <button type="button" onClick={onClick} aria-label={label} className={className}>
    <IconChevronLeft size={size} className="shrink-0" />
  </button>
);

export default BackButton;
