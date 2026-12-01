import { Card, Table } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { CardHeader } from '~/components';
import UserAvatar from '~/components/shared/UserAvatar';

export interface TaOpsRow {
  taId: string;
  login: string;
  name: string | null;
  image?: string | null;
  throughput7d: number;
  overturnRate: number | null;
  gradeDistributionMean: number | null;
  /** Grading-queue progress (% of assigned rows graded), from gradersProgress. */
  progress?: number | null;
}

interface TAOpsTableProps {
  rows: TaOpsRow[];
  /** No card of its own: for embedding inside another card's own section. */
  bare?: boolean;
  /** Adds the Progress column (merged in from the grading queue's grader
   * assignments) — off by default, so the dashboard's own card is unchanged. */
  showProgress?: boolean;
}

const TAOpsTable = ({ rows, bare = false, showProgress = false }: TAOpsTableProps) => {
  const columns: ColumnsType<TaOpsRow> = [
    {
      title: 'TA',
      key: 'ta',
      render: (_, r) => (
        <div className="flex items-center gap-2 min-w-0">
          <UserAvatar login={r.login} image={r.image} name={r.name} seed={r.taId} size={28} />
          <div className="min-w-0">
            <div className="text-sm text-ink-0 truncate">{r.name || r.login || 'Unknown'}</div>
            {r.login && <div className="text-xs text-ink-3 truncate">@{r.login}</div>}
          </div>
        </div>
      ),
    },
    ...(showProgress
      ? [
          {
            title: 'Progress',
            key: 'progress',
            align: 'right' as const,
            sorter: (a: TaOpsRow, b: TaOpsRow) => (a.progress ?? -1) - (b.progress ?? -1),
            render: (_: unknown, r: TaOpsRow) => (
              <span className="tabular-nums">
                {r.progress == null ? '—' : `${Math.round(r.progress)}%`}
              </span>
            ),
          },
        ]
      : []),
    {
      title: 'Throughput (7d)',
      key: 'throughput7d',
      dataIndex: 'throughput7d',
      align: 'right',
      sorter: (a, b) => a.throughput7d - b.throughput7d,
      render: (v: number) => <span className="tabular-nums">{v}</span>,
    },
    {
      title: 'Overturn %',
      key: 'overturnRate',
      align: 'right',
      sorter: (a, b) => (a.overturnRate ?? -1) - (b.overturnRate ?? -1),
      render: (_, r) => (
        <span className="tabular-nums">
          {r.overturnRate === null ? '—' : `${Math.round(r.overturnRate * 100)}%`}
        </span>
      ),
    },
    {
      title: 'Avg Grade Given',
      key: 'gradeDistributionMean',
      align: 'right',
      sorter: (a, b) => (a.gradeDistributionMean ?? -1) - (b.gradeDistributionMean ?? -1),
      render: (_, r) => (
        <span className="tabular-nums">
          {r.gradeDistributionMean === null ? '—' : r.gradeDistributionMean.toFixed(1)}
        </span>
      ),
    },
  ];

  const table = (
    // Matches the Grading progress / Assignment Health tabs' own header
    // style (antd's default header has its own shading, weight and case).
    <div className="[&_.ant-table-thead_th]:!bg-transparent [&_.ant-table-thead_th]:!text-ink-4 [&_.ant-table-thead_th]:!text-xs [&_.ant-table-thead_th]:!font-semibold [&_.ant-table-thead_th]:!uppercase [&_.ant-table-thead_th]:!tracking-[0.08em] [&_.ant-table-thead_th]:!border-b [&_.ant-table-thead_th]:!border-line [&_.ant-table-thead_th]:before:!hidden [&_.ant-table-tbody_td]:!border-line">
      <Table<TaOpsRow>
        rowKey="taId"
        size="small"
        pagination={false}
        dataSource={rows}
        columns={columns}
        scroll={{ x: true, y: 340 }}
        locale={{ emptyText: 'No TAs yet.' }}
      />
    </div>
  );

  if (bare) return table;

  return (
    <Card className="h-full !rounded-2xl" data-testid="ta-ops-table">
      <CardHeader>TA Operations</CardHeader>
      {table}
    </Card>
  );
};

export default TAOpsTable;
