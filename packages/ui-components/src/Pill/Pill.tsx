import { forwardRef } from 'react';
import type { HTMLAttributes, ReactNode } from 'react';
import type { ChipHue } from '../StatusChip/StatusChip.tsx';

export interface PillProps extends HTMLAttributes<HTMLSpanElement> {
  hue: ChipHue;
  children?: ReactNode;
}

const HUE_CLASS: Record<ChipHue, string> = {
  neutral: 'pill-neutral',
  honey: 'pill-honey',
  mint: 'pill-mint',
  amber: 'pill-amber',
  rose: 'pill-rose',
  indigo: 'pill-indigo',
  orchid: 'pill-orchid',
};

/**
 * Pill: the real `.pill` class (components.css) for the box model
 * (borderless, fully rounded) plus the hue's color via a `.pill-<hue>`
 * class — for one student's or one submission's own transient coursework
 * status, several packed densely into one row (an assignment's own Open/
 * Closed/Scheduled, a quiz attempt's state, autograding pass/fail, team
 * capacity). Its counterpart is Chip/StatusChip — the bordered box, for a
 * fixed category or an entity's own configured state. See
 * packages/ui-components/DESIGN.md.
 */
export const Pill = forwardRef<HTMLSpanElement, PillProps>(function Pill(
  { hue, children, className, style, ...rest },
  ref
) {
  const hueClass = HUE_CLASS[hue];
  return (
    <span
      ref={ref}
      className={className ? `pill ${hueClass} ${className}` : `pill ${hueClass}`}
      style={style}
      {...rest}
    >
      {children}
    </span>
  );
});

Pill.displayName = 'Pill';
