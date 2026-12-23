import useStore from '~/store';
import { studentsWithoutGit } from '@classmoji/utils';
import { useNavigate, useParams, Outlet } from 'react-router';
import { useState } from 'react';

import dayjs from 'dayjs';
import { IconMailForward, IconUserSearch, IconTrash, IconX } from '@tabler/icons-react';
import { Table, Radio, Modal, Checkbox } from 'antd';

import { authClient } from '@classmoji/auth/client';
import { rememberImpersonationReturn } from '~/utils/impersonationReturn';
import {
  ButtonNew,
  UserThumbnailView,
  SearchInput,
  TableActionButtons,
  RowActionButton,
  PageTitle,
} from '~/components';
import {
  ClassmojiService,
  type StaffInviteState,
  type UngradedChoice as UngradedChoiceValue,
} from '@classmoji/services';
import { readsAsSamePerson, STAFF_ROLES, type StaffRole } from '@classmoji/utils';
import { Avatar, useCallout, Panel, Pill, RolePill } from '@classmoji/ui-components';
export { action } from './action';
import FormStaff from './FormStaff';
import UngradedChoice from './UngradedChoice';

import { useGlobalFetcher, useDisclosure, useProportionalTable } from '~/hooks';
import { useGitWeb } from '~/hooks/useGitWeb';
import { pickActiveColumns } from '~/utils/proportionalColumns';
import { ActionTypes } from '~/constants';
import { mayViewAs, requireClassroomTeachingTeam } from '~/utils/routeAuth.server';
import { recordView } from '~/utils/viewAudit.server';
import type { Route } from './+types/route';

/**
 * The teaching staff spans three roles, and roles are additive — a membership is
 * unique on (classroom, user, role), so one person may hold more than one and
 * appears once per role they hold. Listed highest-first.
 */
const LISTED_ROLES = [...STAFF_ROLES].reverse();

/**
 * A staff row as it leaves the loader — an EXPLICIT allowlist, and it must stay
 * one.
 *
 * This used to be `{ ...user, role }`, a raw spread of the whole User row, which
 * shipped email, provider_email, school_id, stripe_customer_id, banned,
 * ban_reason and ban_expires_at (plus the membership's letter_grade and comment)
 * to the browser. That was contained only because the page was OWNER-only; the
 * loader now reads at the teaching-team tier, so the payload is built field by
 * field instead. Note there is deliberately NO index signature here — an
 * `[key: string]: unknown` is what let the spread typecheck in the first place.
 *
 * A member's contact fields are absent from EVERY viewer's payload, including an
 * owner's. Pinned by __tests__/staffRoster.test.ts.
 */
interface StaffMember {
  id: string;
  name: string | null;
  login: string | null;
  /**
   * The COMPUTED field from the Prisma result extension (packages/database):
   * the User's `image`, or a default when there is none — never null. A staff
   * member who has been invited but has not signed in yet has no `image`, and
   * reading the column directly left every fresh invite with a blank thumbnail.
   */
  avatar_url: string;
  role: StaffRole;
  is_grader: boolean;
  has_accepted_invite: boolean;
}

/**
 * Someone invited who has not accepted, field by field like a member. `email`
 * is the address the owner typed, sent to an owner who manages staff only.
 * Nothing here says whether that address has a Classmoji account.
 */
interface StaffInvitation {
  id: string;
  name: string | null;
  role: StaffRole;
  state: StaffInviteState;
  sent_at: Date | null;
  email?: string;
}

/** One row of the table: a member, or an open invitation. */
type StaffRow = (StaffMember & { invitation?: undefined }) | { invitation: StaffInvitation };

const roleOf = (row: StaffRow): StaffRole => (row.invitation ? row.invitation.role : row.role);

// Owner=Rose, Teacher=Orchid, Assistant=Indigo — rendered via the shared
// RolePill component, the same role-color system already migrated in the
// webapp's landing RolePill and apps/admin's own RolePill, not antd's
// purple/blue/cyan.
const ROLE_LABEL: Record<StaffRole, { label: string }> = {
  OWNER: { label: 'Owner' },
  TEACHER: { label: 'Teacher' },
  ASSISTANT: { label: 'Assistant' },
};

