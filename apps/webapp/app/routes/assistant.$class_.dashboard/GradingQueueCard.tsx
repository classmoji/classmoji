import { useState } from 'react';
import dayjs from 'dayjs';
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

/** One of this grader's own assigned submissions that needs attention (see `~/utils/gradingNeedsAttention`). */
export interface GradingQueueItem {
  repositoryAssignmentId: string;
  title: string;
  studentName: string | null;
  lastTouchedAt: string | Date;
}

interface GradingQueueCardProps {
  queue: GradingQueueItem[];
  regradeRequests: StaffRegradeRequestItem[];
  gradingHref: string;
}

type TabKey = 'queue' | 'regrade';

const TAB_ORDER: FolderTabDef<TabKey>[] = [
  { key: 'queue', label: 'To grade' },
  { key: 'regrade', label: 'Regrade requests' },
];

const QueuePanel = ({ items, gradingHref }: { items: GradingQueueItem[]; gradingHref: string }) => {
  if (items.length === 0) {
    return (
      <PanelShell title="To grade" subtitle="Submissions assigned to you">
        <div className="h-full flex flex-col items-center justify-center text-center">
          <p className="text-sm text-ink-3">All caught up — nothing needs attention</p>
        </div>
      </PanelShell>
    );
  }
  return (
    <PanelShell
      title="To grade"
      subtitle={`${items.length} need${items.length === 1 ? 's' : ''} attention`}
    >
      <ul className="flex flex-col">
        {items.slice(0, 8).map(item => (
          <ListRow
            key={item.repositoryAssignmentId}
            twoLine
            leading={
              <ASSIGNMENT_TYPE_META.REPO.icon size={18} className="text-ink-3 shrink-0 mt-px" />
            }
            title={item.title}
            caption={
              <>
                {item.studentName ?? 'Unknown'} · {dayjs(item.lastTouchedAt).fromNow()}
              </>
            }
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

const GradingQueueCard = ({ queue, regradeRequests, gradingHref }: GradingQueueCardProps) => {
  const [active, setActive] = useState<TabKey>('queue');

  return (
    <TabbedCardShell tabs={TAB_ORDER} activeKey={active} onChange={setActive}>
      {active === 'queue' && <QueuePanel items={queue} gradingHref={gradingHref} />}
      {active === 'regrade' && (
        <StaffRegradeRequestsPanel
          items={regradeRequests}
          emptyMessage="No open regrade requests on your assignments"
        />
      )}
    </TabbedCardShell>
  );
};

export default GradingQueueCard;
