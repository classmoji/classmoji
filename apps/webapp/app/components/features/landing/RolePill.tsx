import { RolePill as SharedRolePill, type MembershipRole } from '@classmoji/ui-components';
import type { LandingRole } from './types';

// LandingRole's 'PENDING INVITE' (a display label with a space, kept for
// back-compat with existing callers) maps onto RolePill's PENDING.
const ROLE_KEY: Record<LandingRole, MembershipRole> = {
  OWNER: 'OWNER',
  TEACHER: 'TEACHER',
  ASSISTANT: 'ASSISTANT',
  STUDENT: 'STUDENT',
  'PENDING INVITE': 'PENDING',
};

export function RolePill({ role, label }: { role: LandingRole; label?: string }) {
  return <SharedRolePill role={ROLE_KEY[role]} {...(label ? { label } : {})} />;
}
