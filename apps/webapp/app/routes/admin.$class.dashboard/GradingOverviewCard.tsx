import { useState } from 'react';
import { Link } from 'react-router';
import { IconChecklist } from '@tabler/icons-react';
import { FolderTabBar, type FolderTabDef } from '~/components/ui/FolderTabs';
import ListRow from '~/components/ui/lists/ListRow';
import { ASSIGNMENT_TYPE_META } from '~/components/features/assignments/AssignmentsTable';
import StaffRegradeRequestsPanel, {
  type StaffRegradeRequestItem,
} from '~/components/features/dashboard/StaffRegradeRequestsPanel';
import { PanelShell, rowActionLinkClass } from '~/components/features/dashboard/daybook/dashboardPanels';

/** One assignment's grading progress, classroom-wide. */
export interface GradingProgressItem {
  assignmentId: string;
  title: string;
  progress: number;
}

interface GradingOverviewCardProps {
  gradingProgress: GradingProgressItem[];
  regradeRequests: StaffRegradeRequestItem[];
  gradingHref: string;
}

type TabKey = 'grading' | 'regrade';

const TAB_ORDER: FolderTabDef<TabKey>[] = [
  { key: 'grading', label: 'Needs grading' },
  { key: 'regrade', label: 'Regrade requests' },
];

const NeedsGradingPanel = ({
  items,
  gradingHref,
}: {
  items: GradingProgressItem[];
  gradingHref: string;
}) => {
  const incomplete = [...items]
    .filter(item => item.progress < 100)
    .sort((a, b) => a.progress - b.progress);

  if (incomplete.length === 0) {
    return (
      <PanelShell title="Needs grading" subtitle="Grading progress, classroom-wide">
        <div className="h-full flex flex-col items-center justify-center text-center">
          <p className="text-sm text-ink-3">Every assignment is fully graded</p>
        </div>
      </PanelShell>
    );
  }
  return (
    <PanelShell title="Needs grading" subtitle="Grading progress, classroom-wide">
      <ul className="flex flex-col">
        {incomplete.slice(0, 8).map(item => (
          <ListRow
            key={item.assignmentId}
            twoLine
            leading={<ASSIGNMENT_TYPE_META.REPO.icon size={18} className="text-gray-400 shrink-0 mt-px" />}
            title={item.title}
            caption={`${Math.round(item.progress)}% graded`}
            action={
              <Link to={gradingHref} className={rowActionLinkClass}>
                <IconChecklist size={17} />
                <span>Grade</span>
              </Link>
            }
          />
        ))}
      </ul>
    </PanelShell>
  );
};

const GradingOverviewCard = ({
  gradingProgress,
  regradeRequests,
  gradingHref,
}: GradingOverviewCardProps) => {
  const [active, setActive] = useState<TabKey>('grading');

  return (
    <div className="h-full flex flex-col">
      <FolderTabBar tabs={TAB_ORDER} activeKey={active} onChange={setActive} />
      <section className="flex-1 rounded-2xl rounded-tl-none bg-panel border border-line min-h-[400px] flex flex-col">
        <div className="flex-1 p-5 sm:p-6">
          {active === 'grading' && (
            <NeedsGradingPanel items={gradingProgress} gradingHref={gradingHref} />
          )}
          {active === 'regrade' && (
            <StaffRegradeRequestsPanel
              items={regradeRequests}
              emptyMessage="No open regrade requests"
            />
          )}
        </div>
      </section>
    </div>
  );
};

export default GradingOverviewCard;
