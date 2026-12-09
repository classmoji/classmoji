import { forwardRef } from 'react';
import type { HTMLAttributes, ReactNode } from 'react';
import type { ChipHue } from '../StatusChip/StatusChip.tsx';

export interface ChipProps extends HTMLAttributes<HTMLSpanElement> {
  hue: ChipHue;
  children?: ReactNode;
}

const HUE_CLASS: Record<ChipHue, string> = {
  neutral: 'chip-neutral',
  honey: 'chip-honey',
  mint: 'chip-mint',
  amber: 'chip-amber',
  rose: 'chip-rose',
  indigo: 'chip-indigo',
  orchid: 'chip-orchid',
};

/**
 * Chip: the real `.chip` class (components.css) for the box model
 * (padding/radius/font/line-height, bordered) plus the hue's color via a
 * `.chip-<hue>` class — bordered rounded-rect, 5px radius, Title Case, for
 * a fixed, categorical label (content kind, role, submission mode, the
 * calendar's event type). Never several-to-a-row.
 *
 * Its counterpart is StatusChip — the exact same box, `.chip-status` forced
 * lowercase, for the thing's own entity-level state (Published/Draft,
 * Public/Private, Archived) rather than a fixed category. Pill is the
 * borderless, fully-rounded shape, for one student's or one submission's
 * own transient coursework status, several packed densely into one row.
 */
export const Chip = forwardRef<HTMLSpanElement, ChipProps>(function Chip(
  { hue, children, className, style, ...rest },
  ref
) {
  const hueClass = HUE_CLASS[hue];
  return (
    <span
      ref={ref}
      className={className ? `chip ${hueClass} ${className}` : `chip ${hueClass}`}
      style={style}
      {...rest}
    >
      {children}
    </span>
  );
});

Chip.displayName = 'Chip';
