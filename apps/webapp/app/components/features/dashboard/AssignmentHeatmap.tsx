import { Card, Table } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { CardHeader } from '~/components';
import AssignmentGradeDistributionPopover, {
  type EmojiGradeCount,
} from './AssignmentGradeDistributionPopover';

export interface AssignmentHealthRow {
  assignmentId: string;
  title: string;
  submissionRate: number;
  medianGrade: number | null;
  regradeRate: number;
  studentDeadline?: string | Date | null;
  emojiDistribution: EmojiGradeCount[];
}

interface AssignmentHeatmapProps {
  rows: AssignmentHealthRow[];
  /** No card of its own: for embedding inside another card's own section. */
  bare?: boolean;
  /** Omit the per-row "See distribution" popover — the drawer's own Grade
   * distribution section covers this already. */
  hideDistributionButton?: boolean;
}

/**
 * Three metrics per assignment, each number's text colored from red (bad) to
 * green (good) — same table format (antd Table, sortable, plain rows) as
 * TAOpsTable, not a colored-pill heatmap.
 */

// Tailwind text-color classes for a normalized "goodness" value in [0, 1].
const textColorForGoodness = (g: number): string => {
  if (g >= 0.8) return 'text-green-800 dark:text-green-300';
  if (g >= 0.6) return 'text-lime-800 dark:text-lime-300';
  if (g >= 0.4) return 'text-yellow-800 dark:text-yellow-300';
  if (g >= 0.2) return 'text-orange-800 dark:text-orange-300';
  return 'text-red-800 dark:text-red-300';
};

const emptyTextColor = 'text-gray-400 dark:text-gray-500';

// Higher = better: submissionRate, medianGrade/100 — use as-is.
// Lower = better: regradeRate — invert.
const goodnessSubmissionRate = (v: number) => Math.max(0, Math.min(1, v));
const goodnessMedianGrade = (v: number | null) =>
  v === null ? null : Math.max(0, Math.min(1, v / 100));
const goodnessRegradeRate = (v: number) => Math.max(0, Math.min(1, 1 - v));

/** Same red→green scale as the Median column's own text color, for reuse
 * elsewhere (the drawer's own Grade distribution section). */
export const medianGradeColorClass = (v: number | null): string => {
  const goodness = goodnessMedianGrade(v);
  return goodness === null ? emptyTextColor : textColorForGoodness(goodness);
};

const Cell = ({ value, goodness }: { value: string; goodness: number | null }) => (
  <span
    className={`tabular-nums font-medium ${goodness === null ? emptyTextColor : textColorForGoodness(goodness)}`}
  >
    {value}
  </span>
);

const AssignmentHeatmap = ({
  rows,
  bare = false,
  hideDistributionButton = false,
}: AssignmentHeatmapProps) => {
  const columns: ColumnsType<AssignmentHealthRow> = [
    {
      title: 'Assignment',
      key: 'title',
      render: (_, r) => (
        <div className="text-sm text-ink-0 truncate max-w-[220px]" title={r.title}>
          {r.title}
        </div>
      ),
    },
    {
      title: 'Sub Rate',
      key: 'submissionRate',
      align: 'right',
      sorter: (a, b) => a.submissionRate - b.submissionRate,
      render: (_, r) => (
        <Cell
          value={`${Math.round(r.submissionRate * 100)}%`}
          goodness={goodnessSubmissionRate(r.submissionRate)}
        />
      ),
    },
    {
      title: 'Median',
      key: 'medianGrade',
      align: 'right',
      sorter: (a, b) => (a.medianGrade ?? -1) - (b.medianGrade ?? -1),
      render: (_, r) => (
        <div className="flex items-center justify-end gap-3">
          {!hideDistributionButton && r.emojiDistribution.length > 0 && (
            <AssignmentGradeDistributionPopover emojiDistribution={r.emojiDistribution} />
          )}
          <Cell
            value={r.medianGrade === null ? '—' : r.medianGrade.toFixed(0)}
            goodness={goodnessMedianGrade(r.medianGrade)}
          />
        </div>
      ),
    },
    {
      title: 'Regrade',
      key: 'regradeRate',
      align: 'right',
      sorter: (a, b) => a.regradeRate - b.regradeRate,
      render: (_, r) => (
        <Cell
          value={`${Math.round(r.regradeRate * 100)}%`}
          goodness={goodnessRegradeRate(r.regradeRate)}
        />
      ),
    },
  ];

  const table = (
    // Matches TAOpsTable's own header style (antd's default header has its
    // own shading, weight and case).
    <div className="[&_.ant-table-thead_th]:!bg-transparent [&_.ant-table-thead_th]:!text-ink-4 [&_.ant-table-thead_th]:!text-xs [&_.ant-table-thead_th]:!font-semibold [&_.ant-table-thead_th]:!uppercase [&_.ant-table-thead_th]:!tracking-[0.08em] [&_.ant-table-thead_th]:!border-b [&_.ant-table-thead_th]:!border-line [&_.ant-table-thead_th]:before:!hidden [&_.ant-table-tbody_td]:!border-line">
      {/* antd's own row-border color (#f0f0f0) is a touch lighter than this
          app's --line token the Grading progress tab's rows use — matched
          here so the two tables' dividers read as the same hairline. */}
      <Table<AssignmentHealthRow>
        rowKey="assignmentId"
        size="small"
        pagination={false}
        dataSource={rows}
        columns={columns}
        scroll={{ x: true, y: 340 }}
        locale={{ emptyText: 'No assignments yet.' }}
      />
    </div>
  );

  if (bare) return table;

  return (
    <Card className="h-full !rounded-2xl" data-testid="assignment-heatmap">
      <CardHeader>Assignment Health</CardHeader>
      {table}
    </Card>
  );
};

export default AssignmentHeatmap;
