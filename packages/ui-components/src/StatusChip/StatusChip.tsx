import { forwardRef } from 'react';
import type { HTMLAttributes, ReactNode } from 'react';

/**
 * The 7 hues of the chip color system (see packages/ui-components/DESIGN.md).
 * Teal (EventChip/calendar only) is not offered here.
 */
export type ChipHue = 'neutral' | 'honey' | 'mint' | 'amber' | 'rose' | 'indigo' | 'orchid';

export interface StatusChipProps extends HTMLAttributes<HTMLSpanElement> {
  hue: ChipHue;
  children?: ReactNode;
}

// Honey's and Mint's backgrounds are both bumped past the other hues'
// 8%/13% — standard — opacity, since both read a little faint against
// --panel at their own lightness (Honey always has; Mint joined it once its
// lime rework pushed its own lightness up). Honey needs the full exception,
// 18%/23%; Mint only needed a happy medium, 13%/18%. Both are hardcoded in
// the --honey-bg/--mint-bg (and dark) tokens themselves
// (packages/ui-components/styles/tokens.css), not here.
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
 * Status Chip: the real `.chip` class (components.css) for the box model
 * (padding/radius/font/line-height), `.chip-status` for forced lowercase,
 * and the hue's color via a `.chip-<hue>` class — bordered rounded-rect,
 * 5px radius, for the thing's own entity-level state (Published/Draft,
 * Public/Private, Archived, a membership's Active/Pending/No account, a
 * quiz's own no-new-attempts flag). Its counterpart is Chip (the same box,
 * natural case, no `.chip-status` — see `.chip`/`.chip-*` in components.css
 * and `RoleChip`), used for fixed/categorical labels.
 *
 * This does NOT render the borderless, fully-rounded Pill look (`.pill`)
 * used for one student's or one submission's own transient coursework
 * status, several packed densely into one row — use `Pill` for that shape.
 * Real call sites: assignments, repositories, teams, modules, the tokens
 * ledger, staff/students, forms, quizzes, slides and the admin app's
 * classroom/person chips.
 */
export const StatusChip = forwardRef<HTMLSpanElement, StatusChipProps>(function StatusChip(
  { hue, children, className, style, ...rest },
  ref
) {
  const hueClass = HUE_CLASS[hue];
  return (
    <span
      ref={ref}
      className={
        className ? `chip chip-status ${hueClass} ${className}` : `chip chip-status ${hueClass}`
      }
      style={style}
      {...rest}
    >
      {children}
    </span>
  );
});

StatusChip.displayName = 'StatusChip';