export const loader = async ({ params, request }: Route.LoaderArgs) => {
  const classSlug = params.class!;

  // Seeing who is on the teaching staff is a teaching-team right: an assistant
  // needs to know who to ask, and a teacher needs to know who is grading. The
  // MUTATIONS in this route stay OWNER-only and carry their own gate — see
  // ./action.ts. A layout loader never gates a leaf action, so widening this
  // read must not be read as widening anything else.
  const gate = await requireClassroomTeachingTeam(request, classSlug, {
    resourceType: 'STAFF',
    action: 'view_staff',
  });
  const { classroom, membership, userId } = gate;

  // Management authority is derived HERE, from role AND path — never from the
  // client-side role store, which is seeded from the URL prefix and is
  // cosmetic. `membership.role` is the caller's HIGHEST role in this classroom
  // (assertClassroomAccess resolves it in privilege order).
  const isOwner = membership?.role === 'OWNER';

  // The same loader serves /assistant/:class/staff and /teacher/:class/staff,
  // which export no `action` and have no nested detail route. An owner who
  // hand-types one of those URLs must not be shown controls that would post to
  // a route with no action (405) or open a drawer route that does not exist
  // (404). NARROWING ONLY: the prefix can subtract authority, never add it.
  const isAdminPrefix = new URL(request.url).pathname.startsWith('/admin/');
  const canManage = isOwner && isAdminPrefix;
  // "View as" is for platform admins only; the auth server refuses anyone
  // else, so the button is not offered to them.
  const canViewAs = canManage && mayViewAs(userId);

  // One query per role rather than findUsersByRoles: that helper de-duplicates
  // by user id and drops the role, and this screen needs the role on every row.
  const staffByRole = await Promise.all(
    LISTED_ROLES.map(async role =>
      (await ClassmojiService.classroomMembership.findUsersByRole(classroom.id, role)).map(
        (user): StaffMember => ({
          id: user.id,
          name: user.name,
          login: user.login,
          // The cast is the price of the result extension: packages/database
          // re-casts the `$extends` client back to a plain PrismaClient, so the
          // computed fields it adds are invisible to the static type. The field
          // is there at runtime for every User row.
          avatar_url: (user as typeof user & { avatar_url: string }).avatar_url,
          role,
          is_grader: user.is_grader,
          has_accepted_invite: user.has_accepted_invite,
        })
      )
    )
  );

  // Ungraded grader slots per user, for the remove dialog's reassign offer.
  // Only for a viewer who can remove anyone: grading workload is not part of
  // what an assistant or teacher reading this list is shown.
  const ungradedByUser: Record<string, number> = canManage
    ? await ClassmojiService.gitRepoAssignmentGrader.countUngradedSlotsByGrader(classroom.id)
    : {};

  const invitations = (await ClassmojiService.staffInvite.listInvites(classroom.id)).map(
    (invite): StaffInvitation => ({
      id: invite.id,
      name: invite.name,
      role: invite.role,
      state: invite.state,
      sent_at: invite.sentAt,
      ...(canManage ? { email: invite.email } : {}),
    })
  );
  // The owner is about to read addresses people were invited at.
  if (canManage && invitations.length > 0) {
    await recordView(request, gate, {
      resourceType: 'STAFF',
      tool: 'web:staff.invitations',
      data: { invitations: invitations.length },
    });
  }

  return { staff: staffByRole.flat(), invitations, canManage, canViewAs, ungradedByUser };
};

const GRADER_ROLES: readonly StaffRole[] = ['ASSISTANT', 'TEACHER'];

/**
 * How many ungraded submissions removing THIS row would strand. Roles are
 * additive: someone who keeps an ASSISTANT or TEACHER row still grades, so
 * nothing needs deciding. The server re-derives this from the DB on removal;
 * this only decides whether the dialog asks.
 */
const ungradedAtStake = (
  member: StaffMember,
  staff: StaffMember[],
  ungradedByUser: Record<string, number>
): number => {
  const staysGrader = staff.some(
    other =>
      other.id === member.id && other.role !== member.role && GRADER_ROLES.includes(other.role)
  );
  return staysGrader ? 0 : (ungradedByUser[member.id] ?? 0);
};

/** Whether anyone else in the grader pool could take the slots. */
const hasOtherGraders = (member: StaffMember, staff: StaffMember[]): boolean =>
  staff.some(
    other =>
      other.id !== member.id &&
      GRADER_ROLES.includes(other.role) &&
      other.is_grader &&
      Boolean(other.login)
  );

const removalDescription = (member: StaffMember): string =>
  member.role === 'OWNER'
    ? 'Remove this person as a co-owner of this classroom? Their other roles here, if any, are untouched.'
    : 'Are you sure you want to remove this staff member? This action cannot be undone.';

