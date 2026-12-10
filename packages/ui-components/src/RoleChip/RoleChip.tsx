import { forwardRef } from 'react';
import type { HTMLAttributes } from 'react';

/** The 5 membership roles shown as a Chip badge across the app. */
export type MembershipRole = 'OWNER' | 'TEACHER' | 'ASSISTANT' | 'STUDENT' | 'PENDING';

export interface RoleChipProps extends HTMLAttributes<HTMLSpanElement> {
  role: MembershipRole;
  /** Defaults to the role's own Title Case label ("Pending invite" for PENDING). */
  label?: string;
}

const ROLE_LABEL: Record<MembershipRole, string> = {
  OWNER: 'Owner',
  TEACHER: 'Teacher',
  ASSISTANT: 'Assistant',
  STUDENT: 'Student',
  PENDING: 'Pending invite',
};

// Owner=Rose, Teacher=Orchid, Assistant=Indigo, Student=Mint, Pending=Honey
// (the chip color system's role mapping; see DESIGN.md).
const ROLE_TOKENS: Record<MembershipRole, { bg: string; ink: string; bord: string }> = {
  OWNER: { bg: 'var(--rose-bg)', ink: 'var(--rose-ink)', bord: 'var(--rose-bord)' },
  TEACHER: { bg: 'var(--orchid-bg)', ink: 'var(--orchid-ink)', bord: 'var(--orchid-bord)' },
  ASSISTANT: { bg: 'var(--indigo-bg)', ink: 'var(--indigo-ink)', bord: 'var(--indigo-bord)' },
  STUDENT: { bg: 'var(--mint-bg)', ink: 'var(--mint-ink)', bord: 'var(--mint-bord)' },
  PENDING: { bg: 'var(--honey-bg)', ink: 'var(--honey-ink)', bord: 'var(--honey-bord)' },
};

/**
 * A membership role as a Chip: the real `.chip` class (components.css) for
 * the box model (padding/radius/font/line-height), with only the per-role
 * color applied inline — see packages/ui-components/DESIGN.md. Shared by
 * the webapp's landing cards (`apps/webapp/.../landing/RoleChip.tsx`,
 * imported there as `RoleChip as SharedRoleChip` to avoid colliding with
 * that file's own exported `RoleChip`) and the admin app's own `RoleChip`
 * (`apps/admin/app/components/ui.tsx`, same alias trick), which delegates
 * to this component for the 5 known `MembershipRole` values, keeping its
 * own `of: string` prop and a neutral-chip fallback for anything else.
 * Pages' comment RoleBadge can't import a React component from here either
 * (a self-contained service) but reads the same `--orchid-*`/`--indigo-*`
 * tokens directly.
 */
export const RoleChip = forwardRef<HTMLSpanElement, RoleChipProps>(function RoleChip(
  { role, label, className, style, ...rest },
  ref
) {
  const tokens = ROLE_TOKENS[role];
  return (
    <span
      ref={ref}
      className={className ? `chip ${className}` : 'chip'}
      style={{
        border: `1px solid ${tokens.bord}`,
        background: tokens.bg,
        color: tokens.ink,
        whiteSpace: 'nowrap',
        ...style,
      }}
      {...rest}
    >
      {label ?? ROLE_LABEL[role]}
    </span>
  );
});

RoleChip.displayName = 'RoleChip';
