import { forwardRef } from 'react';
import type { HTMLAttributes } from 'react';

/** The 5 membership roles shown as a Tag badge across the app. */
export type MembershipRole = 'OWNER' | 'TEACHER' | 'ASSISTANT' | 'STUDENT' | 'PENDING';

export interface RoleTagProps extends HTMLAttributes<HTMLSpanElement> {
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
 * A membership role as a Tag badge: bordered rounded-rect, 5px radius, Title
 * Case (the chip color system's Tag shape — see
 * packages/ui-components/DESIGN.md). Shared by the webapp's landing cards
 * and the admin app's RoleChip (`apps/admin/app/components/ui.tsx`, which
 * reaches the same colors through the `.chip chip-owner`/`chip-teacher`/
 * `chip-assistant`/`chip-student`/`chip-pending` classes in components.css
 * rather than importing this component, since admin's existing role chip
 * is already built on the shared `.chip` CSS). Pages' comment RoleBadge
 * can't import a React component from here either (a self-contained
 * service) but reads the same `--orchid-*`/`--indigo-*` tokens directly.
 */
export const RoleTag = forwardRef<HTMLSpanElement, RoleTagProps>(function RoleTag(
  { role, label, style, ...rest },
  ref
) {
  const tokens = ROLE_TOKENS[role];
  return (
    <span
      ref={ref}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        lineHeight: 1,
        fontSize: '0.75rem',
        fontWeight: 600,
        padding: '3px 8px',
        borderRadius: 5,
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

RoleTag.displayName = 'RoleTag';