const INVITE_STATE: Record<StaffInviteState, { label: string; hue: 'neutral' | 'honey' | 'rose' }> =
  {
    invited: { label: 'Invited', hue: 'neutral' },
    expired: { label: 'Expired', hue: 'honey' },
    not_sent: { label: 'Not sent', hue: 'rose' },
  };

interface PendingRemoval {
  member: StaffMember;
  /** Their ungraded submissions, when the removal has to settle them. */
  count: number;
  canReassign: boolean;
  /** Open invitations here that read as theirs, to cancel with one tick each. */
  invitations: StaffInvitation[];
}

type StaffColumnKey = 'name' | 'role' | 'is_grader' | 'has_accepted_invite' | 'actions';

/** Weighted proportional to each column's own min (below), at a consistent
 * ~1:100 scale, so every column's min/weight ratio is equal and the table's
 * floor (`proportionalTableMinWidth`) comes out to exactly the sum of the
 * mins — the lowest it can possibly be. */
const STAFF_COLUMN_WEIGHTS: Record<StaffColumnKey, number> = {
  name: 2.0,
  role: 1.1,
  is_grader: 1.4,
  has_accepted_invite: 1.0,
  actions: 1.6,
};
/** Each column's realistic minimum pixel width, below which the table
 * switches to a real horizontal scroll with the staff member's name
 * (the sticky column) pinned in view. */
const STAFF_COLUMN_MINS: Record<StaffColumnKey, number> = {
  name: 200,
  role: 110,
  // Two inline radio buttons, each with its own label ("Yes"/"No").
  is_grader: 140,
  has_accepted_invite: 100,
  // Remove, plus View as for a platform admin; Resend and Cancel on an
  // invitation — all real-word buttons.
  actions: 160,
};

