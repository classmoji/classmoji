import { forwardRef } from 'react';
import type { HTMLAttributes, ReactNode } from 'react';

/** The badge hues. Teal is Lab/Section's own hue (EventChip's month view, and the dashboard daybook's meeting cards) — never used for anything else. */
export type PillHue =
  | 'neutral'
  | 'honey'
  | 'mint'
  | 'amber'
  | 'rose'
  | 'indigo'
  | 'orchid'
  | 'teal';

export interface PillProps extends HTMLAttributes<HTMLSpanElement> {
  hue: PillHue;
  children?: ReactNode;
}

const HUE_CLASS: Record<PillHue, string> = {
  neutral: 'pill-neutral',
  honey: 'pill-honey',
  mint: 'pill-mint',
  amber: 'pill-amber',
  rose: 'pill-rose',
  indigo: 'pill-indigo',
  orchid: 'pill-orchid',
  teal: 'pill-teal',
};

/**
 * Pill: the app's one badge shape, for every status, role, type and count
 * label. The look is the `.pill` class in styles/components.css.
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
