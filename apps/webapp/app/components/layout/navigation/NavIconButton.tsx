import type { ComponentType, MouseEventHandler } from 'react';

interface NavIconButtonProps {
  icon: ComponentType<{ size?: number }>;
  title: string;
  onClick: MouseEventHandler<HTMLButtonElement>;
  /** Falls back to `title` when omitted. */
  ariaLabel?: string;
}

/** A header's icon-only nav button (the docs link today): a plain square,
 * quiet until hovered. Shared by the signed-in UserHeader and the
 * logged-out landing AppBar, which previously hand-rolled it separately. */
const NavIconButton = ({ icon: Icon, title, onClick, ariaLabel }: NavIconButtonProps) => (
  <button
    type="button"
    title={title}
    aria-label={ariaLabel ?? title}
    className="w-9 h-9 rounded-lg grid place-items-center text-ink-3 hover:bg-nav-hover transition-colors cursor-pointer border-none bg-transparent"
    onClick={onClick}
  >
    <Icon size={16} />
  </button>
);

export default NavIconButton;