const AdminStaff = ({ loaderData }: Route.ComponentProps) => {
  const { staff, invitations = [], canManage, canViewAs = false, ungradedByUser = {} } = loaderData;
  const { fetcher, notify } = useGlobalFetcher();
  const [pendingRemoval, setPendingRemoval] = useState<PendingRemoval | null>(null);
  const [cancelInviteIds, setCancelInviteIds] = useState<string[]>([]);
  const [ungradedChoice, setUngradedChoice] = useState<UngradedChoiceValue>('reassign');
  const navigate = useNavigate();
  const { class: classSlug } = useParams();
  const { show, close, visible } = useDisclosure();
  const [query, setQuery] = useState('');
  const [impersonating, setImpersonating] = useState(false);
  const callout = useCallout();
  const notConnected = `This staff member has not connected a ${useGitWeb().isGitLab ? 'Gitlab' : 'Github'} account yet.`;

  // The Actions column has nothing in it for a role that may not manage
  // staff — left out of `activeKeys` entirely rather than rendered empty, so
  // that width goes back to the other columns.
  // Graders are assigned to repository submissions: no column, and no
  // grading-progress drawer, where the class has no student repositories.
  const noRepos = useStore(state => studentsWithoutGit(state.classroom));
  const activeStaffColumnKeys: StaffColumnKey[] = (
    canManage
      ? ['name', 'role', 'is_grader', 'has_accepted_invite', 'actions']
      : ['name', 'role', 'is_grader', 'has_accepted_invite']
  ).filter((key): key is StaffColumnKey => !(noRepos && key === 'is_grader'));
  const { columnWidths, containerProps, overlayProps } = useProportionalTable({
    weights: STAFF_COLUMN_WEIGHTS,
    mins: STAFF_COLUMN_MINS,
    activeKeys: activeStaffColumnKeys,
  });

  const handleImpersonate = async (member: StaffMember) => {
    if (!member.login) {
      callout.show({ variant: 'error', title: notConnected });
      return;
    }

    setImpersonating(true);
    try {
      const { data: _data, error } = await authClient.admin.impersonateUser({
        userId: member.id.toString(),
      });

      if (error) {
        throw new Error(error.message || 'Failed to view as this staff member');
      }

      // Record where "Stop viewing" should land, while still standing on it.
      rememberImpersonationReturn();

      // Land on the prefix that matches the role being viewed, exactly as the
      // detail drawer does — a teacher dropped on /assistant would be looking
      // at the wrong shell.
      const prefix = member.role === 'TEACHER' ? 'teacher' : 'assistant';
      navigate(`/${prefix}/${classSlug}/dashboard`);
    } catch (error: unknown) {
      console.error('Impersonation failed:', error);
      callout.show({
        variant: 'error',
        title: error instanceof Error ? error.message : 'Failed to view as this staff member',
      });
    } finally {
      setImpersonating(false);
    }
  };

  // The grader flag lives on ONE membership row, so the role has to travel with
  // the login — a user who is both TEACHER and ASSISTANT here has two rows and
  // the service refuses to guess which one is meant.
  const updateGraderFlag = (member: StaffMember, isGrader: boolean) => {
    notify(ActionTypes.SAVE_USER, 'Updating staff member...');

    fetcher!.submit(
      { login: member.login, role: member.role, isGrader },
      {
        method: 'put',
        action: '?/updateStaff',
        encType: 'application/json',
      }
    );
  };

  // Only the login, the role and, when the dialog asked, what happens to their
  // ungraded submissions and which invitations go too. The row itself is not
  // the server's input.
  const removeStaffMember = (
    member: StaffMember,
    choices: { ungradedSubmissions?: UngradedChoiceValue; cancelInviteIds?: string[] } = {}
  ) => {
    notify(ActionTypes.REMOVE_USER, 'Removing staff member...');
    fetcher!.submit(
      { login: member.login, role: member.role, ...choices },
      {
        method: 'delete',
        action: '?/removeStaff',
        encType: 'application/json',
      }
    );
  };

  const resendInvitation = ({ email, role }: StaffInvitation) => {
    notify(ActionTypes.SAVE_USER, 'Sending the invitation again...');
    fetcher!.submit(
      { email: email ?? '', role },
      { method: 'post', action: '?/inviteStaff', encType: 'application/json' }
    );
  };

  const cancelInvitation = (inviteId: string) => {
    notify(ActionTypes.SAVE_USER, 'Cancelling the invitation...');
    fetcher!.submit(
      { inviteId },
      { method: 'post', action: '?/cancelInvite', encType: 'application/json' }
    );
  };

  const openRemovalDialog = (removal: Omit<PendingRemoval, 'canReassign'>) => {
    const canReassign = hasOtherGraders(removal.member, staff);
    setUngradedChoice(canReassign ? 'reassign' : 'unassign');
    // A shared name is no proof: only one at their own-looking address is ticked.
    setCancelInviteIds(
      removal.invitations
        .filter(invitation => readsAsSamePerson(removal.member, invitation) === 'address')
        .map(({ id }) => id)
    );
    setPendingRemoval({ ...removal, canReassign });
  };

  const confirmRemoval = () => {
    if (!pendingRemoval) return;
    const { member, count } = pendingRemoval;
    removeStaffMember(member, {
      ...(count > 0 ? { ungradedSubmissions: ungradedChoice } : {}),
      ...(cancelInviteIds.length > 0 ? { cancelInviteIds } : {}),
    });
    setPendingRemoval(null);
  };

  const rows: StaffRow[] = [...invitations.map(invitation => ({ invitation })), ...staff];
  const filteredStaff = !query
    ? rows
    : rows.filter(row =>
        (row.invitation ? [row.invitation.name, row.invitation.email] : [row.name, row.login]).some(
          field => field?.toLowerCase().includes(query.toLowerCase())
        )
      );

  const columns = [
    {
      title: 'Teaching staff',
      dataIndex: 'name',
      key: 'name',
      width: columnWidths.name,
      render: (_: unknown, member: StaffRow) => {
        if (member.invitation) {
          const { name, email } = member.invitation;
          return (
            <div className="flex items-center gap-3 w-full">
              <Avatar name={name ?? email} size={40} />
              <div className="flex flex-col gap-[2px] min-w-0">
                <div className="text-xs font-bold text-ink-0 break-words">
                  {name ?? email ?? 'No name given'}
                </div>
                {name && email && <div className="text-xs text-ink-3 break-all">{email}</div>}
              </div>
            </div>
          );
        }
        // The detail drawer is a grading-progress view, offered for the
        // roles that grade only, and only to someone who can manage staff.
        return (
          <UserThumbnailView
            user={member}
            onClick={
              canManage && member.role !== 'OWNER' && !noRepos
                ? () => {
                    if (member.login) {
                      navigate(`/admin/${classSlug}/staff/${member.login}`);
                    } else {
                      callout.show({
                        variant: 'error',
                        title: notConnected,
                      });
                    }
                  }
                : undefined
            }
          />
        );
      },
    },
    {
      title: 'Role',
      dataIndex: 'role',
      key: 'role',
      width: columnWidths.role,
      render: (_: unknown, member: StaffRow) => {
        const role = roleOf(member);
        return <RolePill role={role} label={ROLE_LABEL[role].label} />;
      },
    },
    {
      title: 'Grader Role',
      dataIndex: 'is_grader',
      key: 'is_grader',
      width: columnWidths.is_grader,
      render: (_: unknown, member: StaffRow) => {
        // is_grader is only meaningful for the roles that grade — the RANDOM
        // grader pool draws from ASSISTANT and TEACHER rows, and the service
        // refuses the flag on an OWNER membership (grader_flag_invalid). So the
        // toggle simply does not exist on an owner row, nor on an invitation.
        if (member.invitation || member.role === 'OWNER') {
          return <span className="text-ink-3">—</span>;
        }
        if (!canManage) {
          return <span className="text-ink-2">{member.is_grader ? 'Yes' : 'No'}</span>;
        }
        return (
          <Radio.Group
            onChange={e => updateGraderFlag(member, e.target.value)}
            defaultValue={member.is_grader}
            size="small"
          >
            <Radio value={true}>Yes</Radio>
            <Radio value={false}>No</Radio>
          </Radio.Group>
        );
      },
    },
    {
      title: 'Status',
      dataIndex: 'has_accepted_invite',
      key: 'has_accepted_invite',
      width: columnWidths.has_accepted_invite,
      render: (_: unknown, member: StaffRow) => {
        if (member.invitation) {
          const { state, sent_at } = member.invitation;
          return (
            <div className="flex flex-col items-start gap-1">
              <Pill hue={INVITE_STATE[state].hue}>{INVITE_STATE[state].label}</Pill>
              {sent_at && (
                <span className="text-xs text-ink-3" suppressHydrationWarning>
                  {dayjs(sent_at).format('MMM D')}
                </span>
              )}
            </div>
          );
        }
        return member.has_accepted_invite ? (
          <Pill hue="mint">Active</Pill>
        ) : (
          <Pill hue="honey">Pending</Pill>
        );
      },
    },
    // The whole actions column is dropped for a viewer who may not act (see
    // `activeStaffColumnKeys` above, which pickActiveColumns reads below):
    // every control in it posts to this route's OWNER-only action or opens
    // the OWNER-only detail drawer.
    {
      title: 'Actions',
      dataIndex: 'actions',
      key: 'actions',
      width: columnWidths.actions,
      render: (_: unknown, member: StaffRow) => {
        if (member.invitation) {
          const { invitation } = member;
          const who = invitation.name ?? invitation.email;
          // On a phone the pinned name covers this column's left half.
          return (
            <div className="flex flex-wrap max-sm:justify-end gap-x-4 gap-y-2 items-center whitespace-nowrap">
              <RowActionButton
                icon={IconMailForward}
                label="Resend"
                ariaLabel={`Resend the invitation to ${who}`}
                onClick={() => resendInvitation(invitation)}
              />
              <RowActionButton
                icon={IconX}
                label="Cancel"
                ariaLabel={`Cancel the invitation to ${who}`}
                color="danger"
                popconfirmProps={{
                  title: 'Cancel invitation',
                  description:
                    'The link in their email will stop working. You can invite them again later.',
                  okText: 'Cancel invitation',
                  cancelText: 'Keep it',
                  onConfirm: () => cancelInvitation(invitation.id),
                }}
              />
            </div>
          );
        }
        // With ungraded submissions or open invitations at stake the
        // removal needs a decision, which a popover has no room for: open
        // the dialog instead. Otherwise TableActionButtons' own Popconfirm
        // handles the confirm.
        const count = ungradedAtStake(member, staff, ungradedByUser);
        const theirs = invitations.filter(invitation => readsAsSamePerson(member, invitation));
        const needsDialog = count > 0 || theirs.length > 0;
        return (
          <TableActionButtons
            onDelete={needsDialog ? undefined : () => removeStaffMember(member)}
            deleteLabel="Remove"
            deleteConfirmTitle={`Remove ${ROLE_LABEL[member.role].label}`}
            deleteConfirmDescription={removalDescription(member)}
          >
            {/* Same roles the drawer offers it for: an owner viewing as
                another owner would be looking at their own shell, and
                the impersonation prefix only has an assistant and a
                teacher form. Platform admins only (canViewAs). */}
            {canViewAs && member.role !== 'OWNER' && (
              <RowActionButton
                icon={IconUserSearch}
                label="View as"
                onClick={() => handleImpersonate(member)}
                disabled={impersonating}
              />
            )}
            {needsDialog && (
              <RowActionButton
                icon={IconTrash}
                label="Remove"
                color="danger"
                onClick={() => openRemovalDialog({ member, count, invitations: theirs })}
              />
            )}
          </TableActionButtons>
        );
      },
    },
  ];

  return (
    <div className="min-h-full relative">
      <Outlet />

      <div className="flex items-center justify-between gap-3 mt-2 mb-4">
        <PageTitle className="shrink-0">Teaching Staff</PageTitle>

        <div className="flex gap-3 min-w-0">
          <SearchInput
            query={query}
            setQuery={setQuery}
            placeholder="Search teaching staff..."
            className="min-w-0 flex-1 sm:flex-initial sm:w-80"
          />
          {canManage && (
            <span data-tour="staff-new" className="shrink-0">
              <ButtonNew action={show}>Invite staff</ButtonNew>
            </span>
          )}
        </div>
      </div>

      {canManage && (
        <Modal
          title="Invite teaching staff"
          open={visible}
          onOk={close}
          onCancel={close}
          footer={null}
          className="rounded-lg"
          // The next invitation starts from an empty form.
          destroyOnHidden
        >
          <FormStaff close={close} />
        </Modal>
      )}

      {canManage && (
        <Modal
          title={
            pendingRemoval ? `Remove ${ROLE_LABEL[pendingRemoval.member.role].label}` : 'Remove'
          }
          open={pendingRemoval !== null}
          onOk={confirmRemoval}
          onCancel={() => setPendingRemoval(null)}
          okText="Remove"
          okButtonProps={{ danger: true }}
          cancelText="Cancel"
          destroyOnHidden
        >
          {pendingRemoval && (
            <div className="space-y-4">
              <p className="text-sm text-ink-2">{removalDescription(pendingRemoval.member)}</p>
              {pendingRemoval.count > 0 && (
                <UngradedChoice
                  name={pendingRemoval.member.name || pendingRemoval.member.login || 'This person'}
                  count={pendingRemoval.count}
                  canReassign={pendingRemoval.canReassign}
                  value={ungradedChoice}
                  onChange={setUngradedChoice}
                />
              )}
              {pendingRemoval.invitations.length > 0 && (
                <Checkbox.Group
                  className="flex flex-col gap-2"
                  value={cancelInviteIds}
                  onChange={ids => setCancelInviteIds(ids)}
                  options={pendingRemoval.invitations.map(({ id, name, email, role }) => ({
                    value: id,
                    label: `Also cancel an open invitation for ${name ? `${name}: ` : ''}${email} (${ROLE_LABEL[role].label})`,
                  }))}
                />
              )}
            </div>
          )}
        </Modal>
      )}

      <Panel className="p-5 sm:p-6 min-h-[calc(100vh-10rem)]">
        <div {...containerProps}>
          <Table
            columns={pickActiveColumns(columns, activeStaffColumnKeys)}
            dataSource={filteredStaff}
            // A person holding two roles here has one row per role, so the user id
            // alone is not unique across the table.
            rowKey={(row: StaffRow) =>
              row.invitation ? row.invitation.id : `${row.id}-${row.role}`
            }
            rowHoverable={false}
            pagination={{
              pageSize: 25,
              showSizeChanger: true,
              // The search narrows both; the count is of what is listed.
              showTotal: () => {
                const invited = filteredStaff.filter(row => row.invitation).length;
                const members = `${filteredStaff.length - invited} staff`;
                return invited > 0 ? `${members}, ${invited} invited` : members;
              },
            }}
            size="middle"
            tableLayout="fixed"
            locale={{
              emptyText: query ? (
                <div className="text-center py-12 text-ink-3">
                  <div className="font-medium">
                    No teaching staff found matching &ldquo;{query}&rdquo;
                  </div>
                  <div className="text-sm">Try adjusting your search terms</div>
                </div>
              ) : (
                <div className="text-center py-12 text-ink-3">
                  <div className="font-medium">No teaching staff yet</div>
                  <div className="text-sm">Invite the people who help you run this class.</div>
                </div>
              ),
            }}
          />
          <div {...overlayProps} />
        </div>
      </Panel>
    </div>
  );
};

export default AdminStaff;
