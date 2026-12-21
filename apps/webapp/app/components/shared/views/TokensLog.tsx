import { Table } from 'antd';
import dayjs from 'dayjs';
import { IconCoin } from '@tabler/icons-react';
import { transactionAssignmentTitle } from '@classmoji/utils';
import { Avatar, avatarSeed, Pill, type PillHue } from '@classmoji/ui-components';

import { useRole, useGlobalFetcher } from '~/hooks';
import TableActionButtons from '~/components/ui/buttons/TableActionButtons';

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
      width: 120,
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
      hidden: role === 'STUDENT',
      width: 250,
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
      width: 200,
      render: (date: string) => dayjs(date).format('MMM DD, YYYY [at] hh:mm A'),
    },
    {
      title: 'Amount',
      dataIndex: 'amount',
      key: 'amount',
      width: 100,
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
      width: 100,
    },
    {
      title: 'Balance',
      dataIndex: 'balance_after',
      key: 'balance_after',
    },
    {
      // The quiz assignment a row names, else its repo submission's; a quiz
      // extension whose assignment was deleted by the title it was bought
      // under. A grant or removal names none, whatever its text says.
      title: 'Assignment',
      key: 'assignment',
      width: 300,
      render: (_: unknown, record: TokenTransaction) =>
        transactionAssignmentTitle(record) ?? (
          <span className="text-gray-400 dark:text-gray-500">—</span>
        ),
    },
    {
      title: 'Description',
      dataIndex: 'description',
      key: 'description',
      width: 300,
    },
    {
      title: 'Actions',
      key: 'actions',
      hidden: role !== 'STUDENT',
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
    <Table
      dataSource={transactions}
      columns={columns}
      rowHoverable={false}
      size="small"
      scroll={{ x: 'max-content' }}
      pagination={{ defaultPageSize: 20 }}
      rowKey={record => (record as unknown as Record<string, string>).id}
      locale={{
        emptyText: (
          <div className="text-center py-12 text-gray-500">
            <div className="font-medium">No Extension Token activity yet</div>
            <div className="text-sm">
              Activity will appear here once students receive or spend Extension Tokens
            </div>
          </div>
        ),
      }}
    />
  );
};

export default TokensLog;
