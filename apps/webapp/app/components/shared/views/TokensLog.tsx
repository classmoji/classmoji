import { useMemo, useState } from 'react';
import { Button, Modal, Table, Tooltip } from 'antd';
import dayjs from 'dayjs';
import { IconCoin, IconMessageFilled } from '@tabler/icons-react';
import { transactionAssignmentTitle } from '@classmoji/utils';
import { Avatar, avatarSeed, Pill, type PillHue } from '@classmoji/ui-components';

import { useRole, useGlobalFetcher, useProportionalTable } from '~/hooks';
import { pickActiveColumns } from '~/utils/proportionalColumns';
import TableActionButtons from '~/components/ui/buttons/TableActionButtons';

/** A transaction's description, icon-only — same filled-bubble treatment as
 * a submission's in-app feedback — opening a read-only popup with the text;
 * nothing shown without one. */
const DescriptionButton = ({ description }: { description: string }) => {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Tooltip title="Read note">
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-label="Read note"
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-(--accent) transition-colors hover:bg-stone-100 dark:hover:bg-neutral-800"
        >
          <IconMessageFilled size={17} />
        </button>
      </Tooltip>
      <Modal
        title="Note"
        open={open}
        onCancel={() => setOpen(false)}
        footer={<Button onClick={() => setOpen(false)}>Close</Button>}
      >
        <p className="m-0 whitespace-pre-wrap break-words text-sm leading-relaxed text-ink-1">
          {description}
        </p>
      </Modal>
    </>
  );
};

type TokensLogColumnKey =
  | 'type'
  | 'student'
  | 'created_at'
  | 'amount'
  | 'hours_purchased'
  | 'balance_after'
  | 'assignment'
  | 'description'
  | 'actions';

/** Each column's rough weight — bigger content need, bigger share; see
 * `proportionalColumnWidths`. Every column here is weighted proportional to
 * its own min (below) at the same ~1:100 scale, not just "roughly bigger for
 * bigger content" like most ported tables: with every column's min/weight
 * ratio equal, the table's floor (`proportionalTableMinWidth`) comes out to
 * exactly the sum of the mins — the lowest it can possibly be — rather than
 * being set by whichever one column happens to have the worst ratio (this
 * table's real columns are all fairly narrow, so a mismatched column was
 * forcing a wider floor, and so a horizontal scrollbar, than the table
 * actually needs at ordinary widths; confirmed live, 1050px against a
 * 1028px container, now 935px). */
const TOKENS_LOG_COLUMN_WEIGHTS: Record<TokensLogColumnKey, number> = {
  type: 0.9,
  student: 1.8,
  created_at: 1.85,
  amount: 0.8,
  hours_purchased: 0.8,
  balance_after: 0.7,
  assignment: 1.8,
  description: 0.7,
  actions: 1.2,
};
/** Each column's realistic minimum pixel width, below which the table
 * switches to a real horizontal scroll (no column stays pinned — see the
 * `--no-sticky` modifier in global.css). */
const TOKENS_LOG_COLUMN_MINS: Record<TokensLogColumnKey, number> = {
  // 90, not 100: "Purchase" (the longest type word) in its pill plus the
  // cell's own padding measures ~90px at this font — the real worst case,
  // not a round guess. The left column holds a short, length-capped word,
  // never free text, so unlike Student/Assignment it has no real use for
  // whatever slack a wide window leaves over.
  type: 90,
  student: 180,
  // "Thu Sep 3, 2:19 PM", the longest real value at this table's font.
  created_at: 185,
  amount: 80,
  hours_purchased: 80,
  balance_after: 70,
  assignment: 180,
  // 70, not 180: one 28px icon button, not a full description's worth of text.
  description: 70,
  actions: 120,
};

// GAIN and REFUND both add to the balance (Mint/Indigo); PURCHASE and REMOVAL
// both spend it (Honey/Rose).
const HUES: Record<string, PillHue> = {
  PURCHASE: 'honey',
  GAIN: 'mint',
  REMOVAL: 'rose',
  REFUND: 'indigo',
};

interface TokenTransaction {
  id: string;
  type: string;
  is_cancelled: boolean;
  student_id: string;
  classroom_id: string;
  student: Record<string, unknown>;
  created_at: string | Date;
  amount: number;
  description?: string | null;
  hours_purchased?: number | null;
  assignment_id?: string | null;
  git_repo_assignment_id?: string | null;
  assignment?: { title?: string | null } | null;
  git_repo_assignment?: { assignment?: { title?: string | null } | null } | null;
  [key: string]: unknown;
}

interface TokensLogProps {
  transactions: TokenTransaction[];
  students?: Array<{ id: string; name: string | null }>;
  [key: string]: unknown;
}

