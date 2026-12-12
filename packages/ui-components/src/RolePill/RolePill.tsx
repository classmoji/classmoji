import { forwardRef } from 'react';
import type { HTMLAttributes } from 'react';
import { Pill, type PillHue } from '../Pill/Pill.tsx';

/** The 5 membership roles shown as a badge across the app. */
export type MembershipRole = 'OWNER' | 'TEACHER' | 'ASSISTANT' | 'STUDENT' | 'PENDING';

export interface RolePillProps extends HTMLAttributes<HTMLSpanElement> {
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

const ROLE_HUE: Record<MembershipRole, PillHue> = {
  OWNER: 'rose',
  TEACHER: 'orchid',
  ASSISTANT: 'indigo',
  STUDENT: 'mint',
  PENDING: 'honey',
};

/** A membership role as a Pill. */
export const RolePill = forwardRef<HTMLSpanElement, RolePillProps>(function RolePill(
  { role, label, ...rest },
  ref
) {
  return (
    <Pill ref={ref} hue={ROLE_HUE[role]} {...rest}>
      {label ?? ROLE_LABEL[role]}
    </Pill>
  );
});

RolePill.displayName = 'RolePill';
