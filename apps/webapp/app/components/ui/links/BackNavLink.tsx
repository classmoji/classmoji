import { forwardRef } from 'react';
import { Link } from 'react-router';
import { IconChevronLeft } from '@tabler/icons-react';
import type { AnchorHTMLAttributes, ButtonHTMLAttributes, ReactNode } from 'react';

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

export type BackNavLinkProps = AsRouterLink | AsAnchor | AsButton;

const CLASSES =
  '-ml-1 inline-flex items-center gap-1.5 rounded-md px-1 text-sm font-medium text-ink-3 transition-colors duration-150 hover:text-ink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent';
const IMPORTANT_CLASSES =
  '-ml-1 inline-flex items-center gap-1.5 rounded-md px-1 text-sm font-medium !text-ink-3 transition-colors duration-150 hover:!text-ink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent';

/**
 * A page's own "go back" link or button: a chevron and its label as one
 * clickable unit. Not `BackButton` (that's an icon-only breadcrumb chevron
 * that precedes a separate sibling `Link` naming the destination) - this is
 * for a standalone "← Back to X" by itself. Same dual-mode shape as
 * `TextLink`, but ink-token color instead of accent: "go back" reads as page
 * chrome, not inline prose. Pass `important` inside an antd surface whose
 * own unlayered `a { color }` rule would otherwise win.
 */
const BackNavLink = forwardRef<HTMLAnchorElement | HTMLButtonElement, BackNavLinkProps>(
  function BackNavLink({ children, className, important, to, href, ...rest }, ref) {
    const classes = [important ? IMPORTANT_CLASSES : CLASSES, className].filter(Boolean).join(' ');
    const content = (
      <>
        <IconChevronLeft size={16} className="shrink-0" />
        {children}
      </>
    );

    if (to !== undefined) {
      return (
        <Link to={to} className={classes} ref={ref as React.Ref<HTMLAnchorElement>}>
          {content}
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
          {content}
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
        {content}
      </button>
    );
  }
);

export default BackNavLink;
