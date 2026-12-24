import { useLocation, useNavigate, useParams } from 'react-router';
import { App, Table, Tooltip } from 'antd';
import { IconLinkOff, IconMailForward } from '@tabler/icons-react';

import { RowActionButton, TableActionButtons, UserThumbnailView } from '~/components';
import { useGlobalFetcher, useProportionalTable } from '~/hooks';
import { pickActiveColumns } from '~/utils/proportionalColumns';
import { Panel, Pill } from '@classmoji/ui-components';
import { ActionTypes } from '~/constants';
import IconMore from '~/components/ui/buttons/IconMore';
import { spendMenuKey } from '@classmoji/ui-components/menu-key';
import MenuDropdown from '~/components/ui/buttons/MenuDropdown';
import { CANCEL_FOCUSED, DESTRUCTIVE_CONFIRM } from '~/components/ui/feedback/destructiveConfirm';
import { memberPathKey, studentsWithoutGit } from '@classmoji/utils';

interface Student {
  id: string;
  name: string | null;
  login: string | null;
  email?: string | null;
  school_id?: string | null;
  has_accepted_invite: boolean;
  _isInvite?: boolean;
  /** Invites only, OWNER only: does any account use this address? */
  _hasAccount?: boolean;
  /** Invites only, OWNER only: when the invite was issued. */
  _invitedAt?: string | Date | null;
  [key: string]: unknown;
}

interface StudentsTableProps {
  students: Student[];
  query: string;
  classroom?: Record<string, unknown>;
  /**
   * Whether the viewer owns this classroom, resolved server-side by the
   * loader's membership. This governs the FIELDS on show — the contact columns,
   * which the loader does not even send to other staff.
   */
  isOwner: boolean;
  /**
   * Whether the viewer may mutate the roster FROM THIS PAGE. Also computed
   * server-side, from the role AND the route prefix: the same loader serves the
   * assistant prefix, which exports no action and has no nested detail route,
   * so ownership alone is not enough to justify rendering a control. Everything
   * that submits or navigates hangs off this rather than off `isOwner`.
   */
  canManage: boolean;
  /**
   * The students whose LMS link the OWNER may undo here (a class whose LMS
   * learners sign in with their Classmoji account), by user id. Empty for
   * anyone else and on every other prefix.
   */
  undoableLinks?: string[];
  /**
   * The students a removal block is written for (the OWNER's "Removed
   * students" list), by user id: their undo also frees the LMS login.
   */
  blockedUserIds?: string[];
}

type StudentsColumnKey = 'name' | 'school_id' | 'email' | 'has_accepted_invite' | 'actions';

/** Weighted proportional to each column's own min (below), at a consistent
 * ~1:100 scale, so every column's min/weight ratio is equal and the table's
 * floor (`proportionalTableMinWidth`) comes out to exactly the sum of the
 * mins — the lowest it can possibly be. Email is the one exception to the
 * usual "identity column gets the most weight" rule: a real email address
 * can run as long as a name, so it earns a weight as large as the Student
 * column's own. */
const STUDENTS_COLUMN_WEIGHTS: Record<StudentsColumnKey, number> = {
  name: 2.0,
  school_id: 1.1,
  email: 2.0,
  has_accepted_invite: 1.5,
  actions: 1.1,
};
/** Each column's realistic minimum pixel width, below which the table
 * switches to a real horizontal scroll with Student (the sticky column)
 * pinned in view. */
const STUDENTS_COLUMN_MINS: Record<StudentsColumnKey, number> = {
  name: 200,
  school_id: 110,
  email: 200,
  // The longest real status, "No account · 12d" (a tooltip-pill combo), not
  // just "Pending" or "Active".
  has_accepted_invite: 150,
  // Remove, and Resend on an invite (which wraps below it when narrow).
  actions: 110,
};
/** The same table while a row has the "LMS link actions" menu beside Remove:
 * the actions column's floor and share grow by the menu's button and gap. */
const STUDENTS_COLUMN_WEIGHTS_WITH_MENU = { ...STUDENTS_COLUMN_WEIGHTS, actions: 1.55 };
const STUDENTS_COLUMN_MINS_WITH_MENU = { ...STUDENTS_COLUMN_MINS, actions: 155 };

/**
 * The plain undo's confirm. With a removal block written for the student, the
 * undo frees their LMS login from it (their own block stays), and says so.
 */
export const undoLinkDescription = (blocked: boolean) =>
  'Their next launch from the LMS asks them to link an account again. Their work, grades and ' +
  'membership stay.' +
  (blocked
    ? ' This also frees that LMS login from their removal block, so whoever uses it next can ' +
      'link a Classmoji account through it.'
    : '');

