import { forwardRef } from 'react';
import type { HTMLAttributes } from 'react';

export type PageTitleProps = HTMLAttributes<HTMLHeadingElement>;

/**
 * The one list/detail-page title: a single-line h1, text-lg font-semibold
 * text-ink-1 (AGENTS.md's Standard Page Layout). Replaces the dead,
 * zero-call-site PageHeader (an icon + a much larger heading, already
 * documented as removed from every route) — extracted after this exact
 * convention quietly drifted twice with no shared component to stop it
 * (RegradeRequestsTable's own text-ink-2, the owner dashboard's text-ink-0).
 * Each caller's own margin/truncate/shrink-0 modifiers still go through
 * className.
 */
export const PageTitle = forwardRef<HTMLHeadingElement, PageTitleProps>(function PageTitle(
  { className, children, ...rest },
  ref
) {
  const classes = ['text-lg font-semibold text-ink-1', className ?? ''].filter(Boolean).join(' ');
  return (
    <h1 ref={ref} className={classes} {...rest}>
      {children}
    </h1>
  );
});

PageTitle.displayName = 'PageTitle';

export default PageTitle;
