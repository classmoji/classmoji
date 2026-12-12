import { forwardRef } from 'react';
import type { AnchorHTMLAttributes, ButtonHTMLAttributes, ReactNode } from 'react';

interface CommonProps {
  label: string;
  icon: ReactNode;
  className?: string;
}

type AsButton = CommonProps &
  Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className'> & { href?: undefined };
type AsAnchor = CommonProps &
  Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'className'> & { href: string };

export type IconButtonSquareProps = AsButton | AsAnchor;

const CLASSES =
  'inline-flex h-7 w-7 items-center justify-center rounded-md border border-stone-200 text-gray-500 transition-colors hover:bg-gray-50 hover:text-gray-800 dark:border-neutral-700 dark:text-gray-400 dark:hover:bg-neutral-800 dark:hover:text-gray-100';

/** A small bordered, icon-only square button or link — the "panel chrome" look
 * (e.g. a page preview's open-in-new-tab and close controls). Wrap in antd's
 * `Tooltip` at the call site when the tooltip text should differ from `label`. */
export const IconButtonSquare = forwardRef<
  HTMLAnchorElement | HTMLButtonElement,
  IconButtonSquareProps
>(function IconButtonSquare({ label, icon, className, href, ...rest }, ref) {
  const classes = [CLASSES, className].filter(Boolean).join(' ');

  if (href !== undefined) {
    return (
      <a
        {...(rest as AnchorHTMLAttributes<HTMLAnchorElement>)}
        ref={ref as React.Ref<HTMLAnchorElement>}
        href={href}
        aria-label={label}
        className={classes}
      >
        {icon}
      </a>
    );
  }

  return (
    <button
      {...(rest as ButtonHTMLAttributes<HTMLButtonElement>)}
      ref={ref as React.Ref<HTMLButtonElement>}
      type="button"
      aria-label={label}
      className={classes}
    >
      {icon}
    </button>
  );
});

export default IconButtonSquare;
