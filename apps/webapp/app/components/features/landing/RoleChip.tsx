import { RoleChip as SharedRoleChip, type MembershipRole } from '@classmoji/ui-components';
import type { LandingRole } from './types';

// LandingRole's 'PENDING INVITE' (a display label with a space, kept for
// back-compat with existing callers) maps onto RoleChip's PENDING.
const ROLE_KEY: Record<LandingRole, MembershipRole> = {
  OWNER: 'OWNER',
  TEACHER: 'TEACHER',
  ASSISTANT: 'ASSISTANT',
  STUDENT: 'STUDENT',
  'PENDING INVITE': 'PENDING',
};

export function RoleChip({ role }: { role: LandingRole }) {
  return <SharedRoleChip role={ROLE_KEY[role]} />;
}
