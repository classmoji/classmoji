import { forwardRef } from 'react';
import type { ButtonHTMLAttributes, ReactNode } from 'react';

interface GradingCallToActionProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  children: ReactNode;
}

/**
 * The orange, lowercase "this needs you" text for a grading cell before
 * anything has happened yet — EmojiGrader's default trigger ("to grade")
 * and the Grader column's unassigned trigger ("unassigned"). Orange, not the
 * neutral ink the rest of a row's text actions use, because this is a call
 * to action rather than a label — the same `text-orange-700`/`-300` the
 * grading tables' own Late chip uses, not the (visibly different) amber
 * token, so the two read as one color family in the same row. Lowercase to
 * match the pill convention used throughout grading, not Title Case.
 *
 * Forwards ref and spreads the rest of its props (not just `className`):
 * both call sites sit directly inside an antd `Popover`, which opens on
 * click by cloning its child element and injecting an `onClick` (and a
 * ref) onto it — a component that only destructures `children` silently
 * drops that injected handler, so the trigger renders but never opens.
 *
 * No `font-medium`: a plain regular weight, matching `TextLink`'s own
 * (which sets none).
 */
const GradingCallToAction = forwardRef<HTMLButtonElement, GradingCallToActionProps>(
  function GradingCallToAction({ children, className, ...rest }, ref) {
    const classes = [
      'text-sm text-orange-700 dark:text-orange-300 hover:underline underline-offset-2 cursor-pointer',
      className,
    ]
      .filter(Boolean)
      .join(' ');

    return (
      <button type="button" ref={ref} className={classes} {...rest}>
        {children}
      </button>
    );
  }
);

export default GradingCallToAction;
