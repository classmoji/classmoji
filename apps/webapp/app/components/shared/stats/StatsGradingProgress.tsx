import { Card, Table } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import dayjs from 'dayjs';
import { CardHeader } from '~/components';

interface GradingProgressItem {
  id?: string;
  title: string;
  progress: number;
  student_deadline: string | Date | null;
  [key: string]: unknown;
}

interface StatsGradingProgressProps {
  gradingProgress: GradingProgressItem[];
  bare?: boolean;
}

const statusForPct = (pct: number) => {
  if (pct >= 100) {
    return {
      label: 'Done',
      className: 'bg-[#619462]/15 text-[#3f6a40] dark:bg-[#619462]/20 dark:text-[#9BC39C]',
    };
  }
  if (pct > 0) {
    return {
      label: 'In progress',
      className: 'bg-[#D4A289]/15 text-[#8a5b3a] dark:bg-[#D4A289]/20 dark:text-[#E8C4AC]',
    };
  }
  return {
    label: 'Not started',
    className: 'bg-stone-100 text-gray-600 dark:bg-neutral-800 dark:text-gray-300',
  };
};

const ProgressCell = ({ pct, color }: { pct: number; color: string }) => (
  <div className="flex items-center gap-3">
    <div className="flex-1 h-1.5 rounded-full bg-nav-hover overflow-hidden">
      <div className="h-full rounded-full" style={{ width: `${pct}%`, backgroundColor: color }} />
    </div>
    <span className="text-xs font-medium text-gray-600 dark:text-gray-300 tabular-nums min-w-[36px] text-right">
      {pct}%
    </span>
  </div>
);

const StatusPill = ({ pct }: { pct: number }) => {
  const status = statusForPct(pct);
  return (
    <span
      className={`justify-self-end inline-flex w-24 items-center justify-center text-xs font-semibold px-2 py-0.5 rounded-full ${status.className}`}
    >
      {status.label}
    </span>
  );
};

// Fixed percentages (not content-based auto sizing) so the Progress column
// stays wide — close to the old CSS grid's 0.6fr/2fr/6rem ratio — and so the
// separate "Overall" table below lines up with this one column-for-column
// regardless of either table's own content.
const COL_WIDTHS = { title: '22%', progress: '63%', status: '15%' } as const;

const StatsGradingProgress = ({ gradingProgress, bare = false }: StatsGradingProgressProps) => {
  // Earliest student deadline first — every row here passed the filter
  // below, so each one's deadline is set; same ordering Assignment Health
  // uses, so the two widgets line up.
  const rows = gradingProgress
    .filter(a => a.student_deadline && dayjs().isAfter(dayjs(a.student_deadline)))
    .sort((a, b) => dayjs(a.student_deadline).valueOf() - dayjs(b.student_deadline).valueOf())
    .slice(0, 5);

  // Across every assignment, not just the past-deadline ones above — the
  // same classroom-wide number the owner dashboard's own Grading stat tile
  // shows, in its same brownish accent color.
  const overallPct =
    gradingProgress.length === 0
      ? null
      : Math.round(
          gradingProgress.reduce((sum, a) => sum + a.progress, 0) / gradingProgress.length
        );

  const columns: ColumnsType<GradingProgressItem> = [
    {
      title: 'Assignment',
      key: 'title',
      width: COL_WIDTHS.title,
      render: (_, r) => (
        <span className="text-sm text-ink-1 truncate" title={r.title}>
          {r.title}
        </span>
      ),
    },
    {
      title: 'Progress',
      key: 'progress',
      width: COL_WIDTHS.progress,
      sorter: (a, b) => a.progress - b.progress,
      render: (_, r) => {
        const pct = Math.round(r.progress);
        return <ProgressCell pct={pct} color={pct >= 100 ? '#619462' : '#D4A289'} />;
      },
    },
    {
      title: 'Status',
      key: 'status',
      width: COL_WIDTHS.status,
      align: 'right',
      render: (_, r) => <StatusPill pct={Math.round(r.progress)} />,
    },
  ];

  const tableClassNames =
    '[&_.ant-table-thead_th]:!bg-transparent [&_.ant-table-thead_th]:!text-ink-4 [&_.ant-table-thead_th]:!text-xs [&_.ant-table-thead_th]:!font-semibold [&_.ant-table-thead_th]:!uppercase [&_.ant-table-thead_th]:!tracking-[0.08em] [&_.ant-table-thead_th]:!border-b [&_.ant-table-thead_th]:!border-line [&_.ant-table-thead_th]:before:!hidden [&_.ant-table-tbody_td]:!border-line';

  const table = (
    // Same antd Table as Assignment Health / TA Operations — same header
    // style, row border color and cell padding, so the three tabs read as
    // one table rather than three slightly different ones.
    <div className={tableClassNames}>
      <Table<GradingProgressItem>
        rowKey={r => r.id ?? r.title}
        size="small"
        tableLayout="fixed"
        pagination={false}
        dataSource={rows}
        columns={columns}
        scroll={{ y: 340 }}
        locale={{ emptyText: 'No past-deadline assignments yet.' }}
      />
    </div>
  );

  // Same column widths and cell renders as the main table, minus the header
  // and sorter — a second one-row Table (not a hand-rolled grid) so its
  // columns are guaranteed to line up with the one above.
  const overallTable =
    overallPct === null ? null : (
      // Plain white row, no hairline of its own — just extra room below
      // before the table starts.
      <div className={`${tableClassNames} [&_.ant-table-tbody_td]:!border-b-0 mb-3`}>
        <Table<GradingProgressItem>
          rowKey="id"
          size="small"
          tableLayout="fixed"
          showHeader={false}
          pagination={false}
          dataSource={[
            { id: '__overall__', title: 'Overall', progress: overallPct, student_deadline: null },
          ]}
          columns={[
            {
              key: 'title',
              width: COL_WIDTHS.title,
              render: () => <span className="text-sm font-semibold text-ink-1">Overall</span>,
            },
            {
              key: 'progress',
              width: COL_WIDTHS.progress,
              render: () => <ProgressCell pct={overallPct} color="#D4A289" />,
            },
            {
              key: 'status',
              width: COL_WIDTHS.status,
              align: 'right',
              render: () => <StatusPill pct={overallPct} />,
            },
          ]}
        />
      </div>
    );

  const body = (
    <div className="flex flex-col flex-1 min-h-0">
      {!bare && <h3 className="text-base font-semibold text-ink-0 mb-4">Grading progress</h3>}
      {overallTable}
      <div className="flex-1">{table}</div>
    </div>
  );

  if (bare) return body;

  return (
    <Card className="h-full !rounded-2xl" data-testid="stats-grading-progress">
      <CardHeader>Grading progress</CardHeader>
      {body}
    </Card>
  );
};

export default StatsGradingProgress;
