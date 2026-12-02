import { Popover } from 'antd';
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  LabelList,
  ResponsiveContainer,
} from 'recharts';
import { Emoji } from '~/components';

export interface EmojiGradeCount {
  emoji: string;
  count: number;
}

interface AssignmentGradeDistributionPopoverProps {
  emojiDistribution: EmojiGradeCount[];
  triggerClassName?: string;
}

// Renders the emoji itself as the x-axis tick, so identity needs no legend —
// the glyph IS the category label. Recharts calls this as a component,
// supplying x/y/payload at render time.
function EmojiTick({
  x = 0,
  y = 0,
  payload = { value: '' },
}: {
  x?: number;
  y?: number;
  payload?: { value: string };
}) {
  return (
    <foreignObject x={x - 11} y={y + 2} width={22} height={22}>
      <div className="flex justify-center">
        <Emoji emoji={payload.value} fontSize={14} />
      </div>
    </foreignObject>
  );
}

// Classmoji's own green accent (same as the "Done" status elsewhere on this
// card), not the user's own theme accent.
const BAR_COLOR = '#619462';

export function DistributionChart({
  emojiDistribution,
  height = 130,
  hideTotal = false,
  fillWidth = false,
  maxBarSize = 10,
}: {
  emojiDistribution: EmojiGradeCount[];
  /** Chart height in px — shrunk by callers tight on vertical space (the
   * Grading tab's quarter-width card), 130 (the popover's own size) by
   * default. */
  height?: number;
  /** Omit the "N graded submissions" line — the popover still shows it. */
  hideTotal?: boolean;
  /** Stretch to the container's full width instead of the fixed,
   * content-sized width the popover uses — the drawer's Grade distribution
   * section, which has room to spare. */
  fillWidth?: boolean;
  /** Bar thickness in px — grown by `fillWidth` callers so wider containers
   * don't leave the bars looking sparse. */
  maxBarSize?: number;
}) {
  if (emojiDistribution.length === 0) {
    return <div className="w-48 py-2 text-center text-sm text-ink-3">No grades yet.</div>;
  }

  const total = emojiDistribution.reduce((sum, r) => sum + r.count, 0);
  const width = Math.max(130, emojiDistribution.length * 36);

  return (
    <div className="text-sm">
      <div
        className={fillWidth ? 'w-full' : 'mx-auto'}
        style={fillWidth ? { height } : { width, height }}
      >
        <ResponsiveContainer width="100%" height="100%">
          <BarChart
            data={emojiDistribution}
            margin={{ top: hideTotal ? 10 : 16, right: 4, bottom: 4, left: 4 }}
          >
            <CartesianGrid stroke="#e5e7eb" strokeDasharray="3 3" vertical={false} />
            <XAxis
              dataKey="emoji"
              tick={EmojiTick}
              axisLine={{ stroke: '#e5e7eb' }}
              tickLine={false}
              height={26}
              interval={0}
            />
            <YAxis hide allowDecimals={false} />
            <Bar
              dataKey="count"
              fill={BAR_COLOR}
              radius={[2, 2, 0, 0]}
              maxBarSize={maxBarSize}
              activeBar={false}
            >
              <LabelList dataKey="count" position="top" style={{ fontSize: 11, fill: '#6b7280' }} />
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      </div>
      {!hideTotal && (
        <div className="mt-1 text-right text-[11px] text-ink-3">
          {total} graded {total === 1 ? 'submission' : 'submissions'}
        </div>
      )}
    </div>
  );
}

/** "See distribution": a bar graph of assigned emoji grades and their frequency, in a click popover. */
const AssignmentGradeDistributionPopover = ({
  emojiDistribution,
  triggerClassName,
}: AssignmentGradeDistributionPopoverProps) => {
  return (
    <Popover
      trigger="click"
      placement="top"
      title="Grade distribution"
      content={<DistributionChart emojiDistribution={emojiDistribution} />}
    >
      <button
        type="button"
        data-testid="see-distribution-trigger"
        className={
          triggerClassName ??
          'text-xs font-medium text-ink-2 hover:text-ink-1 hover:underline underline-offset-2 cursor-pointer'
        }
      >
        See distribution
      </button>
    </Popover>
  );
};

export default AssignmentGradeDistributionPopover;
