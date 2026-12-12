import { forwardRef } from 'react';
import { Link } from 'react-router';
import type { AnchorHTMLAttributes, ButtonHTMLAttributes, KeyboardEvent, ReactNode } from 'react';

interface CommonProps {
  children: ReactNode;
  className?: string;
  /** Force the color with `!important`, for a context where antd injects its
   * own unlayered `a { color }` rule that otherwise beats this one. */
  important?: boolean;
}

type AsRouterLink = CommonProps & { to: string; href?: undefined };
type AsAnchor = CommonProps &
  Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'className' | 'children'> & {
    href: string;
    to?: undefined;
  };
type AsButton = CommonProps &
  Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'className' | 'children'> & {
    to?: undefined;
    href?: undefined;
  };

export type RowTitleLinkProps = AsRouterLink | AsAnchor | AsButton;

const CLASSES = 'text-ink-1';
const IMPORTANT_CLASSES = '!text-ink-1';

/** Role/keyboard props for a non-native-button element acting as a row's
 * click target (the compound case above, where the clickable region is
 * bigger than the text `RowTitleLink` itself would wrap). Spread onto the
 * wrapping element. */
export const rowClickProps = (onClick: () => void) => ({
  role: 'button' as const,
  tabIndex: 0,
  onClick,
  onKeyDown: (e: KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onClick();
    }
  },
});

/** A row's own name/title, standing in for a separate View action: a real
 * `<Link>`/`<a>` when given `to`/`href`, otherwise a `<button>` for a
 * synthetic click (a `navigate()` call, say). Plain ink text, no hover
 * underline — the row's own background hover (antd's row hover inside a
 * table, or a card's own hover:bg) is the "this opens something" cue,
 * distinct from `TextLink`'s accent-on-hover family for a genuine
 * stand-alone link. Pass `important` for a real anchor inside an antd
 * surface whose own unlayered `a { color }` rule would otherwise win. */
const RowTitleLink = forwardRef<HTMLAnchorElement | HTMLButtonElement, RowTitleLinkProps>(
  function RowTitleLink({ children, className, important, to, href, ...rest }, ref) {
    const classes = [important ? IMPORTANT_CLASSES : CLASSES, className].filter(Boolean).join(' ');

    if (to !== undefined) {
      return (
        <Link to={to} className={classes} ref={ref as React.Ref<HTMLAnchorElement>}>
          {children}
        </Link>
      );
    }

    if (href !== undefined) {
      return (
        <a
          {...(rest as AnchorHTMLAttributes<HTMLAnchorElement>)}
          href={href}
          className={classes}
          ref={ref as React.Ref<HTMLAnchorElement>}
        >
          {children}
        </a>
      );
    }

    return (
      <button
        {...(rest as ButtonHTMLAttributes<HTMLButtonElement>)}
        type="button"
        className={`${classes} cursor-pointer`}
        ref={ref as React.Ref<HTMLButtonElement>}
      >
        {children}
      </button>
    );
  }
);

export default RowTitleLink;
