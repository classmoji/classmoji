import { forwardRef } from 'react';
import type { HTMLAttributes, ReactNode } from 'react';
import { Eyebrow } from './Eyebrow';

export interface SectionRuleProps extends Omit<HTMLAttributes<HTMLDivElement>, 'title'> {
  title: ReactNode;
  /** A step number badge before the title, for a sequence of steps (omit for a flat section). */
  step?: number;
}

/**
 * An Eyebrow label followed by a thin rule filling the rest of the row, with
 * an optional leading step-number badge — AssignmentFormModal's own "Section"
 * and GradingStatsDrawer's byte-for-byte copy of it (its own comment named
 * the duplication) before extraction.
 */
export const SectionRule = forwardRef<HTMLDivElement, SectionRuleProps>(function SectionRule(
  { title, step, className, ...rest },
  ref
) {
  const classes = ['flex items-center gap-2.5', className ?? ''].filter(Boolean).join(' ');
  return (
    <div ref={ref} className={classes} {...rest}>
      {step !== undefined && (
        <span className="text-[10px] font-bold tracking-widest text-[#B4552F] dark:text-amber-500">
          {step}
        </span>
      )}
      <Eyebrow as="span">{title}</Eyebrow>
      <span className="h-px flex-1 bg-line" />
    </div>
  );
});
SectionRule.displayName = 'SectionRule';
export default SectionRule;