const TokensLog = ({ transactions, students }: TokensLogProps) => {
  const { role } = useRole();
  const { fetcher, notify } = useGlobalFetcher();

  const activeColumnKeys = useMemo<TokensLogColumnKey[]>(
    () => [
      'type',
      ...(role === 'STUDENT' ? [] : (['student'] as const)),
      'created_at',
      'amount',
      'hours_purchased',
      'balance_after',
      'assignment',
      'description',
      ...(role === 'STUDENT' ? (['actions'] as const) : []),
    ],
    [role]
  );

  // No `overlayProps`/pinned-column shadow here: Type (the first column) is
  // a one-word pill, not an identity column worth keeping in view while
  // scrolling — see the `--no-sticky` modifier in global.css.
  const { columnWidths, containerProps } = useProportionalTable({
    weights: TOKENS_LOG_COLUMN_WEIGHTS,
    activeKeys: activeColumnKeys,
    mins: TOKENS_LOG_COLUMN_MINS,
  });

  const onCancelTransaction = (transaction: TokenTransaction) => {
    notify('CANCEL_TOKEN_TRANSACTION', 'Cancelling transaction...');

    fetcher!.submit(
      {
        transaction: {
          id: transaction.id,
          classroom_id: transaction.classroom_id,
          student_id: transaction.student_id,
          type: transaction.type,
          amount: transaction.amount,
        },
      },
      {
        method: 'post',
        action: `/api/operation/?action=cancelTokenTransaction`,
        encType: 'application/json',
      }
    );
  };

  const columns = [
    {
      title: 'Type',
      key: 'type',
      width: columnWidths.type,
      filters: [
        { text: 'Purchase', value: 'PURCHASE' },
        { text: 'Gain', value: 'GAIN' },
        { text: 'Removal', value: 'REMOVAL' },
        { text: 'Refund', value: 'REFUND' },
      ],
      onFilter: (value: unknown, record: TokenTransaction) => record.type === value,
      render: (_: unknown, record: TokenTransaction) => {
        const type = record.type as string;
        return (
          <div className="flex items-center gap-2">
            <Pill hue={HUES[type]}>
              {type.charAt(0).toUpperCase() + type.slice(1).toLowerCase()}
            </Pill>
            {record.is_cancelled && <span className="text-red-500 text-xs">Cancelled</span>}
          </div>
        );
      },
    },
    {
      title: 'Student',
      dataIndex: 'student',
      key: 'student',
      width: columnWidths.student,
      filters: (students || []).map((student: { id: string; name: string | null }) => ({
        text: student.name,
        value: student.id,
      })),
      filterSearch: true,
      onFilter: (value: unknown, record: TokenTransaction) => record.student_id === value,
      render: (student: Record<string, unknown>) => {
        return (
          <div className="flex items-center gap-2">
            <Avatar
              image={student.avatar_url as string | null}
              name={student.name as string | null}
              login={student.login as string | null}
              seed={avatarSeed({
                id: student.id as string | null,
                login: student.login as string | null,
              })}
              size={24}
            />
            <span className="truncate">{student.name as string}</span>
          </div>
        );
      },
    },
    {
      title: 'Request Date',
      dataIndex: 'created_at',
      key: 'created_at',
      width: columnWidths.created_at,
      render: (date: string) => dayjs(date).format('ddd MMM D, h:mm A'),
    },
    {
      title: 'Amount',
      dataIndex: 'amount',
      key: 'amount',
      width: columnWidths.amount,
      render: (amount: number, record: TokenTransaction) => {
        const isSpent = record.type === 'PURCHASE' || record.type === 'REMOVAL';
        const color = `var(--${HUES[record.type as string]}-ink)`;
        return (
          <div className="flex items-center gap-1">
            <IconCoin size={16} color={color} />
            <span className="" style={{ color }}>
              {isSpent ? '-' : '+'} {Math.abs(amount)}
            </span>
          </div>
        );
      },
    },
    {
      title: 'Hours',
      dataIndex: 'hours_purchased',
      key: 'hours_purchased',
      width: columnWidths.hours_purchased,
    },
    {
      title: 'Balance',
      dataIndex: 'balance_after',
      key: 'balance_after',
      width: columnWidths.balance_after,
    },
    {
      // The quiz assignment a row names, else its repo submission's; a quiz
      // extension whose assignment was deleted by the title it was bought
      // under. A grant or removal names none, whatever its text says.
      title: 'Assignment',
      key: 'assignment',
      width: columnWidths.assignment,
      render: (_: unknown, record: TokenTransaction) =>
        transactionAssignmentTitle(record) ?? <span className="text-ink-3">—</span>,
    },
    {
      title: 'Note',
      key: 'description',
      width: columnWidths.description,
      render: (_: unknown, record: TokenTransaction) =>
        record.description ? <DescriptionButton description={record.description} /> : null,
    },
    {
      title: 'Actions',
      key: 'actions',
      width: columnWidths.actions,
      render: (transaction: TokenTransaction) => {
        if (transaction.is_cancelled) return null;
        if (transaction.type !== 'PURCHASE') return null;

        // Cancelling a purchase is destructive and irreversible, so it uses
        // the same red Delete slot (with its Popconfirm) as a real delete,
        // just relabeled.
        const busy = fetcher!.state === 'loading' || fetcher!.state === 'submitting';
        return (
          <TableActionButtons
            onDelete={() => onCancelTransaction(transaction)}
            deleteLabel="Cancel"
            deleteConfirmTitle="Cancel purchase"
            deleteConfirmDescription="Are you sure you want to cancel this purchase? This cannot be undone."
            disabled={busy}
          />
        );
      },
    },
  ];

  return (
    <div {...containerProps} className={`${containerProps.className} cm-proportional-table--no-sticky`}>
      <Table
        dataSource={transactions}
        columns={pickActiveColumns(columns, activeColumnKeys)}
        rowHoverable={false}
        size="small"
        tableLayout="fixed"
        pagination={{ defaultPageSize: 20 }}
        rowKey={record => (record as unknown as Record<string, string>).id}
        locale={{
          emptyText: (
            <div className="text-center py-12 text-ink-3">
              <div className="font-medium">No Extension Token activity yet</div>
              <div className="text-sm">
                Activity will appear here once students receive or spend Extension Tokens
              </div>
            </div>
          ),
        }}
      />
    </div>
  );
};

export default TokensLog;
