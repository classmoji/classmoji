import { Select, Avatar } from 'antd';
import { useNavigate } from 'react-router';
import { useRef, useState } from 'react';
import { IconChevronDown } from '@tabler/icons-react';
import useStore from '~/store';
import { roleSettings } from '~/constants/roleSettings';
import type { MembershipWithOrganization } from '~/types';
import { ClassMark } from '~/components/features/landing/ClassMark';
import { hashHue } from '~/utils/hue';
import { onePerClass } from '~/utils/classMemberships';

interface OrgSelectProps {
  memberships: MembershipWithOrganization[];
}

type OrgSelectOption = {
  value: string;
  label: string;
} & MembershipWithOrganization;

const roleLabel = (role: string) => {
  const map: Record<string, string> = {
    OWNER: 'Owner',
    TEACHER: 'Teacher',
    ASSISTANT: 'Assistant',
    STUDENT: 'Student',
  };
  return map[role] ?? role.charAt(0) + role.slice(1).toLowerCase();
};

const OrgSelect = ({ memberships }: OrgSelectProps) => {
  const { membership } = useStore();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelClose = () => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const scheduleClose = () => {
    cancelClose();
    closeTimerRef.current = setTimeout(() => setOpen(false), 120);
  };

  const handleMouseEnter = () => {
    cancelClose();
    setOpen(true);
  };

  return (
    <div className="w-full" onMouseEnter={handleMouseEnter} onMouseLeave={scheduleClose}>
      <Select
        placeholder="Select classroom"
        variant="borderless"
        // antd 6 styles this root element itself (background, radius and a
        // padding-based height), and its unlayered styles beat Tailwind's, so
        // the tint, the radius and antd 5's 32px height are `!important`.
        className="w-full !h-[32px] !rounded-md hover:!bg-nav-hover transition-colors"
        popupMatchSelectWidth={true}
        open={open}
        onOpenChange={visible => {
          cancelClose();
          setOpen(visible);
        }}
        suffix={
          <IconChevronDown
            size={16}
            className={`text-ink-4 transition-transform duration-200 ease-out ${
              open ? '-rotate-180' : 'rotate-0'
            }`}
          />
        }
        popupRender={menu => (
          <div onMouseEnter={cancelClose} onMouseLeave={scheduleClose}>
            {menu}
          </div>
        )}
        styles={{
          popup: {
            root: {
              padding: '2px',
              msOverflowStyle: 'none',
              scrollbarWidth: 'none',
              boxShadow: 'none',
              border: '1px solid var(--line)',
              borderRadius: '8px',
            },
          },
        }}
        classNames={{
          popup: {
            root: 'cm-org-select-popup [&::-webkit-scrollbar]:hidden [&_.ant-select-item-option-selected]:!bg-transparent [&_.ant-select-item-option-active]:!bg-transparent',
          },
        }}
        options={onePerClass(memberships ?? [], m => String(m.organization.id))
          // One entry per class: the class you are in shows the role you are
          // viewing it as (switched with "View as"); any other at your highest.
          .map(m =>
            membership && String(m.organization.id) === String(membership.organization.id)
              ? (memberships.find(x => x.id === membership.id) ?? m)
              : m
          ) // Example, archived and not-yet-accepted classes live on the
          // classroom picker only; the class you are in always stays listed.
          .filter(
            m =>
              m.id === membership?.id ||
              (!m.organization.is_example && !m.organization.is_archived && m.has_accepted_invite)
          )
          .sort(
            (a, b) =>
              new Date(b.organization.created_at ?? 0).getTime() -
              new Date(a.organization.created_at ?? 0).getTime()
          )
          .map(m => ({
            value: m.id.toString(),
            label: m.organization.name,
            ...m,
          }))}
        labelInValue={true}
        labelRender={() => {
          if (!membership) return null;
          return (
            <div className="min-w-0 px-1 flex items-baseline gap-1.5">
              <span className="text-sm font-semibold text-ink-0 truncate">
                {membership.organization.name}
              </span>
            </div>
          );
        }}
        optionRender={({ data }) => {
          const membershipOption = data as OrgSelectOption;
          return (
            <button
              className="flex w-full items-center gap-2 px-1.5 py-1.5 hover:bg-nav-hover rounded-md cursor-pointer transition-colors text-left"
              onClick={() => {
                // Students go to class root (student.$class._index handles default page)
                const suffix = membershipOption.role === 'STUDENT' ? '' : '/dashboard';
                // A membership carries a raw DB role, which is not guaranteed to
                // have an entry here — a role added to the enum before it is
                // given a prefix used to crash the switcher on undefined.path.
                // Fall back to the classroom picker rather than throwing.
                const rolePath = (
                  roleSettings as Record<string, { path: string; color: string } | undefined>
                )[membershipOption.role]?.path;
                navigate(
                  rolePath
                    ? `${rolePath}/${membershipOption.organization.login}${suffix}`
                    : '/select-organization'
                );
              }}
            >
              {/* The Github org's picture; a Gitlab class has none, so it gets the
                  same class mark as its card on the classroom picker. */}
              {membershipOption.organization.avatar_url ? (
                <Avatar
                  src={membershipOption.organization.avatar_url}
                  size={22}
                  className="shrink-0"
                />
              ) : (
                <ClassMark
                  hue={hashHue(membershipOption.organization.id)}
                  name={membershipOption.organization.name ?? membershipOption.organization.login}
                  size={22}
                />
              )}
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline gap-1.5 min-w-0">
                  <div className="font-medium text-sm text-ink-0 truncate leading-tight">
                    {membershipOption.organization.name}
                  </div>
                </div>
                <div
                  className="text-xs text-ink-3 truncate leading-tight"
                  style={{ fontFamily: 'var(--font-mono)' }}
                >
                  {membershipOption.organization.login} · {roleLabel(membershipOption.role)}
                </div>
              </div>
            </button>
          );
        }}
        value={
          membership?.id
            ? { value: membership.id.toString(), label: membership.organization.name }
            : undefined
        }
      />
    </div>
  );
};

export default OrgSelect;
