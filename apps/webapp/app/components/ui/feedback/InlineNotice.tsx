import { forwardRef } from 'react';
import type { HTMLAttributes, CSSProperties } from 'react';

export type InlineNoticeTone = 'warning' | 'error';

export interface InlineNoticeProps extends HTMLAttributes<HTMLDivElement> {
  tone: InlineNoticeTone;
  /** Padding override, applied via inline style (avoids a Tailwind class-order
   * collision with a default padding utility). Defaults to px-3 py-2's
   * equivalent, the most common size among the real call sites this
   * replaces. */
  padding?: number | string;
}

const TONE_CLASS: Record<InlineNoticeTone, string> = {
  warning:
    'border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200',
  error:
    'border-red-200 bg-red-50 text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300',
};

/**
 * The one inline warning/error banner: a colored box of plain text (or rich
 * children — a link, a dismiss button, a title/body split) sitting in a form
 * or page, as opposed to a transient toast (CalloutProvider's job) or a form
 * field's own validation text (Error.tsx). Replaces 11 independent
 * hand-rolled copies that each drifted on radius, padding, border-vs-ring and
 * dark-mode opacity for no functional reason. See DESIGN.md.
 */
export const InlineNotice = forwardRef<HTMLDivElement, InlineNoticeProps>(function InlineNotice(
  { tone, padding, className, style, children, ...rest },
  ref
) {
  const mergedStyle: CSSProperties = { padding: padding ?? '0.5rem 0.75rem', ...style };
  const classes = ['rounded-lg border text-sm', TONE_CLASS[tone], className ?? '']
    .filter(Boolean)
    .join(' ');
  return (
    <div ref={ref} className={classes} style={mergedStyle} {...rest}>
      {children}
    </div>
  );
});

InlineNotice.displayName = 'InlineNotice';

export default InlineNotice;
