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
}

interface GradingOverviewCardProps {
  gradingProgress: GradingProgressItem[];
  regradeRequests: StaffRegradeRequestItem[];
  gradingHref: string;
  /** The class has no student repositories: this card counts none of its grading. */
  noRepos?: boolean;
}

type TabKey = 'grading' | 'regrade';

const TAB_ORDER: FolderTabDef<TabKey>[] = [
  { key: 'grading', label: 'Needs grading' },
  { key: 'regrade', label: 'Regrade requests' },
];

const NeedsGradingPanel = ({
  items,
  gradingHref,
  noRepos,
}: {
  items: GradingProgressItem[];
  gradingHref: string;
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
            {noRepos
              ? 'Grade submissions from each assignment on the Assignments page'
              : 'Every assignment is fully graded'}
          </p>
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
            leading={
              <ASSIGNMENT_TYPE_META.REPO.icon size={18} className="text-ink-3 shrink-0 mt-px" />
            }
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
  noRepos = false,
}: GradingOverviewCardProps) => {
  const [active, setActive] = useState<TabKey>('grading');

  return (
    <TabbedCardShell tabs={TAB_ORDER} activeKey={active} onChange={setActive}>
      {active === 'grading' && (
        <NeedsGradingPanel items={gradingProgress} gradingHref={gradingHref} noRepos={noRepos} />
      )}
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
