import { Dropdown } from 'antd';
import { IconCheck, IconChevronDown, IconEye } from '@tabler/icons-react';
import { useNavigate } from 'react-router';
import { RoleChip } from '~/components/features/landing/RoleChip';
import { roleSettings } from '~/constants/roleSettings';
import { viewableRoles } from '~/utils/classMemberships';

type StaffOrStudent = 'OWNER' | 'TEACHER' | 'ASSISTANT' | 'STUDENT';

export interface ViewAsMembership {
  id: string | number;
  role: string;
  has_accepted_invite?: boolean | null;
  is_test_student?: boolean | null;
  organization: { id: string | number };
}

/** Where a role opens a class: students at the class root, staff on the dashboard. */
export const classHomeFor = (role: string, classSlug: string) => {
  const path = (roleSettings as Record<string, { path: string } | undefined>)[role]?.path;
  if (!path) return '/select-organization';
  return role === 'STUDENT' ? `${path}/${classSlug}` : `${path}/${classSlug}/dashboard`;
};

/** This person's rows in one class that "View as" can switch between. */
export const viewAsRowsFor = (
  memberships: readonly ViewAsMembership[],
  classroomId: string | number | undefined
) =>
  classroomId == null
    ? []
    : viewableRoles(memberships.filter(m => String(m.organization.id) === String(classroomId)))
        // Owner already covers everything Teacher sees: list Teacher only for a non-owner.
        .filter((r, _, all) => r.role !== 'TEACHER' || !all.some(o => o.role === 'OWNER'));

/**
 * "View as": switch between the roles you hold in this class (a class creator
 * holds Owner, Teacher, Assistant and a test student, "Student view"). Shown at
 * the top right of the content, like Canvas's Student View button. Renders
 * nothing for someone holding a single role.
 */
export function ViewAsMenu({
  rows,
  currentRole,
  classSlug,
}: {
  rows: ViewAsMembership[];
  currentRole: string | null | undefined;
  classSlug: string;
}) {
  const navigate = useNavigate();
  if (rows.length < 2) return null;

  const current = rows.find(r => r.role === currentRole) ?? rows[0]!;
  const labelOf = (r: ViewAsMembership) => (r.is_test_student ? 'Student view' : null);

  return (
    <Dropdown
      trigger={['click']}
      placement="bottomRight"
      menu={{
        items: [
          {
            type: 'group',
            label: (
              <span className="text-[11px] font-semibold uppercase tracking-wider text-ink-4">
                View as
              </span>
            ),
            children: rows.map(r => ({
              key: String(r.id),
              onClick: () => navigate(classHomeFor(r.role, classSlug)),
              label: (
                <span className="flex items-center gap-2.5 min-w-[140px] py-0.5">
                  <span className="flex-1">
                    <RoleChip role={r.role as StaffOrStudent} />
                  </span>
                  {r.id === current.id && (
                    <IconCheck size={16} className="text-[var(--accent)]" aria-hidden />
                  )}
                </span>
              ),
            })),
          },
        ],
      }}
    >
      <button
        type="button"
        className="btn inline-flex items-center gap-2"
        aria-label={`View as: ${labelOf(current) ?? current.role.toLowerCase()}`}
      >
        <IconEye size={16} stroke={1.75} aria-hidden />
        <span>View as</span>
        {labelOf(current) ? (
          <span className="text-xs font-semibold uppercase tracking-[0.04em] text-ink-2">
            {labelOf(current)}
          </span>
        ) : (
          <RoleChip role={current.role as StaffOrStudent} />
        )}
        <IconChevronDown size={14} className="text-ink-4" aria-hidden />
      </button>
    </Dropdown>
  );
}
