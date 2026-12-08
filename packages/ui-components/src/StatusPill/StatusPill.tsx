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

const HUE_TOKENS: Record<PillHue, { bg: string; ink: string }> = {
  neutral: { bg: 'var(--chip-neutral-bg)', ink: 'var(--chip-neutral-ink)' },
  // Honey's background is 20%/25% opacity, not the other hues' 10%/15% —
  // yellow's native lightness is nearly invisible at the standard recipe
  // against --panel. That exception is hardcoded in the --honey-bg/
  // --honey-bg (dark) tokens themselves (packages/ui-components/styles/
  // tokens.css), not as a prop here.
  honey: { bg: 'var(--honey-bg)', ink: 'var(--honey-ink)' },
  mint: { bg: 'var(--mint-bg)', ink: 'var(--mint-ink)' },
  amber: { bg: 'var(--amber-bg)', ink: 'var(--amber-ink)' },
  rose: { bg: 'var(--rose-bg)', ink: 'var(--rose-ink)' },
  indigo: { bg: 'var(--indigo-bg)', ink: 'var(--indigo-ink)' },
  orchid: { bg: 'var(--orchid-bg)', ink: 'var(--orchid-ink)' },
};

/**
 * Status Pill: the borderless, fully-rounded, sentence-case shape of the chip
 * color system, for transient status (submitted, scheduled, adjusted, ...).
 * Its counterpart is the Tag shape (bordered rounded-rect, 5px radius, Title
 * Case — see `.chip`/`.chip-*` in components.css and `RoleTag`), used for
 * fixed/categorical labels.
 *
 * Replaces the unused `Chip` component (zero real call sites as of the chip
 * color system migration — every real chip/pill in the app already drew its
 * own classes or styles rather than using it).
 */
export const StatusPill = forwardRef<HTMLSpanElement, StatusPillProps>(function StatusPill(
  { hue, children, style, ...rest },
  ref
) {
  const tokens = HUE_TOKENS[hue];
  return (
    <span
      ref={ref}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        padding: '2px 8px',
        borderRadius: 9999,
        fontSize: '0.75rem',
        fontWeight: 600,
        lineHeight: 1.6,
        whiteSpace: 'nowrap',
        background: tokens.bg,
        color: tokens.ink,
        ...style,
      }}
      {...rest}
    >
      {children}
    </span>
  );
});

StatusPill.displayName = 'StatusPill';
