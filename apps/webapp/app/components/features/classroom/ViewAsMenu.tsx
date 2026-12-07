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

const HINTS: Record<StaffOrStudent, string> = {
  OWNER: 'Settings, staff, everything',
  TEACHER: 'Teaching and grading',
  ASSISTANT: 'Your grading queue',
  STUDENT: 'Enrolled student',
};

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
    : viewableRoles(memberships.filter(m => String(m.organization.id) === String(classroomId)));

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
        selectable: true,
        selectedKeys: [String(current.id)],
        items: [
          {
            type: 'group',
            label: (
              <span className="text-[11px] font-semibold uppercase tracking-wider text-ink-4">
                View this class as
              </span>
            ),
            children: rows.map(r => ({
              key: String(r.id),
              onClick: () => navigate(classHomeFor(r.role, classSlug)),
              label: (
                <span className="flex items-center gap-2.5 min-w-[230px] py-0.5">
                  <RoleChip role={r.role as StaffOrStudent} />
                  <span className="flex-1 text-sm text-ink-2">
                    {r.is_test_student
                      ? 'Student view (your test student)'
                      : HINTS[r.role as StaffOrStudent]}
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

/**
 * Shown across the top of the content while a class creator is in Student
 * view (their test student). Leave returns to their highest staff role.
 */
export function StudentViewBar({
  rows,
  classSlug,
}: {
  rows: ViewAsMembership[];
  classSlug: string;
}) {
  const navigate = useNavigate();
  const staff = rows.find(r => r.role !== 'STUDENT');
  return (
    <div
      role="status"
      className="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#ead8b1] bg-[#fbf1dc] px-3.5 py-2.5 text-sm text-[#8a5a12] dark:border-amber-800/40 dark:bg-amber-950/30 dark:text-amber-200"
    >
      <span>
        <strong className="font-semibold">You&apos;re in student view.</strong> Your test student
        has its own repositories and shows in the gradebook, but not in stats, the roster or emails.
      </span>
      {staff && (
        <button
          type="button"
          className="btn"
          onClick={() => navigate(classHomeFor(staff.role, classSlug))}
        >
          Leave student view
        </button>
      )}
    </div>
  );
}
