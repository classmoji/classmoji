import { IconX } from '@tabler/icons-react';

interface BannerDismissButtonProps {
  onClick: () => void;
  /** Color/hover classes — each banner tints its dismiss to match its own
   * background (neutral, error-red, accent-green), so that part stays per
   * caller; the box size, icon and behavior are shared. */
  className?: string;
}

/** A banner/toast's dismiss "X" — same box size and icon everywhere, color
 * left to the caller since it has to match its own banner's background. */
const BannerDismissButton = ({ onClick, className = '' }: BannerDismissButtonProps) => (
  <button
    type="button"
    onClick={onClick}
    aria-label="Dismiss"
    className={`grid h-7 w-7 shrink-0 cursor-pointer place-items-center rounded-md border-0 bg-transparent transition-colors ${className}`}
  >
    <IconX size={16} />
  </button>
);

export default BannerDismissButton;
