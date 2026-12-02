import { useState, type ReactNode } from 'react';
import { ConfigProvider, Drawer, Dropdown, theme } from 'antd';
import type { MenuProps } from 'antd';
import { IconChevronDown, IconX } from '@tabler/icons-react';
import dayjs from 'dayjs';

import { useDarkMode } from '~/hooks';
import StatsGradingProgress from '~/components/shared/stats/StatsGradingProgress';
import AssignmentHeatmap, {
  medianGradeColorClass,
  type AssignmentHealthRow,
} from '~/components/features/dashboard/AssignmentHeatmap';
import TAOpsTable, { type TaOpsRow } from '~/components/features/dashboard/TAOpsTable';
import { DistributionChart } from '~/components/features/dashboard/AssignmentGradeDistributionPopover';

interface GradingProgressItem {
  id?: string;
  title: string;
  progress: number;
  student_deadline: string | Date | null;
  [key: string]: unknown;
}

interface GradingStatsDrawerProps {
  open: boolean;
  onClose: () => void;
  gradingProgress: GradingProgressItem[];
  assignmentHealth: AssignmentHealthRow[];
  taOpsRows: TaOpsRow[];
}

/**
 * A rule between sections, so the drawer reads as a sequence — the
 * assignment form drawer's own numbered-rule style (`AssignmentFormModal`'s
 * `Section`), minus the number: this is a flat list of stats, not a sequence
 * of steps to fill in. The table/chart goes beneath the rule, not above it.
 */
const Section = ({ title, children }: { title: string; children: ReactNode }) => (
  <section className="flex flex-col gap-4">
    <div className="flex items-center gap-2.5">
      <span className="text-xs font-semibold uppercase tracking-wide text-ink-3">{title}</span>
      <span className="h-px flex-1 bg-line" />
    </div>
    {children}
  </section>
);

// Indented under a section's rule, so its table visibly belongs to it rather
// than reading as one continuous column — applied per section rather than
// by `Section` itself, since Grading progress has its own "By
// assignment"/"By TA" sub-rules that must stay flush with the section rule
// above them, not indented with the tables they introduce.
const Indent = ({ children }: { children: ReactNode }) => <div className="pl-8">{children}</div>;

/**
 * The assignment picker + its emoji grade distribution, at full (non-card)
 * size — the quarter-width Grading tab card this grew out of had to shrink
 * it down to fit a four-card row; here it gets its natural size back,
 * including the "N graded submissions" total the card dropped for space.
 */
const GradeDistributionSection = ({
  assignmentHealth,
  gradingProgress,
}: {
  assignmentHealth: AssignmentHealthRow[];
  gradingProgress: GradingProgressItem[];
}) => {
  const healthById = new Map(assignmentHealth.map(a => [a.assignmentId, a]));
  // Default to the assignment currently being graded: released, not yet
  // fully graded, and past its deadline — most recently due first.
  const inProgress = gradingProgress
    .filter(
      g =>
        g.id &&
        healthById.has(g.id) &&
        g.progress > 0 &&
        g.progress < 100 &&
        g.student_deadline &&
        dayjs().isAfter(dayjs(g.student_deadline))
    )
    .sort((a, b) => dayjs(b.student_deadline).valueOf() - dayjs(a.student_deadline).valueOf());
  const defaultId = inProgress[0]?.id ?? assignmentHealth[0]?.assignmentId ?? null;

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const activeId = selectedId ?? defaultId;
  const selected = healthById.get(activeId ?? '') ?? assignmentHealth[0];

  if (!selected) {
    return <div className="text-sm text-ink-3">No assignments yet.</div>;
  }

  const menuItems: MenuProps['items'] = assignmentHealth.map(a => ({
    key: a.assignmentId,
    label: a.title,
  }));

  const total = selected.emojiDistribution.reduce((sum, r) => sum + r.count, 0);

  return (
    <div className="flex flex-col gap-3">
      <Dropdown
        trigger={['click']}
        placement="bottom"
        menu={{
          items: menuItems,
          selectedKeys: [selected.assignmentId],
          onClick: ({ key }) => setSelectedId(key),
        }}
      >
        <button
          type="button"
          className="flex items-center gap-1 self-start text-sm font-medium text-ink-1 hover:text-ink-0"
        >
          <span className="truncate max-w-[16rem]">{selected.title}</span>
          <IconChevronDown size={14} className="shrink-0" />
        </button>
      </Dropdown>
      {/* The chart grows to fill the row (`fillWidth`, a taller height and
          thicker bars than the popover's own content-sized version), with
          Median and the graded total as a sidebar instead of small text
          beneath a centered chart — fills the section instead of leaving
          whitespace on either side. */}
      <div className="flex items-stretch gap-8">
        <div className="flex-1 min-w-0">
          <DistributionChart
            emojiDistribution={selected.emojiDistribution}
            height={200}
            maxBarSize={32}
            fillWidth
            hideTotal
          />
        </div>
        <div className="flex flex-col justify-center gap-5 shrink-0 border-l border-line pl-8">
          <div>
            <div className="text-xs text-ink-3">Median</div>
            <div
              className={`text-2xl font-semibold tracking-tight tabular-nums ${medianGradeColorClass(selected.medianGrade)}`}
            >
              {selected.medianGrade === null ? '—' : selected.medianGrade.toFixed(0)}
            </div>
          </div>
          <div>
            <div className="text-xs text-ink-3">Graded</div>
            <div className="text-2xl font-semibold tracking-tight text-ink-0 tabular-nums">
              {total}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

/**
 * "View all stats": everything the old full-width three-tab table widget
 * held (Grading progress, Assignment Health, TA Operations), plus the
 * per-assignment grade breakdown — all classroom-wide, so gated by the same
 * owner/teacher check as the four-card row above it. Same drawer width as
 * the assignment form drawer (`AssignmentFormModal`), whose numbered-rule
 * style this reuses for its own section dividers.
 */
const GradingStatsDrawer = ({
  open,
  onClose,
  gradingProgress,
  assignmentHealth,
  taOpsRows,
}: GradingStatsDrawerProps) => {
  const { isDarkMode } = useDarkMode();

  return (
    <ConfigProvider theme={{ algorithm: isDarkMode ? theme.darkAlgorithm : theme.defaultAlgorithm }}>
      <Drawer
        title="All grading stats"
        placement="right"
        size="min(100vw, 720px)"
        open={open}
        onClose={onClose}
        closeIcon={<IconX className="text-ink-1" size={18} />}
      >
        <div className="flex flex-col gap-10">
          <Section title="Grading progress">
            <StatsGradingProgress
              gradingProgress={gradingProgress}
              bare
              hideOverall
              indent
              byTa={taOpsRows.map(t => ({
                taId: t.taId,
                name: t.name,
                login: t.login,
                progress: t.progress ?? null,
              }))}
            />
          </Section>
          <Section title="Assignment health">
            <Indent>
              <AssignmentHeatmap rows={assignmentHealth} bare hideDistributionButton />
            </Indent>
          </Section>
          <Section title="TA operations">
            <Indent>
              <TAOpsTable rows={taOpsRows} bare />
            </Indent>
          </Section>
          <Section title="Grade distribution">
            <Indent>
              <GradeDistributionSection
                assignmentHealth={assignmentHealth}
                gradingProgress={gradingProgress}
              />
            </Indent>
          </Section>
        </div>
      </Drawer>
    </ConfigProvider>
  );
};

export default GradingStatsDrawer;
