import { forwardRef } from 'react';
import { Link } from 'react-router';
import type { AnchorHTMLAttributes, ButtonHTMLAttributes, ReactNode } from 'react';

interface CommonProps {
  children: ReactNode;
  className?: string;
  /** Force the color and hover underline with `!important`, for a context
   * where antd injects its own unlayered `a` rules that otherwise beat
   * these. */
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

export type TextLinkProps = AsRouterLink | AsAnchor | AsButton;

const CLASSES = 'text-accent hover:underline';
// antd's global `a { ...; text-decoration: var(--ant-link-decoration); }`
// rule is unlayered (confirmed live), so it beats a plain `hover:underline`
// utility the same way it beats `text-accent` — both need forcing, not
// just the color, or hover shows the right color with no underline.
const IMPORTANT_CLASSES = '!text-accent hover:underline!';

/** Plain inline "clickable text that isn't a button" — a real `<Link>`/`<a>`
 * when given `to`/`href`, otherwise a `<button>` for a non-navigating action
 * styled the same way. One color/underline rule everywhere: accent at rest,
 * underline appears on hover. Pass `important` inside an antd surface whose
 * own unlayered `a` rules would otherwise win. */
const TextLink = forwardRef<HTMLAnchorElement | HTMLButtonElement, TextLinkProps>(function TextLink(
  { children, className, important, to, href, ...rest },
  ref
) {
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
});

export default TextLink;
