import { forwardRef } from 'react';
import { Link } from 'react-router';
import type { AnchorHTMLAttributes, ButtonHTMLAttributes, KeyboardEvent, ReactNode } from 'react';

interface CommonProps {
  children: ReactNode;
  className?: string;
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

/** The hover half of the convention on its own, for a compound element (an
 * avatar + name block) where only part of the markup can carry the
 * "this is a link" cue — the rest of its look is the element's own. */
export const ROW_LINK_HOVER_UNDERLINE = 'hover:underline underline-offset-2';
const CLASSES = `text-ink-1 ${ROW_LINK_HOVER_UNDERLINE}`;

/** Role/keyboard props for a non-native-button element acting as a row's
 * click target (the compound case above, where the clickable region is
 * bigger than the text `RowTitleLink` itself would wrap). Spread onto the
 * wrapping element alongside `ROW_LINK_HOVER_UNDERLINE` on its title text. */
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
 * synthetic click (a `navigate()` call, say). Ink at rest, underline on
 * hover — the "page link" convention, distinct from `TextLink`'s accent
 * family used for genuine stand-alone links. */
const RowTitleLink = forwardRef<HTMLAnchorElement | HTMLButtonElement, RowTitleLinkProps>(
  function RowTitleLink({ children, className, to, href, ...rest }, ref) {
    const classes = [CLASSES, className].filter(Boolean).join(' ');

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
