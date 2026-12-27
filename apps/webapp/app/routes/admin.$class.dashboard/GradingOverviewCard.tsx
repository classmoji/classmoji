import { useState } from 'react';
import { Link } from 'react-router';
import { IconChecklist } from '@tabler/icons-react';
import type { FolderTabDef } from '~/components/ui/FolderTabs';
import ListRow from '~/components/ui/lists/ListRow';
import { ASSIGNMENT_TYPE_META } from '~/components/features/assignments/AssignmentsTable';
import StaffRegradeRequestsPanel, {
  type StaffRegradeRequestItem,
} from '~/components/features/dashboard/StaffRegradeRequestsPanel';
import {
  PanelShell,
  TabbedCardShell,
  rowActionLinkClass,
} from '~/components/features/dashboard/daybook/dashboardPanels';

/** One assignment's grading progress, classroom-wide. */
export interface GradingProgressItem {
  assignmentId: string;
  title: string;
  progress: number;
  /** A repository assignment, or a file upload one. */
  type: 'REPO' | 'SUBMISSION';
  /** Where it is graded. */
  href: string;
}

interface GradingOverviewCardProps {
  gradingProgress: GradingProgressItem[];
  regradeRequests: StaffRegradeRequestItem[];
  /** The class has no student repositories. */
  noRepos?: boolean;
}

type TabKey = 'grading' | 'regrade';

const TAB_ORDER: FolderTabDef<TabKey>[] = [
  { key: 'grading', label: 'Needs grading' },
  { key: 'regrade', label: 'Regrade requests' },
];

const NeedsGradingPanel = ({
  items,
  noRepos,
}: {
  items: GradingProgressItem[];
  noRepos: boolean;
}) => {
  const incomplete = [...items]
    .filter(item => item.progress < 100)
    .sort((a, b) => a.progress - b.progress);

  if (incomplete.length === 0) {
    return (
      <PanelShell title="Needs grading" subtitle="Grading progress, classroom-wide">
        <div className="h-full flex flex-col items-center justify-center text-center">
          <p className="text-sm text-ink-3">
            {noRepos ? 'Every submission is graded' : 'Every assignment is fully graded'}
          </p>
        </div>
      </PanelShell>
    );
  }
  return (
    <PanelShell title="Needs grading" subtitle="Grading progress, classroom-wide">
      <ul className="flex flex-col">
        {incomplete.slice(0, 8).map(item => {
          const TypeIcon = ASSIGNMENT_TYPE_META[item.type].icon;
          return (
            <ListRow
              key={item.assignmentId}
              twoLine
              leading={<TypeIcon size={18} className="text-ink-3 shrink-0 mt-px" />}
              title={item.title}
              caption={`${Math.round(item.progress)}% graded`}
              action={
                <Link to={item.href} className={rowActionLinkClass}>
                  <IconChecklist size={17} />
                  <span>Open Grading</span>
                </Link>
              }
            />
          );
        })}
      </ul>
    </PanelShell>
  );
};

const GradingOverviewCard = ({
  gradingProgress,
  regradeRequests,
  noRepos = false,
}: GradingOverviewCardProps) => {
  const [active, setActive] = useState<TabKey>('grading');

  return (
    <TabbedCardShell tabs={TAB_ORDER} activeKey={active} onChange={setActive}>
      {active === 'grading' && <NeedsGradingPanel items={gradingProgress} noRepos={noRepos} />}
      {active === 'regrade' && (
        <StaffRegradeRequestsPanel
          items={regradeRequests}
          emptyMessage="No open regrade requests"
        />
      )}
    </TabbedCardShell>
  );
};

export default GradingOverviewCard;
