import { forwardRef } from 'react';
import type { HTMLAttributes, ElementType } from 'react';

export interface EyebrowProps extends HTMLAttributes<HTMLElement> {
  /** The element to render as. Default 'div'. */
  as?: 'div' | 'span' | 'h2' | 'h3' | 'li';
}

/**
 * The small-caps section label used everywhere a group of fields, rows or
 * stats needs a short category heading: text-xs font-semibold uppercase
 * tracking-wide text-ink-3. Reinvented at 14+ call sites with no backing
 * component before extraction, two of them on a slightly different
 * tracking-wider — standardized on tracking-wide, the dominant convention.
 */
export const Eyebrow = forwardRef<HTMLElement, EyebrowProps>(function Eyebrow(
  { as: Tag = 'div', className, children, ...rest },
  ref
) {
  const Component = Tag as ElementType;
  const classes = ['text-xs font-semibold uppercase tracking-wide text-ink-3', className ?? '']
    .filter(Boolean)
    .join(' ');
  return (
    <Component ref={ref} className={classes} {...rest}>
      {children}
    </Component>
  );
});
Eyebrow.displayName = 'Eyebrow';
export default Eyebrow;
