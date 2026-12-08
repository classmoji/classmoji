import { forwardRef } from 'react';
import type { HTMLAttributes, ReactNode } from 'react';

/**
 * The 7 hues of the chip color system (see packages/ui-components/DESIGN.md,
 * or, until that doc copies over, docs/ui-cleanup/CHIP_COLOR_SYSTEM.md).
 * Teal (EventChip/calendar only) is not offered here.
 */
export type PillHue = 'neutral' | 'honey' | 'mint' | 'amber' | 'rose' | 'indigo' | 'orchid';

export interface StatusPillProps extends HTMLAttributes<HTMLSpanElement> {
  hue: PillHue;
  children?: ReactNode;
}

// Honey's and Mint's backgrounds are both bumped past the other hues'
// 8%/13% — standard — opacity, since both read a little faint against
// --panel at their own lightness (Honey always has; Mint joined it once its
// lime rework pushed its own lightness up). Honey needs the full exception,
// 18%/23%; Mint only needed a happy medium, 13%/18%. Both are hardcoded in
// the --honey-bg/--mint-bg (and dark) tokens themselves
// (packages/ui-components/styles/tokens.css), not here.
const HUE_CLASS: Record<PillHue, string> = {
  neutral: 'pill-neutral',
  honey: 'pill-honey',
  mint: 'pill-mint',
  amber: 'pill-amber',
  rose: 'pill-rose',
  indigo: 'pill-indigo',
  orchid: 'pill-orchid',
};

/**
 * Status Pill: the real `.pill` class (components.css) for the box model
 * (padding/radius/font/line-height), with only the hue's color applied via
 * a `.pill-<hue>` class — borderless, fully-rounded, sentence-case, for
 * transient status (submitted, scheduled, adjusted, ...). Its counterpart is
 * the Tag shape (bordered rounded-rect, 5px radius, Title Case — see `.chip`/
 * `.chip-*` in components.css and `RoleTag`), used for fixed/categorical
 * labels.
 *
 * Replaces the unused `Chip` component (zero real call sites as of the chip
 * color system migration — every real chip/pill in the app already drew its
 * own classes or styles rather than using it).
 */
export const StatusPill = forwardRef<HTMLSpanElement, StatusPillProps>(function StatusPill(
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

StatusPill.displayName = 'StatusPill';
