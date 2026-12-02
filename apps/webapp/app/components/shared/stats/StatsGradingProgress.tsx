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

export interface TaProgressItem {
  taId: string;
  name: string | null;
  login: string;
  /** Null: nothing assigned to this TA to grade — distinct from 0%. */
  progress: number | null;
}

interface StatsGradingProgressProps {
  gradingProgress: GradingProgressItem[];
  bare?: boolean;
  /** Omit the classroom-wide "Overall" row — the drawer's own quarter-width
   * card above it already shows this number. */
  hideOverall?: boolean;
  /** A second table, same style as the by-assignment one, grouped by TA
   * instead — the drawer's own addition; omitted everywhere else. */
  byTa?: TaProgressItem[];
  /** Indent each table under its "By assignment"/"By TA" label, so the
   * labels themselves line up with the drawer's own section headers — off
   * by default so the Dashboard's own card is unchanged. */
  indent?: boolean;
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
// regardless of either table's own content. Status gets enough room for the
// `w-24` pill plus cell padding even in the drawer's narrower, indented
// layout — too little here clips the pill's right edge. Title gets enough
// of its own room that the bar doesn't start right up against the name.
const COL_WIDTHS = { title: '30%', progress: '45%', status: '25%' } as const;

const StatsGradingProgress = ({
  gradingProgress,
  bare = false,
  hideOverall = false,
  byTa,
  indent = false,
}: StatsGradingProgressProps) => {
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

  const indentClass = indent ? ' pl-8' : '';

  const table = (
    // Same antd Table as Assignment Health / TA Operations — same header
    // style, row border color and cell padding, so the three tabs read as
    // one table rather than three slightly different ones.
    <div className={`${tableClassNames}${indentClass}`}>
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
    overallPct === null || hideOverall ? null : (
      // Plain white row, no hairline of its own — just extra room below
      // before the table starts.
      <div className={`${tableClassNames}${indentClass} [&_.ant-table-tbody_td]:!border-b-0 mb-3`}>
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

  // Same columns/widths as the by-assignment table, a TA's name instead of
  // an assignment's title, and no assignment to link to.
  const taColumns: ColumnsType<TaProgressItem> = [
    {
      title: 'TA',
      key: 'ta',
      width: COL_WIDTHS.title,
      render: (_, r) => (
        <span className="text-sm text-ink-1 truncate" title={r.name || r.login}>
          {r.name || r.login}
        </span>
      ),
    },
    {
      title: 'Progress',
      key: 'progress',
      width: COL_WIDTHS.progress,
      sorter: (a, b) => (a.progress ?? -1) - (b.progress ?? -1),
      render: (_, r) =>
        r.progress === null ? (
          <span className="text-xs text-ink-3">Nothing assigned</span>
        ) : (
          <ProgressCell
            pct={Math.round(r.progress)}
            color={r.progress >= 100 ? '#619462' : '#D4A289'}
          />
        ),
    },
    {
      title: 'Status',
      key: 'status',
      width: COL_WIDTHS.status,
      align: 'right',
      render: (_, r) => (r.progress === null ? null : <StatusPill pct={Math.round(r.progress)} />),
    },
  ];

  const taTable = byTa && byTa.length > 0 && (
    <div className={`${tableClassNames}${indentClass}`}>
      <Table<TaProgressItem>
        rowKey="taId"
        size="small"
        tableLayout="fixed"
        pagination={false}
        dataSource={byTa}
        columns={taColumns}
        scroll={{ y: 340 }}
        locale={{ emptyText: 'No TAs yet.' }}
      />
    </div>
  );

  // Same weight as the drawer's own section headers, flush left regardless
  // of `indent` — these line up with "GRADING PROGRESS" above, not with the
  // (indented) tables they introduce. No rule line of their own: one per
  // section reads as a header, two in a row reads as clutter.
  const subheading = (text: string) => (
    <div className="text-xs font-semibold uppercase tracking-wide text-ink-3 mb-2">{text}</div>
  );

  const body = (
    <div className="flex flex-col flex-1 min-h-0">
      {!bare && <h3 className="text-base font-semibold text-ink-0 mb-4">Grading progress</h3>}
      {overallTable}
      {taTable && subheading('By assignment')}
      <div className={taTable ? 'mb-5' : 'flex-1'}>{table}</div>
      {taTable && subheading('By TA')}
      {taTable}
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
