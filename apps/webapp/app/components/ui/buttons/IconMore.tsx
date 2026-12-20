import { forwardRef } from 'react';
import type { ButtonHTMLAttributes } from 'react';
import { IconDotsVertical } from '@tabler/icons-react';

interface IconMoreProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  label: string;
  size?: number;
}

/** A "more actions" kebab trigger, meant to sit inside an antd Dropdown as its
 * trigger child. antd's Dropdown clones that child to attach its own onClick
 * and ref, so this forwards both — a bare component that ignores them never
 * opens the menu. Also stops both click and keydown propagation itself, so it
 * works inside a clickable row/card without also triggering the row's own
 * click handler or Enter/Space keyboard toggle. */
const IconMore = forwardRef<HTMLButtonElement, IconMoreProps>(function IconMore(
  { label, size = 16, onClick, onKeyDown, className, ...rest },
  ref
) {
  return (
    <button
      {...rest}
      ref={ref}
      type="button"
      aria-label={label}
      onClick={e => {
        e.stopPropagation();
        onClick?.(e);
      }}
      onKeyDown={e => {
        e.stopPropagation();
        onKeyDown?.(e);
      }}
      className={`inline-flex h-7 w-7 items-center justify-center rounded-md text-ink-3 transition-colors hover:bg-nav-hover hover:text-ink-1 ${className ?? ''}`}
    >
      <IconDotsVertical size={size} />
    </button>
  );
});

export default IconMore;