const StudentsTable = ({
  students,
  query,
  classroom,
  isOwner,
  canManage,
  undoableLinks = [],
  blockedUserIds = [],
}: StudentsTableProps) => {
  const undoable = new Set(undoableLinks);
  const blocked = new Set(blockedUserIds);
  // Gitlab has no invite to accept, so enrollment status says nothing there.
  const isGitLab =
    (classroom?.git_organization as { provider?: string } | null | undefined)?.provider ===
    'GITLAB';
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const { class: classSlug } = useParams();
  const { fetcher, notify } = useGlobalFetcher();

  // The one place that decides which columns actually render (pickActiveColumns,
  // below, reads this) — a column left out goes away cleanly (its width goes
  // back to the rest) instead of rendering empty.
  const activeStudentsColumnKeys: StudentsColumnKey[] = [
    'name',
    ...(isOwner ? (['school_id', 'email'] as const) : []),
    // Where students need no git account they accept in Classmoji, on either
    // provider, so the status says who has joined.
    ...(isGitLab && !studentsWithoutGit(classroom) ? [] : (['has_accepted_invite'] as const)),
    ...(canManage ? (['actions'] as const) : []),
  ];
  const { columnWidths, containerProps, overlayProps } = useProportionalTable({
    weights: undoable.size > 0 ? STUDENTS_COLUMN_WEIGHTS_WITH_MENU : STUDENTS_COLUMN_WEIGHTS,
    mins: undoable.size > 0 ? STUDENTS_COLUMN_MINS_WITH_MENU : STUDENTS_COLUMN_MINS,
    activeKeys: activeStudentsColumnKeys,
  });

  const removeStudent = async (student: Student) => {
    if (student._isInvite) {
      // Revoke invite
      notify('REVOKE_INVITE', 'Revoking invite...');
      fetcher!.submit(
        { inviteId: student.id },
        {
          method: 'post',
          action: '?/revokeInvite',
          encType: 'application/json',
        }
      );
    } else {
      // Remove student membership
      notify(ActionTypes.REMOVE_USER, 'Removing student...');
      fetcher!.submit(
        {
          user: {
            id: student.id,
            login: student.login,
            name: student.name,
            // Only a viewer with canManage reaches this path — necessarily an
            // OWNER, whose rows carry the email; the fallback keeps the payload
            // well-formed regardless.
            email: student.email ?? null,
          },
        },
        {
          method: 'post',
          action: '?/removeStudent',
          encType: 'application/json',
        }
      );
    }
  };

  // The OWNER's undo of a student's LMS link: the pairing service decides
  // and records it; "Undo and remove" also removes the student.
  const { modal } = App.useApp();
  // The LMS actions sit in the row's "More" menu, so "Remove" stays in view
  // at every width; each asks first, in the app's own confirm.
  const confirmUndoLink = (student: Student, remove: boolean) =>
    modal.confirm({
      title: remove ? 'Undo LMS link and remove' : 'Undo LMS link',
      content: remove
        ? 'Undoes their LMS link and removes them from this class as a student. A teaching-team ' +
          'role they hold here stays. This action cannot be undone.'
        : undoLinkDescription(blocked.has(student.id)),
      okText: remove ? 'Undo and remove' : 'Undo LMS link',
      ...(remove ? DESTRUCTIVE_CONFIRM : CANCEL_FOCUSED),
      cancelText: 'Cancel',
      onOk: () => undoLink(student, remove),
    });

  const undoLink = (student: Student, remove: boolean) => {
    notify(
      remove ? 'UNDO_LTI_LINK_REMOVE' : 'UNDO_LTI_LINK',
      remove ? 'Undoing the LMS link and removing...' : 'Undoing the LMS link...'
    );
    fetcher!.submit(
      { userId: student.id },
      {
        method: 'post',
        action: remove ? '?/undoLtiLinkAndRemove' : '?/undoLtiLink',
        encType: 'application/json',
      }
    );
  };

  // Adding an address that is invited already sends its email again.
  const resendInvite = (student: Student) => {
    notify('ADD_STUDENTS', 'Sending the invite again...');
    fetcher!.submit(
      { students: [{ email: student.email ?? '', name: student.name ?? '' }], resend: true },
      {
        method: 'post',
        action: `/admin/${classSlug}/students/add`,
        encType: 'application/json',
      }
    );
  };

  // Contact columns are OWNER-only (see `activeStudentsColumnKeys` above,
  // which pickActiveColumns reads below) — the underlying values are absent
  // from the loader payload for anyone else as well.
  const contactColumns = [
    {
      title: 'School ID',
      dataIndex: 'school_id',
      key: 'school_id',
      width: columnWidths.school_id,
      render: (id: string | null) => <span className="font-mono text-sm text-ink-1">{id}</span>,
    },
    {
      title: 'Email',
      dataIndex: 'email',
      key: 'email',
      width: columnWidths.email,
      render: (email: string | null) => <span className="text-ink-1 truncate block">{email}</span>,
    },
  ];

  const statusColumn = {
    title: 'Status',
    dataIndex: 'has_accepted_invite',
    key: 'has_accepted_invite',
    width: columnWidths.has_accepted_invite,
    render: (_: unknown, student: Student) => {
      if (student.has_accepted_invite) {
        return <Pill hue="mint">Active</Pill>;
      }
      // An invite nobody can claim looks identical to one that is merely
      // waiting, which is what let a mistyped address sit pending for six
      // days in production. `_hasAccount` is false when no account uses this
      // address: only the link in the email can claim the invite.
      if (student._isInvite && student._hasAccount === false) {
        const days = student._invitedAt
          ? Math.floor(
              (Date.now() - new Date(student._invitedAt).getTime()) / (1000 * 60 * 60 * 24)
            )
          : null;
        return (
          <Tooltip
            title={
              'No Classmoji account uses this address. The link in the email lets them join with ' +
              'any account: check the address, or send it again.'
            }
          >
            <Pill hue="rose">No account{days !== null && days > 0 ? ` · ${days}d` : ''}</Pill>
          </Tooltip>
        );
      }
      return <Pill hue="honey">Pending</Pill>;
    },
  };

  const columns = [
    {
      title: 'Student',
      dataIndex: 'name',
      key: 'name',
      width: columnWidths.name,
      render: (_: unknown, student: Student) => {
        // The report the name opens is staff-only (canManage, not isOwner —
        // see the Actions column) and doesn't exist for a pending invite.
        return (
          <UserThumbnailView
            user={student}
            onClick={
              canManage && !student._isInvite
                ? () => navigate(`${pathname}/${memberPathKey(student)}`)
                : undefined
            }
          />
        );
      },
    },
    ...contactColumns,
    statusColumn,
    // Every action here is OWNER-only AND admin-prefix-only: remove/revoke
    // post to the OWNER-gated action with a relative action path. Under the
    // assistant prefix none of those targets exist, so `canManage` — not
    // `isOwner` — decides (see `activeStudentsColumnKeys` above), and the
    // column is left out entirely rather than rendered empty (its width
    // goes back to the rest).
    {
      title: 'Actions',
      key: 'actions',
      width: columnWidths.actions,
      render: (_: unknown, student: Student) => {
        if (student._isInvite) {
          return (
            <div className="flex flex-wrap max-sm:justify-end gap-x-4 gap-y-2 items-center">
              <RowActionButton
                icon={IconMailForward}
                label="Resend"
                ariaLabel={`Resend the invite to ${student.name || student.email}`}
                onClick={() => resendInvite(student)}
              />
              <TableActionButtons
                onDelete={() => removeStudent(student)}
                deleteLabel="Remove"
                deleteConfirmTitle="Remove Invite"
                deleteConfirmDescription="Are you sure you want to remove this invite?"
              />
            </div>
          );
        }

        return (
          <TableActionButtons
            onView={() => navigate(`${pathname}/${memberPathKey(student)}`)}
            onDelete={() => removeStudent(student)}
            deleteLabel="Remove"
            deleteConfirmTitle="Remove Student"
            deleteConfirmDescription="Are you sure you want to remove this student? They stay blocked from this class until you let them back in or add them back. A teaching-team role they hold here stays."
          >
            {undoable.has(student.id) && (
              <MenuDropdown
                trigger={['click']}
                placement="bottomRight"
                menu={{
                  items: [
                    {
                      key: 'undo',
                      label: 'Undo LMS link',
                      icon: <IconLinkOff size={15} />,
                    },
                    {
                      key: 'undo-remove',
                      label: 'Undo and remove',
                      danger: true,
                      icon: <IconLinkOff size={15} />,
                    },
                  ],
                  onClick: spendMenuKey(({ key, domEvent }) => {
                    domEvent.stopPropagation();
                    confirmUndoLink(student, key === 'undo-remove');
                  }),
                }}
              >
                <IconMore label="LMS link actions" size={18} />
              </MenuDropdown>
            )}
          </TableActionButtons>
        );
      },
    },
  ];

  return (
    <Panel className="shadow-sm p-5 sm:p-6 min-h-[calc(100vh-10rem)]">
      <div {...containerProps}>
        <Table
          columns={pickActiveColumns(columns, activeStudentsColumnKeys)}
          dataSource={students}
          rowKey={student => student.id}
          rowHoverable={false}
          size="middle"
          tableLayout="fixed"
          pagination={{
            pageSize: 25,
            showSizeChanger: true,
            showQuickJumper: true,
            showTotal: (total, range) => `${range[0]}-${range[1]} of ${total} students`,
          }}
          locale={{
            emptyText: query ? (
              <div className="text-center py-8">
                <div className="font-medium text-ink-3">
                  No students found matching &apos;{query}&apos;
                </div>
                <div className="text-sm text-ink-4">Try adjusting your search terms.</div>
              </div>
            ) : (
              <div className="text-center py-8">
                <div className="font-medium text-ink-3">No students enrolled yet</div>
                <div className="text-sm text-ink-4">Add your first student to get started.</div>
              </div>
            ),
          }}
        />
        <div {...overlayProps} />
      </div>
    </Panel>
  );
};

export default StudentsTable;
